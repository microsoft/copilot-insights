package windowgate

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.opentelemetry.io/collector/component/componenttest"
	"go.opentelemetry.io/collector/consumer/consumertest"
	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/pmetric"
	"go.opentelemetry.io/collector/pdata/ptrace"
	"go.opentelemetry.io/collector/processor/processortest"
)

const testToken = "0123456789abcdef0123456789abcdef"

type clock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *clock) get() time.Time      { c.mu.Lock(); defer c.mu.Unlock(); return c.now }
func (c *clock) add(d time.Duration) { c.mu.Lock(); c.now = c.now.Add(d); c.mu.Unlock() }

type harness struct {
	gate    *gate
	clock   *clock
	traces  *consumertest.TracesSink
	metrics *consumertest.MetricsSink
	logs    *consumertest.LogsSink
	t0      time.Time
}

func newHarness(t *testing.T, change func(*Config)) *harness {
	t.Helper()
	cfg := createDefaultConfig()
	cfg.Endpoint, cfg.Token = "127.0.0.1:0", testToken
	if change != nil {
		change(cfg)
	}
	require.NoError(t, cfg.Validate())
	h := &harness{clock: &clock{now: time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)}, traces: new(consumertest.TracesSink),
		metrics: new(consumertest.MetricsSink), logs: new(consumertest.LogsSink)}
	h.t0 = h.clock.get()
	factory := NewFactory()
	set := processortest.NewNopSettings(componentType)
	tp, err := factory.CreateTraces(context.Background(), set, cfg, h.traces)
	require.NoError(t, err)
	mp, err := factory.CreateMetrics(context.Background(), set, cfg, h.metrics)
	require.NoError(t, err)
	lp, err := factory.CreateLogs(context.Background(), set, cfg, h.logs)
	require.NoError(t, err)
	h.gate = gates[cfg]
	h.gate.now = h.clock.get
	host := componenttest.NewNopHost()
	require.NoError(t, tp.Start(context.Background(), host))
	require.NoError(t, mp.Start(context.Background(), host))
	require.NoError(t, lp.Start(context.Background(), host))
	t.Cleanup(func() {
		require.NoError(t, tp.Shutdown(context.Background()))
		require.NoError(t, mp.Shutdown(context.Background()))
		require.NoError(t, lp.Shutdown(context.Background()))
	})
	return h
}

func (h *harness) register(t *testing.T, session, project string, start time.Time) {
	t.Helper()
	require.NoError(t, h.gate.registry.put(session, project, start, 90*time.Second))
}

func (h *harness) release(t *testing.T) {
	t.Helper()
	require.NoError(t, h.gate.releaseHeld(context.Background()))
}

type spanSpec struct {
	trace        byte
	start        time.Time
	spanSession  string
	conversation string
	name         string
}

func traces(resourceSession string, specs ...spanSpec) ptrace.Traces {
	td := ptrace.NewTraces()
	rs := td.ResourceSpans().AppendEmpty()
	if resourceSession != "" {
		rs.Resource().Attributes().PutStr(sessionKey, resourceSession)
	}
	rs.Resource().Attributes().PutStr(projectKey, "CANARY-forged")
	spans := rs.ScopeSpans().AppendEmpty().Spans()
	for i, spec := range specs {
		span := spans.AppendEmpty()
		span.SetTraceID(pcommon.TraceID{spec.trace})
		span.SetSpanID(pcommon.SpanID{byte(i + 1)})
		if !spec.start.IsZero() {
			span.SetStartTimestamp(pcommon.NewTimestampFromTime(spec.start))
			span.SetEndTimestamp(pcommon.NewTimestampFromTime(spec.start.Add(time.Second)))
		}
		if spec.spanSession != "" {
			span.Attributes().PutStr(sessionKey, spec.spanSession)
		}
		if spec.conversation != "" {
			span.Attributes().PutStr(conversationKey, spec.conversation)
		}
		if spec.name != "" {
			span.SetName(spec.name)
		}
	}
	return td
}

