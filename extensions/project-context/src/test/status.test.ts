import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { StatusTracker, exporterCounts, heartbeat } from '../status.ts';
import { WRITERS_KEY, setCollection } from '../api.ts';
import type { CollectionSnapshot } from '../collection.ts';
import type { CollectionSettings, CollectionState } from '../lifecycle.ts';
import type { ForwarderRole } from '../forwarder.ts';
import { activateWithApi } from '../extension.ts';

const extensionRoot = join(__dirname, '..', '..');
const settings: CollectionSettings = { enabled: true, optOut: false, policyOff: false, policyPresent: false, port: 4319 };
const snapshot = (lifecycle: CollectionState, forwarder?: ForwarderRole): CollectionSnapshot => ({ settings, lifecycle, forwarder, checkedAt: 0 });
const applied: CollectionState = { state: 'applied', wrote: [], captureOn: false };
const leader: ForwarderRole = { role: 'leader', pid: 1 };

test('each collection state is reported in order, with fixed reason codes only', () => {
  const tracker = () => new StatusTracker('1.2.3');
  const state = (s: CollectionSnapshot | undefined, probes = {}) => { const { state, reason } = tracker().compute(s, probes, true, 0); return reason ? `${state}:${reason}` : state; };
  assert.equal(state(undefined), 'disabled:starting');
  assert.equal(state(snapshot({ state: 'policy-off' })), 'policy-off');
  assert.equal(state(snapshot({ state: 'opted-out' })), 'opted-out');
  assert.equal(state(snapshot({ state: 'disabled', reason: 'no-destination' })), 'disabled:no-destination');
  assert.equal(state(snapshot({ state: 'disabled', reason: 'telemetry-off' })), 'disabled:telemetry-off');
  assert.equal(state(snapshot({ state: 'conflict', reason: 'environment' })), 'conflict:environment');
  assert.equal(state(snapshot(applied, leader), { unsupportedHarness: true }), 'unsupported-harness');
  assert.equal(state(snapshot(applied, leader)), 'active');
  assert.equal(state(snapshot({ state: 'applied', wrote: [], captureOn: true }, leader)), 'active:capture-on');
  const skipped = new StatusTracker('1.2.3').compute({ ...snapshot(applied, leader), agentHost: { ...applied, skipped: ['captureIdentity'] } }, {}, true, 0);
  assert.deepEqual([skipped.state, skipped.reason, skipped.skippedSettings], ['active', 'setting-skipped', ['captureIdentity']]);
  const status = new StatusTracker('1.2.3').compute(snapshot(applied, leader), {}, false, 0);
  assert.deepEqual([status.companionVersion, status.projectWindow], ['1.2.3', false]);
});

test('Agent Host settings need a restart until an Agent Host record proves it, and an unreadable session state is reported', () => {
  const written = { ...snapshot(applied, leader), agentHost: applied, agentHostWrittenAt: 10_000 };
  const state = (probes: object) => { const { state, reason } = new StatusTracker('1.0.0').compute(written, probes, true, 20_000); return reason ? `${state}:${reason}` : state; };
  assert.equal(state({ gated: true, gate: { held: 0, gated: 0 } }), 'restart-required');
  assert.equal(state({ gated: true, gate: { held: 0, gated: 0, lastSessionRecordAt: 9_000 } }), 'restart-required', 'A record from before the write proves nothing.');
  assert.equal(state({ gated: true, gate: { held: 0, gated: 0, lastSessionRecordAt: 11_000 } }), 'active');
  assert.equal(state({ gated: false, hostStartedAt: 5_000 }), 'restart-required');
  assert.equal(state({ gated: false, hostStartedAt: 15_000 }), 'active', 'Without the gate, an extension host started after the write is the evidence.');
  assert.equal(state({ gated: true, sessionState: 'unavailable', gate: { held: 0, gated: 0 } }), 'unsupported-harness:session-state', 'Agent Host records cannot be tied to projects.');
  assert.equal(state({ gated: false, sessionState: 'unavailable', hostStartedAt: 15_000 }), 'active', 'The session state matters only for project-scoped collection.');
  const conflict = new StatusTracker('1.0.0').compute({ ...written, lifecycle: { state: 'conflict', reason: 'endpoint' } }, { gated: true }, true, 20_000);
  assert.equal(conflict.state, 'conflict', 'Conflicts come first.');
});

test('the forwarder is reported down only after 60 seconds, then recovers', () => {
  const tracker = new StatusTracker('1.0.0');
  const down = snapshot(applied, { role: 'down', reason: 'no-build' });
  assert.equal(tracker.compute(down, {}, true, 0).state, 'active');
  assert.equal(tracker.compute(down, {}, true, 60_000).state, 'active');
  assert.deepEqual([tracker.compute(down, {}, true, 60_001).state, tracker.compute(down, {}, true, 60_002).reason], ['forwarder-down', 'no-build']);
  assert.equal(tracker.compute(snapshot(applied, { role: 'follower' }), {}, true, 70_000).state, 'active');
});

