import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test from 'node:test';
import { SessionRegistrar, WORKSPACE_FILE, claims, nodeFs, parseWorkspaceYaml, resolveMarker, stateDirectory, type FileStat, type SessionFs } from '../sessions.ts';

const id = '0f3a6c1e-2b4d-4e8f-9a10-1c2d3e4f5a6b';

test('only top-level id and cwd scalars are read from workspace.yaml', () => {
  const cwd = process.platform === 'win32' ? 'C:\\dev\\contoso-alpha' : '/home/dev/contoso-alpha';
  assert.deepEqual(parseWorkspaceYaml(`id: ${id}\ncwd: ${cwd}\nclient_name: vscode-agent-host\nname: CANARY-title\n`), { id, cwd });
  assert.deepEqual(parseWorkspaceYaml(`id: "${id}"\r\ncwd: '${cwd}'\r\n`), { id, cwd }, 'one pair of quotes and CRLF are handled');
  for (const text of [
    `  id: ${id}\ncwd: ${cwd}\n`,
    `id: ${id}\n`,
    `id: ${id}\ncwd: relative/path\n`,
    `id: ../escape\ncwd: ${cwd}\n`,
    `nested:\n  id: ${id}\n  cwd: ${cwd}\n`,
    `id: ${id}\ncwd: ${cwd}\n# ${'x'.repeat(70 * 1024)}`,
  ]) assert.equal(parseWorkspaceYaml(text), undefined, text.slice(0, 40));
  assert.deepEqual(parseWorkspaceYaml(`id: ${id}\ncwd: ${cwd}\nid: other\n`), { id, cwd }, 'the first value wins');
});

test('the state directory is a machine setting, defaulting to the Copilot session state', () => {
  const reader = (value: unknown) => ({ inspect: () => ({ defaultValue: '', globalValue: value }), get: () => value }) as any;
  assert.equal(stateDirectory(reader(''), join(sep, 'home', 'dev')), join(sep, 'home', 'dev', '.copilot', 'session-state'));
  assert.equal(stateDirectory(reader('relative/dir'), join(sep, 'home', 'dev')), join(sep, 'home', 'dev', '.copilot', 'session-state'), 'a relative override is ignored');
  const absolute = join(tmpdir(), 'state');
  assert.equal(stateDirectory(reader(absolute), join(sep, 'home', 'dev')), absolute);
});

test('a session is claimed only by the window whose first folder contains its cwd', () => {
  assert.equal(claims('/work/alpha/src', '/work/alpha', 'linux'), true);
  assert.equal(claims('/work/alpha', '/work/alpha/', 'linux'), true);
  assert.equal(claims('/work/alphabet', '/work/alpha', 'linux'), false);
  assert.equal(claims('/work/Alpha', '/work/alpha', 'linux'), false);
  assert.equal(claims('/work/Alpha/src', '/work/alpha', 'darwin'), true);
  assert.equal(claims('/work/alpha', undefined, 'linux'), false);
  const started = Date.now();
  assert.equal(claims(`/work/alpha/${'/'.repeat(200_000)}x`, '/work/alpha', 'linux'), true);
  assert.equal(claims(`/work/${'/'.repeat(200_000)}`, '/work/alpha', 'linux'), false);
  assert.ok(Date.now() - started < 1000, 'Long runs of separators are handled in linear time.');
});

interface Fixture { root: string; state: string; folder: string; opened: string[]; fs: SessionFs; birth: Map<string, number> }

async function fixture(t: test.TestContext): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'copilot-insights-sessions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, 'session-state');
  const folder = join(root, 'projects', 'alpha');
  await mkdir(state, { recursive: true });
  await mkdir(folder, { recursive: true });
  const opened: string[] = [];
  const birth = new Map<string, number>();
  const fs: SessionFs = {
    readdir: (directory) => nodeFs.readdir(directory),
    stat: async (file) => {
      const info = await nodeFs.stat(file);
      const override = birth.get(file);
      return override === undefined ? info : { ...info, isDirectory: () => info.isDirectory(), isFile: () => info.isFile(), birthtimeMs: override, ctimeMs: override, mtimeMs: info.mtimeMs } as FileStat;
    },
    readFile: (file) => { opened.push(file); return nodeFs.readFile(file); },
  };
  return { root, state, folder, opened, fs, birth };
}

