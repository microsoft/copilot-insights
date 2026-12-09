import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Lifecycle, WRITTEN_KEY, collectionSettings, desiredSettings, environmentConflicts, evaluate, machineSetting, type CollectionSettings, type Memento, type OtelConfiguration } from '../lifecycle.ts';
import { ForwarderSupervisor, acquireLock, childEnvironment, downloadBase, ensureBinary, platformTarget, type ChildLike, type ForwarderConfig, type ForwarderDeps } from '../forwarder.ts';
import { FORWARDER_BUILD } from '../forwarder-build.ts';
import { agentNameKey, upstreamDestination } from '../collection.ts';
import { UNSPECIFIED } from '../context.ts';
import { WindowRegistrar } from '../window.ts';
import { activateWithApi } from '../extension.ts';

const extensionRoot = join(__dirname, '..', '..');

/** User (global) settings shared by every window, like settings.json. */
function settingsStore(initial: Record<string, unknown> = {}) {
  const values = new Map(Object.entries(initial));
  const writes: [string, unknown][] = [];
  const configuration = (): OtelConfiguration => ({
    inspect: ((key: string) => ({ key, globalValue: values.get(key) })) as OtelConfiguration['inspect'],
    update: async (key: string, value: unknown) => { writes.push([key, value]); if (value === undefined) values.delete(key); else values.set(key, value); },
  });
  return { values, writes, configuration };
}
function memento(): Memento & { data: Map<string, unknown>; updates: number } {
  const data = new Map<string, unknown>();
  return { data, updates: 0, get: (key: string) => data.get(key) as any, async update(key: string, value: unknown) { this.updates++; if (value === undefined) data.delete(key); else data.set(key, value); } };
}
const on: CollectionSettings = { enabled: true, optOut: false, policyOff: false, policyPresent: false, port: 4319 };
const input = (settings: Partial<CollectionSettings> = {}, extra: Partial<Parameters<typeof evaluate>[2]> = {}) =>
  ({ settings: { ...on, ...settings }, telemetryEnabled: true, destinationConfigured: true, environment: {}, ...extra });

test('collection fills only unset Copilot settings at user scope and remembers exactly what it wrote', async () => {
  const store = settingsStore({ captureContent: false });
  const state = memento();
  const lifecycle = new Lifecycle(store.configuration, state, 1 as any, () => 42);
  const result = await evaluate(lifecycle, store.configuration, input());
  assert.deepEqual(result, { state: 'applied', wrote: ['enabled', 'exporterType', 'otlpEndpoint', 'captureIdentity'], captureOn: false });
  assert.deepEqual(Object.fromEntries(store.values), desiredSettings(4319));
  assert.deepEqual(Object.keys(state.data.get(WRITTEN_KEY) as object), ['enabled', 'exporterType', 'otlpEndpoint', 'captureIdentity']);
  assert.deepEqual((await evaluate(lifecycle, store.configuration, input())).state === 'applied' && store.writes.length, 4, 'A second evaluation writes nothing.');
  assert.deepEqual(await lifecycle.undo(), ['enabled', 'exporterType', 'otlpEndpoint', 'captureIdentity']);
  assert.deepEqual(Object.fromEntries(store.values), { captureContent: false }, 'The user\'s own value stays.');
});

test('a changed forwarder port moves the endpoint the companion wrote, but never a user\'s endpoint', async () => {
  const store = settingsStore();
  const state = memento();
  const lifecycle = new Lifecycle(store.configuration, state, 1 as any);
  await evaluate(lifecycle, store.configuration, input());
  const moved = await evaluate(lifecycle, store.configuration, input({ port: 5000 }));
  assert.deepEqual(moved, { state: 'applied', wrote: ['otlpEndpoint'], captureOn: false });
  assert.equal(store.values.get('otlpEndpoint'), 'http://127.0.0.1:5000');
  assert.equal((state.data.get(WRITTEN_KEY) as any).otlpEndpoint.value, 'http://127.0.0.1:5000', 'The new value is recorded, so it can be undone.');
  store.values.set('otlpEndpoint', 'http://127.0.0.1:6000');
  assert.deepEqual(await evaluate(lifecycle, store.configuration, input({ port: 5000 })), { state: 'conflict', reason: 'endpoint' }, 'A value the user changed is theirs.');
  assert.equal(store.values.get('otlpEndpoint'), 'http://127.0.0.1:6000');
});

