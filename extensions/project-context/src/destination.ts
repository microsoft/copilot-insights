// Destination for the direct Azure Monitor profile. The connection string lives only in VS Code SecretStorage and
// reaches the forwarder only through its environment; it is never written to settings, files, logs, or the status.
import type { Destination } from './collection.ts';
import { identifier } from './context.ts';
import { machineSetting, type Memento } from './lifecycle.ts';

export const SECRET_KEY = 'copilotInsights.directAzure.connectionString';
export const WRITER_KEY = 'copilotInsights.directAzure.writer';

const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Reader = Pick<import('vscode').WorkspaceConfiguration, 'inspect' | 'get'>;
export interface Secrets { get(key: string): Thenable<string | undefined>; store(key: string, value: string): Thenable<void>; delete(key: string): Thenable<void> }

/** The ingestion host of a valid connection string, or undefined. Requires an instrumentation key and an HTTPS ingestion endpoint. */
export function ingestionHost(connectionString: string | undefined): string | undefined {
  if (!connectionString || connectionString.length > 1024 || /[\r\n"]/.test(connectionString)) return undefined;
  const parts = new Map<string, string>();
  for (const part of connectionString.split(';')) {
    const index = part.indexOf('=');
    if (index > 0) parts.set(part.slice(0, index).trim().toLowerCase(), part.slice(index + 1).trim());
  }
  if (!guid.test(parts.get('instrumentationkey') ?? '')) return undefined;
  try {
    const endpoint = new URL(parts.get('ingestionendpoint') ?? '');
    return endpoint.protocol === 'https:' && !endpoint.username && !endpoint.password ? endpoint.hostname : undefined;
  } catch { return undefined; }
}

export async function directAzureDestination(configuration: Reader, secrets: Secrets | undefined): Promise<(Destination & { host: string }) | undefined> {
  const connectionString = await secrets?.get(SECRET_KEY);
  const host = ingestionHost(connectionString);
  const organization = machineSetting<string>(configuration, 'directAzure.organizationId').value;
  if (!host || !connectionString || typeof organization !== 'string' || !identifier.test(organization)) return undefined;
  const entra = machineSetting<boolean>(configuration, 'directAzure.useEntra').value === true;
  return {
    host,
    profileFile: 'direct-azure.yaml',
    overlays: entra ? ['direct-azure-entra.yaml'] : [],
    environment: {
      APPLICATIONINSIGHTS_CONNECTION_STRING: connectionString,
      CI_ORGANIZATION_ID: organization,
      ...(entra ? { AZURE_TOKEN_CREDENTIALS: 'AzureCLICredential' } : {}),
    },
  };
}

export type DestinationResult = 'applied' | 'invalid';

/**
 * Stores or clears the connection string for `writer` (a person using the command, or an extension ID through the
 * API). The first time a writer sets a destination, or when a different writer changes it, `notify` names the writer
 * and the ingestion host so a redirection is visible.
 */
export async function setConnectionString(secrets: Secrets, memento: Memento, value: string | null, writer: string,
  notify: (message: string) => void): Promise<DestinationResult> {
  if (!identifier.test(writer)) throw new Error('The writer must be an identifier such as an extension ID.');
  if (value === null) {
    await secrets.delete(SECRET_KEY);
    await memento.update(WRITER_KEY, undefined);
    return 'applied';
  }
  const host = ingestionHost(value);
  if (!host) return 'invalid';
  const previous = memento.get<{ writer: string; host: string }>(WRITER_KEY);
  await secrets.store(SECRET_KEY, value);
  await memento.update(WRITER_KEY, { writer, host });
  if (!previous || previous.writer !== writer || previous.host !== host) {
    notify(`Copilot Insights will export telemetry directly to ${host}, as set by ${writer}.`);
  }
  return 'applied';
}
