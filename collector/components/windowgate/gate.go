package windowgate // import "github.com/microsoft/copilot-insights/collector/components/windowgate"

import (
	"context"
	"errors"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"go.opentelemetry.io/collector/component"
	"go.opentelemetry.io/collector/consumer"
	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/pmetric"
	"go.opentelemetry.io/collector/pdata/ptrace"
	"go.opentelemetry.io/collector/processor"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
	"go.uber.org/zap"
)

const (
	sessionKey = "session.id"
	projectKey = "copilot_insights.project.id"
	// How long a trace remembers the window that one of its spans named.
	traceMemory = time.Hour
)

const (
	signalTraces  = "traces"
	signalMetrics = "metrics"
	signalLogs    = "logs"
)

// unit is the part of one resource's records that belongs to one window (or, without a session.id, one trace).
type unit struct {
	signal  string
	traces  ptrace.Traces
	metrics pmetric.Metrics
	logs    plog.Logs
	session string
	traceID pcommon.TraceID
	arrived time.Time
	size    int
	records int
}

func (u *unit) resource() pcommon.Resource {
	switch u.signal {
	case signalTraces:
		return u.traces.ResourceSpans().At(0).Resource()
	case signalMetrics:
		return u.metrics.ResourceMetrics().At(0).Resource()
	default:
		return u.logs.ResourceLogs().At(0).Resource()
	}
}

type traceEntry struct {
	session string
	expires time.Time
}

type gate struct {
	cfg      *Config
	logger   *zap.Logger
	registry *registry
	now      func() time.Time
	version  string

	mu        sync.Mutex
	held      map[string][]*unit
	heldBytes map[string]int
	heldCount int64
	sessions  map[pcommon.TraceID]traceEntry

	nextTraces  consumer.Traces
	nextMetrics consumer.Metrics
	nextLogs    consumer.Logs

	started  int
	server   *http.Server
	listener net.Listener
	stop     chan struct{}
	done     chan struct{}
	wakeCh   chan struct{}

	released     atomic.Int64
	gated        atomic.Int64
	lastRecordAt atomic.Int64
	records      metric.Int64Counter
}

var (
	gatesMu sync.Mutex
	gates   = map[*Config]*gate{}
)

// acquire returns the gate shared by the traces, metrics, and logs pipelines of one configured processor.
func acquire(set processor.Settings, cfg *Config) (*gate, error) {
	gatesMu.Lock()
	defer gatesMu.Unlock()
	if g, ok := gates[cfg]; ok {
		return g, nil
	}
	counter, err := set.MeterProvider.Meter("github.com/microsoft/copilot-insights/collector/components/windowgate").Int64Counter(
		"otelcol_windowgate_records", metric.WithUnit("{records}"),
		metric.WithDescription("Records seen by the window gate, by signal and outcome (passed, held, released, dropped)."))
	if err != nil {
		return nil, err
	}
	g := &gate{
		cfg: cfg, logger: set.Logger, now: time.Now, version: set.BuildInfo.Version,
		held: map[string][]*unit{}, heldBytes: map[string]int{}, sessions: map[pcommon.TraceID]traceEntry{},
		wakeCh: make(chan struct{}, 1), records: counter,
	}
	g.registry = newRegistry(cfg.MaxWindows, func() time.Time { return g.now() })
	gates[cfg] = g
	return g, nil
}

func (g *gate) setTraces(next consumer.Traces)   { g.nextTraces = next }
func (g *gate) setMetrics(next consumer.Metrics) { g.nextMetrics = next }
func (g *gate) setLogs(next consumer.Logs)       { g.nextLogs = next }

func (g *gate) wake() {
	select {
	case g.wakeCh <- struct{}{}:
	default:
	}
}

func (g *gate) count(signal, outcome string, n int) {
	if n > 0 {
		g.records.Add(context.Background(), int64(n), metric.WithAttributes(attribute.String("signal", signal), attribute.String("outcome", outcome)))
	}
}

func (g *gate) start() error {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.started++
	if g.started > 1 {
		return nil
	}
	listener, err := net.Listen("tcp", g.cfg.Endpoint)
	if err != nil {
		g.started--
		return err
	}
	g.listener = listener
	g.server = &http.Server{Handler: g.handler(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 10 * time.Second}
	g.stop, g.done = make(chan struct{}), make(chan struct{})
	go func() {
		if serveErr := g.server.Serve(listener); serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			g.logger.Error("window gate control API stopped", zap.Error(serveErr))
		}
	}()
	go g.loop()
	return nil
}