test('a ready check that fails writes nothing new and undoes earlier writes', async () => {
  const store = settingsStore();
  const lifecycle = new Lifecycle(store.configuration, memento(), 1 as any);
  await evaluate(lifecycle, store.configuration, input());
  const stopped = await evaluate(lifecycle, store.configuration, input({}, { ready: async () => ({ state: 'conflict', reason: 'forwarder-ungated' }) }));
  assert.deepEqual(stopped, { state: 'conflict', reason: 'forwarder-ungated' });
  assert.equal(store.values.size, 0);
  const fresh = settingsStore();
  await evaluate(new Lifecycle(fresh.configuration, memento(), 1 as any), fresh.configuration, input({}, { ready: async () => ({ state: 'conflict', reason: 'forwarder-ungated' }) }));
  assert.equal(fresh.writes.length, 0);
});

test('content and identity capture a user turned on are left alone and reported', async () => {
  const store = settingsStore({ captureContent: true });
  const result = await evaluate(new Lifecycle(store.configuration, memento(), 1 as any), store.configuration, input());
  assert.equal(result.state === 'applied' && result.captureOn, true);
  assert.equal(store.values.get('captureContent'), true);
});

test('an existing Copilot OpenTelemetry setup is never overwritten', async () => {
  for (const [values, reason] of [
    [{ otlpEndpoint: 'https://otel.example.invalid' }, 'endpoint'],
    [{ exporterType: 'otlp-grpc' }, 'protocol'],
    [{ exporterType: 'file' }, 'exporter'],
    [{ enabled: false }, 'explicit-off'],
  ] as const) {
    const store = settingsStore(values);
    const result = await evaluate(new Lifecycle(store.configuration, memento(), 1 as any), store.configuration, input());
    assert.deepEqual(result, { state: 'conflict', reason });
    assert.equal(store.writes.length, 0);
  }
  const store = settingsStore({ otlpEndpoint: 'http://127.0.0.1:4319/' });
  assert.equal((await evaluate(new Lifecycle(store.configuration, memento(), 1 as any), store.configuration, input())).state, 'applied', 'The same endpoint is not a conflict.');
  assert.equal(store.values.get('otlpEndpoint'), 'http://127.0.0.1:4319/');
});

test('disabling removes only values that still hold what the companion wrote', async () => {
  const store = settingsStore();
  const state = memento();
  const lifecycle = new Lifecycle(store.configuration, state, 1 as any);
  await evaluate(lifecycle, store.configuration, input());
  store.values.set('otlpEndpoint', 'http://127.0.0.1:9999');
  assert.deepEqual(await evaluate(lifecycle, store.configuration, input({ enabled: false })), { state: 'disabled', reason: 'setting' });
  assert.deepEqual(Object.fromEntries(store.values), { otlpEndpoint: 'http://127.0.0.1:9999' });
  assert.equal(state.data.has(WRITTEN_KEY), false);
});

test('opt-out, policy, telemetry off, and a missing destination undo the companion\'s settings', async () => {
  for (const [override, expected] of [
    [{ settings: { ...on, optOut: true } }, { state: 'opted-out' }],
    [{ settings: { ...on, policyOff: true } }, { state: 'policy-off' }],
    [{ telemetryEnabled: false }, { state: 'disabled', reason: 'telemetry-off' }],
    [{ destinationConfigured: false }, { state: 'disabled', reason: 'no-destination' }],
  ] as const) {
    const store = settingsStore();
    const lifecycle = new Lifecycle(store.configuration, memento(), 1 as any);
    await evaluate(lifecycle, store.configuration, input());
    assert.deepEqual(await evaluate(lifecycle, store.configuration, { ...input(), ...override }), expected);
    assert.equal(store.values.size, 0);
  }
});

