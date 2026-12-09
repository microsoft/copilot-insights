import { PROJECT_PATH, PICKER_PRIORITY, PICKER_SOURCE, markerFromDocument, nextMarkerDocument, projectFromDocument, connectionSettings, publishWindow, identifier,
  type Connection, type Fetcher, type Registration } from './context.ts';
import { AGENT_HOST_WRITTEN_AT_KEY, COLLECTION_SECTIONS, Collection, upstreamDestination, type CollectionHooks, type CollectionSnapshot } from './collection.ts';
import { machineSetting } from './lifecycle.ts';
import { WindowRegistrar, gateAvailable, type WindowRegistration } from './window.ts';
import { SessionRegistrar, nodeFs, stateDirectory, type ScanResult, type SessionFs } from './sessions.ts';
import { StatusTracker, probe, restartPending, sendHeartbeat, type RequestIssue, type Status } from './status.ts';
import { CAPABILITIES, Emitter, checkCollection, checkDestination, setCollection as setCollectionSetting, setDestination as setDestinationSetting,
  type CopilotInsightsApi, type RequestCheck } from './api.ts';
import { SECRET_KEY, directAzureDestination, ingestionHost, setConnectionString } from './destination.ts';
import type { ForwarderDeps } from './forwarder.ts';

type VSCode = typeof import('vscode');
type ExtensionContext = Pick<import('vscode').ExtensionContext, 'subscriptions'>
  & Partial<Pick<import('vscode').ExtensionContext, 'globalState' | 'globalStorageUri' | 'extensionPath' | 'secrets' | 'extension'>>;
export type HostDeps = Partial<Pick<ForwarderDeps, 'spawn' | 'platform' | 'arch' | 'pid' | 'isAlive' | 'parentEnvironment'>> & {
  sessionFs?: SessionFs; homedir?: string; watch?: (directory: string, listener: () => void) => { close(): void };
};
export type { CopilotInsightsApi } from './api.ts';

const HEARTBEAT_INTERVAL_MS = 5 * 60_000;

const CONNECTION_KEYS = ['endpoint', 'authentication', 'tenantId', 'clientId', 'apiAudience'].map((key) => `copilotInsights.${key}`);