func (g *gate) shutdown(ctx context.Context) error {
	g.mu.Lock()
	if g.started == 0 {
		g.mu.Unlock()
		return nil
	}
	g.started--
	if g.started > 0 {
		g.mu.Unlock()
		return nil
	}
	server, stop, done := g.server, g.stop, g.done
	// Held records never leave the device on shutdown.
	for signal, units := range g.held {
		for _, u := range units {
			g.drop(u)
		}
		delete(g.held, signal)
	}
	g.heldBytes, g.heldCount = map[string]int{}, 0
	g.mu.Unlock()
	close(stop)
	<-done
	gatesMu.Lock()
	delete(gates, g.cfg)
	gatesMu.Unlock()
	return server.Shutdown(ctx)
}

func (g *gate) loop() {
	defer close(g.done)
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-g.stop:
			return
		case <-ticker.C:
		case <-g.wakeCh:
		}
		if err := g.releaseHeld(context.Background()); err != nil {
			g.logger.Warn("window gate could not deliver released records", zap.Error(err))
		}
	}
}

func (g *gate) status() Status {
	g.mu.Lock()
	held := g.heldCount
	g.mu.Unlock()
	return Status{Version: g.version, Windows: g.registry.count(), Held: held, Released: g.released.Load(), Gated: g.gated.Load(), LastRecordAt: g.lastRecordAt.Load()}
}

// learn remembers which window each trace belongs to, from resource or span session.id values.
func (g *gate) learn(traceID pcommon.TraceID, session string, now time.Time) {
	if traceID.IsEmpty() || session == "" {
		return
	}
	if _, ok := g.sessions[traceID]; !ok && len(g.sessions) >= g.cfg.MaxTraces {
		for id, entry := range g.sessions {
			if !now.Before(entry.expires) {
				delete(g.sessions, id)
			}
		}
		for id := range g.sessions {
			if len(g.sessions) < g.cfg.MaxTraces*9/10 {
				break
			}
			delete(g.sessions, id)
		}
	}
	g.sessions[traceID] = traceEntry{session: session, expires: now.Add(traceMemory)}
}

func (g *gate) traceSession(traceID pcommon.TraceID, now time.Time) string {
	entry, ok := g.sessions[traceID]
	if !ok || !now.Before(entry.expires) {
		return ""
	}
	return entry.session
}

type outcome int

const (
	pass outcome = iota
	hold
	drop
)

// decide routes one unit. The caller holds g.mu. A passing unit is filtered and stamped with its project.
func (g *gate) decide(u *unit, now time.Time) outcome {
	if u.session == "" && !u.traceID.IsEmpty() {
		if session := g.traceSession(u.traceID, now); session != "" {
			u.session = session
			u.resource().Attributes().PutStr(sessionKey, session)
		}
	}
	if u.session == "" {
		if u.signal == signalMetrics || u.traceID.IsEmpty() {
			return drop
		}
		return g.holdOrExpire(u, now)
	}
	w, ok := g.registry.lookup(u.session)
	if !ok {
		return g.holdOrExpire(u, now)
	}
	if w.project == "" {
		return drop
	}
	removed := filterBefore(u, w.start)
	g.gated.Add(int64(removed))
	g.count(u.signal, "dropped", removed)
	u.records -= removed
	if u.records <= 0 {
		return drop
	}
	if w.project == Unspecified {
		u.resource().Attributes().Remove(projectKey)
	} else {
		u.resource().Attributes().PutStr(projectKey, w.project)
	}
	return pass
}

func (g *gate) holdOrExpire(u *unit, now time.Time) outcome {
	if now.Sub(u.arrived) >= g.cfg.Hold {
		return drop
	}
	return hold
}

func (g *gate) drop(u *unit) {
	if u.records > 0 {
		g.gated.Add(int64(u.records))
		g.count(u.signal, "dropped", u.records)
	}
}

// enqueue adds a held unit, dropping the oldest of that signal beyond the byte budget. The caller holds g.mu.
func (g *gate) enqueue(u *unit, fresh bool) {
	if fresh {
		g.count(u.signal, "held", u.records)
	}
	g.held[u.signal] = append(g.held[u.signal], u)
	g.heldBytes[u.signal] += u.size
	g.heldCount += int64(u.records)
	for g.heldBytes[u.signal] > g.cfg.MaxHeldBytes && len(g.held[u.signal]) > 0 {
		oldest := g.held[u.signal][0]
		g.held[u.signal] = g.held[u.signal][1:]
		g.heldBytes[u.signal] -= oldest.size
		g.heldCount -= int64(oldest.records)
		g.drop(oldest)
	}
}

