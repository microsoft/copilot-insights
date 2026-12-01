// Ties the collection settings, the lifecycle, and the forwarder supervisor together for one window.
import { Lifecycle, OTEL_SECTION, collectionSettings, evaluate, machineSetting, type CollectionSettings, type CollectionState, type Memento } from './lifecycle.ts';
import { ForwarderSupervisor, type ForwarderConfig, type ForwarderDeps, type ForwarderRole } from './forwarder.ts';

type VSCode = typeof import('vscode');
type Reader = Pick<import('vscode').WorkspaceConfiguration, 'inspect' | 'get'>;

export interface CollectionSnapshot {
  settings: CollectionSettings;
  lifecycle: CollectionState;
  forwarder?: ForwarderRole;
  /** The destination host (central collector or ingestion host), never a credential. */
  destinationHost?: string;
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
  /** Called after every evaluation; the refresh waits for it. */
  changed?(snapshot: CollectionSnapshot): Promise<unknown> | unknown;
}

export class Collection {
  private queue: Promise<unknown> = Promise.resolve();
  private snapshot: CollectionSnapshot | undefined;
  private promptedReload = false;
  private disposed = false;
  readonly supervisor: ForwarderSupervisor;
  readonly lifecycle: Lifecycle;
  private readonly vscode: VSCode;
  private readonly hooks: CollectionHooks;
  private readonly environment: Record<string, string | undefined>;

  constructor(vscode: VSCode, memento: Memento, deps: ForwarderDeps, hooks: CollectionHooks) {
    this.vscode = vscode;
    this.hooks = hooks;
    this.environment = deps.parentEnvironment;
    this.lifecycle = new Lifecycle(() => vscode.workspace.getConfiguration(OTEL_SECTION), memento, vscode.ConfigurationTarget.Global);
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
    const lifecycle = await evaluate(this.lifecycle, () => vscode.workspace.getConfiguration(OTEL_SECTION), {
      settings, telemetryEnabled: vscode.env.isTelemetryEnabled !== false, destinationConfigured: !!destination, environment: this.environment,
    });
    let forwarder: ForwarderRole | undefined;
    if (lifecycle.state === 'applied' && destination) {
      let config: ForwarderConfig = {
        port: settings.port, profileFile: destination.profileFile, overlays: [...(destination.overlays ?? [])], environment: { ...destination.environment },
        downloadBaseUrl: machineSetting<string>(configuration, 'forwarder.downloadBaseUrl').value,
        executablePath: machineSetting<string>(configuration, 'forwarder.executablePath').value || undefined,
      };
      if (this.hooks.extend) config = await this.hooks.extend(configuration, config);
      const key = agentNameKey(configuration);
      if (key) config = { ...config, environment: { ...config.environment, CI_AGENT_NAME_KEY: key } };
      forwarder = await this.supervisor.tick(config);
      if (lifecycle.wrote.length && !this.promptedReload) {
        this.promptedReload = true;
        void vscode.window.showInformationMessage('Copilot Insights turned on Copilot\'s OpenTelemetry export. Reload VS Code windows for Copilot to start exporting.', 'Reload Window')
          .then((choice) => choice === 'Reload Window' ? vscode.commands.executeCommand('workbench.action.reloadWindow') : undefined);
      }
    } else {
      // An environment conflict in this window stops only this window; settings other windows use stay as they are.
      await this.supervisor.stop();
    }
    this.snapshot = { settings, lifecycle, forwarder, ...(destination?.host ? { destinationHost: destination.host } : {}), checkedAt: Date.now() };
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
export const COLLECTION_SECTIONS = ['copilotInsights.collection', 'copilotInsights.forwarder', 'copilotInsights.directAzure', 'copilotInsights.agentNames', 'copilotInsights.identityMap', OTEL_SECTION];