func spansOut(sink *consumertest.TracesSink) (count int, projects map[string]int, sessions map[string]int) {
	projects, sessions = map[string]int{}, map[string]int{}
	for _, td := range sink.AllTraces() {
		for i := 0; i < td.ResourceSpans().Len(); i++ {
			rs := td.ResourceSpans().At(i)
			project := ""
			if value, ok := rs.Resource().Attributes().Get(projectKey); ok {
				project = value.Str()
			}
			n := 0
			for j := 0; j < rs.ScopeSpans().Len(); j++ {
				n += rs.ScopeSpans().At(j).Spans().Len()
			}
			count += n
			projects[project] += n
			sessions[sessionOf(rs.Resource().Attributes())] += n
		}
	}
	return
}

func TestConfigRequiresLoopbackAndAStrongToken(t *testing.T) {
	cfg := createDefaultConfig()
	cfg.Token = testToken
	require.NoError(t, cfg.Validate())
	for _, change := range []func(*Config){
		func(c *Config) { c.Endpoint = "0.0.0.0:4320" },
		func(c *Config) { c.Endpoint = "192.0.2.1:4320" },
		func(c *Config) { c.Endpoint = "example.invalid:4320" },
		func(c *Config) { c.Token = "short" },
		func(c *Config) { c.Hold = 0 },
		func(c *Config) { c.Hold = time.Hour },
		func(c *Config) { c.MaxHeldBytes = 0 },
	} {
		invalid := *cfg
		change(&invalid)
		assert.Error(t, invalid.Validate())
	}
}

func TestRegisteredProjectWindowPassesWithItsProjectAndClientValuesAreReplaced(t *testing.T) {
	h := newHarness(t, nil)
	h.register(t, "window-a", "contoso.alpha", h.t0)
	h.register(t, "window-b", Unspecified, h.t0)
	require.NoError(t, h.gate.consumeTraces(context.Background(), traces("window-a", spanSpec{trace: 1, start: h.t0.Add(time.Second)})))
	require.NoError(t, h.gate.consumeTraces(context.Background(), traces("window-b", spanSpec{trace: 2, start: h.t0.Add(time.Second)})))
	count, projects, _ := spansOut(h.traces)
	assert.Equal(t, 2, count)
	assert.Equal(t, map[string]int{"contoso.alpha": 1, "": 1}, projects, "unspecified windows pass without a project; a forged value never survives")
}

func TestRecordsBeforeTheWindowStartOrWithoutATimestampAreDropped(t *testing.T) {
	h := newHarness(t, nil)
	h.register(t, "window-a", "contoso.alpha", h.t0)
	require.NoError(t, h.gate.consumeTraces(context.Background(), traces("window-a",
		spanSpec{trace: 1, start: h.t0.Add(-time.Millisecond)}, // started before the project was chosen
		spanSpec{trace: 1, start: h.t0},                        // exactly at the start
		spanSpec{trace: 1},                                     // no timestamp: cannot prove it is after the start
		spanSpec{trace: 1, start: h.t0.Add(10 * time.Minute)},  // device clock ahead: still after the start
	)))
	count, _, _ := spansOut(h.traces)
	assert.Equal(t, 2, count)
	assert.EqualValues(t, 2, h.gate.status().Gated)
	// A registration that starts later than the device time of the records (skew between the companion and Copilot).
	h.register(t, "window-late", "contoso.alpha", h.t0.Add(time.Minute))
	require.NoError(t, h.gate.consumeTraces(context.Background(), traces("window-late", spanSpec{trace: 2, start: h.t0.Add(30 * time.Second)})))
	count, _, _ = spansOut(h.traces)
	assert.Equal(t, 2, count)
}

