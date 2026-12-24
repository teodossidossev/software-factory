// The managed preview (src/managed-preview.ts, src/preview-launch.ts, src/preview-relay.ts,
// src/preview-bridge.ts): a handed-over workflow job of a temporary Git checkout, its snapshot with a
// preview and its hand-over's receipt, and ManagedPreview reconciled pass by pass. Most cases run the
// relay and the bridge for real around a foreground HTTP fixture in a process group of its own (a
// launcher without bwrap); the sandbox's arguments are checked as built, and the cases that need the
// real sandbox (the working directory, credentials and network, the factory's death) skip where
// bubblewrap cannot start.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { connect, createServer as createNetServer, type AddressInfo, type Socket } from 'node:net';
import { join } from 'node:path';
import { PassThrough, type Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Config } from '../src/config.js';
import { previewDetail, withPreview } from '../src/dashboard-payloads.js';
import { findBwrap } from '../src/gate.js';
import { type Handover, type Job, JobStore } from '../src/jobs.js';
import { ManagedPreview, type PreviewView } from '../src/managed-preview.js';
import { encodeFrame, FrameDecoder, MAX_FRAME_PAYLOAD, MAX_STREAMS } from '../src/preview-bridge.js';
import { PREVIEW_CHECKOUT_FILE, recordPreviewCheckout } from '../src/preview-checkout.js';
import { BRIDGE_PATH, bwrapLauncher, NODE_PATH, type PreviewLauncher, previewArgs, processOf } from '../src/preview-launch.js';
import { BridgeMux, probe, refusal, requestTarget } from '../src/preview-relay.js';
import { GuardRefusal, WORKTREE_WORKFLOWS } from '../src/protected-paths.js';
import { resolveWorkspace, saveRegistry } from '../src/registry.js';
import { prepareWorkflowSnapshot, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { readWorkspaceEngine } from '../src/workspace-engine.js';
import { BWRAP_CANNOT_START, bubblewrapStarts, git, newEnv, task, temp } from './support/harness.js';

const BRIDGE = fileURLToPath(new URL('../src/preview-bridge.js', import.meta.url));
const CREATED = '2026-12-14T10:00:00.000Z';
const AT = '2026-12-14T11:00:00.000Z';

// A loopback port free now.
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const configOf = (state: string): Config => ({
  stateDir: state, checkAfterStartMin: 15, checkAfterFixMin: 5, maxTurns: 10, turnLimitContinues: 1, maxIterations: 5, quickFixMaxLines: 30, quickFixMaxFiles: 2, claudePath: 'claude',
  sandbox: undefined, model: undefined, worktreeRoot: join(state, 'worktrees'), maxJobs: 3, sensitivePaths: [],
  review: false, reviewModel: undefined, reviewMaxTurns: 60, simplify: false, taskCheckMaxTurns: 30, taskCheckAuto: false, taskCheckParallel: 1, rulesMaxBytes: 49152,
  gate: { on: false, reason: 'SF_GATE=off' }, codexModel: undefined, gateMaxRounds: 3, gateMaxTokens: 5_000_000, gateTimeoutMs: 900_000, gateLevel: 'auto', gateFullPaths: [],
  forge: { githubToken: undefined, githubApi: 'https://api.github.com', gitlabToken: undefined, gitlabUrl: undefined }, handoff: 'checkout', smokeProbeAllow: undefined,
});

// The foreground fixture: an HTTP server on an inner port (never the relay's: the launcher without
// bwrap shares the host's loopback) behind the real bridge, the start acknowledged on fd 3. MODE:
// ok, delayed (503 for 700 ms), redirect (always 302), exit (exits after 300 ms), stream (a 200
// whose body never ends). It echoes the
// headers it got, sets a cookie and Clear-Site-Data, and starts a sleeping child whose pid it writes
// to PIDFILE.
const FIXTURE = `
import { spawn } from 'node:child_process';
import { writeFileSync, writeSync, closeSync } from 'node:fs';
import { createServer } from 'node:http';
const [bridge, mode, pidfile] = process.argv.slice(2);
const started = Date.now();
const child = spawn('sleep', ['300'], { stdio: 'ignore' });
writeFileSync(pidfile, String(child.pid));
const server = createServer((req, res) => {
  if (mode === 'stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: 1\\n\\n');
    const tick = setInterval(() => res.write('data: 1\\n\\n'), 100);
    res.on('close', () => clearInterval(tick));
    return;
  }
  if (mode === 'redirect' || (mode === 'delayed' && Date.now() - started < 700)) {
    res.writeHead(mode === 'redirect' ? 302 : 503, mode === 'redirect' ? { location: '/elsewhere' } : {});
    res.end();
    return;
  }
  res.writeHead(200, { 'set-cookie': 'sid=1', 'clear-site-data': '"cookies"', 'x-seen': JSON.stringify({ cookie: req.headers.cookie ?? null, authorization: req.headers.authorization ?? null, host: req.headers.host, url: req.url, connection: req.headers.connection ?? null, 'x-gone': req.headers['x-gone'] ?? null }) });
  res.end('fixture says hi');
});
server.listen(0, '127.0.0.1', async () => {
  const { runBridge } = await import(bridge);
  writeSync(3, 'started');
  closeSync(3);
  if (mode === 'exit') setTimeout(() => process.exit(0), 300);
  await runBridge(process.stdin, process.stdout, server.address().port);
});
`;

interface World {
  repo: string;
  jobs: JobStore;
  port: number;
  pidfile: string;
  changes: string[];
  launches: number;
  owner: (launch?: PreviewLauncher | 'none') => ManagedPreview;
  // The default launcher: the fixture behind the real bridge.
  fixture: PreviewLauncher;
  job: () => Promise<Job>;
  write: (change: Partial<Job>) => Promise<Job>;
}

// A workspace app whose job P-1 (stored engine workflow) is handed over into the checkout repo: the
// branch with one commit checked out, refs/factory/P-1 at it, the snapshot frozen with the overlay's
// preview (on a free port, with readiness and timeout) and the hand-over's receipt.
async function world(name: string, options: { mode?: string; timeoutMs?: number; readiness?: string; preview?: boolean; engine?: 'workflow' | 'classic' | 'legacy' } = {}): Promise<World> {
  const env = await newEnv(name);
  process.env.HOME = env.home;
  const repo = join(temp, `${name}-checkout`);
  await mkdir(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  await writeFile(join(repo, 'README.md'), 'hello\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'initial');
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  git(repo, 'switch', '-q', '-c', 'P-1-branch');
  await writeFile(join(repo, 'page.html'), '<p>page</p>\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'feat(P-1): Page');
  const saved = git(repo, 'rev-parse', 'HEAD').trim();
  git(repo, 'update-ref', 'refs/factory/P-1', saved);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo } } }, env.config);
  const port = await freePort();
  if (options.preview !== false) {
    await mkdir(join(env.config, 'workflows'), { recursive: true });
    const fields = [`command: preview`, `port: ${port}`, `timeout_ms: ${options.timeoutMs ?? 5000}`, ...(options.readiness !== undefined ? [`readiness_path: ${options.readiness}`] : [])];
    await writeFile(join(env.config, 'workflows', 'app.yaml'), `schema_version: 1\nextends: classic\nbindings:\n  commands:\n    preview: {shell: node fixture.mjs}\nsteps:\n  handover:\n    preview: {${fields.join(', ')}}\n`);
  }
  const jobs = new JobStore(env.state);
  const handover: Handover = { branch: 'P-1-branch', saved, base, previous: { branch: 'main' }, untracked: [], template: null, cleanup: null, at: AT, checked_at: null, step: null };
  const engine = options.engine ?? 'workflow';
  const job: Job = {
    workspace: 'app', ticket: 'P-1', branch: 'P-1-branch', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: base, target_commit: base, worktree: null,
    prepared_commit: saved, mr_attempts: 1, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state: 'handed_over', iteration: 1, session_id: null, mr: null,
    created_at: CREATED, updated_at: AT, handover, ...(engine === 'legacy' ? {} : { engine }),
  };
  await jobs.write(job);
  const dir = jobs.dir('app', 'P-1');
  const workspace = await resolveWorkspace('app', env.config);
  await writeWorkflowSnapshot(dir, await prepareWorkflowSnapshot(workspace, configOf(env.state), task('P-1', 'Page'), undefined, env.config));
  await recordPreviewCheckout(dir, job, { checkout: repo, at: AT, saved });
  const fixture = join(temp, `${name}-fixture.mjs`);
  await writeFile(fixture, FIXTURE);
  const pidfile = join(temp, `${name}-child.pid`);
  const w: World = {
    repo, jobs, port, pidfile, changes: [], launches: 0,
    fixture: async () => {
      w.launches += 1;
      const child = spawn(process.execPath, [fixture, new URL(`file://${BRIDGE}`).href, options.mode ?? 'ok', pidfile], { cwd: repo, stdio: ['pipe', 'pipe', 'ignore', 'pipe'], detached: true });
      return processOf(child);
    },
    owner: (launch) => new ManagedPreview({
      jobs, checkout: async () => repo,
      launch: launch === 'none' ? undefined : launch ?? w.fixture,
      sandbox: { configDir: env.config, stateDir: env.state, worktreeRoot: join(env.state, 'worktrees'), home: env.home, env: process.env }, onChange: (workspace, ticket) => void w.changes.push(`${workspace}/${ticket}`), intervalMs: 60_000,
    }),
    job: async () => (await jobs.read('app', 'P-1'))!,
    write: async (change) => {
      const next = { ...(await jobs.read('app', 'P-1'))!, ...change } as Job;
      await jobs.write(next);
      return next;
    },
  };
  return w;
}

