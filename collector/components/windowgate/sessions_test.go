package windowgate

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/ptrace"
)

const conversation = "0f3a6c1e-2b4d-4e8f-9a10-1c2d3e4f5a6b"

// agentHost builds spans as the Agent Host exports them: no session.id on the resource; the Copilot session id on
// some spans as gen_ai.conversation.id.
func agentHost(specs ...spanSpec) ptrace.Traces {
	td := traces("", specs...)
	rs := td.ResourceSpans().At(0)
	rs.Resource().Attributes().PutStr("service.name", "github-copilot")
	return td
}

type resourceOut struct {
	project, session string
	spans            []string
}

func resourcesOut(sink interface{ AllTraces() []ptrace.Traces }) []resourceOut {
	var out []resourceOut
	for _, td := range sink.AllTraces() {
		for i := 0; i < td.ResourceSpans().Len(); i++ {
			rs := td.ResourceSpans().At(i)
			r := resourceOut{project: stringOf(rs.Resource().Attributes(), projectKey), session: stringOf(rs.Resource().Attributes(), sessionKey)}
			for j := 0; j < rs.ScopeSpans().Len(); j++ {
				for k := 0; k < rs.ScopeSpans().At(j).Spans().Len(); k++ {
					r.spans = append(r.spans, rs.ScopeSpans().At(j).Spans().At(k).Name())
				}
			}
			out = append(out, r)
		}
	}
	return out
}

func (h *harness) registerSession(t *testing.T, id, project, windowID string, start time.Time) {
	t.Helper()
	require.NoError(t, h.gate.registry.putSession(id, project, windowID, start, 24*time.Hour))
}

func TestARegisteredSessionPassesWithItsProjectAndWithoutAWindowUntilClaimed(t *testing.T) {
	h := newHarness(t, nil)
	h.registerSession(t, conversation, "contoso.alpha", "", h.t0)
	require.NoError(t, h.gate.consumeTraces(context.Background(), agentHost(spanSpec{trace: 1, start: h.t0.Add(time.Second), conversation: conversation, name: "invoke_agent"})))
	out := resourcesOut(h.traces)
	require.Len(t, out, 1)
	assert.Equal(t, resourceOut{project: "contoso.alpha", spans: []string{"invoke_agent"}}, out[0], "an unclaimed session has no window id, and its conversation id is never written into session.id")

	h.registerSession(t, "session-claimed", "contoso.alpha", "window-a", h.t0)
	require.NoError(t, h.gate.consumeTraces(context.Background(), agentHost(spanSpec{trace: 2, start: h.t0.Add(time.Second), conversation: "session-claimed", name: "chat"})))
	out = resourcesOut(h.traces)
	assert.Equal(t, resourceOut{project: "contoso.alpha", session: "window-a", spans: []string{"chat"}}, out[1], "a claimed session carries its window id, so joins work as on the window path")
	assert.Positive(t, h.gate.status().LastSessionRecordAt)
}

func TestSpansWithoutAnIDTakeTheirSessionFromTheirTraceAndOthersAreDropped(t *testing.T) {
	h := newHarness(t, nil)
	h.registerSession(t, conversation, "contoso.alpha", "window-a", h.t0)
	// The tool span arrives before the agent span that names the session.
	require.NoError(t, h.gate.consumeTraces(context.Background(), agentHost(spanSpec{trace: 1, start: h.t0.Add(2 * time.Second), name: "execute_tool"})))
	require.NoError(t, h.gate.consumeTraces(context.Background(), agentHost(
		spanSpec{trace: 1, start: h.t0.Add(time.Second), conversation: conversation, name: "invoke_agent"},
		spanSpec{trace: 1, start: h.t0.Add(3 * time.Second), name: "session.timing.construction_input"},
		spanSpec{trace: 2, start: h.t0.Add(time.Second), name: "vscode.agent_host.provider_timing"},
	)))
	h.release(t)
	var names []string
	for _, r := range resourcesOut(h.traces) {
		assert.Equal(t, "contoso.alpha", r.project)
		assert.Equal(t, "window-a", r.session)
		names = append(names, r.spans...)
	}
	assert.ElementsMatch(t, []string{"execute_tool", "invoke_agent", "session.timing.construction_input"}, names)
	h.clock.add(h.gate.cfg.Hold)
	h.release(t)
	assert.Equal(t, 3, h.traces.SpanCount(), "a trace that never names a window or session is dropped after the hold")
}