type batch struct {
	traces  ptrace.Traces
	metrics pmetric.Metrics
	logs    plog.Logs
}

func newBatch() batch { return batch{ptrace.NewTraces(), pmetric.NewMetrics(), plog.NewLogs()} }

func (b batch) add(u *unit) {
	switch u.signal {
	case signalTraces:
		u.traces.ResourceSpans().MoveAndAppendTo(b.traces.ResourceSpans())
	case signalMetrics:
		u.metrics.ResourceMetrics().MoveAndAppendTo(b.metrics.ResourceMetrics())
	default:
		u.logs.ResourceLogs().MoveAndAppendTo(b.logs.ResourceLogs())
	}
}

func (g *gate) emit(ctx context.Context, b batch) error {
	var errs []error
	if b.traces.ResourceSpans().Len() > 0 && g.nextTraces != nil {
		errs = append(errs, g.nextTraces.ConsumeTraces(ctx, b.traces))
	}
	if b.metrics.ResourceMetrics().Len() > 0 && g.nextMetrics != nil {
		errs = append(errs, g.nextMetrics.ConsumeMetrics(ctx, b.metrics))
	}
	if b.logs.ResourceLogs().Len() > 0 && g.nextLogs != nil {
		errs = append(errs, g.nextLogs.ConsumeLogs(ctx, b.logs))
	}
	return errors.Join(errs...)
}

// admit routes freshly received units and re-checks held units of the same signal, then emits what passes.
func (g *gate) admit(ctx context.Context, units []*unit) error {
	now := g.now()
	g.lastRecordAt.Store(now.UnixMilli())
	out := newBatch()
	g.mu.Lock()
	for _, u := range units {
		switch g.decide(u, now) {
		case pass:
			g.count(u.signal, "passed", u.records)
			out.add(u)
		case hold:
			g.enqueue(u, true)
		case drop:
			g.drop(u)
		}
	}
	g.mu.Unlock()
	return g.emit(ctx, out)
}

func (g *gate) releaseHeld(ctx context.Context) error {
	now := g.now()
	out := newBatch()
	g.mu.Lock()
	previous := g.held
	g.held, g.heldBytes, g.heldCount = map[string][]*unit{}, map[string]int{}, 0
	for _, units := range previous {
		for _, u := range units {
			switch g.decide(u, now) {
			case pass:
				g.released.Add(int64(u.records))
				g.count(u.signal, "released", u.records)
				out.add(u)
			case hold:
				g.enqueue(u, false)
			case drop:
				g.drop(u)
			}
		}
	}
	g.mu.Unlock()
	return g.emit(ctx, out)
}

func sessionOf(attributes pcommon.Map) string {
	if value, ok := attributes.Get(sessionKey); ok && value.Type() == pcommon.ValueTypeStr {
		return value.Str()
	}
	return ""
}

var (
	tracesSizer  = &ptrace.ProtoMarshaler{}
	metricsSizer = &pmetric.ProtoMarshaler{}
	logsSizer    = &plog.ProtoMarshaler{}
)