async function marker(directory: string, project: string) {
  await mkdir(join(directory, '.copilot-insights'), { recursive: true });
  await writeFile(join(directory, '.copilot-insights', 'project.json'), JSON.stringify({ project }));
}

async function session(state: string, sessionId: string, cwd: string) {
  const directory = join(state, sessionId);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, WORKSPACE_FILE), `id: ${sessionId}\ncwd: ${cwd}\nclient_name: vscode-agent-host\nname: CANARY-session-title\n`);
  // Conversation content lives next to workspace.yaml and must never be opened.
  await writeFile(join(directory, 'events.jsonl'), '{"prompt":"CANARY-conversation"}\n');
  return directory;
}

function gate() {
  const calls: { method: string; url: string; body?: any }[] = [];
  let status = 204;
  const fetcher = async (url: string, init: RequestInit) => {
    calls.push({ method: init.method!, url, body: init.body ? JSON.parse(init.body as string) : undefined });
    return new Response(null, { status });
  };
  return { calls, fetcher, respond: (value: number) => { status = value; } };
}

test('a session in the window\'s folder is claimed with its window, from the session start if the marker already existed', async (t) => {
  const f = await fixture(t);
  await marker(f.folder, 'contoso.alpha');
  const directory = await session(f.state, id, join(f.folder, 'src'));
  f.birth.set(join(f.folder, '.copilot-insights', 'project.json'), 1_000);
  f.birth.set(directory, 2_000);
  const g = gate();
  const registrar = new SessionRegistrar('window-a', f.folder, { fs: f.fs, fetcher: g.fetcher, now: () => 5_000, platform: process.platform, startedAt: 0 });
  assert.equal(await registrar.scan(f.state, 'token', false), 'ok');
  assert.deepEqual(g.calls, [{ method: 'PUT', url: `http://127.0.0.1:4320/v1/sessions/${id}`, body: { project: 'contoso.alpha', windowId: 'window-a', startTime: 2_000, ttlSeconds: 86400 } }]);
  assert.deepEqual(registrar.registered, [id]);
  assert.ok(f.opened.every((file) => !file.startsWith(f.state) || file.endsWith(WORKSPACE_FILE)), 'No file other than workspace.yaml is opened in the state directory.');
  assert.ok(g.calls.every((call) => !JSON.stringify(call).includes(f.folder) && !JSON.stringify(call).includes('CANARY')), 'Neither cwd nor content is sent.');
  await registrar.scan(f.state, 'token', false);
  assert.equal(g.calls.length, 2, 'Registered sessions are renewed.');
  assert.equal(g.calls[1].body.project, 'contoso.alpha');
  await rm(directory, { recursive: true });
  await registrar.scan(f.state, 'token', false);
  assert.deepEqual(g.calls.at(-1), { method: 'DELETE', url: `http://127.0.0.1:4320/v1/sessions/${id}`, body: undefined });
  assert.deepEqual(registrar.registered, []);
});

test('a marker created after the session started applies from when it was first seen, and the project stays fixed', async (t) => {
  const f = await fixture(t);
  await marker(f.root, 'contoso.parent');
  const directory = await session(f.state, id, f.folder);
  f.birth.set(join(f.root, '.copilot-insights', 'project.json'), 9_000);
  f.birth.set(directory, 2_000);
  const g = gate();
  let now = 10_000;
  const registrar = new SessionRegistrar('window-a', f.folder, { fs: f.fs, fetcher: g.fetcher, now: () => now, platform: process.platform, startedAt: 0 });
  await registrar.scan(f.state, 'token', false);
  assert.deepEqual([g.calls[0].body.project, g.calls[0].body.startTime], ['contoso.parent', 10_000], 'The marker in an ancestor applies from first sight.');
  await marker(f.folder, 'contoso.changed');
  now = 20_000;
  await registrar.scan(f.state, 'token', false);
  assert.deepEqual([g.calls[1].body.project, g.calls[1].body.startTime], ['contoso.parent', 10_000], 'A changed marker applies to new sessions only.');
});

