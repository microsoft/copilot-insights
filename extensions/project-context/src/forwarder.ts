// Forwarder supervision: one forwarder per machine, started as a child of the leading window.
import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FORWARDER_BUILD } from './forwarder-build.ts';
import type { Fetcher } from './context.ts';

export const HEALTH_PORT = 13134;
export const CONTROL_PORT = 4320;
export const METRICS_PORT = 4321;
export const DEFAULT_DOWNLOAD_BASE = 'https://github.com/microsoft/copilot-insights/releases/download';

export interface ChildLike { pid?: number; kill(signal?: string): boolean; once(event: 'exit', listener: (code: number | null) => void): unknown }
export type Spawner = (command: string, args: string[], options: { env: Record<string, string | undefined>; stdio: 'ignore'; detached: false; windowsHide: true }) => ChildLike;

export interface ForwarderConfig {
  port: number;
  /** Profile file in collector/config layered on base.yaml, for example forwarder.yaml. */
  profileFile: string;
  /** Additional overlays, for example windowgate.yaml. */
  overlays: string[];
  /** Environment the profile needs; secrets reach the child only this way. */
  environment: Record<string, string>;
  downloadBaseUrl: string;
  /** An administrator-deployed binary; the companion does not verify it. */
  executablePath?: string;
}

export interface ForwarderDeps {
  storagePath: string;
  extensionPath: string;
  platform: NodeJS.Platform;
  arch: string;
  fetch: Fetcher;
  spawn: Spawner;
  pid: number;
  isAlive(pid: number): boolean;
  parentEnvironment: Record<string, string | undefined>;
}

export type ForwarderRole =
  | { role: 'follower' }
  | { role: 'leader'; pid?: number }
  | { role: 'down'; reason: 'starting' | 'no-build' | 'download-failed' | 'checksum' | 'unsupported-platform' | 'no-config' };

export function platformTarget(platform: NodeJS.Platform, arch: string): string | undefined {
  const os = platform === 'win32' ? 'win32' : platform === 'darwin' ? 'darwin' : platform === 'linux' ? 'linux' : undefined;
  const cpu = arch === 'x64' ? 'x64' : arch === 'arm64' ? 'arm64' : undefined;
  const target = os && cpu ? `${os}-${cpu}` : undefined;
  return target && ['win32-x64', 'win32-arm64', 'darwin-x64', 'darwin-arm64', 'linux-x64'].includes(target) ? target : undefined;
}

/** HTTPS, or HTTP on loopback for local mirrors, without credentials, query, or fragment. */
export function downloadBase(value: string | undefined): string {
  const url = new URL(value || DEFAULT_DOWNLOAD_BASE);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) || url.username || url.password || url.search || url.hash) {
    throw new Error('The forwarder download URL must be HTTPS without credentials, a query, or a fragment.');
  }
  return url.href.replace(/\/+$/, '');
}

export async function healthy(fetcher: Fetcher, port = HEALTH_PORT): Promise<boolean> {
  try { return (await fetcher(`http://127.0.0.1:${port}/`, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(2000) })).ok; }
  catch { return false; }
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** Creates the lock exclusively. A lock whose process is gone is stale and is replaced once. */
export async function acquireLock(path: string, pid: number, isAlive: (pid: number) => boolean): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(path, 'wx', 0o600);
      try { await handle.writeFile(String(pid)); } finally { await handle.close(); }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const owner = Number.parseInt(await readFile(path, 'utf8').catch(() => ''), 10);
      if (owner === pid) return true;
      if (Number.isSafeInteger(owner) && owner > 0 && isAlive(owner)) return false;
      await rm(path, { force: true });
    }
  }
  return false;
}

export async function releaseLock(path: string, pid: number) {
  const owner = Number.parseInt(await readFile(path, 'utf8').catch(() => ''), 10);
  if (owner === pid) await rm(path, { force: true });
}

