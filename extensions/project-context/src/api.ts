// The API other extensions get from this extension's activate(): read the status and change collection for a user.
import type { Status } from './status.ts';
import { identifier } from './context.ts';
import { machineSetting, type Memento } from './lifecycle.ts';
import { WRITER_KEY as DESTINATION_WRITER_KEY, ingestionHost, setConnectionString, type Secrets } from './destination.ts';

export const WRITERS_KEY = 'copilotInsights.api.writers';

export interface Disposable { dispose(): unknown }
export type Event<T> = (listener: (value: T) => unknown) => Disposable;

/** A change requested by another extension. `null` clears a value that the same writer set. */
export interface CollectionChange { enabled?: boolean | null; optOut?: boolean | null; scope?: 'projectWindows' | 'allWindows' | null }
/**
 * 'unsupported': a value this build does not understand; 'invalid': a malformed value (such as a connection string
 * that is not HTTPS). In both cases nothing was written.
 */
export type SetResult = 'applied' | 'policy' | 'user-set' | 'unsupported' | 'invalid';

/** What this build of the API supports; callers check a capability before relying on it. */
export const CAPABILITIES: readonly string[] = Object.freeze(['collection.enabled', 'collection.optOut', 'collection.scope', 'destination.directAzure',
  'destination.organizationId', 'sessions', 'status.restart-required', 'status.lastRequestIssue']);

export interface CopilotInsightsApi {
  /** Raised only for a breaking change; additions add capabilities instead. */
  readonly apiVersion: 1;
  readonly capabilities: readonly string[];
  getStatus(): Status;
  readonly onDidChangeStatus: Event<void>;
  /**
   * Writes copilotInsights.collection.enabled/optOut/scope at user scope on behalf of `writer` (an identifier such as
   * an extension ID). Returns 'policy' when a policy or managed value controls the setting, 'user-set' when the user set
   * the value directly (it is left alone), 'unsupported' for a field or value this build does not understand, 'invalid'
   * for a writer that is not an identifier, and 'applied' otherwise. 'unsupported' and 'invalid' write nothing, never
   * throw, and are reported in the status as `lastRequestIssue`. A caller that must collect only project windows sets
   * `scope` first and enables collection only when that returned 'applied'.
   */
  setCollection(change: CollectionChange, writer: string): Promise<SetResult>;
  /**
   * Selects the direct Azure Monitor profile (copilotInsights.forwarder.profile = directAzure) and, when given,
   * copilotInsights.directAzure.organizationId, with the same writer and policy rules as setCollection, and stores the
   * connection string in SecretStorage on behalf of `writer` only when both were applied. With `connectionString: null`,
   * releases the connection string, the profile, and the organization this writer set. The first time a writer sets a
   * destination, or when a different writer or host replaces it, the user is notified with the writer and the
   * ingestion host. A malformed or non-HTTPS connection string, or a malformed organization ID, returns 'invalid'; a
   * field or profile this build does not understand returns 'unsupported'. Neither writes anything or throws.
   */
  setDestination(destination: DestinationChange, writer: string): Promise<SetResult>;
}

export interface DestinationChange { profile: 'directAzure'; connectionString: string | null; organizationId?: string }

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

const nullableBoolean = (value: unknown) => value === null || typeof value === 'boolean';
const KEYS = {
  enabled: { key: 'collection.enabled', valid: nullableBoolean },
  optOut: { key: 'collection.optOut', valid: nullableBoolean },
  scope: { key: 'collection.scope', valid: (value: unknown) => value === null || value === 'projectWindows' || value === 'allWindows' },
} as const;

const readRecords = (memento: Memento) => ({ ...(memento.get<Record<string, WriterRecord>>(WRITERS_KEY) ?? {}) });
const saveRecords = (memento: Memento, records: Record<string, WriterRecord>) => memento.update(WRITERS_KEY, Object.keys(records).length ? records : undefined);

/** Why a request is refused before anything is written: the result and the offending field names. */
export interface RequestCheck { result: 'unsupported' | 'invalid'; fields: string[] }

