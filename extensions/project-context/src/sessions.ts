// Session registration (session path of project-scoped collection). The Agent Host runs Copilot sessions for every
// window in one process; its records carry the Copilot session id (gen_ai.conversation.id) but no window id. When it
// starts a session it writes <state directory>/<id>/workspace.yaml with the folder the session works in. This module
// reads only `id` and `cwd` from that file, resolves the project marker for the folder, and registers the session
// with the forwarder's gate. It never writes to the state directory, opens no other file there, and never logs cwd.
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { CONTROL_PORT } from './forwarder.ts';
import { PROJECT_PATH, UNSPECIFIED, identifier, markerFromDocument, trimEnd, type Fetcher, type Marker } from './context.ts';
import { machineSetting } from './lifecycle.ts';

export const WORKSPACE_FILE = 'workspace.yaml';
const MAX_WORKSPACE_BYTES = 64 * 1024;
const MAX_MARKER_BYTES = 4096;
const CLAIM_GRACE_MS = 10_000;
const RECENT_MS = 60 * 60_000;
const ACTIVE_MS = 24 * 60 * 60_000;
export const SESSION_TTL_SECONDS = 24 * 60 * 60;

type Reader = Pick<import('vscode').WorkspaceConfiguration, 'inspect' | 'get'>;

export interface FileStat { isDirectory(): boolean; isFile(): boolean; size: number; birthtimeMs: number; ctimeMs: number; mtimeMs: number }
/** The file-system calls this module makes, so tests can prove which files are opened. */
export interface SessionFs {
  readdir(directory: string): Promise<string[]>;
  stat(file: string): Promise<FileStat>;
  readFile(file: string): Promise<string>;
}

export const nodeFs: SessionFs = {
  readdir: (directory) => readdir(directory),
  stat: (file) => stat(file),
  readFile: (file) => readFile(file, 'utf8'),
};

export function stateDirectory(configuration: Reader, home = homedir()): string {
  const configured = machineSetting<string>(configuration, 'sessions.stateDirectory').value;
  return typeof configured === 'string' && configured && path.isAbsolute(configured) ? configured : path.join(home, '.copilot', 'session-state');
}

const isAbsolute = (value: string) => path.posix.isAbsolute(value) || path.win32.isAbsolute(value);

/** Reads only the top-level `id` and `cwd` scalars; anything else in the file is ignored. */
export function parseWorkspaceYaml(text: string): { id: string; cwd: string } | undefined {
  if (Buffer.byteLength(text) > MAX_WORKSPACE_BYTES) return undefined;
  const values: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const match = /^(id|cwd):[ \t]*(.*)$/.exec(line.replace(/\r$/, ''));
    if (!match || match[1] in values) continue;
    let value = match[2].trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === '\'') && value.at(-1) === value[0]) value = value.slice(1, -1);
    values[match[1]] = value;
  }
  const { id, cwd } = values;
  return id && cwd && identifier.test(id) && isAbsolute(cwd) ? { id, cwd } : undefined;
}

export interface ResolvedMarker { marker: Marker; since: number }

async function readMarker(directory: string, fs: SessionFs): Promise<ResolvedMarker | undefined> {
  const file = path.join(directory, ...PROJECT_PATH.split('/'));
  try {
    const info = await fs.stat(file);
    if (!info.isFile() || info.size > MAX_MARKER_BYTES) return undefined;
    return { marker: markerFromDocument(await fs.readFile(file)), since: Math.floor(info.birthtimeMs || info.ctimeMs) };
  } catch { return undefined; }
}

function ancestors(start: string): string[] {
  const list: string[] = [];
  let current = path.resolve(start);
  for (;;) {
    list.push(current);
    const parent = path.dirname(current);
    if (parent === current) return list;
    current = parent;
  }
}

/**
 * The nearest project marker in `cwd` or its ancestors. The marker is git-ignored and does not travel to git
 * worktrees, so for a worktree (a `.git` file naming `.../.git/worktrees/<name>`) the main worktree is searched too.
 */
export async function resolveMarker(cwd: string, fs: SessionFs): Promise<ResolvedMarker | undefined> {
  for (const directory of ancestors(cwd)) {
    const found = await readMarker(directory, fs);
    if (found) return found;
  }
  for (const directory of ancestors(cwd)) {
    const gitFile = path.join(directory, '.git');
    let text: string;
    try {
      const info = await fs.stat(gitFile);
      if (info.isDirectory()) return undefined;
      if (!info.isFile() || info.size > MAX_MARKER_BYTES) return undefined;
      text = await fs.readFile(gitFile);
    } catch { continue; }
    const gitdir = /^gitdir:[ \t]*(.+)$/m.exec(text)?.[1]?.trim().replace(/\\/g, '/');
    const index = gitdir?.indexOf('/.git/worktrees/') ?? -1;
    if (!gitdir || index <= 0) return undefined;
    const main = path.resolve(directory, gitdir.slice(0, index));
    for (const candidate of ancestors(main)) {
      const found = await readMarker(candidate, fs);
      if (found) return found;
    }
    return undefined;
  }
  return undefined;
}