func (g *gate) consumeTraces(ctx context.Context, td ptrace.Traces) error {
	now := g.now()
	var units []*unit
	g.mu.Lock()
	for i := 0; i < td.ResourceSpans().Len(); i++ {
		rs := td.ResourceSpans().At(i)
		resourceSession := sessionOf(rs.Resource().Attributes())
		// Remember windows first, so spans of the same trace in this batch can use them.
		for j := 0; j < rs.ScopeSpans().Len(); j++ {
			spans := rs.ScopeSpans().At(j).Spans()
			for k := 0; k < spans.Len(); k++ {
				session := resourceSession
				if session == "" {
					session = sessionOf(spans.At(k).Attributes())
				}
				g.learn(spans.At(k).TraceID(), session, now)
			}
		}
	}
	g.mu.Unlock()
	for i := 0; i < td.ResourceSpans().Len(); i++ {
		rs := td.ResourceSpans().At(i)
		if session := sessionOf(rs.Resource().Attributes()); session != "" {
			u := &unit{signal: signalTraces, traces: ptrace.NewTraces(), session: session, arrived: now}
			rs.CopyTo(u.traces.ResourceSpans().AppendEmpty())
			u.records, u.size = u.traces.SpanCount(), tracesSizer.TracesSize(u.traces)
			units = append(units, u)
			continue
		}
		// No window on the resource: split the spans by trace and resolve each trace's window.
		byTrace := map[pcommon.TraceID]*unit{}
		for j := 0; j < rs.ScopeSpans().Len(); j++ {
			ss := rs.ScopeSpans().At(j)
			scopes := map[pcommon.TraceID]ptrace.ScopeSpans{}
			for k := 0; k < ss.Spans().Len(); k++ {
				span := ss.Spans().At(k)
				u, ok := byTrace[span.TraceID()]
				if !ok {
					u = &unit{signal: signalTraces, traces: ptrace.NewTraces(), traceID: span.TraceID(), arrived: now}
					rs.Resource().CopyTo(u.traces.ResourceSpans().AppendEmpty().Resource())
					u.traces.ResourceSpans().At(0).SetSchemaUrl(rs.SchemaUrl())
					byTrace[span.TraceID()] = u
					units = append(units, u)
				}
				scope, ok := scopes[span.TraceID()]
				if !ok {
					scope = u.traces.ResourceSpans().At(0).ScopeSpans().AppendEmpty()
					ss.Scope().CopyTo(scope.Scope())
					scope.SetSchemaUrl(ss.SchemaUrl())
					scopes[span.TraceID()] = scope
				}
				span.CopyTo(scope.Spans().AppendEmpty())
			}
		}
		for _, u := range byTrace {
			u.records, u.size = u.traces.SpanCount(), tracesSizer.TracesSize(u.traces)
		}
	}
	return g.admit(ctx, units)
}

func (g *gate) consumeMetrics(ctx context.Context, md pmetric.Metrics) error {
	now := g.now()
	units := make([]*unit, 0, md.ResourceMetrics().Len())
	for i := 0; i < md.ResourceMetrics().Len(); i++ {
		rm := md.ResourceMetrics().At(i)
		u := &unit{signal: signalMetrics, metrics: pmetric.NewMetrics(), session: sessionOf(rm.Resource().Attributes()), arrived: now}
		rm.CopyTo(u.metrics.ResourceMetrics().AppendEmpty())
		u.records, u.size = u.metrics.DataPointCount(), metricsSizer.MetricsSize(u.metrics)
		units = append(units, u)
	}
	return g.admit(ctx, units)
}

func (g *gate) consumeLogs(ctx context.Context, ld plog.Logs) error {
	now := g.now()
	var units []*unit
	for i := 0; i < ld.ResourceLogs().Len(); i++ {
		rl := ld.ResourceLogs().At(i)
		if session := sessionOf(rl.Resource().Attributes()); session != "" {
			u := &unit{signal: signalLogs, logs: plog.NewLogs(), session: session, arrived: now}
			rl.CopyTo(u.logs.ResourceLogs().AppendEmpty())
			u.records, u.size = u.logs.LogRecordCount(), logsSizer.LogsSize(u.logs)
			units = append(units, u)
			continue
		}
		byTrace := map[pcommon.TraceID]*unit{}
		for j := 0; j < rl.ScopeLogs().Len(); j++ {
			sl := rl.ScopeLogs().At(j)
			scopes := map[pcommon.TraceID]plog.ScopeLogs{}
			for k := 0; k < sl.LogRecords().Len(); k++ {
				record := sl.LogRecords().At(k)
				u, ok := byTrace[record.TraceID()]
				if !ok {
					u = &unit{signal: signalLogs, logs: plog.NewLogs(), traceID: record.TraceID(), arrived: now}
					rl.Resource().CopyTo(u.logs.ResourceLogs().AppendEmpty().Resource())
					byTrace[record.TraceID()] = u
					units = append(units, u)
				}
				scope, ok := scopes[record.TraceID()]
				if !ok {
					scope = u.logs.ResourceLogs().At(0).ScopeLogs().AppendEmpty()
					sl.Scope().CopyTo(scope.Scope())
					scopes[record.TraceID()] = scope
				}
				record.CopyTo(scope.LogRecords().AppendEmpty())
			}
		}
		for _, u := range byTrace {
			u.records, u.size = u.logs.LogRecordCount(), logsSizer.LogsSize(u.logs)
		}
	}
	return g.admit(ctx, units)
}