// A field name the caller chose is reported only when it looks like a name, so no value can reach the status or log.
const fieldName = (name: string) => /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(name) ? name : '(unnamed)';
const refuse = (result: RequestCheck['result'], fields: string[]): RequestCheck => ({ result, fields: [...new Set(fields.map(fieldName))].slice(0, 10) });
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export function checkCollection(change: unknown, writer: unknown): RequestCheck | undefined {
  if (typeof writer !== 'string' || !identifier.test(writer)) return refuse('invalid', ['writer']);
  if (!isObject(change)) return refuse('unsupported', ['change']);
  const unknown = Object.keys(change).filter((name) => !Object.hasOwn(KEYS, name));
  if (unknown.length) return refuse('unsupported', unknown);
  const bad = (Object.keys(KEYS) as (keyof typeof KEYS)[]).filter((name) => change[name] !== undefined && !KEYS[name].valid(change[name]));
  return bad.length ? refuse('unsupported', bad) : undefined;
}

export function checkDestination(destination: unknown, writer: unknown): RequestCheck | undefined {
  if (typeof writer !== 'string' || !identifier.test(writer)) return refuse('invalid', ['writer']);
  if (!isObject(destination)) return refuse('unsupported', ['destination']);
  const unknown = Object.keys(destination).filter((name) => !['profile', 'connectionString', 'organizationId'].includes(name));
  if (unknown.length) return refuse('unsupported', unknown);
  if (destination.profile !== 'directAzure') return refuse('unsupported', ['profile']);
  const { connectionString, organizationId } = destination;
  const malformed = [
    ...(connectionString !== null && (typeof connectionString !== 'string' || !ingestionHost(connectionString)) ? ['connectionString'] : []),
    ...(organizationId !== undefined && (typeof organizationId !== 'string' || !identifier.test(organizationId)) ? ['organizationId'] : []),
  ];
  return malformed.length ? refuse('invalid', malformed) : undefined;
}

export async function setCollection(configuration: () => Configuration, memento: Memento, target: Target,
  change: CollectionChange, writer: string): Promise<SetResult> {
  const refused = checkCollection(change, writer);
  if (refused) return refused.result;
  const names = (Object.keys(KEYS) as (keyof typeof KEYS)[]).filter((name) => change[name] !== undefined);
  const records = readRecords(memento);
  const outcomes: SetResult[] = [];
  for (const name of names) outcomes.push(await setOwned(configuration, records, target, KEYS[name].key, change[name], writer));
  await saveRecords(memento, records);
  return combine(outcomes);
}

export interface DestinationDeps {
  configuration: () => Configuration;
  memento: Memento;
  target: Target;
  secrets: Secrets;
  notify(message: string): void;
}

/** Selects (or with a null connection string, releases) the direct profile, organization, and connection string for `writer`. */
export async function setDestination(deps: DestinationDeps, destination: DestinationChange, writer: string): Promise<SetResult> {
  const refused = checkDestination(destination, writer);
  if (refused) return refused.result;
  const { connectionString, organizationId } = destination;
  const { configuration, memento, target } = deps;
  const records = readRecords(memento);
  if (connectionString === null) {
    const outcomes = [await setOwned(configuration, records, target, 'forwarder.profile', null, writer)];
    if (records['directAzure.organizationId']?.writer === writer) outcomes.push(await setOwned(configuration, records, target, 'directAzure.organizationId', null, writer));
    await saveRecords(memento, records);
    if (memento.get<{ writer: string }>(DESTINATION_WRITER_KEY)?.writer === writer) await setConnectionString(deps.secrets, memento, null, writer, deps.notify);
    return combine(outcomes);
  }
  const outcomes = [await setOwned(configuration, records, target, 'forwarder.profile', 'directAzure', writer)];
  if (organizationId !== undefined && outcomes[0] === 'applied') outcomes.push(await setOwned(configuration, records, target, 'directAzure.organizationId', organizationId, writer));
  await saveRecords(memento, records);
  const result = combine(outcomes);
  if (result === 'applied') await setConnectionString(deps.secrets, memento, connectionString, writer, deps.notify);
  return result;
}