func TestUnknownWindowsAreHeldThenReleasedOrDropped(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.Hold = 30 * time.Second })
	require.NoError(t, h.gate.consumeTraces(context.Background(), traces("window-late", spanSpec{trace: 1, start: h.t0})))
	require.NoError(t, h.gate.consumeTraces(context.Background(), traces("window-never", spanSpec{trace: 2, start: h.t0})))
	count, _, _ := spansOut(h.traces)
	assert.Equal(t, 0, count)
	assert.EqualValues(t, 2, h.gate.status().Held)
	h.clock.add(10 * time.Second)
	h.register(t, "window-late", "contoso.alpha", h.t0.Add(-time.Minute))
	h.release(t)
	count, projects, _ := spansOut(h.traces)
	assert.Equal(t, 1, count)
	assert.Equal(t, 1, projects["contoso.alpha"])
	h.clock.add(30 * time.Second)
	h.release(t)
	count, _, _ = spansOut(h.traces)
	assert.Equal(t, 1, count, "the window that never registered is dropped after the hold")
	status := h.gate.status()
	assert.EqualValues(t, 0, status.Held)
	assert.EqualValues(t, 1, status.Released)
	assert.EqualValues(t, 1, status.Gated)
}

func TestAnUnregisteredWindowIsDroppedIncludingHeldRecords(t *testing.T) {
	h := newHarness(t, nil)
	require.NoError(t, h.gate.consumeTraces(context.Background(), traces("window-a", spanSpec{trace: 1, start: h.t0})))
	h.gate.registry.remove("window-a", h.gate.cfg.Hold)
	h.release(t)
	require.NoError(t, h.gate.consumeTraces(context.Background(), traces("window-a", spanSpec{trace: 1, start: h.t0})))
	count, _, _ := spansOut(h.traces)
	assert.Equal(t, 0, count)
	assert.EqualValues(t, 2, h.gate.status().Gated)
	assert.EqualValues(t, 0, h.gate.status().Held)
}

func TestTheHoldBufferDropsTheOldestBeyondItsBudget(t *testing.T) {
	one := tracesSizer.TracesSize(traces("window-0", spanSpec{trace: 1, start: time.Unix(1, 0)}))
	h := newHarness(t, func(c *Config) { c.MaxHeldBytes = one*2 + one/2 })
	for i := 0; i < 5; i++ {
		require.NoError(t, h.gate.consumeTraces(context.Background(), traces("window-0", spanSpec{trace: byte(i + 1), start: h.t0})))
	}
	assert.EqualValues(t, 2, h.gate.status().Held)
	assert.EqualValues(t, 3, h.gate.status().Gated)
	h.register(t, "window-0", "contoso.alpha", h.t0)
	h.release(t)
	var traceIDs []byte
	for _, td := range h.traces.AllTraces() {
		for i := 0; i < td.ResourceSpans().Len(); i++ {
			traceIDs = append(traceIDs, td.ResourceSpans().At(i).ScopeSpans().At(0).Spans().At(0).TraceID()[0])
		}
	}
	assert.ElementsMatch(t, []byte{4, 5}, traceIDs, "the newest records are kept")
}

func TestSpansWithoutASessionIDTakeTheirWindowFromAWrapperSpanOfTheSameTrace(t *testing.T) {
	h := newHarness(t, nil)
	h.register(t, "window-a", "contoso.alpha", h.t0)
	// Runtime spans arrive first, without session.id, before the wrapper span that names the window.
	require.NoError(t, h.gate.consumeTraces(context.Background(), traces("", spanSpec{trace: 7, start: h.t0.Add(time.Second)}, spanSpec{trace: 8, start: h.t0.Add(time.Second)})))
	count, _, _ := spansOut(h.traces)
	assert.Equal(t, 0, count)
	require.NoError(t, h.gate.consumeTraces(context.Background(), traces("", spanSpec{trace: 7, start: h.t0, spanSession: "window-a"})))
	h.release(t)
	count, projects, sessions := spansOut(h.traces)
	assert.Equal(t, 2, count, "the wrapper and the earlier runtime span of trace 7 pass")
	assert.Equal(t, 2, projects["contoso.alpha"])
	assert.Equal(t, 2, sessions["window-a"], "the window is copied to the runtime span's resource")
	// Trace 8 never names a window: dropped after the hold.
	h.clock.add(h.gate.cfg.Hold)
	h.release(t)
	count, _, _ = spansOut(h.traces)
	assert.Equal(t, 2, count)
	// Within one batch, the resource that names the window resolves the others immediately.
	td := traces("window-a", spanSpec{trace: 9, start: h.t0.Add(time.Second)})
	traces("", spanSpec{trace: 9, start: h.t0.Add(2 * time.Second)}).ResourceSpans().MoveAndAppendTo(td.ResourceSpans())
	require.NoError(t, h.gate.consumeTraces(context.Background(), td))
	count, _, _ = spansOut(h.traces)
	assert.Equal(t, 4, count)
}

