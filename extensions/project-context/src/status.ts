// Collection status: one state per window, computed from the lifecycle, the forwarder, and its own metrics.
import type { CollectionSnapshot } from './collection.ts';
import type { Fetcher } from './context.ts';
import { CONTROL_PORT, METRICS_PORT } from './forwarder.ts';

export type State = 'active' | 'disabled' | 'opted-out' | 'conflict' | 'forwarder-down' | 'export-failing' | 'unsupported-harness' | 'restart-required' | 'policy-off';

export interface Status {
  state: State;
  /** A fixed code, never free text from settings. */
  reason?: string;
  /** This window has a project marker. */
  projectWindow: boolean;
  companionVersion: string;
  /** Host the forwarder exports to; never a credential. */
  destination?: string;
  lastExportAt?: number;
  dropped?: { held: number; gated: number; exportFailed: number };
  /** Agent Host settings VS Code does not let users write (for example policy-only ones), skipped; names only. */
  skippedSettings?: string[];
  /** The last API request that was not understood; field names only, never values. Cleared by the writer's next good request. */
  lastRequestIssue?: RequestIssue;
}

export interface RequestIssue { writer?: string; result: 'unsupported' | 'invalid'; fields: string[]; at: number }

export interface ExporterCounts { sent: number; failed: number }

/** Sums the Collector's exporter counters from its Prometheus text metrics. */
export function exporterCounts(text: string): ExporterCounts {
  const counts = { sent: 0, failed: 0 };
  for (const line of text.split('\n')) {
    const match = /^otelcol_exporter_(sent|send_failed)_(spans|metric_points|log_records)(?:_total)?(?:\{[^}]*\})?\s+([0-9.eE+-]+)/.exec(line);
    if (match) counts[match[1] === 'sent' ? 'sent' : 'failed'] += Number(match[3]) || 0;
  }
  return counts;
}

export interface Probes {
  /** Exporter counters, or undefined when the metrics endpoint is unreachable. */
  exporter?: ExporterCounts;
  /** Window gate counters from GET /v1/status. */
  gate?: { held: number; gated: number; lastSessionRecordAt?: number };
  /** The Copilot build exports in a way the companion does not manage. */
  unsupportedHarness?: boolean;
  /** Project-scoped collection is on (the gate is in place). */
  gated?: boolean;
  /** Whether Copilot's session state directory could be listed (session path). */
  sessionState?: 'ok' | 'unavailable';
  /** When this extension host started. */
  hostStartedAt?: number;
}

/**
 * Whether Agent Host settings the companion wrote may not be in effect yet. With the gate, an Agent Host record
 * arriving after the write proves it; without it, an extension host started after the write is the best evidence
 * available (a window reload also restarts the extension host, so this can clear early).
 */
export function restartPending(snapshot: CollectionSnapshot | undefined, probes: Probes): boolean {
  const writtenAt = snapshot?.agentHostWrittenAt;
  if (!writtenAt) return false;
  if (probes.gated) return !(probes.gate?.lastSessionRecordAt && probes.gate.lastSessionRecordAt > writtenAt);
  return !(probes.hostStartedAt && probes.hostStartedAt > writtenAt);
}

const FORWARDER_GRACE_MS = 60_000;
const EXPORT_WINDOW_MS = 5 * 60_000;

/** Keeps the history the status needs: when the forwarder went down and recent exporter samples. */
export class StatusTracker {
  private downSince: number | undefined;
  private samples: { at: number; counts: ExporterCounts }[] = [];
  private lastExportAt: number | undefined;
  private readonly version: string;

  constructor(version: string) { this.version = version; }