test('exports are failing when failures grow over five minutes while nothing is sent', () => {
  const tracker = new StatusTracker('1.0.0');
  const at = (minute: number, sent: number, failed: number) => tracker.compute(snapshot(applied, leader), { exporter: { sent, failed }, gate: { held: 2, gated: 5 } }, true, minute * 60_000);
  assert.equal(at(0, 10, 0).state, 'active');
  const growing = at(1, 20, 0);
  assert.deepEqual([growing.state, growing.lastExportAt, growing.dropped], ['active', 60_000, { held: 2, gated: 5, exportFailed: 0 }]);
  assert.equal(at(2, 20, 3).state, 'active', 'a successful send within the last five minutes is not failing');
  assert.equal(at(7, 20, 6).state, 'export-failing', 'failures grew over the last five minutes while nothing was sent');
  assert.equal(at(8, 21, 9).state, 'active');
  assert.equal(at(14, 21, 9).state, 'active', 'no new failures in the last five minutes');
});

test('exporter counters are read from the Collector\'s Prometheus text', () => {
  assert.deepEqual(exporterCounts([
    '# TYPE otelcol_exporter_sent_spans counter',
    'otelcol_exporter_sent_spans_total{exporter="otlp_http/upstream"} 12',
    'otelcol_exporter_sent_log_records{exporter="otlp_http/upstream"} 3',
    'otelcol_exporter_send_failed_metric_points_total{exporter="otlp_http/upstream"} 4',
    'otelcol_exporter_queue_size{exporter="otlp_http/upstream"} 99',
    'otelcol_windowgate_records{outcome="dropped",signal="logs"} 7',
  ].join('\n')), { sent: 15, failed: 4 });
});

test('the heartbeat carries status codes and the window only', () => {
  const record = heartbeat({ state: 'conflict', reason: 'endpoint', projectWindow: true, companionVersion: '1.0.0', dropped: { held: 1, gated: 2, exportFailed: 3 } }, 'window-1', 1_000);
  const resource = record.resourceLogs[0].resource.attributes.map(({ key, value }) => `${key}=${value.stringValue}`);
  assert.deepEqual(resource, ['service.name=copilot-insights-companion', 'service.version=1.0.0', 'session.id=window-1']);
  const log = record.resourceLogs[0].scopeLogs[0].logRecords[0];
  assert.deepEqual(log.attributes.map(({ key }) => key), ['event.name', 'state', 'reason', 'companion.version']);
  assert.equal(log.timeUnixNano, '1000000000');
});

function configuration(initial: Record<string, unknown> = {}, policy: Record<string, unknown> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    get: () => ({
      inspect: (key: string) => ({ defaultValue: false, globalValue: values.get(key) }),
      get: (key: string) => key in policy ? policy[key] : values.get(key) ?? false,
      update: async (key: string, value: unknown) => { if (value === undefined) values.delete(key); else values.set(key, value); },
    }) as any,
  };
}
const memento = () => { const data = new Map<string, unknown>(); return { data, get: (key: string) => data.get(key) as any, update: async (key: string, value: unknown) => { if (value === undefined) data.delete(key); else data.set(key, value); } }; };