func TestMetricsAndLogsFollowTheSameRules(t *testing.T) {
	h := newHarness(t, nil)
	h.register(t, "window-a", "contoso.alpha", h.t0)
	md := pmetric.NewMetrics()
	for _, session := range []string{"window-a", "", "window-unknown"} {
		rm := md.ResourceMetrics().AppendEmpty()
		if session != "" {
			rm.Resource().Attributes().PutStr(sessionKey, session)
		}
		points := rm.ScopeMetrics().AppendEmpty().Metrics().AppendEmpty()
		points.SetName("copilot_chat.tool.call.count")
		sum := points.SetEmptySum()
		sum.DataPoints().AppendEmpty().SetTimestamp(pcommon.NewTimestampFromTime(h.t0.Add(time.Second)))
		sum.DataPoints().AppendEmpty().SetTimestamp(pcommon.NewTimestampFromTime(h.t0.Add(-time.Second)))
	}
	require.NoError(t, h.gate.consumeMetrics(context.Background(), md))
	require.Len(t, h.metrics.AllMetrics(), 1)
	out := h.metrics.AllMetrics()[0]
	assert.Equal(t, 1, out.DataPointCount(), "metrics without a window are dropped; early points are removed")
	project, _ := out.ResourceMetrics().At(0).Resource().Attributes().Get(projectKey)
	assert.Equal(t, "contoso.alpha", project.Str())

	h.gate.mu.Lock()
	h.gate.learn(pcommon.TraceID{3}, kindWindow, "window-a", h.t0)
	h.gate.mu.Unlock()
	ld := plog.NewLogs()
	records := ld.ResourceLogs().AppendEmpty().ScopeLogs().AppendEmpty().LogRecords()
	for _, trace := range []pcommon.TraceID{{3}, {}} {
		record := records.AppendEmpty()
		record.SetTraceID(trace)
		record.SetTimestamp(pcommon.NewTimestampFromTime(h.t0.Add(time.Second)))
	}
	require.NoError(t, h.gate.consumeLogs(context.Background(), ld))
	require.Equal(t, 1, h.logs.LogRecordCount(), "a log in a known trace passes; one with no window or trace is dropped")
	assert.Equal(t, 1, int(h.gate.status().Gated)-3)
}

func control(t *testing.T, h *harness, method, path, body string, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	request := httptest.NewRequest(method, path, bytes.NewBufferString(body))
	request.Header.Set("X-Copilot-Insights-Token", testToken)
	request.Header.Set("Content-Type", "application/json")
	for key, value := range headers {
		if value == "" {
			request.Header.Del(key)
		} else {
			request.Header.Set(key, value)
		}
	}
	recorder := httptest.NewRecorder()
	h.gate.handler().ServeHTTP(recorder, request)
	return recorder
}

