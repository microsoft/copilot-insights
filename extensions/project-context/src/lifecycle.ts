// Collection lifecycle: turns Copilot's OpenTelemetry export on and off safely, like scripts/setup-client.ps1.
// Fills only unset keys at user scope, remembers exactly what it wrote, and never overwrites a user's own setup.
import type { ConfigurationTarget, WorkspaceConfiguration } from 'vscode';
import { trimEnd } from './context.ts';

export const OTEL_SECTION = 'github.copilot.chat.otel';
export const WRITTEN_KEY = 'copilotInsights.lifecycle.written';
/** The Agent Host's own export settings; it ignores github.copilot.chat.otel.* and reads these only when VS Code starts. */
export const AGENT_HOST_SECTION = 'chat.agentHost.otel';
export const AGENT_HOST_WRITTEN_KEY = 'copilotInsights.lifecycle.written.agentHost';
export const NULL_DEVICES = new Set(['/dev/null', 'NUL', '\\\\.\\NUL', '\\\\.\\nul', 'nul']);

export type ConflictReason = 'endpoint' | 'exporter' | 'protocol' | 'explicit-off' | 'environment' | 'forwarder-ungated';
export type CollectionState =
  | { state: 'disabled'; reason?: 'setting' | 'telemetry-off' | 'no-destination' | 'copilot-not-ready' }
  | { state: 'opted-out' }
  | { state: 'policy-off' }
  | { state: 'conflict'; reason: ConflictReason }
  | { state: 'applied'; wrote: string[]; captureOn: boolean; skipped?: string[] };

export interface Written { value: unknown; at: number }
export interface Memento { get<T>(key: string): T | undefined; update(key: string, value: unknown): Thenable<void> }
export type OtelConfiguration = Pick<WorkspaceConfiguration, 'inspect' | 'update'>;

export interface CollectionSettings {
  enabled: boolean;
  optOut: boolean;
  /** A policy or managed value turns collection off; the API cannot change it. */
  policyOff: boolean;
  /** A policy or managed value is present for enabled or optOut. */
  policyPresent: boolean;
  port: number;
}

type Reader = Pick<WorkspaceConfiguration, 'inspect' | 'get'>;

/** Reads a machine setting from user scope only; a differing effective value means a policy or managed value. */
export function machineSetting<T>(configuration: Reader, key: string): { value: T; policy: boolean } {
  const inspected = configuration.inspect<T>(key);
  const user = (inspected?.globalValue ?? inspected?.defaultValue) as T;
  const effective = configuration.get<T>(key);
  const policy = effective !== undefined && JSON.stringify(effective) !== JSON.stringify(user);
  return { value: policy ? effective as T : user, policy };
}

export function collectionSettings(configuration: Reader): CollectionSettings {
  const enabled = machineSetting<boolean>(configuration, 'collection.enabled');
  const optOut = machineSetting<boolean>(configuration, 'collection.optOut');
  const port = machineSetting<number>(configuration, 'forwarder.port').value;
  return {
    enabled: enabled.value === true, optOut: optOut.value === true,
    policyOff: (enabled.policy && enabled.value !== true) || (optOut.policy && optOut.value === true),
    policyPresent: enabled.policy || optOut.policy,
    port: Number.isInteger(port) && port > 1024 && port < 65536 ? port : 4319,
  };
}

export function desiredSettings(port: number): Record<string, unknown> {
  return {
    enabled: true,
    exporterType: 'otlp-http',
    otlpEndpoint: `http://127.0.0.1:${port}`,
    captureContent: false,
    captureIdentity: false,
  };
}

const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
const sameEndpoint = (left: unknown, right: string) => typeof left === 'string' && trimEnd(left) === trimEnd(right);

/**
 * Environment variables that would redirect or change Copilot's export in this window. Copilot Chat itself sets
 * OTEL_EXPORTER_OTLP_ENDPOINT (to its configured endpoint) and COPILOT_OTEL_FILE_EXPORTER_PATH (to the null device)
 * in the extension host it shares with other extensions; those are not a user's setup.
 */
export function environmentConflicts(environment: Record<string, string | undefined>, configuredEndpoint: unknown): string[] {
  return Object.keys(environment).filter((name) => {
    if (!/^(COPILOT_OTEL_|OTEL_EXPORTER_OTLP_)/i.test(name)) return false;
    const value = environment[name] ?? '';
    const upper = name.toUpperCase();
    if (upper === 'COPILOT_OTEL_FILE_EXPORTER_PATH' && NULL_DEVICES.has(value)) return false;
    if (upper === 'OTEL_EXPORTER_OTLP_ENDPOINT' && typeof configuredEndpoint === 'string' && sameEndpoint(value, configuredEndpoint)) return false;
    if (upper === 'COPILOT_OTEL_EXPORTER_TYPE' && value === 'otlp-http') return false;
    if (upper === 'COPILOT_OTEL_ENABLED' && value === 'true') return false;
    return true;
  }).sort();
}

export class Lifecycle {
  private readonly configuration: () => OtelConfiguration;
  private readonly memento: Memento;
  private readonly target: ConfigurationTarget;
  private readonly now: () => number;
  private readonly writtenKey: string;
  private readonly skipUnwritable: boolean;

