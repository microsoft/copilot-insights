// Ties the collection settings, the lifecycle, and the forwarder supervisor together for one window.
import { AGENT_HOST_SECTION, AGENT_HOST_WRITTEN_KEY, Lifecycle, OTEL_SECTION, collectionSettings, evaluate, machineSetting, type CollectionSettings, type CollectionState, type Memento } from './lifecycle.ts';

/** When the companion last wrote Agent Host settings; the Agent Host reads them only when VS Code starts. */
export const AGENT_HOST_WRITTEN_AT_KEY = 'copilotInsights.lifecycle.agentHostWrittenAt';
import { ForwarderSupervisor, type ForwarderConfig, type ForwarderDeps, type ForwarderRole } from './forwarder.ts';

type VSCode = typeof import('vscode');
type Reader = Pick<import('vscode').WorkspaceConfiguration, 'inspect' | 'get'>;

export interface CollectionSnapshot {
  settings: CollectionSettings;
  lifecycle: CollectionState;
  forwarder?: ForwarderRole;
  /** The destination host (central collector or ingestion host), never a credential. */
  destinationHost?: string;
  /** The Agent Host settings section, when this VS Code has one. */
  agentHost?: CollectionState;
  /** When the companion wrote Agent Host settings that VS Code has not necessarily read yet. */
  agentHostWrittenAt?: number;
  checkedAt: number;
}

export interface Destination { profileFile: string; overlays?: string[]; environment: Record<string, string>; host?: string }

/** The upstream (central collector) destination, or undefined when it is not configured or invalid. */
export function upstreamDestination(configuration: Reader): Destination | undefined {
  const endpoint = machineSetting<string>(configuration, 'forwarder.upstreamEndpoint').value;
  const scope = machineSetting<string>(configuration, 'forwarder.upstreamScope').value;
  if (!endpoint || !scope || !/^(api|https):\/\/\S+$/.test(scope)) return undefined;
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return undefined;
  } catch { return undefined; }
  return { profileFile: 'forwarder.yaml', host: new URL(endpoint).hostname, environment: { CI_UPSTREAM_ENDPOINT: endpoint, CI_UPSTREAM_SCOPE: scope, AZURE_TOKEN_CREDENTIALS: 'AzureCLICredential' } };
}

/** The agent-name key, when valid: 16-128 letters and digits, so it can be placed in the collector's OTTL statement. */
export function agentNameKey(configuration: Reader): string | undefined {
  const key = machineSetting<string>(configuration, 'agentNames.hashKey').value;
  return typeof key === 'string' && /^[A-Za-z0-9]{16,128}$/.test(key) ? key : undefined;
}

export interface CollectionHooks {
  /** The destination for the selected profile; extended by other profiles. */
  destination(configuration: Reader): Promise<Destination | undefined>;
  /** Extra overlays and environment for the forwarder (window gate, agent-name key). */
  extend?(configuration: Reader, config: ForwarderConfig): Promise<ForwarderConfig> | ForwarderConfig;
  /** Confirms a running forwarder's window gate through its control API; required to follow a gated forwarder. */
  verifyGate?(token: string | undefined): Promise<boolean>;
  /** Called after every evaluation; the refresh waits for it. */
  changed?(snapshot: CollectionSnapshot): Promise<unknown> | unknown;
}

export class Collection {
  private queue: Promise<unknown> = Promise.resolve();
  private snapshot: CollectionSnapshot | undefined;
  private disposed = false;
  readonly supervisor: ForwarderSupervisor;
  readonly lifecycle: Lifecycle;
  readonly agentHost: Lifecycle;
  private readonly memento: Memento;
  private readonly vscode: VSCode;
  private readonly hooks: CollectionHooks;
  private readonly environment: Record<string, string | undefined>;

  constructor(vscode: VSCode, memento: Memento, deps: ForwarderDeps, hooks: CollectionHooks) {
    this.vscode = vscode;
    this.hooks = hooks;
    this.environment = deps.parentEnvironment;
    this.memento = memento;
    this.lifecycle = new Lifecycle(() => vscode.workspace.getConfiguration(OTEL_SECTION), memento, vscode.ConfigurationTarget.Global);
    this.agentHost = new Lifecycle(() => vscode.workspace.getConfiguration(AGENT_HOST_SECTION), memento, vscode.ConfigurationTarget.Global,
      Date.now, AGENT_HOST_WRITTEN_KEY, true);
    this.supervisor = new ForwarderSupervisor(deps);
  }

  current() { return this.snapshot; }

  /** Re-evaluates collection; calls are serialized. */
  refresh(): Promise<CollectionSnapshot | undefined> {
    const run = this.queue.catch(() => {}).then(() => this.disposed ? undefined : this.evaluateOnce());
    this.queue = run;
    return run;
  }