test('another extension changes collection only for values it set, never the user\'s or a policy\'s', async () => {
  const store = configuration();
  const state = memento();
  assert.equal(await setCollection(store.get, state, 1 as any, { enabled: true }, 'example.host-extension'), 'applied');
  assert.equal(store.values.get('collection.enabled'), true);
  assert.deepEqual(state.data.get(WRITERS_KEY), { 'collection.enabled': { writer: 'example.host-extension', value: true } });
  assert.equal(await setCollection(store.get, state, 1 as any, { enabled: null }, 'example.other-extension'), 'user-set', 'Only the writer clears its value.');
  assert.equal(store.values.get('collection.enabled'), true);
  assert.equal(await setCollection(store.get, state, 1 as any, { enabled: null }, 'example.host-extension'), 'applied');
  assert.equal(store.values.has('collection.enabled'), false);

  store.values.set('collection.optOut', false);
  assert.equal(await setCollection(store.get, state, 1 as any, { optOut: true }, 'example.host-extension'), 'user-set', 'A value the user set is left alone.');
  assert.equal(store.values.get('collection.optOut'), false);

  assert.equal(await setCollection(store.get, state, 1 as any, { optOut: true }, 'example.host-extension'), 'user-set');
  store.values.delete('collection.optOut');
  assert.equal(await setCollection(store.get, state, 1 as any, { optOut: true }, 'example.host-extension'), 'applied');
  store.values.set('collection.optOut', false);
  assert.equal(await setCollection(store.get, state, 1 as any, { optOut: null }, 'example.host-extension'), 'user-set', 'A user change after the write makes the value the user\'s.');
  assert.equal(store.values.get('collection.optOut'), false);

  const managed = configuration({}, { 'collection.optOut': true });
  assert.equal(await setCollection(managed.get, memento(), 1 as any, { optOut: false, enabled: true }, 'example.host-extension'), 'policy');
  assert.equal(managed.values.has('collection.optOut'), false);
  assert.equal(await setCollection(store.get, state, 1 as any, { enabled: true }, 'not an id'), 'invalid', 'A writer that is not an identifier is refused, not thrown.');

  assert.equal(await setCollection(store.get, state, 1 as any, { scope: 'projectWindows' }, 'example.host-extension'), 'applied');
  assert.equal(store.values.get('collection.scope'), 'projectWindows');
  assert.equal(await setCollection(store.get, state, 1 as any, { scope: null }, 'example.host-extension'), 'applied');
  assert.equal(store.values.has('collection.scope'), false, 'The writer clears the scope it set.');
  store.values.set('collection.scope', 'allWindows');
  assert.equal(await setCollection(store.get, state, 1 as any, { scope: 'projectWindows' }, 'example.host-extension'), 'user-set', 'A user\'s allWindows stays.');
  assert.equal(store.values.get('collection.scope'), 'allWindows');
  store.values.delete('collection.scope');
  assert.equal(await setCollection(store.get, state, 1 as any, { scope: 'someWindows' as any, enabled: true }, 'example.host-extension'), 'unsupported');
  assert.deepEqual([store.values.has('collection.scope'), store.values.has('collection.enabled')], [false, false], 'An unknown value writes nothing at all.');
});