/** Whether `cwd` is the window's first folder or inside it. */
export function claims(cwd: string, folder: string | undefined, platform: NodeJS.Platform = process.platform): boolean {
  if (!folder) return false;
  const fold = (value: string) => {
    const resolved = trimEnd(path.resolve(value), '/\\') || path.sep;
    return platform === 'win32' || platform === 'darwin' ? resolved.toLowerCase() : resolved;
  };
  const child = fold(cwd);
  const parent = fold(folder);
  return child === parent || child.startsWith(parent + path.sep) || (platform === 'win32' && child.startsWith(`${parent}/`));
}

interface Known {
  id: string;
  directory: string;
  project: string;
  start: number;
  claimed: boolean;
  seenAt: number;
  /** This window registered it and renews it. */
  registered: boolean;
  /** Another window claimed it; this window leaves it alone. */
  taken: boolean;
  /** Inactive for a day: no longer renewed, so the gate lets it expire. */
  inactive: boolean;
}

export type ScanResult = 'ok' | 'unavailable';

export interface SessionDeps {
  fs: SessionFs;
  fetcher: Fetcher;
  now: () => number;
  platform: NodeJS.Platform;
  /** When the companion started; sessions created before it and inactive for an hour are not read. */
  startedAt: number;
}

export class SessionRegistrar {
  private readonly known = new Map<string, Known>();
  private readonly skipped = new Set<string>();
  private readonly windowId: string;
  private readonly folder: string | undefined;
  private readonly deps: SessionDeps;

  constructor(windowId: string, folder: string | undefined, deps: SessionDeps) {
    this.windowId = windowId;
    this.folder = folder;
    this.deps = deps;
  }

  /** Sessions this window currently registers (for status and tests). */
  get registered(): string[] { return [...this.known.values()].filter((entry) => entry.registered).map((entry) => entry.id); }

  private async control(token: string, method: 'PUT' | 'DELETE', id: string, body?: unknown): Promise<number> {
    try {
      const response = await this.deps.fetcher(`http://127.0.0.1:${CONTROL_PORT}/v1/sessions/${encodeURIComponent(id)}`, {
        method, redirect: 'error', signal: AbortSignal.timeout(3000),
        headers: { 'X-Copilot-Insights-Token': token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return response.status;
    } catch { return 0; }
  }

  /** One pass over the state directory: discover sessions, register or renew them, and remove vanished ones. */
  async scan(directory: string, token: string, leader: boolean): Promise<ScanResult> {
    const { fs, now } = this.deps;
    let names: string[];
    try { names = await fs.readdir(directory); } catch { return 'unavailable'; }
    const time = Math.floor(now());
    const present = new Set<string>();
    for (const name of names) {
      if (!identifier.test(name)) continue;
      const sessionDirectory = path.join(directory, name);
      let info: FileStat;
      try { info = await fs.stat(sessionDirectory); } catch { continue; }
      if (!info.isDirectory()) continue;
      present.add(sessionDirectory);
      const created = Math.floor(info.birthtimeMs || info.ctimeMs);
      const known = [...this.known.values()].find((entry) => entry.directory === sessionDirectory);
      if (known) {
        // Sessions inactive for a day are no longer renewed; their registration expires in the gate.
        if (time - info.mtimeMs > ACTIVE_MS) known.inactive = true;
        continue;
      }
      if (this.skipped.has(sessionDirectory) || (created < this.deps.startedAt && time - info.mtimeMs > RECENT_MS)) continue;
      const parsed = await this.readWorkspace(sessionDirectory);
      if (!parsed) { this.skipped.add(sessionDirectory); continue; }
      const resolved = await resolveMarker(parsed.cwd, fs);
      if (!resolved?.marker.optedIn) { this.skipped.add(sessionDirectory); continue; }
      // The project is fixed for the session's lifetime; a changed marker applies to new sessions.
      this.known.set(parsed.id, {
        id: parsed.id, directory: sessionDirectory, project: resolved.marker.project ?? UNSPECIFIED,
        start: resolved.since <= created ? created : time, claimed: claims(parsed.cwd, this.folder, this.deps.platform),
        seenAt: time, registered: false, taken: false, inactive: false,
      });
    }
    for (const entry of [...this.known.values()]) {
      if (!present.has(entry.directory)) {
        if (entry.registered) await this.control(token, 'DELETE', entry.id);
        this.known.delete(entry.id);
        continue;
      }
      if (entry.taken || entry.inactive) continue;
      if (!entry.claimed && !leader) continue;
      // A session no window claims within the grace period is registered by the leading window, without a window.
      if (!entry.claimed && !entry.registered && time - entry.seenAt < CLAIM_GRACE_MS) continue;
      const status = await this.control(token, 'PUT', entry.id, {
        project: entry.project, ...(entry.claimed ? { windowId: this.windowId } : {}), startTime: entry.start, ttlSeconds: SESSION_TTL_SECONDS });
      if (status === 409) { entry.taken = true; entry.registered = false; }
      else entry.registered = status === 204;
    }
    return 'ok';
  }

  private async readWorkspace(sessionDirectory: string) {
    const file = path.join(sessionDirectory, WORKSPACE_FILE);
    try {
      const info = await this.deps.fs.stat(file);
      if (!info.isFile() || info.size > MAX_WORKSPACE_BYTES) return undefined;
      return parseWorkspaceYaml(await this.deps.fs.readFile(file));
    } catch { return undefined; }
  }

  /** Unregisters every session this window registered. */
  async clear(token: string | undefined) {
    for (const entry of this.known.values()) if (entry.registered && token) await this.control(token, 'DELETE', entry.id);
    this.known.clear();
    this.skipped.clear();
  }
}