test('the variables Copilot sets in the shared extension host are not mistaken for a user setup', () => {
  const endpoint = 'http://127.0.0.1:4319';
  assert.deepEqual(environmentConflicts({ OTEL_EXPORTER_OTLP_ENDPOINT: `${endpoint}/`, COPILOT_OTEL_FILE_EXPORTER_PATH: process.platform === 'win32' ? '\\\\.\\NUL' : '/dev/null', PATH: '/bin' }, endpoint), []);
  assert.deepEqual(environmentConflicts({ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.invalid', COPILOT_OTEL_CAPTURE_CONTENT: 'true', COPILOT_OTEL_FILE_EXPORTER_PATH: '/tmp/out.jsonl' }, endpoint),
    ['COPILOT_OTEL_CAPTURE_CONTENT', 'COPILOT_OTEL_FILE_EXPORTER_PATH', 'OTEL_EXPORTER_OTLP_ENDPOINT']);
});

test('an environment conflict stops only that window and leaves the settings other windows use', async () => {
  const store = settingsStore();
  const shared = memento();
  const first = new Lifecycle(store.configuration, shared, 1 as any);
  const second = new Lifecycle(store.configuration, shared, 1 as any);
  assert.equal((await evaluate(first, store.configuration, input())).state, 'applied');
  assert.deepEqual(await evaluate(second, store.configuration, input({}, { environment: { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.invalid' } })), { state: 'conflict', reason: 'environment' });
  assert.deepEqual(Object.fromEntries(store.values), desiredSettings(4319));
  assert.deepEqual(await evaluate(second, store.configuration, input({ enabled: false })), { state: 'disabled', reason: 'setting' }, 'Either window can undo the shared record.');
  assert.equal(store.values.size, 0);
});

test('machine settings ignore workspace values and recognise policy or managed values', () => {
  const reader = (globalValue: unknown, effective: unknown, workspaceValue?: unknown) =>
    ({ inspect: () => ({ defaultValue: false, globalValue, workspaceValue }), get: () => effective }) as any;
  assert.deepEqual(machineSetting(reader(undefined, false, true), 'collection.enabled'), { value: false, policy: false });
  assert.deepEqual(machineSetting(reader(true, true), 'collection.enabled'), { value: true, policy: false });
  assert.deepEqual(machineSetting(reader(true, false), 'collection.enabled'), { value: false, policy: true });
  const settings = collectionSettings({ inspect: (key: string) => ({ defaultValue: key === 'forwarder.port' ? 4319 : false, globalValue: key === 'collection.enabled' ? true : undefined }),
    get: (key: string) => key === 'collection.enabled' ? false : key === 'forwarder.port' ? 4319 : false } as any);
  assert.equal(settings.policyOff, true);
});

test('only a letters-and-digits agent-name key reaches the forwarder', () => {
  const reader = (key: unknown) => ({ inspect: () => ({ defaultValue: '', globalValue: key }), get: () => key }) as any;
  assert.equal(agentNameKey(reader('')), undefined);
  assert.equal(agentNameKey(reader('short')), undefined);
  assert.equal(agentNameKey(reader('has"quote0123456789')), undefined, 'A key that could break the OTTL statement is ignored.');
  assert.equal(agentNameKey(reader('fixtureagentkey0123456789')), 'fixtureagentkey0123456789');
});

test('the upstream destination needs an HTTPS endpoint and a token scope', () => {
  const reader = (values: Record<string, string>) => ({ inspect: (key: string) => ({ defaultValue: '', globalValue: values[key] }), get: (key: string) => values[key] ?? '' }) as any;
  assert.equal(upstreamDestination(reader({})), undefined);
  assert.equal(upstreamDestination(reader({ 'forwarder.upstreamEndpoint': 'http://collector.example.invalid', 'forwarder.upstreamScope': 'api://x/Telemetry.Write' })), undefined);
  assert.equal(upstreamDestination(reader({ 'forwarder.upstreamEndpoint': 'https://user:pw@collector.example.invalid', 'forwarder.upstreamScope': 'api://x/Telemetry.Write' })), undefined);
  assert.deepEqual(upstreamDestination(reader({ 'forwarder.upstreamEndpoint': 'https://collector.example.invalid', 'forwarder.upstreamScope': 'api://x/Telemetry.Write' }))?.environment,
    { CI_UPSTREAM_ENDPOINT: 'https://collector.example.invalid', CI_UPSTREAM_SCOPE: 'api://x/Telemetry.Write', AZURE_TOKEN_CREDENTIALS: 'AzureCLICredential' });
});

async function temporaryDirectory(t: test.TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'copilot-insights-forwarder-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function fakeChild(pid: number) {
  let exit: ((code: number | null) => void) | undefined;
  const child: ChildLike & { killed: boolean } = { pid, killed: false, kill() { this.killed = true; exit?.(0); return true; }, once(_event, listener) { exit = listener; return child; } };
  return child;
}

function deps(storagePath: string, overrides: Partial<ForwarderDeps> = {}): ForwarderDeps & { spawned: { command: string; args: string[]; env: Record<string, string | undefined> }[] } {
  const spawned: { command: string; args: string[]; env: Record<string, string | undefined> }[] = [];
  return {
    storagePath, extensionPath: extensionRoot, platform: 'linux', arch: 'x64', pid: 1000, isAlive: () => true,
    parentEnvironment: { PATH: '/bin', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4319', COPILOT_OTEL_FILE_EXPORTER_PATH: '/dev/null' },
    fetch: async () => { throw new Error('offline'); },
    spawn: (command, args, options) => { spawned.push({ command, args, env: options.env }); return fakeChild(spawned.length); },
    spawned, ...overrides,
  };
}
const config = (overrides: Partial<ForwarderConfig> = {}): ForwarderConfig => ({
  port: 4319, profileFile: 'forwarder.yaml', overlays: [], environment: { CI_UPSTREAM_ENDPOINT: 'https://collector.example.invalid' },
  downloadBaseUrl: 'https://mirror.example.invalid/releases', executablePath: '/opt/forwarder/otelcol-ci', ...overrides,
});

test('the first window leads and starts one forwarder; others follow a healthy one; a new leader takes over', async (t) => {
  const storage = await temporaryDirectory(t);
  let forwarderUp = false;
  const health = async (url: string) => { assert.equal(url, 'http://127.0.0.1:13134/'); if (!forwarderUp) throw new Error('down'); return new Response('ok'); };
  const alive = new Set([1000, 2000]);
  const leader = deps(storage, { fetch: health, isAlive: (pid) => alive.has(pid) });
  const other = deps(storage, { fetch: health, pid: 2000, isAlive: (pid) => alive.has(pid) });
  const first = new ForwarderSupervisor(leader);
  const second = new ForwarderSupervisor(other);
  assert.deepEqual(await first.tick(config()), { role: 'leader', pid: 1 });
  assert.equal(leader.spawned.length, 1);
  const [{ command, args, env }] = leader.spawned;
  assert.equal(command, '/opt/forwarder/otelcol-ci');
  assert.deepEqual(args.map((arg) => arg.replace(/^--config=.*[\\/]/, '')), ['base.yaml', 'forwarder.yaml']);
  assert.equal(env.OTEL_EXPORTER_OTLP_ENDPOINT, undefined, 'Copilot\'s export variables do not configure the forwarder.');
  assert.equal(env.CI_FORWARDER_PORT, '4319');
  assert.equal(env.CI_UPSTREAM_ENDPOINT, 'https://collector.example.invalid');
  assert.match(env.CI_CONTROL_TOKEN!, /^[a-f0-9]{64}$/);
  assert.equal(await second.controlToken(), env.CI_CONTROL_TOKEN);
  assert.deepEqual(await second.tick(config()), { role: 'down', reason: 'starting' }, 'A live lock holder is starting the forwarder.');
  forwarderUp = true;
  assert.deepEqual(await second.tick(config()), { role: 'follower' });
  assert.deepEqual(await first.tick(config()), { role: 'leader', pid: 1 }, 'The leader does not start a second forwarder.');
  // The leading window closes.
  await first.stop();
  alive.delete(1000);
  forwarderUp = false;
  assert.equal(await second.controlToken(), undefined);
  assert.equal((await second.tick(config())).role, 'leader');
  assert.equal(other.spawned.length, 1);
});

test('the leader restarts its forwarder when the configuration changes, such as the collection scope', async (t) => {
  const storage = await temporaryDirectory(t);
  const leader = deps(storage);
  const supervisor = new ForwarderSupervisor(leader);
  t.after(() => supervisor.stop());
  await supervisor.tick(config());
  await supervisor.tick(config());
  assert.equal(leader.spawned.length, 1);
  assert.deepEqual(await supervisor.tick(config({ overlays: ['windowgate.yaml'] })), { role: 'leader', pid: 2 });
  assert.deepEqual(leader.spawned[1].args.map((arg) => arg.replace(/^--config=.*[\\/]/, '')), ['base.yaml', 'forwarder.yaml', 'windowgate.yaml']);
});

test('a project window registers from the window start if its marker existed, otherwise from when it was first seen', async () => {
  const requests: { url: string; method: string; body?: any; token: string }[] = [];
  let status = 204;
  const fetcher = async (url: string, init: RequestInit) => {
    requests.push({ url, method: init.method!, body: init.body ? JSON.parse(init.body as string) : undefined, token: (init.headers as Record<string, string>)['X-Copilot-Insights-Token'] });
    return new Response(null, { status });
  };
  let now = 5_000;
  const alpha = { project: 'contoso.alpha', optedIn: true, priority: 0 };
  const registrar = new WindowRegistrar('window-1', 1_000, alpha, fetcher, () => now);
  assert.equal(await registrar.sync(alpha, 'token'), 'registered');
  assert.deepEqual(requests[0], { url: 'http://127.0.0.1:4320/v1/windows/window-1', method: 'PUT', token: 'token', body: { project: 'contoso.alpha', startTime: 1_000, ttlSeconds: 90 } });
  now = 6_000;
  await registrar.sync(alpha, 'token');
  assert.equal(requests[1].body.startTime, 1_000, 'Renewals keep the start.');
  now = 7_000;
  await registrar.sync({ project: null, optedIn: true, priority: 0 }, 'token');
  assert.deepEqual(requests[2].body, { project: UNSPECIFIED, startTime: 7_000, ttlSeconds: 90 }, 'A new project starts now.');
  await registrar.sync({ project: null, optedIn: false, priority: 0 }, 'token');
  assert.deepEqual([requests[3].method, requests.length], ['DELETE', 4]);
  assert.equal(await registrar.clear('token'), 'unregistered');
  assert.equal(requests.length, 4, 'An unregistered window sends nothing more.');
  now = 8_000;
  await registrar.sync(alpha, 'token');
  assert.equal(requests[4].body.startTime, 8_000, 'Only the first registration may use the window start.');
  status = 401;
  assert.equal(await registrar.sync(alpha, 'token'), 'failed');
  const late = new WindowRegistrar('window-2', 1_000, { project: null, optedIn: false, priority: 0 }, fetcher, () => now);
  await late.sync(alpha, 'token');
  assert.equal(requests.at(-1)!.body.startTime, 8_000, 'A marker created after the window opened starts when it is seen.');
});

test('in projectWindows mode, a forwarder another process started must prove its window gate before anything is written', async (t) => {
  const storage = await mkdtemp(join(tmpdir(), 'copilot-insights-ungated-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const subscriptions: { dispose(): void }[] = [];
  t.after(() => subscriptions.forEach((entry) => entry.dispose()));
  const user: Record<string, unknown> = {
    'collection.enabled': true, 'collection.scope': 'projectWindows', 'forwarder.executablePath': '/opt/forwarder/otelcol-ci',
    'forwarder.upstreamEndpoint': 'https://collector.example.invalid', 'forwarder.upstreamScope': 'api://00000000-0000-0000-0000-000000000001/Telemetry.Write',
  };
  const defaults: Record<string, unknown> = { endpoint: 'http://127.0.0.1:3000', authentication: 'local', 'collection.optOut': false, 'forwarder.port': 4319 };
  const otel = new Map<string, unknown>();
  const data = new Map<string, unknown>();
  const disposable = () => ({ dispose() {} });
  const api: any = {
    env: { sessionId: 'native-window', isTelemetryEnabled: true, onDidChangeTelemetryEnabled: disposable },
    ConfigurationTarget: { Global: 1 }, StatusBarAlignment: { Left: 1 },
    Uri: { joinPath: (base: string, ...parts: string[]) => [base, ...parts].join('/') },
    window: { createStatusBarItem: () => ({ show() {}, dispose() {} }), showInformationMessage: async () => undefined, showWarningMessage: async () => undefined },
    commands: { registerCommand: disposable, executeCommand: async () => {} },
    workspace: {
      workspaceFolders: undefined, onDidChangeConfiguration: disposable, onDidChangeWorkspaceFolders: disposable,
      getConfiguration: (section: string) => section === 'copilotInsights'
        ? { inspect: (key: string) => ({ defaultValue: defaults[key] ?? '', globalValue: user[key] }), get: (key: string) => user[key] ?? defaults[key] ?? '', update: async () => {} }
        : { inspect: (key: string) => ({ globalValue: otel.get(key) }), get: (key: string) => otel.get(key), update: async (key: string, value: unknown) => { if (value === undefined) otel.delete(key); else otel.set(key, value); } },
      fs: { stat: async () => { throw new Error('Missing'); }, readFile: async () => { throw new Error('Missing'); } },
    },
  };
  let gate = false;
  const spawned: string[][] = [];
  // Something already answers on the forwarder's health port: for example a forwarder started without the gate.
  const extension = await activateWithApi(api, {
    subscriptions, extensionPath: extensionRoot, globalStorageUri: { fsPath: storage } as any,
    globalState: { get: (key: string) => data.get(key) as any, update: async (key: string, value: unknown) => { data.set(key, value); } } as any,
  }, async (url) => {
    if (url.endsWith(':13134/')) return new Response('ok');
    if (url.endsWith(':4320/v1/status')) return gate ? Response.json({ windows: 0 }) : new Response('', { status: 404 });
    if (url.includes('/api/context/windows')) return Response.json({ sessionId: 'native-window', status: 'unattributed' });
    return new Response('', { status: 200 });
  }, { spawn: (_command, args) => { spawned.push(args); return { pid: 7, kill: () => true, once: () => undefined }; }, platform: 'linux', arch: 'x64', homedir: storage });
  assert.deepEqual([extension.api.getStatus().state, extension.api.getStatus().reason], ['conflict', 'forwarder-ungated']);
  assert.equal(otel.size, 0, 'No Copilot setting points at a forwarder that cannot filter windows.');
  assert.equal(spawned.length, 0);
  await writeFile(join(storage, 'control-token'), 'a'.repeat(64));
  gate = true;
  await extension.collection!.refresh();
  assert.equal(extension.api.getStatus().state, 'active');
  assert.equal(otel.get('otlpEndpoint'), 'http://127.0.0.1:4319');
  gate = false;
  await extension.collection!.refresh();
  assert.deepEqual([extension.api.getStatus().reason, otel.size], ['forwarder-ungated', 0], 'Losing the gate undoes what the companion wrote.');
});

test('a lock left by a process that is gone is stale', async (t) => {
  const storage = await temporaryDirectory(t);
  const lock = join(storage, 'forwarder.lock');
  await writeFile(lock, '424242');
  assert.equal(await acquireLock(lock, 1000, () => true), false);
  assert.equal(await acquireLock(lock, 1000, () => false), true);
  assert.equal(await readFile(lock, 'utf8'), '1000');
});

test('the forwarder binary is downloaded once and must match the checksum built into the companion', async (t) => {
  const storage = await temporaryDirectory(t);
  const binary = new TextEncoder().encode('synthetic forwarder binary');
  const requests: string[] = [];
  const serve = (bytes: Uint8Array) => async (url: string) => { requests.push(url); return new Response(Buffer.from(bytes)); };
  const saved = { ...FORWARDER_BUILD.sha256 };
  t.after(() => { FORWARDER_BUILD.sha256 = saved; });
  FORWARDER_BUILD.sha256 = {};
  assert.deepEqual(await ensureBinary(config({ executablePath: undefined }), deps(storage, { fetch: serve(binary) })), { reason: 'no-build' }, 'No verified build, no download.');
  assert.equal(requests.length, 0);
  FORWARDER_BUILD.sha256 = { 'linux-x64': createHash('sha256').update(binary).digest('hex') };
  assert.deepEqual(await ensureBinary(config({ executablePath: undefined }), deps(storage, { fetch: serve(new TextEncoder().encode('tampered')) })), { reason: 'checksum' });
  const path = await ensureBinary(config({ executablePath: undefined }), deps(storage, { fetch: serve(binary) }));
  assert.equal(typeof path, 'string');
  assert.deepEqual(new Uint8Array(await readFile(path as string)), binary);
  assert.equal(requests.at(-1), `https://mirror.example.invalid/releases/v${FORWARDER_BUILD.release}/otelcol-ci-linux-x64`);
  assert.equal(await ensureBinary(config({ executablePath: undefined }), deps(storage, { fetch: serve(new Uint8Array()) })), path, 'A verified binary is reused.');
  assert.equal(requests.length, 2);
  assert.deepEqual(await ensureBinary(config({ executablePath: undefined }), deps(storage, { platform: 'freebsd' as any })), { reason: 'unsupported-platform' });
});

test('download mirrors must use HTTPS or loopback and carry no credentials', () => {
  assert.equal(downloadBase(''), 'https://github.com/microsoft/copilot-insights/releases/download');
  assert.equal(downloadBase('http://127.0.0.1:8080/mirror/'), 'http://127.0.0.1:8080/mirror');
  for (const value of ['http://mirror.example.invalid', 'https://user:pw@mirror.example.invalid', 'https://mirror.example.invalid/?token=1', 'file:///tmp']) assert.throws(() => downloadBase(value));
  assert.equal(platformTarget('win32', 'arm64'), 'win32-arm64');
  assert.equal(platformTarget('linux', 'arm64'), undefined);
  assert.equal((childEnvironment({ copilot_otel_x: '1', HOME: '/home/user' }, config(), 'log', 'token') as Record<string, string | undefined>).copilot_otel_x, undefined);
});

test('with default settings the companion writes no Copilot setting, starts no forwarder, and sends nothing new', async (t) => {
  const storage = await temporaryDirectory(t);
  const state = memento();
  const otelWrites: unknown[] = [];
  const requests: string[] = [];
  const spawned: string[] = [];
  const disposable = () => ({ dispose() {} });
  const subscriptions: { dispose(): void }[] = [];
  t.after(() => subscriptions.forEach((entry) => entry.dispose()));
  const defaults: Record<string, unknown> = { endpoint: 'http://127.0.0.1:3000', authentication: 'local', 'collection.enabled': false, 'collection.optOut': false, 'forwarder.port': 4319 };
  const api: any = {
    env: { sessionId: 'native-window', isTelemetryEnabled: true, onDidChangeTelemetryEnabled: disposable },
    ConfigurationTarget: { Global: 1 },
    Uri: { joinPath: (base: string, ...parts: string[]) => [base, ...parts].join('/') },
    StatusBarAlignment: { Left: 1 },
    window: { createStatusBarItem: () => ({ show() {}, dispose() {} }), showInformationMessage: async () => undefined, showWarningMessage: async () => undefined },
    commands: { registerCommand: disposable, executeCommand: async () => {} },
    workspace: {
      workspaceFolders: undefined, onDidChangeConfiguration: disposable, onDidChangeWorkspaceFolders: disposable,
      getConfiguration: (section: string) => ({
        inspect: (key: string) => ({ defaultValue: section === 'copilotInsights' ? defaults[key] : undefined }),
        get: (key: string) => section === 'copilotInsights' ? defaults[key] : undefined,
        update: async (...args: unknown[]) => { otelWrites.push(args); },
      }),
      fs: { stat: async () => { throw new Error('Missing'); }, readFile: async () => { throw new Error('Missing'); } },
    },
  };
  const extension = await activateWithApi(api, { subscriptions, globalState: state as any, globalStorageUri: { fsPath: storage } as any, extensionPath: extensionRoot },
    async (url, init) => { requests.push(url); return Response.json({ sessionId: JSON.parse(init.body as string).sessionId, status: 'unattributed' }); },
    { spawn: (command) => { spawned.push(command); return fakeChild(1); } });
  assert.deepEqual(extension.collection?.current()?.lifecycle, { state: 'disabled', reason: 'setting' });
  assert.deepEqual(otelWrites, []);
  assert.equal(state.updates, 0);
  assert.deepEqual(spawned, []);
  assert.deepEqual(requests, ['http://127.0.0.1:3000/api/context/windows'], 'Only the existing portal registration is sent.');
});
