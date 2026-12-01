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
   * Stores (or with null, clears) the direct Azure Monitor connection string in SecretStorage on behalf of `writer`.
   * The first time a writer sets it, or when a different writer or host replaces it, the user is notified with the
   * writer and the ingestion host. Returns 'invalid' for a malformed or non-HTTPS connection string.
   */
  setDestination(change: { connectionString: string | null }, writer: string): Promise<'applied' | 'invalid'>;
}

export class Emitter {
  private readonly listeners = new Set<(value: void) => unknown>();
  readonly event: Event<void> = (listener) => {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  };
  fire() { for (const listener of [...this.listeners]) { try { listener(); } catch {} } }
}

type Configuration = Pick<import('vscode').WorkspaceConfiguration, 'inspect' | 'get' | 'update'>;
interface WriterRecord { writer: string; value: boolean }

const KEYS = { enabled: 'collection.enabled', optOut: 'collection.optOut' } as const;

export async function setCollection(configuration: () => Configuration, memento: Memento, target: import('vscode').ConfigurationTarget,
  change: CollectionChange, writer: string): Promise<SetResult> {
  if (!identifier.test(writer)) throw new Error('The writer must be an identifier such as an extension ID.');
  const records = { ...(memento.get<Record<string, WriterRecord>>(WRITERS_KEY) ?? {}) };
  const outcomes: SetResult[] = [];
  for (const name of Object.keys(KEYS) as (keyof typeof KEYS)[]) {
    if (!(name in change) || change[name] === undefined) continue;
    const key = KEYS[name];
    const settings = configuration();
    if (machineSetting<boolean>(settings, key).policy) { outcomes.push('policy'); continue; }
    const current = settings.inspect<boolean>(key)?.globalValue;
    const record = records[key];
    const ownedByWriter = record !== undefined && record.value === current;
    if (record && !ownedByWriter) delete records[key];
    const wanted = change[name];
    if (wanted === null) {
      if (ownedByWriter && record.writer === writer) {
        await settings.update(key, undefined, target);
        delete records[key];
        outcomes.push('applied');
      } else {
        outcomes.push(current === undefined ? 'applied' : 'user-set');
      }
      continue;
    }
    // A value the user set directly is theirs; one another writer set may be replaced.
    if (current !== undefined && !ownedByWriter) { outcomes.push(current === wanted ? 'applied' : 'user-set'); continue; }
    if (current !== wanted) await settings.update(key, wanted, target);
    records[key] = { writer, value: wanted };
    outcomes.push('applied');
  }
  await memento.update(WRITERS_KEY, Object.keys(records).length ? records : undefined);
  return outcomes.includes('policy') ? 'policy' : outcomes.includes('user-set') ? 'user-set' : 'applied';
}