  compute(snapshot: CollectionSnapshot | undefined, probes: Probes, projectWindow: boolean, now = Date.now()): Status {
    const base: Pick<Status, 'projectWindow' | 'companionVersion' | 'skippedSettings'> = { projectWindow, companionVersion: this.version };
    const lifecycle = snapshot?.lifecycle;
    if (!snapshot || !lifecycle) return { ...base, state: 'disabled', reason: 'starting' };
    if (lifecycle.state === 'policy-off') return { ...base, state: 'policy-off' };
    if (lifecycle.state === 'opted-out') return { ...base, state: 'opted-out' };
    if (lifecycle.state === 'disabled') return { ...base, state: 'disabled', reason: lifecycle.reason ?? 'setting' };
    if (lifecycle.state === 'conflict') return { ...base, state: 'conflict', reason: lifecycle.reason };
    const skipped = snapshot.agentHost?.state === 'applied' ? snapshot.agentHost.skipped : undefined;
    if (skipped?.length) base.skippedSettings = [...skipped];
    if (probes.unsupportedHarness) return { ...base, state: 'unsupported-harness' };
    // The Agent Host's records can be tied to projects only through Copilot's session state.
    if (probes.gated && snapshot.agentHost?.state === 'applied' && probes.sessionState === 'unavailable') {
      return { ...base, state: 'unsupported-harness', reason: 'session-state' };
    }
    if (restartPending(snapshot, probes)) return { ...base, state: 'restart-required' };

    const role = snapshot.forwarder;
    if (!role || role.role === 'down') this.downSince ??= now;
    else this.downSince = undefined;
    if (probes.exporter) {
      const previous = this.samples.at(-1)?.counts;
      if (previous && probes.exporter.sent > previous.sent) this.lastExportAt = now;
      this.samples.push({ at: now, counts: probes.exporter });
    }
    this.samples = this.samples.filter((sample) => now - sample.at <= EXPORT_WINDOW_MS);
    const dropped = { held: probes.gate?.held ?? 0, gated: probes.gate?.gated ?? 0, exportFailed: probes.exporter?.failed ?? 0 };
    const extra = { ...(snapshot.destinationHost ? { destination: snapshot.destinationHost } : {}), ...(this.lastExportAt ? { lastExportAt: this.lastExportAt } : {}), dropped };
    if (this.downSince !== undefined && now - this.downSince > FORWARDER_GRACE_MS) {
      return { ...base, ...extra, state: 'forwarder-down', reason: role?.role === 'down' ? role.reason : 'unreachable' };
    }
    const first = this.samples[0]?.counts;
    const last = this.samples.at(-1)?.counts;
    if (first && last && last.failed > first.failed && last.sent <= first.sent) return { ...base, ...extra, state: 'export-failing' };
    const reason = lifecycle.state === 'applied' && lifecycle.captureOn ? 'capture-on' : skipped?.length ? 'setting-skipped' : undefined;
    return { ...base, ...extra, state: 'active', ...(reason ? { reason } : {}) };
  }
}

/** Reads the forwarder's exporter metrics and, when gated, the window gate counters. Unreachable probes are undefined. */
export async function probe(fetcher: Fetcher, controlToken: string | undefined): Promise<Probes> {
  const probes: Probes = {};
  try {
    const response = await fetcher(`http://127.0.0.1:${METRICS_PORT}/metrics`, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(2000) });
    if (response.ok) probes.exporter = exporterCounts(await response.text());
  } catch {}
  if (controlToken) {
    try {
      const response = await fetcher(`http://127.0.0.1:${CONTROL_PORT}/v1/status`, {
        method: 'GET', redirect: 'error', signal: AbortSignal.timeout(2000), headers: { 'X-Copilot-Insights-Token': controlToken } });
      if (response.ok) {
        const body = await response.json() as { held?: unknown; gated?: unknown; lastSessionRecordAt?: unknown };
        probes.gate = { held: Number(body.held) || 0, gated: Number(body.gated) || 0, ...(Number(body.lastSessionRecordAt) > 0 ? { lastSessionRecordAt: Number(body.lastSessionRecordAt) } : {}) };
      }
    } catch {}
  }
  return probes;
}

/** One OTLP/JSON log record describing this window's collection status, built by hand (no SDK dependency). */
export function heartbeat(status: Status, sessionId: string, now = Date.now()) {
  const text = (key: string, value: string) => ({ key, value: { stringValue: value } });
  return {
    resourceLogs: [{
      resource: { attributes: [text('service.name', 'copilot-insights-companion'), text('service.version', status.companionVersion), text('session.id', sessionId)] },
      scopeLogs: [{
        scope: { name: 'copilot-insights-companion' },
        logRecords: [{
          timeUnixNano: `${BigInt(now) * 1_000_000n}`, observedTimeUnixNano: `${BigInt(now) * 1_000_000n}`, severityNumber: 9, severityText: 'INFO',
          attributes: [text('event.name', 'copilot_insights.heartbeat'), text('state', status.state), ...(status.reason ? [text('reason', status.reason)] : []),
            text('companion.version', status.companionVersion)],
        }],
      }],
    }],
  };
}

export async function sendHeartbeat(fetcher: Fetcher, port: number, status: Status, sessionId: string): Promise<boolean> {
  try {
    const response = await fetcher(`http://127.0.0.1:${port}/v1/logs`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000), headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(heartbeat(status, sessionId)) });
    return response.ok;
  } catch { return false; }
}