function processAlive(pid: number) {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

export async function activateWithApi(vscode: VSCode, context: ExtensionContext, fetcher: Fetcher = fetch, host: HostDeps = {}) {
  const folder = vscode.workspace.workspaceFolders?.[0];
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 90);
  status.name = 'Copilot Insights project';
  status.command = 'copilotInsights.selectProject';
  status.text = '$(project) Insights: select project';
  status.tooltip = 'No project is assumed. Select the project for this window; all chats in it share that project.';
  status.show();
  context.subscriptions.push(status);
  let connection: Connection | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  let disposed = false;
  let configurationChanged = false;
  let lastResult: Registration | undefined;

  async function readDocument(): Promise<string | undefined> {
    if (!folder) return undefined;
    try {
      const path = vscode.Uri.joinPath(folder.uri, PROJECT_PATH);
      if ((await vscode.workspace.fs.stat(path)).size > 4096) return undefined;
      const bytes = await vscode.workspace.fs.readFile(path);
      if (bytes.length > 4096) return undefined;
      return new TextDecoder().decode(bytes);
    } catch { return undefined; }
  }

  function register(interactive = false) {
    queue = queue.catch(() => {}).then(async () => {
      if (disposed || configurationChanged) return;
      try {
        const marker = markerFromDocument(await readDocument());
        const project = marker.project;
        // Direct export has no portal; register only when a portal endpoint was configured explicitly.
        const settings = vscode.workspace.getConfiguration('copilotInsights');
        const portal = !(settings.inspect<string>('forwarder.profile')?.globalValue === 'directAzure' && settings.inspect('endpoint')?.globalValue === undefined);
        if (portal) {
          connection ??= connectionSettings(settings);
          let token: string | undefined;
          if (connection.authentication === 'entra') {
            const session = await vscode.authentication.getSession('microsoft', connection.scopes,
              interactive ? { createIfNone: true } : { silent: true });
            token = session?.accessToken;
          }
          lastResult = await publishWindow(connection, vscode.env.sessionId, project, token, fetcher);
          if (disposed || configurationChanged) return;
        } else {
          lastResult = undefined;
        }
        if (lastResult?.status === 'reload-required') {
          status.text = '$(debug-restart) Insights: reload for project';
          status.command = 'copilotInsights.reloadForProject';
          status.tooltip = 'This window\'s project binding is closed. New and boundary-crossing activity is unattributed. Reload before doing more Copilot work; if the window ID is reused, close and reopen the folder.';
        } else {
          const writer = marker.source && marker.source !== PICKER_SOURCE ? `\nSet by ${marker.source}.` : '';
          status.text = project ? `$(project) Insights: ${project}` : marker.optedIn ? '$(project) Insights: no project' : '$(project) Insights: select project';
          status.command = 'copilotInsights.selectProject';
          status.tooltip = project ? `Project: ${project}${writer}\nAll chats in this window use this project. Click to select another; changing it requires a reload.`
            : marker.optedIn ? `This window opts in without a specific project; its activity is unattributed.${writer}\nClick to select a project.`
              : 'Unattributed: no project is selected. Click to select one. The first workspace folder determines this window\'s project.';
        }
      } catch (error) {
        status.text = '$(warning) Insights: registration needed';
        status.command = 'copilotInsights.publishContext';
        status.tooltip = `${(error as Error).message}\nDo not assume new activity is attributed until registration succeeds.`;
        if (interactive) void vscode.window.showWarningMessage((error as Error).message);
      }
    });
    return queue;
  }

  function invalidateWindow(reason: string, interactive = false) {
    configurationChanged = true;
    status.text = `$(debug-restart) Insights: reload for ${reason}`;
    status.command = 'copilotInsights.reloadForProject';
    status.tooltip = 'Closing the old window binding. Reload before continuing Copilot work; this window will not retarget a service or workspace.';
    queue = queue.catch(() => {}).then(async () => {
      if (disposed || !connection) return;
      try {
        const token = connection.authentication === 'entra'
          ? (await vscode.authentication.getSession('microsoft', connection.scopes, interactive ? { createIfNone: true } : { silent: true }))?.accessToken : undefined;
        await publishWindow(connection, vscode.env.sessionId, null, token, fetcher);
        if (!disposed) status.tooltip = 'The old window binding is closed or unattributed. Reload before continuing Copilot work.';
      } catch {
        if (!disposed) {
          status.text = '$(warning) Insights: close old binding';
          status.command = 'copilotInsights.publishContext';
          status.tooltip = 'The previous service could not acknowledge closing this window. Stop Copilot work, restore the connection/sign-in, and click to retry before changing workspaces or endpoints.';
        }
      }
    });
    return queue;
  }

  async function setProject(project: string | null) {
    if (!folder) { void vscode.window.showWarningMessage('Open a folder before selecting a project.'); return; }
    const directory = vscode.Uri.joinPath(folder.uri, '.copilot-insights');
    await vscode.workspace.fs.createDirectory(directory);
    const ignorePath = vscode.Uri.joinPath(directory, '.gitignore');
    try { await vscode.workspace.fs.stat(ignorePath); }
    catch { await vscode.workspace.fs.writeFile(ignorePath, new TextEncoder().encode('*\n')); }
    const document = await readDocument();
    const previous = projectFromDocument(document);
    // A person's choice always applies; other tools follow the priority rule in docs/projects.md.
    await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(folder.uri, PROJECT_PATH),
      new TextEncoder().encode(nextMarkerDocument(document, { project, source: PICKER_SOURCE, priority: PICKER_PRIORITY })));
    await register(true);
    let choice: string | undefined;
    if (lastResult?.status === 'reload-required') {
      choice = await vscode.window.showWarningMessage('The project changed. Reload this window before continuing Copilot work.', 'Reload window');
    } else if (!previous && project && lastResult?.status === 'active') {
      choice = await vscode.window.showInformationMessage(`Project set to ${project}. Reload this window so its Copilot work starts under this project.`, 'Reload window');
    }
    if (choice === 'Reload window') await vscode.commands.executeCommand('workbench.action.reloadWindow');
  }

  async function selectProject() {
    if (!folder) { void vscode.window.showWarningMessage('Open a folder before selecting a project.'); return; }
    const project = await vscode.window.showInputBox({
      title: 'Copilot Insights: project for this window', value: projectFromDocument(await readDocument()) ?? '', ignoreFocusOut: true,
      prompt: 'A project ID such as contoso.alpha, or "unspecified" to opt in without a project. Only this ID and the window ID are registered.',
      validateInput: (value) => identifier.test(value) ? undefined : 'Use 1-128 letters, digits, dots, underscores, or hyphens, starting with a letter or digit.',
    });
    if (project) await setProject(project);
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('copilotInsights.selectProject', selectProject),
    vscode.commands.registerCommand('copilotInsights.clearProject', () => setProject(null)),
    vscode.commands.registerCommand('copilotInsights.publishContext', () => configurationChanged ? invalidateWindow('pending change', true) : register(true)),
    vscode.commands.registerCommand('copilotInsights.reloadForProject', () => vscode.commands.executeCommand('workbench.action.reloadWindow')),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (CONNECTION_KEYS.some((key) => event.affectsConfiguration(key))) return invalidateWindow('settings');
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => invalidateWindow('workspace')),
  );
  let markerChanged = () => {};
  if (folder) {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, PROJECT_PATH));
    const changed = () => { void register(); markerChanged(); };
    context.subscriptions.push(watcher, watcher.onDidCreate(changed), watcher.onDidChange(changed), watcher.onDidDelete(changed));
  }
  const timer = setInterval(() => { void register(); }, 30_000);
  timer.unref?.();
  context.subscriptions.push({ dispose() { disposed = true; clearInterval(timer); } });
  await register();

  let collection: Collection | undefined;
  let windowState: WindowRegistration | undefined;
  let sessionState: ScanResult | undefined;
  const version = String(context.extension?.packageJSON?.version ?? '0.0.0');
  const tracker = new StatusTracker(version);
  let current: Status = tracker.compute(undefined, {}, false);
  const statusChanged = new Emitter();
  let lastHeartbeat = 0;

  if (context.globalState && context.globalStorageUri) {
    const registrar = new WindowRegistrar(vscode.env.sessionId, Math.round(performance.timeOrigin), markerFromDocument(await readDocument()), fetcher);
    const sessions = new SessionRegistrar(vscode.env.sessionId, folder?.uri?.fsPath, {
      fs: host.sessionFs ?? nodeFs, fetcher, now: Date.now, platform: host.platform ?? process.platform, startedAt: Date.now() });
    let watcher: { directory: string; close(): void } | undefined;
    let watchTimer: ReturnType<typeof setTimeout> | undefined;
    const watchSessions = (directory: string) => {
      if (watcher?.directory === directory) return;
      watcher?.close();
      watcher = undefined;
      try {
        // Watchers miss events on some file systems; the 30-second evaluation rescans anyway.
        const watch = host.watch ?? ((target: string, listener: () => void) => require('node:fs').watch(target, listener));
        const handle = watch(directory, () => {
          clearTimeout(watchTimer);
          watchTimer = setTimeout(() => { void collection?.refresh(); }, 1000);
          watchTimer.unref?.();
        });
        watcher = { directory, close: () => handle.close() };
      } catch {}
    };
    const scopeOf = () => machineSetting<string>(vscode.workspace.getConfiguration('copilotInsights'), 'collection.scope').value === 'projectWindows' ? 'projectWindows' : 'allWindows';
    const afterEvaluation = async (snapshot: CollectionSnapshot) => {
      const forwarding = snapshot.lifecycle.state === 'applied' && !!snapshot.forwarder && snapshot.forwarder.role !== 'down';
      const gated = forwarding && scopeOf() === 'projectWindows';
      const token = await collection?.supervisor.controlToken();
      const marker = markerFromDocument(await readDocument());
      windowState = gated && token ? await registrar.sync(marker, token) : await registrar.clear(token);
      if (gated && token) {
        const directory = stateDirectory(vscode.workspace.getConfiguration('copilotInsights'), host.homedir);
        sessionState = await sessions.scan(directory, token, snapshot.forwarder?.role === 'leader');
        if (sessionState === 'ok') watchSessions(directory);
      } else {
        await sessions.clear(token);
        sessionState = undefined;
      }
      const probes = { ...(forwarding ? await probe(fetcher, gated ? token : undefined) : {}), gated, sessionState, hostStartedAt: Math.round(performance.timeOrigin) };
      const next = tracker.compute(snapshot, probes, marker.optedIn);
      // Once the Agent Host is known to run with the written settings, stop asking for a restart.
      if (snapshot.agentHostWrittenAt && forwarding && !restartPending(snapshot, probes)) await context.globalState?.update(AGENT_HOST_WRITTEN_AT_KEY, undefined);
      const changed = next.state !== current.state || next.reason !== current.reason;
      current = next;
      if (changed) statusChanged.fire();
      if (forwarding && (changed || Date.now() - lastHeartbeat >= HEARTBEAT_INTERVAL_MS)
        && await sendHeartbeat(fetcher, snapshot.settings.port, current, vscode.env.sessionId)) lastHeartbeat = Date.now();
    };
    const hooks: CollectionHooks = {
      destination: async (configuration) => machineSetting<string>(configuration, 'forwarder.profile').value === 'directAzure'
        ? directAzureDestination(configuration, context.secrets) : upstreamDestination(configuration),
      extend: (_configuration, config) => ({ ...config, overlays: [...config.overlays, ...(scopeOf() === 'projectWindows' ? ['windowgate.yaml'] : []), 'telemetry.yaml'] }),
      verifyGate: (token) => gateAvailable(fetcher, token),
      changed: afterEvaluation,
    };
    collection = new Collection(vscode, context.globalState, {
      storagePath: context.globalStorageUri.fsPath, extensionPath: context.extensionPath ?? '', fetch: fetcher,
      spawn: host.spawn ?? ((command, args, options) => require('node:child_process').spawn(command, args, options)),
      platform: host.platform ?? process.platform, arch: host.arch ?? process.arch, pid: host.pid ?? process.pid,
      isAlive: host.isAlive ?? processAlive, parentEnvironment: host.parentEnvironment ?? process.env,
    }, hooks);
    const active = collection;
    markerChanged = () => { void active.refresh(); };
    const collectionTimer = setInterval(() => { void active.refresh(); }, 30_000);
    collectionTimer.unref?.();
    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((event) => { if (COLLECTION_SECTIONS.some((section) => event.affectsConfiguration(section))) void active.refresh(); }),
      vscode.env.onDidChangeTelemetryEnabled(() => { void active.refresh(); }),
      // Copilot registers its settings only after sign-in, which shows up as an extension change.
      ...(vscode.extensions?.onDidChange ? [vscode.extensions.onDidChange(() => { void active.refresh(); })] : []),
      ...(context.secrets?.onDidChange ? [context.secrets.onDidChange((event) => { if (event.key === SECRET_KEY) void active.refresh(); })] : []),
      { dispose() { clearInterval(collectionTimer); clearTimeout(watchTimer); watcher?.close(); void active.dispose(); } },
    );
    await active.refresh();
  }

  const globalState = context.globalState;
  const output = vscode.window.createOutputChannel?.('Copilot Insights');
  if (output) context.subscriptions.push(output);
  let requestIssue: RequestIssue | undefined;
  /** Records a refused request (field names only) or clears the writer's earlier one; either way listeners hear of it. */
  const recordRequest = (writer: unknown, refused: RequestCheck | undefined) => {
    const name = typeof writer === 'string' && identifier.test(writer) ? writer : undefined;
    if (refused) {
      requestIssue = { ...(name ? { writer: name } : {}), result: refused.result, fields: refused.fields, at: Date.now() };
      output?.appendLine(`API request from ${name ?? 'a writer that is not an identifier'} was ${refused.result}: ${refused.fields.join(', ')}. Nothing was written.`);
      statusChanged.fire();
    } else if (requestIssue && name && requestIssue.writer === name) {
      requestIssue = undefined;
      statusChanged.fire();
    }
  };
  const api: CopilotInsightsApi = {
    apiVersion: 1,
    capabilities: CAPABILITIES,
    getStatus: () => ({ ...current, ...(current.dropped ? { dropped: { ...current.dropped } } : {}), ...(current.skippedSettings ? { skippedSettings: [...current.skippedSettings] } : {}),
      ...(requestIssue ? { lastRequestIssue: { ...requestIssue, fields: [...requestIssue.fields] } } : {}) }),
    onDidChangeStatus: statusChanged.event,
    async setCollection(change, writer) {
      const refused = checkCollection(change, writer);
      recordRequest(writer, refused);
      if (refused) return refused.result;
      if (!globalState) throw new Error('Collection is not available in this host.');
      const result = await setCollectionSetting(() => vscode.workspace.getConfiguration('copilotInsights'), globalState, vscode.ConfigurationTarget.Global, change, writer);
      await collection?.refresh();
      return result;
    },
    async setDestination(destination, writer) {
      const refused = checkDestination(destination, writer);
      recordRequest(writer, refused);
      if (refused) return refused.result;
      if (!globalState || !context.secrets) throw new Error('Collection is not available in this host.');
      const result = await setDestinationSetting({
        configuration: () => vscode.workspace.getConfiguration('copilotInsights'), memento: globalState, target: vscode.ConfigurationTarget.Global,
        secrets: context.secrets, notify: (message) => { void vscode.window.showInformationMessage(message); },
      }, destination, writer);
      await collection?.refresh();
      return result;
    },
  };
  context.subscriptions.push(vscode.commands.registerCommand('copilotInsights.showStatus', () => {
    const { state, reason, destination } = api.getStatus();
    void vscode.window.showInformationMessage(`Copilot Insights collection: ${state}${reason ? ` (${reason})` : ''}${destination ? `, exporting to ${destination}` : ''}.`);
  }), vscode.commands.registerCommand('copilotInsights.setDirectAzureConnection', async () => {
    const value = await vscode.window.showInputBox({
      title: 'Copilot Insights: Application Insights connection string', password: true, ignoreFocusOut: true,
      prompt: 'Stored in VS Code secret storage on this machine and passed only to the local forwarder.',
      validateInput: (input) => ingestionHost(input) ? undefined : 'Paste a connection string with an InstrumentationKey and an HTTPS IngestionEndpoint.',
    });
    if (value && context.secrets && globalState) {
      await setConnectionString(context.secrets, globalState, value, 'user', (message) => { void vscode.window.showInformationMessage(message); });
      await collection?.refresh();
    }
  }), vscode.commands.registerCommand('copilotInsights.clearDirectAzureConnection', async () => {
    if (!context.secrets || !globalState) return;
    await setConnectionString(context.secrets, globalState, null, 'user', () => {});
    await collection?.refresh();
  }));
  return { register, setProject, readProject: async () => projectFromDocument(await readDocument()), collection, windowState: () => windowState, sessionState: () => sessionState, api };
}

/** Other extensions receive only the versioned API. */
export async function activate(context: ExtensionContext): Promise<CopilotInsightsApi> { return (await activateWithApi(require('vscode'), context)).api; }