func TestUnknownSessionsAreHeldThenReleasedOrDropped(t *testing.T) {
	h := newHarness(t, nil)
	require.NoError(t, h.gate.consumeTraces(context.Background(), agentHost(spanSpec{trace: 1, start: h.t0, conversation: "session-late", name: "invoke_agent"})))
	require.NoError(t, h.gate.consumeTraces(context.Background(), agentHost(spanSpec{trace: 2, start: h.t0, conversation: "session-never", name: "invoke_agent"})))
	assert.EqualValues(t, 2, h.gate.status().Held)
	h.clock.add(5 * time.Second)
	h.registerSession(t, "session-late", "contoso.alpha", "", h.t0.Add(-time.Minute))
	h.release(t)
	assert.Equal(t, 1, h.traces.SpanCount())
	h.clock.add(h.gate.cfg.Hold)
	h.release(t)
	assert.Equal(t, 1, h.traces.SpanCount())
	assert.EqualValues(t, 1, h.gate.status().Gated)
}

func TestSessionsWithoutAProjectOrBeforeTheirStartAreDropped(t *testing.T) {
	h := newHarness(t, nil)
	h.registerSession(t, "session-a", "contoso.alpha", "", h.t0)
	h.gate.registry.removeSession("session-b", h.gate.cfg.Hold)
	require.NoError(t, h.gate.consumeTraces(context.Background(), agentHost(
		spanSpec{trace: 1, start: h.t0.Add(-time.Millisecond), conversation: "session-a", name: "before"},
		spanSpec{trace: 1, start: h.t0, conversation: "session-a", name: "at"},
		spanSpec{trace: 2, start: h.t0.Add(time.Second), conversation: "session-b", name: "unregistered"},
	)))
	var names []string
	for _, r := range resourcesOut(h.traces) {
		names = append(names, r.spans...)
	}
	assert.Equal(t, []string{"at"}, names)
	assert.NoError(t, h.gate.registry.putSession("session-b", "contoso.alpha", "", h.t0, time.Hour), "re-registering an unregistered session is ignored until it expires")
	s, _ := h.gate.registry.lookupSession("session-b")
	assert.Empty(t, s.project)
}

func TestATraceThatNamesTwoSessionsDropsTheRecordsThatBorrowAnID(t *testing.T) {
	h := newHarness(t, nil)
	h.registerSession(t, "session-a", "contoso.alpha", "", h.t0)
	h.registerSession(t, "session-b", "contoso.beta", "", h.t0)
	require.NoError(t, h.gate.consumeTraces(context.Background(), agentHost(
		spanSpec{trace: 1, start: h.t0.Add(time.Second), conversation: "session-a", name: "a"},
		spanSpec{trace: 1, start: h.t0.Add(time.Second), conversation: "session-b", name: "b"},
		spanSpec{trace: 1, start: h.t0.Add(time.Second), name: "borrower"},
	)))
	projects := map[string]string{}
	for _, r := range resourcesOut(h.traces) {
		for _, name := range r.spans {
			projects[name] = r.project
		}
	}
	assert.Equal(t, map[string]string{"a": "contoso.alpha", "b": "contoso.beta"}, projects, "records of one resource are split by session; a borrower in an ambiguous trace is dropped")
}