test('a session in a git worktree uses the main worktree\'s marker', async (t) => {
  const f = await fixture(t);
  const main = join(f.root, 'repo');
  const worktree = join(f.root, 'repo-feature');
  await mkdir(join(main, '.git', 'worktrees', 'repo-feature'), { recursive: true });
  await mkdir(worktree, { recursive: true });
  await marker(main, 'contoso.alpha');
  await writeFile(join(worktree, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'repo-feature')}\n`);
  assert.equal((await resolveMarker(join(worktree, 'src'), f.fs))?.marker.project, 'contoso.alpha');
  assert.equal(await resolveMarker(f.folder, f.fs), undefined, 'No marker anywhere: not opted in.');
  await writeFile(join(worktree, '.git'), 'gitdir: /somewhere/else\n');
  assert.equal(await resolveMarker(worktree, f.fs), undefined, 'Only a worktree link is followed.');
});

test('a session no window claims is registered by the leader after 10 seconds, without a window, and never by a follower', async (t) => {
  const f = await fixture(t);
  const elsewhere = join(f.root, 'projects', 'beta');
  await mkdir(elsewhere, { recursive: true });
  await marker(elsewhere, 'contoso.beta');
  const directory = await session(f.state, id, elsewhere);
  f.birth.set(join(elsewhere, '.copilot-insights', 'project.json'), 500.25);
  f.birth.set(directory, 900.75);
  const g = gate();
  let now = 1_000;
  const leader = new SessionRegistrar('window-a', f.folder, { fs: f.fs, fetcher: g.fetcher, now: () => now, platform: process.platform, startedAt: 0 });
  const follower = new SessionRegistrar('window-b', f.folder, { fs: f.fs, fetcher: g.fetcher, now: () => now, platform: process.platform, startedAt: 0 });
  await leader.scan(f.state, 'token', true);
  await follower.scan(f.state, 'token', false);
  assert.equal(g.calls.length, 0, 'The leader waits for a window to claim it.');
  now = 11_000;
  await leader.scan(f.state, 'token', true);
  await follower.scan(f.state, 'token', false);
  assert.equal(g.calls.length, 1);
  assert.deepEqual(g.calls[0].body, { project: 'contoso.beta', startTime: 900, ttlSeconds: 86400 }, 'No windowId when unclaimed; times are whole milliseconds.');
});

test('a claim another window made first is left alone, and sessions without a project, malformed, or old are not registered', async (t) => {
  const f = await fixture(t);
  await marker(f.folder, 'contoso.alpha');
  await session(f.state, id, f.folder);
  await session(f.state, 'session-no-marker', join(f.root, 'unmarked'));
  const malformed = join(f.state, 'session-malformed');
  await mkdir(malformed);
  await writeFile(join(malformed, WORKSPACE_FILE), `  id: session-malformed\n  cwd: ${f.folder}\n`);
  const oversized = join(f.state, 'session-oversized');
  await mkdir(oversized);
  await writeFile(join(oversized, WORKSPACE_FILE), `id: session-oversized\ncwd: ${f.folder}\n${'#'.repeat(70 * 1024)}\n`);
  const old = await session(f.state, 'session-old', f.folder);
  f.birth.set(old, 1);
  const { utimes } = await import('node:fs/promises');
  await utimes(old, new Date(0), new Date(0));
  const g = gate();
  g.respond(409);
  const registrar = new SessionRegistrar('window-b', f.folder, { fs: f.fs, fetcher: g.fetcher, now: () => Date.now(), platform: process.platform, startedAt: 100 });
  await registrar.scan(f.state, 'token', true);
  assert.deepEqual(g.calls.map((call) => call.url.split('/').pop()), [id], 'Only the marked, well-formed, recent session is offered.');
  g.respond(204);
  await registrar.scan(f.state, 'token', true);
  assert.equal(g.calls.length, 1, 'After a 409 the session belongs to the other window.');
  assert.ok(!f.opened.some((file) => file.startsWith(oversized)), 'An oversized workspace.yaml is not read.');
  assert.ok(!f.opened.some((file) => file.startsWith(old)), 'A session older than the companion and inactive is not read.');
});

test('an unlistable state directory is reported, and clear unregisters everything this window registered', async (t) => {
  const f = await fixture(t);
  const g = gate();
  const registrar = new SessionRegistrar('window-a', f.folder, { fs: f.fs, fetcher: g.fetcher, now: () => 1_000, platform: process.platform, startedAt: 0 });
  assert.equal(await registrar.scan(join(f.root, 'missing'), 'token', true), 'unavailable');
  await marker(f.folder, 'contoso.alpha');
  await session(f.state, id, f.folder);
  await registrar.scan(f.state, 'token', false);
  await registrar.clear('token');
  assert.deepEqual(g.calls.map((call) => call.method), ['PUT', 'DELETE']);
  assert.deepEqual(registrar.registered, []);
});