  private async evaluateOnce(): Promise<CollectionSnapshot> {
    const { vscode } = this;
    const configuration = vscode.workspace.getConfiguration('copilotInsights');
    const settings = collectionSettings(configuration);
    const destination = settings.enabled && !settings.optOut && !settings.policyOff ? await this.hooks.destination(configuration) : undefined;
    let forwarder: ForwarderRole | undefined;
    // The forwarder is started (or found) and, when gated, confirmed before any Copilot setting is written.
    const ready = async (): Promise<CollectionState | undefined> => {
      if (!destination) return undefined;
      let config: ForwarderConfig = {
        port: settings.port, profileFile: destination.profileFile, overlays: [...(destination.overlays ?? [])], environment: { ...destination.environment },
        downloadBaseUrl: machineSetting<string>(configuration, 'forwarder.downloadBaseUrl').value,
        executablePath: machineSetting<string>(configuration, 'forwarder.executablePath').value || undefined,
      };
      if (this.hooks.extend) config = await this.hooks.extend(configuration, config);
      const key = agentNameKey(configuration);
      if (key) config = { ...config, environment: { ...config.environment, CI_AGENT_NAME_KEY: key } };
      // The forwarder starts before any endpoint is written, so the first exports find it listening.
      forwarder = await this.supervisor.tick(config);
      // A follower cannot know how another process started the forwarder; a gated configuration must prove its gate.
      if (forwarder.role === 'follower' && config.overlays.includes('windowgate.yaml') && !await this.hooks.verifyGate?.(await this.supervisor.controlToken())) {
        sharedStop = true;
        return { state: 'conflict', reason: 'forwarder-ungated' };
      }
      const agentHostConflict = agentHostAvailable ? this.agentHost.settingsConflict(settings.port) : undefined;
      if (agentHostConflict) return { state: 'conflict', reason: agentHostConflict };
      return undefined;
    };
    // Current VS Code runs chats in the Agent Host, which exports only through its own settings section.
    const agentHostAvailable = vscode.workspace.getConfiguration(AGENT_HOST_SECTION).inspect('enabled')?.defaultValue !== undefined;
    let sharedStop = false;
    let lifecycle = await evaluate(this.lifecycle, () => vscode.workspace.getConfiguration(OTEL_SECTION), {
      settings, telemetryEnabled: vscode.env.isTelemetryEnabled !== false, destinationConfigured: !!destination, environment: this.environment, ready,
    });
    let agentHost: CollectionState | undefined;
    if (lifecycle.state === 'applied') {
      if (agentHostAvailable) {
        agentHost = await this.agentHost.apply(settings.port);
        if (agentHost.state === 'applied' && agentHost.wrote.length) {
          await this.memento.update(AGENT_HOST_WRITTEN_AT_KEY, Date.now());
          void vscode.window.showInformationMessage('Copilot Insights changed the Agent Host\'s export settings. Quit and reopen VS Code for them to take effect.', 'Quit VS Code')
            .then((choice) => choice === 'Quit VS Code' ? vscode.commands.executeCommand('workbench.action.quit') : undefined);
        } else if (agentHost.state !== 'applied') {
          lifecycle = agentHost;
        }
      }
      if (lifecycle.state === 'applied' && lifecycle.wrote.length) {
        void vscode.window.showInformationMessage('Copilot Insights changed Copilot\'s OpenTelemetry export settings. Reload VS Code windows for Copilot to use them.', 'Reload Window')
          .then((choice) => choice === 'Reload Window' ? vscode.commands.executeCommand('workbench.action.reloadWindow') : undefined);
      }
    } else if (lifecycle.state === 'disabled' && lifecycle.reason === 'copilot-not-ready') {
      // Copilot has not registered its settings yet (before sign-in); keep the forwarder and retry on the next change.
    } else {
      // Opt-out, policy, disabling, telemetry off, no destination, or a forwarder without the gate undo both sections.
      // A conflict in the user's own settings or this window's environment leaves the shared settings as they are.
      if ((lifecycle.state !== 'conflict' || sharedStop) && (await this.agentHost.undo()).length) {
        await this.memento.update(AGENT_HOST_WRITTEN_AT_KEY, undefined);
      }
      await this.supervisor.stop();
      if (lifecycle.state !== 'conflict' || lifecycle.reason !== 'forwarder-ungated') forwarder = undefined;
    }
    const agentHostWrittenAt = this.memento.get<number>(AGENT_HOST_WRITTEN_AT_KEY);
    this.snapshot = { settings, lifecycle, forwarder, ...(destination?.host ? { destinationHost: destination.host } : {}),
      ...(agentHost ? { agentHost } : {}), ...(agentHostWrittenAt ? { agentHostWrittenAt } : {}), checkedAt: Date.now() };
    await this.hooks.changed?.(this.snapshot);
    return this.snapshot;
  }
  async dispose() {
    this.disposed = true;
    await this.queue.catch(() => {});
    await this.supervisor.stop();
  }
}

/** Configuration changes that require re-evaluating collection. */
export const COLLECTION_SECTIONS = ['copilotInsights.collection', 'copilotInsights.forwarder', 'copilotInsights.directAzure', 'copilotInsights.agentNames',
  'copilotInsights.identityMap', 'copilotInsights.sessions', OTEL_SECTION, AGENT_HOST_SECTION];