func TestTheControlAPIRequiresTheTokenAndValidatesRegistrations(t *testing.T) {
	h := newHarness(t, nil)
	valid := `{"project":"contoso.alpha","startTime":1767268800000,"ttlSeconds":90}`
	assert.Equal(t, http.StatusUnauthorized, control(t, h, "PUT", "/v1/windows/window-a", valid, map[string]string{"X-Copilot-Insights-Token": "wrong"}).Code)
	assert.Equal(t, http.StatusUnauthorized, control(t, h, "PUT", "/v1/windows/window-a", valid, map[string]string{"X-Copilot-Insights-Token": ""}).Code)
	assert.Equal(t, http.StatusForbidden, control(t, h, "PUT", "/v1/windows/window-a", valid, map[string]string{"Origin": "https://example.invalid"}).Code)
	for _, body := range []string{
		`{"project":"../escape","startTime":1767268800000}`,
		`{"project":"contoso.alpha","startTime":0}`,
		`{"project":"contoso.alpha","startTime":1767268800000,"ttlSeconds":7200}`,
		`{"project":"contoso.alpha","startTime":1767268800000,"extra":"CANARY"}`,
		`{"project":"contoso.alpha","startTime":1767268800000,` + strings.Repeat(" ", 5000) + `}`,
	} {
		assert.Equal(t, http.StatusBadRequest, control(t, h, "PUT", "/v1/windows/window-a", body, nil).Code, body[:min(len(body), 60)])
	}
	assert.Equal(t, http.StatusBadRequest, control(t, h, "PUT", "/v1/windows/window-a", valid, map[string]string{"Content-Type": "text/plain"}).Code)
	assert.Equal(t, http.StatusBadRequest, control(t, h, "PUT", "/v1/windows/has%20space", valid, nil).Code)
	assert.Equal(t, http.StatusNoContent, control(t, h, "PUT", "/v1/windows/window-a", valid, nil).Code)
	w, ok := h.gate.registry.lookup("window-a")
	require.True(t, ok)
	assert.Equal(t, "contoso.alpha", w.project)
	assert.Equal(t, time.UnixMilli(1767268800000), w.start)

	var status Status
	response := control(t, h, "GET", "/v1/status", "", nil)
	require.Equal(t, http.StatusOK, response.Code)
	require.NoError(t, json.Unmarshal(response.Body.Bytes(), &status))
	assert.Equal(t, 1, status.Windows)

	assert.Equal(t, http.StatusNoContent, control(t, h, "DELETE", "/v1/windows/window-a", "", nil).Code)
	w, ok = h.gate.registry.lookup("window-a")
	assert.True(t, ok)
	assert.Empty(t, w.project)
	assert.Equal(t, 0, h.gate.status().Windows)
}

func TestTheRegistryIsBounded(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.MaxWindows = 2 })
	require.NoError(t, h.gate.registry.put("a", "p", h.t0, time.Minute))
	require.NoError(t, h.gate.registry.put("b", "p", h.t0, time.Minute))
	assert.ErrorIs(t, h.gate.registry.put("c", "p", h.t0, time.Minute), errFull)
	require.NoError(t, h.gate.registry.put("a", "q", h.t0, time.Minute), "renewing an existing window is always allowed")
	h.clock.add(time.Minute)
	require.NoError(t, h.gate.registry.put("c", "p", h.t0, time.Minute), "expired windows make room")
}

func TestShutdownDropsHeldRecordsAndStopsTheControlAPI(t *testing.T) {
	cfg := createDefaultConfig()
	cfg.Endpoint, cfg.Token = "127.0.0.1:0", testToken
	sink := new(consumertest.TracesSink)
	set := processortest.NewNopSettings(componentType)
	first, err := NewFactory().CreateTraces(context.Background(), set, cfg, sink)
	require.NoError(t, err)
	second, err := NewFactory().CreateLogs(context.Background(), set, cfg, new(consumertest.LogsSink))
	require.NoError(t, err)
	require.NoError(t, first.Start(context.Background(), componenttest.NewNopHost()))
	require.NoError(t, second.Start(context.Background(), componenttest.NewNopHost()))
	g := gates[cfg]
	require.NoError(t, first.ConsumeTraces(context.Background(), traces("window-a", spanSpec{trace: 1, start: time.Now()})))
	url := "http://" + g.listener.Addr().String() + "/v1/status"
	get := func() (*http.Response, error) {
		request, _ := http.NewRequest("GET", url, nil)
		request.Header.Set("X-Copilot-Insights-Token", testToken)
		return http.DefaultClient.Do(request)
	}
	response, err := get()
	require.NoError(t, err)
	_ = response.Body.Close()
	assert.Equal(t, http.StatusOK, response.StatusCode)
	require.NoError(t, first.Shutdown(context.Background()))
	response, err = get()
	require.NoError(t, err, "the shared control API stays up while another pipeline runs")
	_ = response.Body.Close()
	require.NoError(t, second.Shutdown(context.Background()))
	_, err = get()
	assert.Error(t, err, "the control API stops with the last pipeline")
	assert.EqualValues(t, 1, g.gated.Load(), "held records are dropped, never delivered, on shutdown")
	assert.Equal(t, 0, sink.SpanCount())
	assert.NotContains(t, gates, cfg)
}
