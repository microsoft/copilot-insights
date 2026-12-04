import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SECRET_KEY, WRITER_KEY, directAzureDestination, ingestionHost, setConnectionString } from '../destination.ts';
import { setDestination } from '../api.ts';
import { activateWithApi } from '../extension.ts';

const extensionRoot = join(__dirname, '..', '..');
const secret = 'InstrumentationKey=11111111-2222-4333-8444-555555555555;IngestionEndpoint=https://ingest.example.invalid/;LiveEndpoint=https://live.example.invalid/';

function secrets(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return { data, get: async (key: string) => data.get(key), store: async (key: string, value: string) => { data.set(key, value); }, delete: async (key: string) => { data.delete(key); } };
}
const memento = () => { const data = new Map<string, unknown>(); return { data, get: (key: string) => data.get(key) as any, update: async (key: string, value: unknown) => { if (value === undefined) data.delete(key); else data.set(key, value); } }; };

test('a connection string needs an instrumentation key and an HTTPS ingestion endpoint', () => {
  assert.equal(ingestionHost(secret), 'ingest.example.invalid');
  for (const value of [undefined, '', 'InstrumentationKey=not-a-guid;IngestionEndpoint=https://ingest.example.invalid/',
    'InstrumentationKey=11111111-2222-4333-8444-555555555555;IngestionEndpoint=http://ingest.example.invalid/',
    'InstrumentationKey=11111111-2222-4333-8444-555555555555', `${secret}\n`, `${secret};x="1"`]) {
    assert.equal(ingestionHost(value), undefined, String(value));
  }
});

test('a new destination, writer, or host is announced with the writer and the ingestion host only', async () => {
  const store = secrets();
  const state = memento();
  const notes: string[] = [];
  const notify = (message: string) => notes.push(message);
  assert.equal(await setConnectionString(store, state, 'InstrumentationKey=bad', 'user', notify), 'invalid');
  assert.equal(store.data.size, 0);
  assert.equal(await setConnectionString(store, state, secret, 'example.host-extension', notify), 'applied');
  assert.deepEqual(notes, ['Copilot Insights will export telemetry directly to ingest.example.invalid, as set by example.host-extension.']);
  await setConnectionString(store, state, secret, 'example.host-extension', notify);
  assert.equal(notes.length, 1, 'The same writer and host are not announced again.');
  await setConnectionString(store, state, secret, 'user', notify);
  await setConnectionString(store, state, secret.replaceAll('ingest.example.invalid', 'other.example.invalid'), 'user', notify);
  assert.equal(notes.length, 3);
  assert.ok(notes.every((note) => !note.includes('InstrumentationKey') && !note.includes('11111111')));
  assert.deepEqual(state.data.get(WRITER_KEY), { writer: 'user', host: 'other.example.invalid' });
  assert.equal(await setConnectionString(store, state, null, 'user', notify), 'applied');
  assert.deepEqual([store.data.size, state.data.has(WRITER_KEY)], [0, false]);
});

test('the direct destination needs a stored connection string and an organization ID', async () => {
  const reader = (values: Record<string, unknown>) => ({ inspect: (key: string) => ({ defaultValue: undefined, globalValue: values[key] }), get: (key: string) => values[key] }) as any;
  assert.equal(await directAzureDestination(reader({ 'directAzure.organizationId': 'contoso' }), secrets()), undefined);
  assert.equal(await directAzureDestination(reader({ 'directAzure.organizationId': 'has space' }), secrets({ [SECRET_KEY]: secret })), undefined);
  const plain = await directAzureDestination(reader({ 'directAzure.organizationId': 'contoso' }), secrets({ [SECRET_KEY]: secret }));
  assert.deepEqual(plain, { host: 'ingest.example.invalid', profileFile: 'direct-azure.yaml', overlays: [], environment: { APPLICATIONINSIGHTS_CONNECTION_STRING: secret, CI_ORGANIZATION_ID: 'contoso' } });
  const entra = await directAzureDestination(reader({ 'directAzure.organizationId': 'contoso', 'directAzure.useEntra': true }), secrets({ [SECRET_KEY]: secret }));
  assert.deepEqual([entra?.overlays, entra?.environment.AZURE_TOKEN_CREDENTIALS], [['direct-azure-entra.yaml'], 'AzureCLICredential']);
});