test('with collection enabled the companion reports its status, sends a heartbeat, and exposes only the versioned API', async (t) => {
  const storage = await mkdtemp(join(tmpdir(), 'copilot-insights-status-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const subscriptions: { dispose(): void }[] = [];
  t.after(() => subscriptions.forEach((entry) => entry.dispose()));
  const user: Record<string, unknown> = {
    'collection.enabled': true, 'forwarder.upstreamEndpoint': 'https://collector.example.invalid', 'forwarder.upstreamScope': 'api://00000000-0000-0000-0000-000000000001/Telemetry.Write',
    'forwarder.executablePath': '/opt/forwarder/otelcol-ci',
  };
  const defaults: Record<string, unknown> = { endpoint: 'http://127.0.0.1:3000', authentication: 'local', 'collection.optOut': false, 'forwarder.port': 4319, 'collection.scope': 'allWindows' };
  const otel = new Map<string, unknown>();
  const data = new Map<string, unknown>();
  const disposable = () => ({ dispose() {} });
  const commands = new Map<string, (...args: any[]) => unknown>();
  const messages: string[] = [];
  const logged: string[] = [];
  const api: any = {
    env: { sessionId: 'native-window', isTelemetryEnabled: true, onDidChangeTelemetryEnabled: disposable },
    ConfigurationTarget: { Global: 1 }, StatusBarAlignment: { Left: 1 },
    Uri: { joinPath: (base: string, ...parts: string[]) => [base, ...parts].join('/') },
    window: { createStatusBarItem: () => ({ show() {}, dispose() {} }), showInformationMessage: async (message: string) => { messages.push(message); return undefined; }, showWarningMessage: async () => undefined,
      createOutputChannel: () => ({ appendLine: (line: string) => { logged.push(line); }, dispose() {} }) },
    commands: { registerCommand: (name: string, callback: (...args: any[]) => unknown) => { commands.set(name, callback); return disposable(); }, executeCommand: async () => {} },
    workspace: {
      workspaceFolders: undefined, onDidChangeConfiguration: disposable, onDidChangeWorkspaceFolders: disposable,
      getConfiguration: (section: string) => section === 'copilotInsights'
        ? { inspect: (key: string) => ({ defaultValue: defaults[key] ?? '', globalValue: user[key] }), get: (key: string) => user[key] ?? defaults[key] ?? '', update: async (key: string, value: unknown) => { user[key] = value; } }
        : { inspect: (key: string) => ({ globalValue: otel.get(key) }), get: (key: string) => otel.get(key), update: async (key: string, value: unknown) => { if (value === undefined) otel.delete(key); else otel.set(key, value); } },
      fs: { stat: async () => { throw new Error('Missing'); }, readFile: async () => { throw new Error('Missing'); } },
    },
  };
  const posted: { url: string; body: any }[] = [];
  const spawned: string[][] = [];
  const extension = await activateWithApi(api, {
    subscriptions, globalState: { get: (key: string) => data.get(key) as any, update: async (key: string, value: unknown) => { data.set(key, value); } } as any,
    globalStorageUri: { fsPath: storage } as any, extensionPath: extensionRoot, extension: { packageJSON: { version: '9.9.9' } } as any,
  }, async (url, init) => {
    if (url.endsWith(':13134/')) throw new Error('no forwarder yet');
    if (url.endsWith('/metrics')) return new Response('otelcol_exporter_sent_spans_total 1\n');
    if (url.includes('/api/context/windows')) return Response.json({ sessionId: 'native-window', status: 'unattributed' });
    posted.push({ url, body: init.body ? JSON.parse(init.body as string) : undefined });
    return new Response(null, { status: 200 });
  }, { spawn: (_command, args) => { spawned.push(args); return { pid: 7, kill: () => true, once: () => undefined }; }, platform: 'linux', arch: 'x64' });

  assert.equal(otel.get('otlpEndpoint'), 'http://127.0.0.1:4319');
  assert.deepEqual(spawned[0].map((arg) => arg.replace(/^--config=.*[\\/]/, '')), ['base.yaml', 'forwarder.yaml', 'telemetry.yaml']);
  const status = extension.api.getStatus();
  assert.deepEqual([status.state, status.companionVersion, status.projectWindow], ['active', '9.9.9', false]);
  const beat = posted.find((entry) => entry.url === 'http://127.0.0.1:4319/v1/logs');
  assert.ok(beat, 'A heartbeat is sent through the forwarder.');
  assert.deepEqual(beat.body.resourceLogs[0].scopeLogs[0].logRecords[0].attributes.map(({ key, value }: any) => `${key}=${value.stringValue}`),
    ['event.name=copilot_insights.heartbeat', 'state=active', 'companion.version=9.9.9']);
  assert.deepEqual(Object.keys(extension.api).sort(), ['apiVersion', 'capabilities', 'getStatus', 'onDidChangeStatus', 'setCollection', 'setDestination']);
  assert.ok(['collection.scope', 'destination.organizationId', 'sessions'].every((name) => extension.api.capabilities.includes(name)));

  let changes = 0;
  extension.api.onDidChangeStatus(() => { changes++; });
  assert.equal(await extension.api.setCollection({ optOut: true }, 'example.host-extension'), 'applied');
  assert.deepEqual([extension.api.getStatus().state, changes], ['opted-out', 1]);
  assert.equal(otel.size, 0, 'Opting out removed what the companion wrote.');
  await commands.get('copilotInsights.showStatus')!();
  assert.deepEqual(messages.at(-1), 'Copilot Insights collection: opted-out.');

  // Requests this build does not understand: nothing written, never thrown, visible in the status and the log.
  const before = JSON.stringify(user);
  const secretValue = 'InstrumentationKey=11111111-2222-4333-8444-555555555555;IngestionEndpoint=http://ingest.example.invalid/';
  const refusals: [() => Promise<unknown>, string, string[]][] = [
    [() => extension.api.setCollection({ scope: 'projectWindows', windows: 'VALUE-CANARY' } as any, 'example.host-extension'), 'unsupported', ['windows']],
    [() => extension.api.setCollection({ scope: 'VALUE-CANARY' } as any, 'example.host-extension'), 'unsupported', ['scope']],
    [() => extension.api.setDestination({ profile: 'directAzure', connectionString: secretValue }, 'example.host-extension'), 'invalid', ['connectionString']],
    [() => extension.api.setDestination({ profile: 'VALUE-CANARY' } as any, 'example.host-extension'), 'unsupported', ['profile']],
    [() => extension.api.setCollection({ 'VALUE CANARY': 1 } as any, 'example.host-extension'), 'unsupported', ['(unnamed)']],
  ];
  for (const [request, result, fields] of refusals) {
    const events = changes;
    assert.equal(await request(), result);
    const issue = extension.api.getStatus().lastRequestIssue;
    assert.deepEqual([issue?.writer, issue?.result, issue?.fields], ['example.host-extension', result, fields]);
    assert.equal(changes, events + 1, 'Listeners hear of it.');
  }
  assert.equal(JSON.stringify(user), before, 'Nothing was written.');
  const visible = JSON.stringify(extension.api.getStatus()) + logged.join('\n');
  assert.equal(logged.length, refusals.length);
  assert.ok(!visible.includes('CANARY') && !visible.includes('11111111'), 'No value reaches the status or the log.');
  assert.equal(await extension.api.setCollection({ optOut: null }, 'example.host-extension'), 'applied');
  assert.equal(extension.api.getStatus().lastRequestIssue, undefined, 'The writer\'s next good request clears it.');
});