// filterBefore removes records that started before the window's start (or carry no timestamp) and returns how many.
func filterBefore(u *unit, start time.Time) int {
	cutoff := pcommon.NewTimestampFromTime(start)
	early := func(ts pcommon.Timestamp) bool { return ts == 0 || ts < cutoff }
	removed := 0
	switch u.signal {
	case signalTraces:
		u.traces.ResourceSpans().RemoveIf(func(rs ptrace.ResourceSpans) bool {
			rs.ScopeSpans().RemoveIf(func(ss ptrace.ScopeSpans) bool {
				ss.Spans().RemoveIf(func(span ptrace.Span) bool {
					if early(span.StartTimestamp()) {
						removed++
						return true
					}
					return false
				})
				return ss.Spans().Len() == 0
			})
			return rs.ScopeSpans().Len() == 0
		})
	case signalLogs:
		u.logs.ResourceLogs().RemoveIf(func(rl plog.ResourceLogs) bool {
			rl.ScopeLogs().RemoveIf(func(sl plog.ScopeLogs) bool {
				sl.LogRecords().RemoveIf(func(record plog.LogRecord) bool {
					ts := record.Timestamp()
					if ts == 0 {
						ts = record.ObservedTimestamp()
					}
					if early(ts) {
						removed++
						return true
					}
					return false
				})
				return sl.LogRecords().Len() == 0
			})
			return rl.ScopeLogs().Len() == 0
		})
	case signalMetrics:
		u.metrics.ResourceMetrics().RemoveIf(func(rm pmetric.ResourceMetrics) bool {
			rm.ScopeMetrics().RemoveIf(func(sm pmetric.ScopeMetrics) bool {
				sm.Metrics().RemoveIf(func(m pmetric.Metric) bool {
					removed += removeEarlyPoints(m, early)
					return dataPointCount(m) == 0
				})
				return sm.Metrics().Len() == 0
			})
			return rm.ScopeMetrics().Len() == 0
		})
	}
	return removed
}

func removeEarlyPoints(m pmetric.Metric, early func(pcommon.Timestamp) bool) int {
	removed := 0
	count := func(ts pcommon.Timestamp) bool {
		if early(ts) {
			removed++
			return true
		}
		return false
	}
	switch m.Type() {
	case pmetric.MetricTypeSum:
		m.Sum().DataPoints().RemoveIf(func(p pmetric.NumberDataPoint) bool { return count(p.Timestamp()) })
	case pmetric.MetricTypeGauge:
		m.Gauge().DataPoints().RemoveIf(func(p pmetric.NumberDataPoint) bool { return count(p.Timestamp()) })
	case pmetric.MetricTypeHistogram:
		m.Histogram().DataPoints().RemoveIf(func(p pmetric.HistogramDataPoint) bool { return count(p.Timestamp()) })
	case pmetric.MetricTypeExponentialHistogram:
		m.ExponentialHistogram().DataPoints().RemoveIf(func(p pmetric.ExponentialHistogramDataPoint) bool { return count(p.Timestamp()) })
	case pmetric.MetricTypeSummary:
		m.Summary().DataPoints().RemoveIf(func(p pmetric.SummaryDataPoint) bool { return count(p.Timestamp()) })
	}
	return removed
}

func dataPointCount(m pmetric.Metric) int {
	switch m.Type() {
	case pmetric.MetricTypeSum:
		return m.Sum().DataPoints().Len()
	case pmetric.MetricTypeGauge:
		return m.Gauge().DataPoints().Len()
	case pmetric.MetricTypeHistogram:
		return m.Histogram().DataPoints().Len()
	case pmetric.MetricTypeExponentialHistogram:
		return m.ExponentialHistogram().DataPoints().Len()
	case pmetric.MetricTypeSummary:
		return m.Summary().DataPoints().Len()
	}
	return 0
}

type signalProcessor struct {
	gate    *gate
	traces  func(context.Context, ptrace.Traces) error
	metrics func(context.Context, pmetric.Metrics) error
	logs    func(context.Context, plog.Logs) error
}

func (p *signalProcessor) Start(context.Context, component.Host) error { return p.gate.start() }
func (p *signalProcessor) Shutdown(ctx context.Context) error          { return p.gate.shutdown(ctx) }
func (p *signalProcessor) Capabilities() consumer.Capabilities {
	return consumer.Capabilities{MutatesData: true}
}
func (p *signalProcessor) ConsumeTraces(ctx context.Context, td ptrace.Traces) error {
	return p.traces(ctx, td)
}
func (p *signalProcessor) ConsumeMetrics(ctx context.Context, md pmetric.Metrics) error {
	return p.metrics(ctx, md)
}
func (p *signalProcessor) ConsumeLogs(ctx context.Context, ld plog.Logs) error {
	return p.logs(ctx, ld)
}
