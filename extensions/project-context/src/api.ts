// The API other extensions get from this extension's activate(): read the status and change collection for a user.
import type { Status } from './status.ts';
import { identifier } from './context.ts';
import { machineSetting, type Memento } from './lifecycle.ts';

export const WRITERS_KEY = 'copilotInsights.api.writers';

export interface Disposable { dispose(): unknown }
export type Event<T> = (listener: (value: T) => unknown) => Disposable;

/** A change requested by another extension. `null` clears a value that the same writer set. */
export interface CollectionChange { enabled?: boolean | null; optOut?: boolean | null }
export type SetResult = 'applied' | 'policy' | 'user-set';

export interface CopilotInsightsApi {
  readonly apiVersion: 1;
  getStatus(): Status;
  readonly onDidChangeStatus: Event<void>;
  /**
   * Writes copilotInsights.collection.enabled/optOut at user scope on behalf of `writer` (an identifier such as an
   * extension ID). Returns 'policy' when a policy or managed value controls the setting, 'user-set' when the user set
   * the value directly (it is left alone), and 'applied' otherwise.
   */
  setCollection(change: CollectionChange, writer: string): Promise<SetResult>;
  /**
   * Selects the direct Azure Monitor profile (copilotInsights.forwarder.profile = directAzure, with the same writer and
   * policy rules as setCollection) and stores the connection string in SecretStorage on behalf of `writer`. With
   * `connectionString: null`, clears the connection string and the profile value this writer set. The first time a
   * writer sets a destination, or when a different writer or host replaces it, the user is notified with the writer
   * and the ingestion host. A profile the user or a policy chose is left alone ('user-set' or 'policy') and the
   * connection string is then not stored. Throws for a malformed or non-HTTPS connection string.
   */
  setDestination(destination: DestinationChange, writer: string): Promise<SetResult>;
}

export interface DestinationChange { profile: 'directAzure'; connectionString: string | null }

export class Emitter {
  private readonly listeners = new Set<(value: void) => unknown>();
  readonly event: Event<void> = (listener) => {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  };
  fire() { for (const listener of [...this.listeners]) { try { listener(); } catch {} } }
}

type Configuration = Pick<import('vscode').WorkspaceConfiguration, 'inspect' | 'get' | 'update'>;
interface WriterRecord { writer: string; value: unknown }
type Target = import('vscode').ConfigurationTarget;

/**
 * Writes (or with null, clears) one machine setting at user scope for `writer`, recording provenance in `records`. A
 * value the user set directly is theirs; one another writer set may be replaced; only the writer that set a value may
 * clear it; a policy or managed value is never changed.
 */
export async function setOwned(configuration: () => Configuration, records: Record<string, WriterRecord>, target: Target, key: string, wanted: unknown,
  writer: string): Promise<SetResult> {
  const settings = configuration();
  if (machineSetting<unknown>(settings, key).policy) return 'policy';
  const current = settings.inspect<unknown>(key)?.globalValue;
  const record = records[key];
  const ownedByWriter = record !== undefined && JSON.stringify(record.value) === JSON.stringify(current);
  if (record && !ownedByWriter) delete records[key];
  if (wanted === null) {
    if (ownedByWriter && record.writer === writer) {
      await settings.update(key, undefined, target);
      delete records[key];
      return 'applied';
    }
    return current === undefined ? 'applied' : 'user-set';
  }
  if (current !== undefined && !ownedByWriter) return JSON.stringify(current) === JSON.stringify(wanted) ? 'applied' : 'user-set';
  if (JSON.stringify(current) !== JSON.stringify(wanted)) {
    await settings.update(key, wanted, target);
    // A policy equal to the default is invisible beforehand; if the write has no effect, a policy controls the setting.
    if (JSON.stringify(configuration().get(key)) !== JSON.stringify(wanted)) {
      await settings.update(key, current, target);
      return 'policy';
    }
  }
  records[key] = { writer, value: wanted };
  return 'applied';
}

export const combine = (outcomes: SetResult[]): SetResult => outcomes.includes('policy') ? 'policy' : outcomes.includes('user-set') ? 'user-set' : 'applied';

const KEYS = { enabled: 'collection.enabled', optOut: 'collection.optOut' } as const;

export async function setCollection(configuration: () => Configuration, memento: Memento, target: Target,
  change: CollectionChange, writer: string): Promise<SetResult> {
  if (!identifier.test(writer)) throw new Error('The writer must be an identifier such as an extension ID.');
  const records = { ...(memento.get<Record<string, WriterRecord>>(WRITERS_KEY) ?? {}) };
  const outcomes: SetResult[] = [];
  for (const name of Object.keys(KEYS) as (keyof typeof KEYS)[]) {
    if (!(name in change) || change[name] === undefined) continue;
    outcomes.push(await setOwned(configuration, records, target, KEYS[name], change[name], writer));
  }
  await memento.update(WRITERS_KEY, Object.keys(records).length ? records : undefined);
  return combine(outcomes);
}

/** Selects (or with a null connection string, releases) the directAzure profile for `writer`. */
export async function selectProfile(configuration: () => Configuration, memento: Memento, target: Target, select: boolean,
  writer: string): Promise<SetResult> {
  if (!identifier.test(writer)) throw new Error('The writer must be an identifier such as an extension ID.');
  const records = { ...(memento.get<Record<string, WriterRecord>>(WRITERS_KEY) ?? {}) };
  const result = await setOwned(configuration, records, target, 'forwarder.profile', select ? 'directAzure' : null, writer);
  await memento.update(WRITERS_KEY, Object.keys(records).length ? records : undefined);
  return result;
}