  /**
   * With `skipUnwritable`, a key VS Code does not let users write (unregistered, or policy-only such as the Agent
   * Host's captureIdentity) is skipped and reported instead of stopping; only a missing `enabled` key means not ready.
   */
  constructor(configuration: () => OtelConfiguration, memento: Memento, target: ConfigurationTarget, now: () => number = Date.now, writtenKey = WRITTEN_KEY,
    skipUnwritable = false) {
    this.configuration = configuration;
    this.memento = memento;
    this.target = target;
    this.now = now;
    this.writtenKey = writtenKey;
    this.skipUnwritable = skipUnwritable;
  }

  written(): Record<string, Written> { return { ...(this.memento.get<Record<string, Written>>(this.writtenKey) ?? {}) }; }

  /** Conflicts in the user's settings that the companion must never overwrite. */
  settingsConflict(port: number): ConflictReason | undefined {
    const configuration = this.configuration();
    const written = this.written();
    const current = (key: string) => configuration.inspect(key)?.globalValue;
    const ours = (key: string) => key in written && same(current(key), written[key].value);
    const exporter = current('exporterType');
    if (exporter !== undefined && exporter !== 'otlp-http' && !ours('exporterType')) return exporter === 'otlp-grpc' ? 'protocol' : 'exporter';
    const endpoint = current('otlpEndpoint');
    if (endpoint !== undefined && !sameEndpoint(endpoint, desiredSettings(port).otlpEndpoint as string) && !ours('otlpEndpoint')) return 'endpoint';
    if (current('enabled') === false && !ours('enabled')) return 'explicit-off';
    return undefined;
  }

  /** Writes the unset keys. Call only when collection should be on and there is no conflict. */
  async apply(port: number): Promise<CollectionState> {
    const configuration = this.configuration();
    const written = this.written();
    const wrote: string[] = [];
    const skipped: string[] = [];
    let captureOn = false;
    const notReady = async (): Promise<CollectionState> => {
      await this.memento.update(this.writtenKey, Object.keys(written).length ? written : undefined);
      return { state: 'disabled', reason: 'copilot-not-ready' };
    };
    if (this.skipUnwritable && configuration.inspect('enabled') === undefined) return notReady();
    for (const [key, value] of Object.entries(desiredSettings(port))) {
      const inspected = configuration.inspect(key);
      if (this.skipUnwritable && inspected === undefined) { skipped.push(key); continue; }
      const current = inspected?.globalValue;
      const ours = key in written && same(current, written[key].value);
      if (key in written && !ours) delete written[key];
      // Unset keys are filled; a key that still holds what the companion wrote follows a changed value (such as the port).
      if (current === undefined || (ours && !same(current, value))) {
        try {
          await configuration.update(key, value, this.target);
        } catch {
          if (this.skipUnwritable && key !== 'enabled') { skipped.push(key); continue; }
          // In a fresh profile Copilot registers its settings only after sign-in; writing an unregistered key throws.
          return notReady();
        }
        written[key] = { value, at: this.now() };
        wrote.push(key);
      } else if ((key === 'captureContent' || key === 'captureIdentity') && current === true) {
        captureOn = true;
      }
    }
    await this.memento.update(this.writtenKey, written);
    return { state: 'applied', wrote, captureOn, ...(skipped.length ? { skipped } : {}) };
  }

  /** Removes only keys that still hold the value the companion wrote; a changed value now belongs to the user. */
  async undo(): Promise<string[]> {
    const configuration = this.configuration();
    const written = this.written();
    const removed: string[] = [];
    if (!Object.keys(written).length) return removed;
    for (const [key, record] of Object.entries(written)) {
      if (same(configuration.inspect(key)?.globalValue, record.value)) {
        await configuration.update(key, undefined, this.target);
        removed.push(key);
      }
    }
    await this.memento.update(this.writtenKey, undefined);
    return removed;
  }
}

export interface EvaluateInput {
  settings: CollectionSettings;
  telemetryEnabled: boolean;
  destinationConfigured: boolean;
  environment: Record<string, string | undefined>;
  /**
   * Called when collection could be applied, before any setting is written. Returning a state stops here (for
   * example when the forwarder cannot be confirmed); the companion's earlier writes are then undone.
   */
  ready?(): Promise<CollectionState | undefined>;
}

/**
 * One evaluation of the lifecycle. Settings conflicts and the window's own environment stop participation without
 * touching settings other windows rely on; opt-out, policy, disabling, or telemetry off undo what the companion wrote.
 */
export async function evaluate(lifecycle: Lifecycle, configuration: () => OtelConfiguration, input: EvaluateInput): Promise<CollectionState> {
  const { settings } = input;
  const off: CollectionState | undefined = settings.policyOff ? { state: 'policy-off' }
    : settings.optOut ? { state: 'opted-out' }
      : !settings.enabled ? { state: 'disabled', reason: 'setting' }
        : !input.telemetryEnabled ? { state: 'disabled', reason: 'telemetry-off' } : undefined;
  if (off) { await lifecycle.undo(); return off; }
  if (!input.destinationConfigured) { await lifecycle.undo(); return { state: 'disabled', reason: 'no-destination' }; }
  const conflict = lifecycle.settingsConflict(settings.port);
  if (conflict) return { state: 'conflict', reason: conflict };
  const configuredEndpoint = configuration().inspect('otlpEndpoint')?.globalValue ?? desiredSettings(settings.port).otlpEndpoint;
  if (environmentConflicts(input.environment, configuredEndpoint).length) return { state: 'conflict', reason: 'environment' };
  const stop = await input.ready?.();
  if (stop) { await lifecycle.undo(); return stop; }
  return lifecycle.apply(settings.port);
}