// The owner's status of the job once settle says so, waiting at most limitMs.
async function until(owner: ManagedPreview, w: World, settle: (view: PreviewView | undefined) => boolean, limitMs = 15_000): Promise<PreviewView | undefined> {
  const end = Date.now() + limitMs;
  for (;;) {
    const view = owner.statusFor(await w.job());
    if (settle(view) || Date.now() > end) {
      return view;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
const settled = (view: PreviewView | undefined): boolean => view !== undefined && view.status !== 'starting';
const statusOf = (view: PreviewView | undefined): string => (view === undefined ? 'none' : view.status === 'unavailable' ? `unavailable:${view.reason}` : view.status);
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch { // gone
    return false;
  }
};
async function childGone(w: World): Promise<boolean> {
  const pid = Number(await readFile(w.pidfile, 'utf8'));
  for (let index = 0; index < 100 && alive(pid); index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !alive(pid);
}
// Whether the fixture's child still runs, now.
const childAlive = async (w: World): Promise<boolean> => alive(Number(await readFile(w.pidfile, 'utf8')));
// A raw HTTP exchange with the relay: the status line.
function raw(port: number, text: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1', () => socket.end(text));
    let got = '';
    socket.on('data', (chunk) => (got += chunk.toString('utf8')));
    socket.on('close', () => resolve(got.split('\r\n')[0] ?? ''));
    socket.on('error', () => resolve(got.split('\r\n')[0] ?? ''));
  });
}
const get = (port: number, path: string, headers: Record<string, string | string[]>): Promise<{ status: number; headers: Record<string, unknown>; body: string }> => new Promise((resolve, reject) => {
  const req = request({ host: '127.0.0.1', port, path, headers, agent: false }, (res) => {
    let body = '';
    res.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
    res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
  });
  req.on('error', reject);
  req.end();
});

test('a delayed 2xx makes the preview ready only through the relay: starting, then ready with the local link; the relay keeps one Host of its own address and origin-form targets, refuses CONNECT and upgrades, and strips hop-by-hop headers, credentials and the cookie answers', { timeout: 60_000 }, async () => {
  const w = await world('preview-ready', { mode: 'delayed', readiness: '/health' });
  const owner = w.owner();
  try {
    await owner.reconcile();
    assert.equal(statusOf(owner.statusFor(await w.job())), 'starting');
    const view = await until(owner, w, settled);
    assert.deepEqual(view, { created_at: CREATED, at: AT, saved: (await w.job()).handover!.saved, status: 'ready', port: w.port, url: `http://127.0.0.1:${w.port}/` });
    assert.ok(w.changes.length >= 2);
    const host = `127.0.0.1:${w.port}`;
    const answer = await get(w.port, '/x?y=1', { host, cookie: 'sid=secret', authorization: 'Bearer secret', connection: 'x-gone', 'x-gone': '1', 'keep-alive': '5' });
    assert.equal(answer.status, 200);
    assert.equal(answer.body, 'fixture says hi');
    assert.deepEqual(JSON.parse(answer.headers['x-seen'] as string), { cookie: null, authorization: null, host, url: '/x?y=1', connection: 'close', 'x-gone': null });
    assert.deepEqual([answer.headers['set-cookie'], answer.headers['clear-site-data']], [undefined, undefined]);
    // Refused: another Host, two Hosts, no Host, an absolute target, CONNECT and an upgrade.
    assert.match(await raw(w.port, `GET / HTTP/1.1\r\nHost: localhost:${w.port}\r\n\r\n`), / 400 /);
    assert.match(await raw(w.port, `GET / HTTP/1.1\r\nHost: ${host}\r\nHost: ${host}\r\n\r\n`), / 400 /);
    assert.match(await raw(w.port, 'GET / HTTP/1.1\r\n\r\n'), / 400 /);
    assert.match(await raw(w.port, `GET http://${host}/ HTTP/1.1\r\nHost: ${host}\r\n\r\n`), / 400 /);
    assert.match(await raw(w.port, `CONNECT ${host} HTTP/1.1\r\nHost: ${host}\r\n\r\n`), / 405 /);
    assert.match(await raw(w.port, `GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`), / 400 /);
    // The remote projection drops the port and the URL; the shared detail is not changed.
    const shared = { job: 'detail' };
    assert.deepEqual(withPreview(shared, view, true), { job: 'detail', preview: { created_at: CREATED, at: AT, saved: view!.saved, status: 'ready' } });
    assert.deepEqual(withPreview(shared, view, false), { job: 'detail', preview: view });
    assert.deepEqual(shared, { job: 'detail' });
    assert.equal(previewDetail(undefined, true), undefined);
  } finally {
    await owner.close();
  }
  // close(): listener, pipes and the process group (the fixture's child too) are gone.
  assert.equal(await childGone(w), true);
  assert.match(await raw(w.port, 'GET / HTTP/1.1\r\n\r\n'), /^$/);
});

test('a persistent redirect is never followed: readiness_timeout, latched for the hand-over; the one attempt is not repeated in later passes; a new service lifetime tries again', { timeout: 60_000 }, async () => {
  const w = await world('preview-redirect', { mode: 'redirect', timeoutMs: 1000 });
  const owner = w.owner();
  try {
    await owner.reconcile();
    assert.equal(statusOf(await until(owner, w, settled)), 'unavailable:readiness_timeout');
    assert.equal(await childGone(w), true);
    await owner.reconcile();
    await owner.reconcile();
    assert.deepEqual([w.launches, statusOf(owner.statusFor(await w.job()))], [1, 'unavailable:readiness_timeout']);
  } finally {
    await owner.close();
  }
  const restarted = w.owner();
  try {
    await restarted.reconcile();
    assert.equal(statusOf(await until(restarted, w, settled)), 'unavailable:readiness_timeout');
    assert.equal(w.launches, 2);
  } finally {
    await restarted.close();
  }
});

test('each failure is latched with its reason: a busy port, an exit, no isolation, a refused or failing launch, a missing snapshot and an unverified checkout; none starts twice', { timeout: 60_000 }, async () => {
  const busy = await world('preview-busy');
  const holder = createServer();
  await new Promise<void>((resolve) => holder.listen(busy.port, '127.0.0.1', resolve));
  const busyOwner = busy.owner();
  try {
    await busyOwner.reconcile();
    assert.equal(statusOf(await until(busyOwner, busy, settled)), 'unavailable:port_busy');
    assert.equal(busy.launches, 0);
  } finally {
    await busyOwner.close();
    holder.close();
  }
  const exits = await world('preview-exit', { mode: 'exit', readiness: '/nothing-200' });
  const exitOwner = exits.owner();
  try {
    await exitOwner.reconcile();
    assert.equal(statusOf(await until(exitOwner, exits, (view) => statusOf(view) === 'unavailable:process_exited')), 'unavailable:process_exited');
  } finally {
    await exitOwner.close();
  }
  const cases: Array<[string, PreviewLauncher | 'none', string]> = [
    ['preview-off', 'none', 'unavailable:sandbox_unavailable'],
    ['preview-refused', async () => { throw new GuardRefusal('mount_unsafe', 'no'); }, 'unavailable:sandbox_unavailable'],
    ['preview-broken', async () => { throw new Error('spawn failed'); }, 'unavailable:startup_failed'],
    ['preview-no-ack', async () => processOf(spawn(process.execPath, ['-e', 'setTimeout(() => {}, 100)'], { stdio: ['pipe', 'pipe', 'ignore', 'pipe'], detached: true })), 'unavailable:sandbox_unavailable'],
  ];
  for (const [name, launch, expected] of cases) {
    const w = await world(name);
    const owner = w.owner(launch);
    try {
      await owner.reconcile();
      assert.equal(statusOf(await until(owner, w, settled)), expected, name);
    } finally {
      await owner.close();
    }
  }
  const snapshotless = await world('preview-snapshotless');
  const snapshotFile = join(snapshotless.jobs.dir('app', 'P-1'), 'workflow.snapshot.json');
  const frozen = await readFile(snapshotFile);
  await rm(snapshotFile);
  const unverified = await world('preview-unverified');
  await rm(join(unverified.jobs.dir('app', 'P-1'), PREVIEW_CHECKOUT_FILE));
  for (const [w, expected] of [[snapshotless, 'unavailable:snapshot_unavailable'], [unverified, 'unavailable:checkout_unverified']] as const) {
    const owner = w.owner();
    try {
      await owner.reconcile();
      await owner.reconcile();
      assert.deepEqual([statusOf(owner.statusFor(await w.job())), w.launches], [expected, 0]);
    } finally {
      await owner.close();
    }
  }
  // The snapshot's failure holds for the hand-over: the job leaves it (a pass without it) and comes
  // back to the same one with its snapshot restored, still snapshot_unavailable and never launched.
  const owner = snapshotless.owner();
  try {
    await owner.reconcile();
    const handedOver = await snapshotless.job();
    await snapshotless.write({ state: 'ready_for_human_review' });
    await owner.reconcile();
    await writeFile(snapshotFile, frozen);
    await snapshotless.write({ state: handedOver.state });
    await owner.reconcile();
    await owner.reconcile();
    assert.deepEqual([statusOf(owner.statusFor(await snapshotless.job())), snapshotless.launches], ['unavailable:snapshot_unavailable', 0]);
  } finally {
    await owner.close();
  }
});

test('the timeout counts from the attempt\'s start: a launch or a sandbox that never acknowledges ends at readiness_timeout, a late launch is killed; close() during a launch waits for it and leaves nothing', { timeout: 60_000 }, async () => {
  const hung = await world('preview-hung-launch', { timeoutMs: 1000 });
  let late: (() => void) | undefined;
  let lateKilled = false;
  const lateProcess = { stdin: new PassThrough(), stdout: new PassThrough(), started: Promise.resolve(true), exited: new Promise<void>(() => undefined), kill: async () => void (lateKilled = true) };
  const hungOwner = hung.owner(() => new Promise((resolve) => (late = () => resolve(lateProcess))));
  try {
    await hungOwner.reconcile();
    assert.equal(statusOf(await until(hungOwner, hung, settled)), 'unavailable:readiness_timeout');
    // close() after the timeout, the launch still under way: it resolves only once the late process is killed.
    let closedYet = false;
    const closing = hungOwner.close().then(() => (closedYet = true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(closedYet, false);
    late!();
    await closing;
    assert.equal(lateKilled, true);
  } finally {
    await hungOwner.close();
  }
  const silent = await world('preview-silent', { timeoutMs: 1000 });
  const silentOwner = silent.owner(async () => processOf(spawn('sleep', ['30'], { stdio: ['pipe', 'pipe', 'ignore', 'pipe'], detached: true })));
  try {
    await silentOwner.reconcile();
    assert.equal(statusOf(await until(silentOwner, silent, settled)), 'unavailable:readiness_timeout');
  } finally {
    await silentOwner.close();
  }
  // close() while the launch is under way: it resolves only once the late process is killed and the port is free.
  const closing = await world('preview-closing');
  let release: (() => void) | undefined;
  let killed = false;
  const owner = closing.owner(() => new Promise((resolve) => (release = () => resolve({ ...lateProcess, kill: async () => void (killed = true) }))));
  await owner.reconcile();
  for (let index = 0; index < 200 && release === undefined; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const closed = owner.close();
  await new Promise((resolve) => setTimeout(resolve, 50));
  release!();
  await closed;
  assert.equal(killed, true);
  assert.match(await raw(closing.port, 'GET / HTTP/1.1\r\n\r\n'), /^$/);
});

test('readiness is the answer\'s status: a 200 whose body never ends is ready; a probe whose head trickles in ends at its deadline, pending', { timeout: 60_000 }, async () => {
  const w = await world('preview-stream', { mode: 'stream', timeoutMs: 3000 });
  const owner = w.owner();
  try {
    await owner.reconcile();
    assert.equal(statusOf(await until(owner, w, settled)), 'ready');
  } finally {
    await owner.close();
  }
  assert.equal(await childGone(w), true);
  // A server that sends one header line every 50 ms and never ends its head.
  const sockets = new Set<Socket>();
  const trickle = createNetServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.write('HTTP/1.1 200 OK\r\n');
    const tick = setInterval(() => socket.write('x-more: 1\r\n'), 50);
    socket.on('close', () => clearInterval(tick));
  });
  await new Promise<void>((resolve) => trickle.listen(0, '127.0.0.1', resolve));
  try {
    const started = Date.now();
    assert.equal(await probe((trickle.address() as AddressInfo).port, '/', 500), 'pending');
    assert.ok(Date.now() - started < 2000);
  } finally {
    sockets.forEach((socket) => socket.destroy());
    await new Promise((resolve) => trickle.close(resolve));
  }
});

test('a readiness path the schema accepts is probed as a valid request target: non-ASCII characters go as percent-encoded UTF-8, ASCII and its % escapes as they are', async () => {
  assert.equal(requestTarget('/健康'), '/%E5%81%A5%E5%BA%B7');
  assert.equal(requestTarget('/é/ready'), '/%C3%A9/ready');
  assert.equal(requestTarget('/a%20b/x.json'), '/a%20b/x.json');
  assert.equal(requestTarget('/'), '/');
  assert.equal(requestTarget('/😀'), '/%F0%9F%98%80');
  // The server answers 2xx only at the encoded path: a probe of each Unicode path is ready.
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.url ?? '');
    res.writeHead(['/%E5%81%A5%E5%BA%B7', '/%C3%A9/ready'].includes(req.url ?? '') ? 200 : 404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    assert.equal(await probe(port, '/健康'), 'ready');
    assert.equal(await probe(port, '/é/ready'), 'ready');
    assert.equal(await probe(port, '/missing'), 'pending');
    assert.deepEqual(seen, ['/%E5%81%A5%E5%BA%B7', '/%C3%A9/ready', '/missing']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('the bridge\'s end while the command lives: process_exited, latched, the process group killed', { timeout: 60_000 }, async () => {
  const w = await world('preview-bridge-gone');
  const cut = new PassThrough();
  let source: Readable | undefined;
  const owner = w.owner(async (input) => {
    const launched = await w.fixture(input);
    source = launched.stdout;
    source.pipe(cut);
    return { ...launched, stdout: cut };
  });
  try {
    await owner.reconcile();
    assert.equal(statusOf(await until(owner, w, settled)), 'ready');
    source!.unpipe(cut);
    cut.end();
    assert.equal(statusOf(await until(owner, w, (view) => statusOf(view) === 'unavailable:process_exited')), 'unavailable:process_exited');
    assert.equal(await childGone(w), true);
    await owner.reconcile();
    assert.deepEqual([w.launches, statusOf(owner.statusFor(await w.job()))], [1, 'unavailable:process_exited']);
  } finally {
    await owner.close();
  }
});

test('a stop under way is awaited: close() while a process_exited cleanup still kills returns only once that kill is over', { timeout: 60_000 }, async () => {
  const w = await world('preview-slow-kill');
  const cut = new PassThrough();
  let source: Readable | undefined;
  let release: (() => void) | undefined;
  let killDone = false;
  const owner = w.owner(async (input) => {
    const launched = await w.fixture(input);
    source = launched.stdout;
    source.pipe(cut);
    const kill = async (): Promise<void> => {
      await new Promise<void>((resolve) => (release = resolve));
      await launched.kill();
      killDone = true;
    };
    return { ...launched, stdout: cut, kill };
  });
  try {
    await owner.reconcile();
    assert.equal(statusOf(await until(owner, w, settled)), 'ready');
    // The bridge ends: the failure's stop starts and its kill waits for release.
    source!.unpipe(cut);
    cut.end();
    for (let index = 0; index < 200 && release === undefined; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.notEqual(release, undefined);
    let closedYet = false;
    const closing = owner.close().then(() => (closedYet = true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(closedYet, false);
    release!();
    await closing;
    assert.equal(killDone, true);
    assert.equal(await childGone(w), true);
  } finally {
    release?.();
    await owner.close();
  }
});

test('a tick while a pass is still running is skipped: slow passes never pile up', async () => {
  let passes = 0;
  const jobs = { list: async () => (passes += 1, await new Promise((resolve) => setTimeout(resolve, 200)), []) } as unknown as JobStore;
  const owner = new ManagedPreview({ jobs, checkout: async () => '/', launch: undefined, sandbox: { configDir: '/', stateDir: '/', worktreeRoot: '/', home: '/', env: {} }, onChange: () => undefined, intervalMs: 10 });
  owner.start();
  await new Promise((resolve) => setTimeout(resolve, 500));
  await owner.close();
  // About one pass per 200 ms, never one per 10 ms tick.
  assert.ok(passes >= 2 && passes <= 4, String(passes));
});

test('no preview without one: a workflow without it, a classic or legacy job; the job\'s stored engine counts, not the workspace\'s', { timeout: 60_000 }, async () => {
  for (const [name, options] of [['preview-none', { preview: false }], ['preview-classic', { engine: 'classic' }], ['preview-legacy', { engine: 'legacy' }]] as const) {
    const w = await world(name, options);
    const owner = w.owner();
    try {
      await owner.reconcile();
      assert.deepEqual([owner.statusFor(await w.job()), w.launches], [undefined, 0], name);
    } finally {
      await owner.close();
    }
  }
  // The workspace runs classic (never switched, or rolled back): the workflow job still has its preview.
  const w = await world('preview-rollback');
  const owner = w.owner();
  try {
    assert.equal(await readWorkspaceEngine('app', join(w.jobs.root, '..')), 'classic');
    await owner.reconcile();
    assert.equal(statusOf(await until(owner, w, settled)), 'ready');
  } finally {
    await owner.close();
  }
});

test('while it runs: edits and commits on the branch keep it; a refused action that keeps the hand-over keeps it; a branch switch or a lost receipt stops it, checkout_unverified and latched; a new hand-over gets a new attempt', { timeout: 90_000 }, async () => {
  const w = await world('preview-owner');
  const owner = w.owner();
  try {
    await owner.reconcile();
    assert.equal(statusOf(await until(owner, w, settled)), 'ready');
    await writeFile(join(w.repo, 'page.html'), '<p>edited</p>\n');
    git(w.repo, 'commit', '-q', '-am', 'mine');
    await w.write({ handoff_skipped: { code: 'config_locked', message: 'Another job runs.' } } as Partial<Job>);
    await owner.reconcile();
    assert.equal(statusOf(owner.statusFor(await w.job())), 'ready');
    git(w.repo, 'switch', '-q', 'main');
    await owner.reconcile();
    assert.equal(statusOf(owner.statusFor(await w.job())), 'unavailable:checkout_unverified');
    assert.equal(await childGone(w), true);
    git(w.repo, 'switch', '-q', 'P-1-branch');
    await owner.reconcile();
    assert.deepEqual([statusOf(owner.statusFor(await w.job())), w.launches], ['unavailable:checkout_unverified', 1]);
    // A new hand-over (its own time and receipt): a fresh attempt.
    const job = await w.write({ handover: { ...(await w.job()).handover!, at: '2026-12-14T12:00:00.000Z' } });
    await recordPreviewCheckout(w.jobs.dir('app', 'P-1'), job, { checkout: w.repo, at: job.handover!.at, saved: job.handover!.saved });
    await owner.reconcile();
    assert.equal(statusOf(await until(owner, w, settled)), 'ready');
    assert.equal(w.launches, 2);
    // The receipt is lost.
    await rm(join(w.jobs.dir('app', 'P-1'), PREVIEW_CHECKOUT_FILE));
    await owner.reconcile();
    assert.equal(statusOf(owner.statusFor(await w.job())), 'unavailable:checkout_unverified');
    assert.equal(await childGone(w), true);
  } finally {
    await owner.close();
  }
});

test('an Ask for changes under way shows no preview but keeps it; the hand-over record put back a pass later restores the same preview, not a second attempt; a readiness reached meanwhile waits for the outcome', { timeout: 90_000 }, async () => {
  const w = await world('preview-ask-refused');
  const owner = w.owner();
  try {
    await owner.reconcile();
    assert.equal(statusOf(await until(owner, w, settled)), 'ready');
    const handover = (await w.job()).handover!;
    // HandoverPart.askForChanges records step asking with its snapshot once the message passed every check;
    // the record is put back here by the test, whatever the reason.
    const askingJob = await w.write({ handover: { ...handover, step: 'asking', snapshot: handover.saved } });
    await owner.reconcile();
    assert.equal(owner.statusFor(askingJob), undefined);
    assert.equal(await childAlive(w), true);
    await w.write({ handover });
    await owner.reconcile();
    assert.deepEqual([statusOf(owner.statusFor(await w.job())), w.launches], ['ready', 1]);
    assert.equal((await get(w.port, '/', { host: `127.0.0.1:${w.port}` })).status, 200);
  } finally {
    await owner.close();
  }
  assert.equal(await childGone(w), true);
  // Readiness while asking: published only once the hand-over record is back.
  const slow = await world('preview-ask-starting', { mode: 'delayed' });
  const slowOwner = slow.owner();
  try {
    await slowOwner.reconcile();
    assert.equal(statusOf(slowOwner.statusFor(await slow.job())), 'starting');
    const handover = (await slow.job()).handover!;
    await slow.write({ handover: { ...handover, step: 'asking', snapshot: handover.saved } });
    await slowOwner.reconcile();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await slow.write({ handover });
    await slowOwner.reconcile();
    assert.equal(statusOf(await until(slowOwner, slow, settled)), 'ready');
    assert.equal(slow.launches, 1);
  } finally {
    await slowOwner.close();
  }
});

test('an Ask for changes that stays asking across a pass after the checkout gave the branch back (cut off mid-transfer): the preview stops, checkout_unverified, and shows none', { timeout: 60_000 }, async () => {
  const w = await world('preview-ask-switched');
  const owner = w.owner();
  try {
    await owner.reconcile();
    assert.equal(statusOf(await until(owner, w, settled)), 'ready');
    const handover = (await w.job()).handover!;
    const askingJob = await w.write({ handover: { ...handover, step: 'asking', snapshot: handover.saved } });
    git(w.repo, 'switch', '-q', 'main');
    await owner.reconcile();
    assert.equal(owner.statusFor(askingJob), undefined);
    assert.equal(await childGone(w), true);
    assert.match(await raw(w.port, 'GET / HTTP/1.1\r\n\r\n'), /^$/);
    // Even if that hand-over came back as it was, its attempt ended on checkout_unverified.
    git(w.repo, 'switch', '-q', 'P-1-branch');
    await w.write({ handover });
    await owner.reconcile();
    assert.deepEqual([statusOf(owner.statusFor(await w.job())), w.launches], ['unavailable:checkout_unverified', 1]);
  } finally {
    await owner.close();
  }
});

test('the job leaves its hand-over: Take back, Ask for changes (transferred, or asking across a pass, then transferred), the push, an abort and the job\'s removal each stop the preview and show none', { timeout: 120_000 }, async () => {
  const leaves: Array<[string, (w: World, owner: ManagedPreview) => Promise<unknown>]> = [
    ['take back', (w) => w.write({ state: 'ready_for_human_review', handover: undefined } as Partial<Job>)],
    ['asking then transferred', async (w, owner: ManagedPreview) => {
      const handover = (await w.job()).handover!;
      await w.write({ handover: { ...handover, step: 'asking', snapshot: handover.saved } });
      await owner.reconcile();
      assert.equal(await childAlive(w), true);
      return w.write({ state: 'working', handover: undefined } as Partial<Job>);
    }],
    ['ask transferred', (w) => w.write({ state: 'working', handover: undefined } as Partial<Job>)],
    ['push', (w) => w.write({ state: 'pushed' })],
    ['abort', (w) => w.write({ state: 'aborted' })],
    ['removal', (w) => rm(w.jobs.dir('app', 'P-1'), { recursive: true, force: true })],
  ];
  for (const [name, leave] of leaves) {
    const w = await world(`preview-leave-${name.replaceAll(' ', '-')}`);
    const owner = w.owner();
    try {
      await owner.reconcile();
      assert.equal(statusOf(await until(owner, w, settled)), 'ready', name);
      await leave(w, owner);
      const before = w.changes.length;
      await owner.reconcile();
      const job = await w.jobs.read('app', 'P-1');
      assert.equal(job === undefined ? undefined : owner.statusFor(job), undefined, name);
      assert.ok(w.changes.length > before, name);
      assert.equal(await childGone(w), true, name);
      assert.match(await raw(w.port, 'GET / HTTP/1.1\r\n\r\n'), /^$/, name);
    } finally {
      await owner.close();
    }
  }
});

test('the sandbox\'s arguments: the checkout read-only after the root, /run, the settings and state folders, the provider homes, the credentials and the job session\'s denials (other home entries by their real paths, other checkouts, the checkout\'s .env files) hidden, the bridge and Node bound read-only, no network, its own PID namespace, death with the factory; an unsafe overlay or no snapshot is refused before anything starts', async () => {
  const w = await world('preview-args');
  const env = { HOME: join(w.jobs.root, '..', '..', 'home'), PATH: process.env.PATH };
  const home = env.HOME;
  await mkdir(join(home, '.ssh'), { recursive: true });
  // What the job session's denials add: a home entry no list names, one reached through a link (its
  // real path outside the home), another workspace's checkout and the checkout's .env files; the
  // kept .gitconfig stays.
  await mkdir(join(home, '.kube'), { recursive: true });
  await writeFile(join(home, '.kube', 'config'), 'token');
  const aliased = join(temp, 'preview-args-aws-real');
  await mkdir(aliased, { recursive: true });
  await symlink(aliased, join(home, '.aws'));
  const other = join(temp, 'preview-args-other-checkout');
  await mkdir(other, { recursive: true });
  const config = join(w.jobs.root, '..', '..', 'config');
  await saveRegistry({ workspaces: { app: { read_checkout: w.repo, work_checkout: w.repo }, other: { read_checkout: other, work_checkout: other } } }, config);
  await writeFile(join(w.repo, '.env'), 'SECRET=1\n');
  await mkdir(join(w.repo, 'web'), { recursive: true });
  await writeFile(join(w.repo, 'web', '.env.local'), 'SECRET=2\n');
  // An .env inside a protected folder (the checkout's templates, bound read-only again).
  await mkdir(join(w.repo, WORKTREE_WORKFLOWS), { recursive: true });
  await writeFile(join(w.repo, WORKTREE_WORKFLOWS, '.env'), 'SECRET=3\n');
  const input ={ workspace: 'app', checkout: w.repo, jobDir: w.jobs.dir('app', 'P-1'), command: 'npm run dev', port: w.port, configDir: config, stateDir: join(w.jobs.root, '..'), worktreeRoot: join(w.jobs.root, '..', 'worktrees'), home, env };
  const args = await previewArgs(input);
  const at = (...items: string[]): number => args.findIndex((_, index) => items.every((item, offset) => args[index + offset] === item));
  for (const flag of ['--die-with-parent', '--unshare-pid', '--unshare-net']) {
    assert.ok(args.indexOf(flag) >= 0 && args.indexOf(flag) < args.indexOf('--'), flag);
  }
  const repo = realpathSync(w.repo);
  const checkout = at('--ro-bind', repo, repo);
  assert.ok(at('--ro-bind', '/', '/') < checkout && checkout > 0);
  assert.equal(at('--bind', repo, repo), -1);
  assert.ok(at('--tmpfs', '/tmp') < checkout);
  for (const hidden of ['/run', realpathSync(join(home, '.ssh')), realpathSync(join(w.jobs.root, '..')), realpathSync(config), realpathSync(join(home, '.kube')), realpathSync(aliased), realpathSync(other)]) {
    assert.ok(at('--tmpfs', hidden) > checkout, hidden);
  }
  for (const file of [join(repo, '.env'), join(repo, 'web', '.env.local')]) {
    assert.ok(at('--ro-bind', '/dev/null', file) > checkout, file);
  }
  // The protected folder is bound again before the .env inside it is hidden: the most specific mount wins.
  const templates = join(repo, WORKTREE_WORKFLOWS);
  const rebound = at('--ro-bind', templates, templates);
  assert.ok(rebound > checkout, 'templates rebound');
  assert.ok(at('--ro-bind', '/dev/null', join(templates, '.env')) > rebound, 'templates .env hidden after the rebind');
  assert.equal(args.filter((arg, index) => arg === templates && args[index - 1] === '--ro-bind').length, 1);
  assert.equal(args.includes(realpathSync(join(home, '.gitconfig'))), false);
  assert.ok(at('--ro-bind', realpathSync(BRIDGE), BRIDGE_PATH) > checkout);
  assert.ok(at('--ro-bind', realpathSync(process.execPath), NODE_PATH) > checkout);
  const tail = args.slice(args.indexOf('--') + 1);
  assert.deepEqual([tail[0], tail[1], tail.at(-1)], ['/bin/sh', '-c', 'npm run dev']);
  assert.ok(tail.includes(BRIDGE_PATH) && tail.includes(String(w.port)));
  // Refused: the overlay replaced by a link, then no snapshot.
  const overlay = join(config, 'workflows', 'app.yaml');
  const text = await readFile(overlay, 'utf8');
  await rm(overlay);
  await writeFile(`${overlay}.real`, text);
  await symlink(`${overlay}.real`, overlay);
  await assert.rejects(previewArgs(input), (error: unknown) => error instanceof GuardRefusal && error.code === 'sandbox_unavailable' && error.reason === 'mount_unsafe');
  await rm(join(w.jobs.dir('app', 'P-1'), 'workflow.snapshot.json'));
  await assert.rejects(previewArgs(input), (error: unknown) => error instanceof GuardRefusal && error.reason === 'mount_unsafe');
});

test('the bridge\'s frames: bounded payloads, known types only, empty control frames; the relay\'s streams stop at MAX_STREAMS, a cancel from the bridge ends a stream and closing the relay ends them all; refusal reads the request\'s raw headers', async () => {
  const decoder = new FrameDecoder();
  const frame = encodeFrame('data', 7, Buffer.from('abc'));
  assert.deepEqual(decoder.push(frame.subarray(0, 4)), []);
  assert.deepEqual(decoder.push(frame.subarray(4)).map((each) => [each.type, each.id, each.payload.toString()]), [['data', 7, 'abc']]);
  assert.throws(() => encodeFrame('data', 1, Buffer.alloc(MAX_FRAME_PAYLOAD + 1)), RangeError);
  const header = (type: number, length: number): Buffer => {
    const bytes = Buffer.alloc(9);
    bytes.writeUInt8(type, 0);
    bytes.writeUInt32BE(1, 1);
    bytes.writeUInt32BE(length, 5);
    return bytes;
  };
  assert.throws(() => new FrameDecoder().push(header(2, MAX_FRAME_PAYLOAD + 1)), /Malformed/);
  assert.throws(() => new FrameDecoder().push(header(9, 0)), /Malformed/);
  assert.throws(() => new FrameDecoder().push(header(1, 1)), /Malformed/);
  const toBridge = new PassThrough();
  const fromBridge = new PassThrough();
  const mux = new BridgeMux(toBridge, fromBridge);
  const streams = Array.from({ length: MAX_STREAMS }, () => mux.open()!);
  const errors: string[] = [];
  streams.forEach((stream) => stream.on('error', (error: Error) => errors.push(error.message)));
  assert.equal(mux.open(), undefined);
  const closed = new Promise((resolve) => streams[0]!.once('close', resolve));
  fromBridge.write(encodeFrame('cancel', 1));
  await closed;
  assert.equal(mux.size, MAX_STREAMS - 1);
  mux.close();
  assert.equal(mux.size, 0);
  assert.equal(mux.open(), undefined);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(errors.length, MAX_STREAMS);
  // What went to the bridge: one empty open frame per stream, numbered from 1; no answer to its cancel.
  const sent = new FrameDecoder().push(toBridge.read() as Buffer);
  assert.deepEqual(sent.map((each) => [each.type, each.payload.length]), Array.from({ length: MAX_STREAMS }, () => ['open', 0]));
  assert.deepEqual(sent.map((each) => each.id), Array.from({ length: MAX_STREAMS }, (_, index) => index + 1));
  assert.equal(refusal({ method: 'GET', url: '/', rawHeaders: ['Host', '127.0.0.1:5000'] }, 5000), undefined);
  assert.notEqual(refusal({ method: 'GET', url: '*', rawHeaders: ['Host', '127.0.0.1:5000'] }, 5000), undefined);
});

// ---------- The real sandbox ----------

const realSkip = (): string | false => (process.platform !== 'linux' || findBwrap() === undefined || !bubblewrapStarts() ? BWRAP_CANNOT_START : false);

// A preview command that writes what it sees into the checkout's parent (bound read-only, so it
// answers on HTTP instead): its working directory, a credential's readability, the host network. A
// file read gives its text or the error's code: a hidden file is /dev/null bound over it, and bwrap's
// --ro-bind mounts nodev, so opening it fails with EACCES (an empty text where a bwrap keeps devices).
const PROBE_COMMAND = (hostPort: number): string => `node -e "
const http = require('node:http'); const fs = require('node:fs'); const net = require('node:net');
const read = (path) => { try { return fs.readFileSync(path, 'utf8'); } catch (error) { return error.code; } };
const seen = { cwd: process.cwd(), ssh: fs.existsSync(process.env.HOME + '/.ssh/id_test') ? read(process.env.HOME + '/.ssh/id_test') : null, host: process.env.HOST, port: process.env.PORT, tmp: (() => { try { fs.writeFileSync('/tmp/x', 'x'); return 'writable'; } catch { return 'no'; } })(), checkout: (() => { try { fs.writeFileSync('x.txt', 'x'); return 'writable'; } catch { return 'read-only'; } })(), dotenv: read('.env'), nestedDotenv: read('factory/workflows/.env'), kube: fs.existsSync(process.env.HOME + '/.kube/config') };
const s = net.connect(${hostPort}, '127.0.0.1'); s.on('connect', () => { seen.network = 'reached'; s.destroy(); }); s.on('error', () => { seen.network = 'refused'; });
http.createServer((q, r) => r.end(JSON.stringify(seen))).listen(Number(process.env.PORT), process.env.HOST);
"`;

test('in the real sandbox: the command runs in the checkout, read-only, with its private /tmp, HOST and PORT; the credentials are hidden and the host\'s loopback is out of reach', { skip: realSkip(), timeout: 90_000 }, async () => {
  const outside = createServer((_req, res) => res.end('outside'));
  await new Promise<void>((resolve) => outside.listen(0, '127.0.0.1', resolve));
  const w = await world('preview-real');
  const home = join(w.jobs.root, '..', '..', 'home');
  await mkdir(join(home, '.ssh'), { recursive: true });
  await writeFile(join(home, '.ssh', 'id_test'), 'secret');
  await mkdir(join(home, '.kube'), { recursive: true });
  await writeFile(join(home, '.kube', 'config'), 'token');
  await writeFile(join(w.repo, '.env'), 'SECRET=1\n');
  await mkdir(join(w.repo, WORKTREE_WORKFLOWS), { recursive: true });
  await writeFile(join(w.repo, WORKTREE_WORKFLOWS, '.env'), 'SECRET=3\n');
  const launch = bwrapLauncher(findBwrap()!);
  const owner = new ManagedPreview({
    jobs: w.jobs, checkout: async () => w.repo, sandbox: { configDir: join(w.jobs.root, '..', '..', 'config'), stateDir: join(w.jobs.root, '..'), worktreeRoot: join(w.jobs.root, '..', 'worktrees'), home, env: { ...process.env, HOME: home } }, onChange: () => undefined,
    launch: (input) => launch({ ...input, command: PROBE_COMMAND((outside.address() as AddressInfo).port) }),
  });
  try {
    await owner.reconcile();
    assert.equal(statusOf(await until(owner, w, settled, 60_000)), 'ready');
    await new Promise((resolve) => setTimeout(resolve, 300));
    const seen = JSON.parse((await get(w.port, '/', { host: `127.0.0.1:${w.port}` })).body) as Record<string, unknown>;
    const { dotenv, nestedDotenv, ...rest } = seen;
    assert.deepEqual(rest, { cwd: w.repo, ssh: null, host: '127.0.0.1', port: String(w.port), tmp: 'writable', checkout: 'read-only', kube: false, network: 'refused' });
    // The checkout's .env files stay hidden, the one inside the protected folder bound again too.
    for (const hidden of [dotenv, nestedDotenv]) {
      assert.ok(hidden === 'EACCES' || hidden === '', String(hidden));
    }
  } finally {
    await owner.close();
    outside.close();
  }
});

test('in the real sandbox: the factory\'s death takes the sandbox and every process in it along', { skip: realSkip(), timeout: 90_000 }, async () => {
  const w = await world('preview-death');
  const script = `
    const { ManagedPreview } = await import(${JSON.stringify(new URL('../src/managed-preview.js', import.meta.url).href)});
    const { bwrapLauncher } = await import(${JSON.stringify(new URL('../src/preview-launch.js', import.meta.url).href)});
    const { JobStore } = await import(${JSON.stringify(new URL('../src/jobs.js', import.meta.url).href)});
    const owner = new ManagedPreview({ jobs: new JobStore(${JSON.stringify(w.jobs.root.replace(/\/jobs$/, ''))}), checkout: async () => ${JSON.stringify(w.repo)},
      launch: (input) => bwrapLauncher(${JSON.stringify(findBwrap())})({ ...input, command: 'sleep 317 & exec node -e "require(\\'node:http\\').createServer((q, r) => r.end(\\'ok\\')).listen(Number(process.env.PORT), process.env.HOST)"' }),
      sandbox: { configDir: ${JSON.stringify(join(w.jobs.root, '..', '..', 'config'))}, stateDir: ${JSON.stringify(join(w.jobs.root, '..'))}, worktreeRoot: ${JSON.stringify(join(w.jobs.root, '..', 'worktrees'))}, home: process.env.HOME, env: process.env }, onChange: () => undefined });
    await owner.reconcile();
    setInterval(() => {}, 1000);`;
  const service = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore', env: process.env });
  try {
    const host = `127.0.0.1:${w.port}`;
    let up = false;
    for (let index = 0; index < 200 && !up; index += 1) {
      up = await get(w.port, '/', { host }).then((answer) => answer.status === 200, () => false);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(up, true);
    const before = spawnSync('pgrep', ['-f', 'sleep 317'], { encoding: 'utf8' }).stdout.trim();
    assert.notEqual(before, '');
    service.kill('SIGKILL');
    let left = before;
    for (let index = 0; index < 100 && left !== ''; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      left = spawnSync('pgrep', ['-f', 'sleep 317'], { encoding: 'utf8' }).stdout.trim();
    }
    assert.equal(left, '');
  } finally {
    service.kill('SIGKILL');
  }
});