func TestLogsOfASessionPassAndAWindowIDOnASpanWinsOverAConversationID(t *testing.T) {
	h := newHarness(t, nil)
	h.registerSession(t, conversation, "contoso.alpha", "", h.t0)
	h.register(t, "window-a", "contoso.window", h.t0)
	ld := plog.NewLogs()
	records := ld.ResourceLogs().AppendEmpty().ScopeLogs().AppendEmpty().LogRecords()
	for _, id := range []string{conversation, ""} {
		record := records.AppendEmpty()
		record.SetTimestamp(pcommon.NewTimestampFromTime(h.t0.Add(time.Second)))
		if id != "" {
			record.Attributes().PutStr(conversationKey, id)
		}
	}
	require.NoError(t, h.gate.consumeLogs(context.Background(), ld))
	require.Equal(t, 1, h.logs.LogRecordCount(), "a log without any id or trace is dropped")
	assert.Equal(t, "contoso.alpha", stringOf(h.logs.AllLogs()[0].ResourceLogs().At(0).Resource().Attributes(), projectKey))

	h.gate.mu.Lock()
	h.gate.learn(pcommon.TraceID{9}, kindSession, conversation, h.t0)
	h.gate.learn(pcommon.TraceID{9}, kindWindow, "window-a", h.t0)
	entry := h.gate.traces[pcommon.TraceID{9}]
	h.gate.mu.Unlock()
	assert.Equal(t, traceEntry{kind: kindWindow, id: "window-a", expires: entry.expires}, entry)
}

func TestTheSessionControlAPIClaimsOnceAndValidates(t *testing.T) {
	h := newHarness(t, nil)
	body := func(windowID string) string {
		value, _ := json.Marshal(map[string]any{"project": "contoso.alpha", "windowId": windowID, "startTime": 1767268800000, "ttlSeconds": 86400})
		return string(value)
	}
	path := "/v1/sessions/" + conversation
	assert.Equal(t, http.StatusNoContent, control(t, h, "PUT", path, `{"project":"contoso.alpha","startTime":1767268800000,"ttlSeconds":86400}`, nil).Code)
	assert.Equal(t, http.StatusNoContent, control(t, h, "PUT", path, body("window-a"), nil).Code, "a window may claim an unclaimed session")
	assert.Equal(t, http.StatusConflict, control(t, h, "PUT", path, body("window-b"), nil).Code)
	s, _ := h.gate.registry.lookupSession(conversation)
	assert.Equal(t, "window-a", s.windowID)
	assert.Equal(t, http.StatusNoContent, control(t, h, "PUT", path, `{"project":"contoso.beta","startTime":1767268800001,"ttlSeconds":86400}`, nil).Code)
	s, _ = h.gate.registry.lookupSession(conversation)
	assert.Equal(t, []any{"contoso.alpha", "window-a", time.UnixMilli(1767268800000)}, []any{s.project, s.windowID, s.start}, "the first registration fixes the project and start")
	for _, invalid := range []string{
		`{"project":"contoso.alpha","windowId":"../escape","startTime":1767268800000}`,
		`{"project":"contoso.alpha","startTime":1767268800000,"ttlSeconds":90000}`,
	} {
		assert.Equal(t, http.StatusBadRequest, control(t, h, "PUT", path, invalid, nil).Code, invalid)
	}
	assert.Equal(t, http.StatusBadRequest, control(t, h, "PUT", "/v1/windows/window-a", body("window-b"), nil).Code, "windows take no window id")
	assert.Equal(t, http.StatusUnauthorized, control(t, h, "PUT", path, body(""), map[string]string{"X-Copilot-Insights-Token": "wrong"}).Code)

	var status Status
	response := control(t, h, "GET", "/v1/status", "", nil)
	require.NoError(t, json.Unmarshal(response.Body.Bytes(), &status))
	assert.Equal(t, 1, status.Sessions)
	assert.Equal(t, http.StatusNoContent, control(t, h, "DELETE", path, "", nil).Code)
	s, ok := h.gate.registry.lookupSession(conversation)
	assert.True(t, ok)
	assert.Empty(t, s.project)
}