/** Returns a verified forwarder binary, downloading it on first use. */
export async function ensureBinary(config: ForwarderConfig, deps: ForwarderDeps): Promise<string | { reason: 'no-build' | 'download-failed' | 'checksum' | 'unsupported-platform' }> {
  if (config.executablePath) return config.executablePath;
  const target = platformTarget(deps.platform, deps.arch);
  if (!target) return { reason: 'unsupported-platform' };
  const expected = FORWARDER_BUILD.sha256[target];
  if (!expected) return { reason: 'no-build' };
  const name = `otelcol-ci${deps.platform === 'win32' ? '.exe' : ''}`;
  const directory = join(deps.storagePath, 'bin', FORWARDER_BUILD.collectorVersion);
  const path = join(directory, name);
  try { if (sha256(await readFile(path)) === expected) return path; } catch {}
  let bytes: Uint8Array;
  try {
    const response = await deps.fetch(`${downloadBase(config.downloadBaseUrl)}/v${FORWARDER_BUILD.release}/otelcol-ci-${target}${deps.platform === 'win32' ? '.exe' : ''}`,
      { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(300_000) });
    if (!response.ok) return { reason: 'download-failed' };
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch { return { reason: 'download-failed' }; }
  // The checksum is compiled into the companion, never fetched from the server that serves the binary.
  if (sha256(bytes) !== expected) return { reason: 'checksum' };
  await mkdir(directory, { recursive: true });
  const temporary = `${path}.${deps.pid}.tmp`;
  await writeFile(temporary, bytes, { mode: 0o755 });
  if (deps.platform !== 'win32') await chmod(temporary, 0o755);
  await rename(temporary, path);
  return path;
}

/** The profile files shipped in the VSIX, or collector/config in a source checkout. */
export async function configDirectory(extensionPath: string): Promise<string | undefined> {
  for (const candidate of [join(extensionPath, 'forwarder', 'config'), join(extensionPath, '..', '..', 'collector', 'config')]) {
    try { if ((await stat(join(candidate, 'base.yaml'))).isFile()) return candidate; } catch {}
  }
  return undefined;
}

export function childEnvironment(parent: Record<string, string | undefined>, config: ForwarderConfig, logPath: string, controlToken: string) {
  const environment: Record<string, string | undefined> = {};
  // Copilot's own export variables in the shared extension host must not configure the forwarder.
  for (const [name, value] of Object.entries(parent)) if (!/^(OTEL_|COPILOT_OTEL_)/i.test(name)) environment[name] = value;
  return {
    ...environment,
    CI_FORWARDER_PORT: String(config.port),
    CI_FORWARDER_HEALTH_PORT: String(HEALTH_PORT),
    CI_CONTROL_PORT: String(CONTROL_PORT),
    CI_METRICS_PORT: String(METRICS_PORT),
    CI_CONTROL_TOKEN: controlToken,
    CI_FORWARDER_LOG_PATH: logPath,
    ...config.environment,
  };
}

export class ForwarderSupervisor {
  private child: ChildLike | undefined;
  private leading = false;
  private exited = false;
  private signature: string | undefined;
  private readonly deps: ForwarderDeps;

  constructor(deps: ForwarderDeps) { this.deps = deps; }

  get lockPath() { return join(this.deps.storagePath, 'forwarder.lock'); }
  get tokenPath() { return join(this.deps.storagePath, 'control-token'); }

  /** The token the leading window created for the control API, if any. */
  async controlToken(): Promise<string | undefined> {
    return (await readFile(this.tokenPath, 'utf8').catch(() => '')).trim() || undefined;
  }

  /** One supervision step: use a healthy forwarder, or lead and start one. Call every 30 seconds. */
  async tick(config: ForwarderConfig): Promise<ForwarderRole> {
    const { deps } = this;
    const signature = JSON.stringify([config.port, config.profileFile, config.overlays, config.environment, config.executablePath ?? '']);
    if (this.child && !this.exited) {
      if (signature === this.signature) return { role: 'leader', pid: this.child.pid };
      // The configuration changed (for example the collection scope): restart with the new one.
      this.child.kill();
      this.child = undefined;
    }
    if (!this.leading && await healthy(deps.fetch)) return { role: 'follower' };
    await mkdir(deps.storagePath, { recursive: true });
    if (!this.leading && !await acquireLock(this.lockPath, deps.pid, deps.isAlive)) return { role: 'down', reason: 'starting' };
    this.leading = true;
    const binary = await ensureBinary(config, deps);
    if (typeof binary !== 'string') { await this.stop(); return { role: 'down', reason: binary.reason }; }
    const directory = await configDirectory(deps.extensionPath);
    if (!directory) { await this.stop(); return { role: 'down', reason: 'no-config' }; }
    const token = randomBytes(32).toString('hex');
    await writeFile(this.tokenPath, token, { mode: 0o600 });
    const logDirectory = join(deps.storagePath, 'logs');
    await mkdir(logDirectory, { recursive: true });
    const args = ['base.yaml', config.profileFile, ...config.overlays].map((file) => `--config=${join(directory, file)}`);
    this.exited = false;
    const child = deps.spawn(binary, args, { env: childEnvironment(deps.parentEnvironment, config, join(logDirectory, 'forwarder.log'), token), stdio: 'ignore', detached: false, windowsHide: true });
    this.child = child;
    this.signature = signature;
    child.once('exit', () => { if (this.child === child) this.exited = true; });
    return { role: 'leader', pid: child.pid };
  }

  /** Stops a forwarder this window started and releases leadership, so another window can take over. */
  async stop() {
    const child = this.child;
    this.child = undefined;
    if (child && !this.exited) child.kill();
    this.exited = false;
    if (this.leading) {
      this.leading = false;
      await releaseLock(this.lockPath, this.deps.pid);
      await rm(this.tokenPath, { force: true });
    }
  }
}
