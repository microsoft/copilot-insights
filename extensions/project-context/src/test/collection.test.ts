import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AGENT_HOST_WRITTEN_KEY, WRITTEN_KEY } from '../lifecycle.ts';
import { AGENT_HOST_WRITTEN_AT_KEY } from '../collection.ts';
import { activateWithApi } from '../extension.ts';

const extensionRoot = join(__dirname, '..', '..');

interface Options {
  agentHost?: boolean;
  agentHostValues?: Record<string, unknown>;
  /** Keys Copilot has not registered yet; writing them throws, as VS Code does. */
  unregistered?: Set<string>;
  /** vscode.env.isTelemetryEnabled: true only at telemetry level `all`. */
  telemetry?: { enabled: boolean };
}

async function editor(t: test.TestContext, options: Options = {}) {
  const storage = await mkdtemp(join(tmpdir(), 'copilot-insights-collection-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const subscriptions: { dispose(): void }[] = [];
  t.after(() => subscriptions.forEach((entry) => entry.dispose()));
  const user: Record<string, unknown> = {
    'collection.enabled': true, 'forwarder.executablePath': '/opt/forwarder/otelcol-ci',
    'forwarder.upstreamEndpoint': 'https://collector.example.invalid', 'forwarder.upstreamScope': 'api://00000000-0000-0000-0000-000000000001/Telemetry.Write',
  };
  const defaults: Record<string, unknown> = { endpoint: 'http://127.0.0.1:3000', authentication: 'local', 'collection.optOut': false, 'forwarder.port': 4319, 'collection.scope': 'allWindows' };
  const sections: Record<string, Map<string, unknown>> = {
    'github.copilot.chat.otel': new Map(), 'chat.agentHost.otel': new Map(Object.entries(options.agentHostValues ?? {})),
  };
  const state = new Map<string, unknown>();
  const messages: { text: string; actions: string[] }[] = [];
  const executed: string[] = [];
  const disposable = () => ({ dispose() {} });
  const api: any = {
    env: { sessionId: 'native-window', get isTelemetryEnabled() { return options.telemetry?.enabled ?? true; }, onDidChangeTelemetryEnabled: disposable },
    ConfigurationTarget: { Global: 1 }, StatusBarAlignment: { Left: 1 },
    Uri: { joinPath: (base: string, ...parts: string[]) => [base, ...parts].join('/') },
    extensions: { onDidChange: disposable },
    window: { createStatusBarItem: () => ({ show() {}, dispose() {} }), showWarningMessage: async () => undefined,
      showInformationMessage: async (text: string, ...actions: string[]) => { messages.push({ text, actions }); return undefined; } },
    commands: { registerCommand: disposable, executeCommand: async (command: string) => { executed.push(command); } },
    workspace: {
      workspaceFolders: undefined, onDidChangeConfiguration: disposable, onDidChangeWorkspaceFolders: disposable,
      getConfiguration: (section: string) => {
        if (section === 'copilotInsights') {
          return { inspect: (key: string) => ({ defaultValue: defaults[key] ?? '', globalValue: user[key] }), get: (key: string) => user[key] ?? defaults[key] ?? '',
            update: async (key: string, value: unknown) => { user[key] = value; } };
        }
        const store = sections[section];
        const known = section !== 'chat.agentHost.otel' || options.agentHost !== false;
        return {
          inspect: (key: string) => known ? ({ key, defaultValue: key === 'enabled' ? false : undefined, globalValue: store.get(key) }) : undefined,
          get: (key: string) => store.get(key),
          update: async (key: string, value: unknown) => {
            if (options.unregistered?.has(`${section}.${key}`)) throw new Error(`Unable to write ${section}.${key} because it is not a registered configuration.`);
            if (value === undefined) store.delete(key); else store.set(key, value);
          },
        };
      },
      fs: { stat: async () => { throw new Error('Missing'); }, readFile: async () => { throw new Error('Missing'); } },
    },
  };
  const spawned: string[][] = [];
  const extension = await activateWithApi(api, {
    subscriptions, extensionPath: extensionRoot, globalStorageUri: { fsPath: storage } as any,
    globalState: { get: (key: string) => state.get(key) as any, update: async (key: string, value: unknown) => { if (value === undefined) state.delete(key); else state.set(key, value); } } as any,
  }, async (url) => {
    if (url.endsWith(':13134/')) throw new Error('no forwarder yet');
    if (url.includes('/api/context/windows')) return Response.json({ sessionId: 'native-window', status: 'unattributed' });
    return new Response('', { status: 200 });
  }, { spawn: (_command, args) => { spawned.push(args); return { pid: 7, kill: () => true, once: () => undefined }; }, platform: 'linux', arch: 'x64', homedir: storage });
  return { extension, user, sections, state, messages, executed, spawned };
}

const desired = { enabled: true, exporterType: 'otlp-http', otlpEndpoint: 'http://127.0.0.1:4319', captureContent: false, captureIdentity: false };

test('the Agent Host settings are managed like the Local set, remembered separately, and need a restart', async (t) => {
  const e = await editor(t);
  assert.deepEqual(Object.fromEntries(e.sections['github.copilot.chat.otel']), desired);
  assert.deepEqual(Object.fromEntries(e.sections['chat.agentHost.otel']), desired);
  assert.deepEqual(Object.keys(e.state.get(AGENT_HOST_WRITTEN_KEY) as object).sort(), Object.keys(desired).sort());
  assert.deepEqual(Object.keys(e.state.get(WRITTEN_KEY) as object).sort(), Object.keys(desired).sort());
  assert.ok(typeof e.state.get(AGENT_HOST_WRITTEN_AT_KEY) === 'number');
  const restart = e.messages.find((message) => /Quit and reopen VS Code/.test(message.text));
  assert.deepEqual(restart?.actions, ['Quit VS Code']);
  assert.equal(e.extension.collection?.current()?.agentHost?.state, 'applied');
  assert.equal(e.extension.api.getStatus().state, 'restart-required');

  e.messages.length = 0;
  await e.extension.collection!.refresh();
  assert.equal(e.messages.length, 0, 'Nothing new is written, so nothing is announced again.');

  e.user['collection.optOut'] = true;
  await e.extension.collection!.refresh();
  assert.equal(e.sections['github.copilot.chat.otel'].size, 0);
  assert.equal(e.sections['chat.agentHost.otel'].size, 0, 'Opting out undoes both sections.');
  assert.equal(e.state.has(AGENT_HOST_WRITTEN_AT_KEY), false);
});

test('a VS Code without the Agent Host section leaves it alone', async (t) => {
  const e = await editor(t, { agentHost: false });
  assert.deepEqual(Object.fromEntries(e.sections['github.copilot.chat.otel']), desired);
  assert.equal(e.sections['chat.agentHost.otel'].size, 0);
  assert.equal(e.extension.collection?.current()?.agentHost, undefined);
  assert.equal(e.state.has(AGENT_HOST_WRITTEN_AT_KEY), false);
});

test('a user\'s own Agent Host setup is a conflict, and nothing the companion wrote stays', async (t) => {
  const e = await editor(t, { agentHostValues: { otlpEndpoint: 'https://otel.example.invalid' } });
  assert.deepEqual(e.extension.collection?.current()?.lifecycle, { state: 'conflict', reason: 'endpoint' });
  assert.equal(e.sections['github.copilot.chat.otel'].size, 0);
  assert.deepEqual(Object.fromEntries(e.sections['chat.agentHost.otel']), { otlpEndpoint: 'https://otel.example.invalid' });
});

test('settings Copilot has not registered yet are retried, not reported as a conflict', async (t) => {
  const unregistered = new Set(['github.copilot.chat.otel.exporterType']);
  const e = await editor(t, { unregistered });
  assert.deepEqual(e.extension.collection?.current()?.lifecycle, { state: 'disabled', reason: 'copilot-not-ready' });
  assert.deepEqual(e.extension.api.getStatus().reason, 'copilot-not-ready');
  assert.equal(e.spawned.length, 1, 'The forwarder keeps running while Copilot signs in.');
  assert.deepEqual(Object.fromEntries(e.sections['github.copilot.chat.otel']), { enabled: true }, 'What was written before the failure is kept and remembered.');
  unregistered.clear();
  await e.extension.collection!.refresh();
  assert.equal(e.extension.collection?.current()?.lifecycle.state, 'applied');
  assert.deepEqual(Object.fromEntries(e.sections['github.copilot.chat.otel']), desired);
  assert.equal(e.sections['chat.agentHost.otel'].size, 5);
});

test('an Agent Host setting VS Code does not let users write is skipped and reported, and the rest still applies', async (t) => {
  // VS Code 1.148 registers chat.agentHost.otel.captureIdentity as policy-only; writing it throws.
  const e = await editor(t, { unregistered: new Set(['chat.agentHost.otel.captureIdentity']) });
  const { captureIdentity: _, ...writable } = desired;
  assert.deepEqual(Object.fromEntries(e.sections['chat.agentHost.otel']), writable);
  assert.deepEqual(Object.keys(e.state.get(AGENT_HOST_WRITTEN_KEY) as object).sort(), Object.keys(writable).sort());
  assert.ok(typeof e.state.get(AGENT_HOST_WRITTEN_AT_KEY) === 'number');
  assert.ok(e.messages.some((message) => /Quit and reopen VS Code/.test(message.text)), 'The restart prompt is still shown.');
  assert.deepEqual(e.extension.collection?.current()?.agentHost, { state: 'applied', wrote: Object.keys(writable), captureOn: false, skipped: ['captureIdentity'] });
  const status = e.extension.api.getStatus();
  assert.deepEqual([status.state, status.skippedSettings], ['restart-required', ['captureIdentity']]);

  e.messages.length = 0;
  await e.extension.collection!.refresh();
  assert.equal(e.messages.length, 0, 'A skipped key is not retried into a new prompt.');
});

test('the Agent Host is not ready while its enabled key is missing', async (t) => {
  const e = await editor(t, { unregistered: new Set(['chat.agentHost.otel.enabled']) });
  assert.deepEqual(e.extension.collection?.current()?.lifecycle, { state: 'disabled', reason: 'copilot-not-ready' });
  assert.equal(e.sections['chat.agentHost.otel'].size, 0);
});

test('VS Code telemetry below `all` stops collection and undoes both sections; an API writer cannot override it', async (t) => {
  // VS Code reports isTelemetryEnabled = false for the `error`, `crash`, and `off` levels.
  const telemetry = { enabled: false };
  const e = await editor(t, { telemetry });
  assert.deepEqual(e.extension.api.getStatus().reason, 'telemetry-off');
  assert.equal(e.sections['github.copilot.chat.otel'].size + e.sections['chat.agentHost.otel'].size, 0);
  assert.equal(e.spawned.length, 0, 'No forwarder starts.');
  assert.equal(await e.extension.api.setCollection({ enabled: true }, 'example.host-extension'), 'applied');
  assert.deepEqual(e.extension.api.getStatus().reason, 'telemetry-off', 'The setting is written, but telemetry still stops collection.');

  telemetry.enabled = true;
  await e.extension.collection!.refresh();
  assert.equal(e.extension.collection?.current()?.lifecycle.state, 'applied');
  telemetry.enabled = false;
  await e.extension.collection!.refresh();
  assert.deepEqual([e.extension.api.getStatus().reason, e.sections['github.copilot.chat.otel'].size, e.sections['chat.agentHost.otel'].size], ['telemetry-off', 0, 0]);
});