test('setDestination selects the direct profile and stores the connection string with the setCollection writer rules', async (t) => {
  const storage = await mkdtemp(join(tmpdir(), 'copilot-insights-destination-api-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const subscriptions: { dispose(): void }[] = [];
  t.after(() => subscriptions.forEach((entry) => entry.dispose()));
  const user: Record<string, unknown> = {};
  let policy: Record<string, unknown> = {};
  const state = new Map<string, unknown>();
  const store = secrets();
  const notes: string[] = [];
  const disposable = () => ({ dispose() {} });
  const api: any = {
    env: { sessionId: 'native-window', isTelemetryEnabled: true, onDidChangeTelemetryEnabled: disposable },
    ConfigurationTarget: { Global: 1 }, StatusBarAlignment: { Left: 1 },
    Uri: { joinPath: (base: string, ...parts: string[]) => [base, ...parts].join('/') },
    window: { createStatusBarItem: () => ({ show() {}, dispose() {} }), showWarningMessage: async () => undefined,
      showInformationMessage: async (message: string) => { notes.push(message); return undefined; } },
    commands: { registerCommand: disposable, executeCommand: async () => {} },
    workspace: {
      workspaceFolders: undefined, onDidChangeConfiguration: disposable, onDidChangeWorkspaceFolders: disposable,
      getConfiguration: () => ({
        inspect: (key: string) => ({ defaultValue: key === 'forwarder.profile' ? 'upstream' : undefined, globalValue: user[key] }),
        get: (key: string) => key in policy ? policy[key] : user[key] ?? (key === 'forwarder.profile' ? 'upstream' : undefined),
        update: async (key: string, value: unknown) => { if (value === undefined) delete user[key]; else user[key] = value; },
      }),
      fs: { stat: async () => { throw new Error('Missing'); }, readFile: async () => { throw new Error('Missing'); } },
    },
  };
  const extension = await activateWithApi(api, {
    subscriptions, secrets: store as any, extensionPath: extensionRoot, globalStorageUri: { fsPath: storage } as any,
    globalState: { get: (key: string) => state.get(key) as any, update: async (key: string, value: unknown) => { if (value === undefined) state.delete(key); else state.set(key, value); } } as any,
  }, async () => Response.json({ sessionId: 'native-window', status: 'unattributed' }), { homedir: storage });
  const host = extension.api;

  assert.equal(await host.setDestination({ profile: 'directAzure', connectionString: 'InstrumentationKey=bad' }, 'example.host-extension'), 'invalid');
  assert.deepEqual(['forwarder.profile' in user, store.data.size], [false, 0], 'A malformed connection string writes nothing.');
  assert.equal(await host.setDestination({ profile: 'directAzure', connectionString: secret }, 'example.host-extension'), 'applied');
  assert.deepEqual([user['forwarder.profile'], store.data.get(SECRET_KEY)], ['directAzure', secret]);
  assert.match(notes.join('\n'), /ingest\.example\.invalid, as set by example\.host-extension/);

  assert.equal(await host.setDestination({ profile: 'directAzure', connectionString: null }, 'example.other-extension'), 'user-set', 'Only the writer that set it releases it.');
  assert.deepEqual([user['forwarder.profile'], store.data.has(SECRET_KEY)], ['directAzure', true]);
  assert.equal(await host.setDestination({ profile: 'directAzure', connectionString: null }, 'example.host-extension'), 'applied');
  assert.deepEqual(['forwarder.profile' in user, store.data.has(SECRET_KEY)], [false, false]);

  user['forwarder.profile'] = 'upstream';
  assert.equal(await host.setDestination({ profile: 'directAzure', connectionString: secret }, 'example.host-extension'), 'user-set', 'A profile the user chose is left alone.');
  assert.deepEqual([user['forwarder.profile'], store.data.has(SECRET_KEY)], ['upstream', false], 'and no connection string is stored for it.');

  delete user['forwarder.profile'];
  policy = { 'forwarder.profile': 'upstream' };
  assert.equal(await host.setDestination({ profile: 'directAzure', connectionString: secret }, 'example.host-extension'), 'policy');
  assert.equal(store.data.has(SECRET_KEY), false);
});

test('setDestination sets the organization with the profile, stores the connection string only when both apply, and releases both', async () => {
  const user: Record<string, unknown> = {};
  const configuration = () => ({
    inspect: (key: string) => ({ defaultValue: key === 'forwarder.profile' ? 'upstream' : '', globalValue: user[key] }),
    get: (key: string) => user[key] ?? (key === 'forwarder.profile' ? 'upstream' : ''),
    update: async (key: string, value: unknown) => { if (value === undefined) delete user[key]; else user[key] = value; },
  }) as any;
  const store = secrets();
  const deps = { configuration, memento: memento(), target: 1 as any, secrets: store, notify: () => {} };
  const writer = 'example.host-extension';

  assert.equal(await setDestination(deps, { profile: 'directAzure', connectionString: secret, organizationId: 'has space' }, writer), 'invalid');
  assert.deepEqual([Object.keys(user), store.data.size], [[], 0], 'A malformed organization writes nothing.');
  assert.equal(await setDestination(deps, { profile: 'directAzure', connectionString: secret, organizationId: 'contoso' }, writer), 'applied');
  assert.deepEqual([user['forwarder.profile'], user['directAzure.organizationId'], store.data.get(SECRET_KEY)], ['directAzure', 'contoso', secret]);
  assert.equal(await setDestination(deps, { profile: 'directAzure', connectionString: null }, writer), 'applied');
  assert.deepEqual([Object.keys(user), store.data.size], [[], 0], 'Releasing the destination releases the organization this writer set.');

  user['directAzure.organizationId'] = 'fabrikam';
  assert.equal(await setDestination(deps, { profile: 'directAzure', connectionString: secret, organizationId: 'contoso' }, writer), 'user-set');
  assert.deepEqual([user['directAzure.organizationId'], store.data.size], ['fabrikam', 0], 'No connection string is stored for an organization the user chose.');
  assert.equal(await setDestination(deps, { profile: 'directAzure', connectionString: null }, writer), 'applied');
  assert.equal(user['directAzure.organizationId'], 'fabrikam', 'and releasing leaves the user\'s organization alone.');
});

async function filesUnder(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const name of await readdir(directory)) {
    const path = join(directory, name);
    if ((await stat(path)).isDirectory()) files.push(...await filesUnder(path)); else files.push(path);
  }
  return files;
}

test('the connection string reaches only the forwarder\'s environment: never settings, files, status, or messages', async (t) => {
  const storage = await mkdtemp(join(tmpdir(), 'copilot-insights-direct-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const subscriptions: { dispose(): void }[] = [];
  t.after(() => subscriptions.forEach((entry) => entry.dispose()));
  const user: Record<string, unknown> = { 'collection.enabled': true, 'forwarder.profile': 'directAzure', 'directAzure.organizationId': 'contoso', 'forwarder.executablePath': '/opt/forwarder/otelcol-ci' };
  const defaults: Record<string, unknown> = { endpoint: 'http://127.0.0.1:3000', authentication: 'local', 'collection.optOut': false, 'forwarder.port': 4319, 'collection.scope': 'allWindows' };
  const writes: string[] = [];
  const otel = new Map<string, unknown>();
  const state = new Map<string, unknown>();
  const store = secrets();
  const messages: string[] = [];
  const disposable = () => ({ dispose() {} });
  const commands = new Map<string, (...args: any[]) => unknown>();
  const api: any = {
    env: { sessionId: 'native-window', isTelemetryEnabled: true, onDidChangeTelemetryEnabled: disposable },
    ConfigurationTarget: { Global: 1 }, StatusBarAlignment: { Left: 1 },
    Uri: { joinPath: (base: string, ...parts: string[]) => [base, ...parts].join('/') },
    window: { createStatusBarItem: () => ({ show() {}, dispose() {} }), showWarningMessage: async () => undefined,
      showInformationMessage: async (message: string) => { messages.push(message); return undefined; }, showInputBox: async () => secret },
    commands: { registerCommand: (name: string, callback: (...args: any[]) => unknown) => { commands.set(name, callback); return disposable(); }, executeCommand: async () => {} },
    workspace: {
      workspaceFolders: undefined, onDidChangeConfiguration: disposable, onDidChangeWorkspaceFolders: disposable,
      getConfiguration: (section: string) => section === 'copilotInsights'
        ? { inspect: (key: string) => ({ defaultValue: defaults[key] ?? '', globalValue: user[key] }), get: (key: string) => user[key] ?? defaults[key] ?? '',
          update: async (key: string, value: unknown) => { writes.push(JSON.stringify([key, value])); user[key] = value; } }
        : { inspect: (key: string) => ({ globalValue: otel.get(key) }), get: (key: string) => otel.get(key),
          update: async (key: string, value: unknown) => { writes.push(JSON.stringify([key, value])); if (value === undefined) otel.delete(key); else otel.set(key, value); } },
      fs: { stat: async () => { throw new Error('Missing'); }, readFile: async () => { throw new Error('Missing'); } },
    },
  };
  const spawned: Record<string, string | undefined>[] = [];
  const requests: string[] = [];
  const extension = await activateWithApi(api, {
    subscriptions, secrets: store as any, extensionPath: extensionRoot, globalStorageUri: { fsPath: storage } as any,
    globalState: { get: (key: string) => state.get(key) as any, update: async (key: string, value: unknown) => { state.set(key, value); } } as any,
  }, async (url, init) => {
    requests.push(`${url} ${init.body ?? ''}`);
    if (url.endsWith(':13134/')) throw new Error('no forwarder yet');
    if (url.includes('/api/context/windows')) return Response.json({ sessionId: 'native-window', status: 'unattributed' });
    return new Response('', { status: 200 });
  }, { spawn: (_command, _args, options) => { spawned.push(options.env); return { pid: 7, kill: () => true, once: () => undefined }; }, platform: 'linux', arch: 'x64' });

  assert.deepEqual(extension.api.getStatus().state, 'disabled', 'No connection string yet: no destination.');
  await commands.get('copilotInsights.setDirectAzureConnection')!();
  const status = extension.api.getStatus();
  assert.deepEqual([status.state, status.destination], ['active', 'ingest.example.invalid']);
  assert.equal(spawned.at(-1)?.APPLICATIONINSIGHTS_CONNECTION_STRING, secret, 'The forwarder gets it through its environment.');
  assert.equal(spawned.at(-1)?.CI_ORGANIZATION_ID, 'contoso');
  const leaks = (text: string) => text.includes('11111111-2222-4333-8444-555555555555');
  assert.equal(writes.some(leaks), false, 'No setting holds it.');
  assert.equal(leaks(JSON.stringify(status)), false, 'The status names the host only.');
  assert.equal(messages.some(leaks), false);
  assert.match(messages.join('\n'), /directly to ingest\.example\.invalid, as set by user/);
  assert.equal(requests.some(leaks), false, 'No request carries it; the heartbeat has status codes only.');
  assert.equal(leaks(JSON.stringify([...state])), false, 'Global state holds the writer and host only.');
  for (const file of await filesUnder(storage)) assert.equal(leaks(await readFile(file, 'utf8')), false, file);
  assert.equal(store.data.get(SECRET_KEY), secret);
});
