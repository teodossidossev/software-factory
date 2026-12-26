// sf update (SF-101) with real Git on temporary repositories (a bare origin and an install clone
// with factory/package.json and factory/package-lock.json) and fakes for npm, the service
// (systemctl) and sf serve, injected through runUpdate's options. The fake sf serve keeps the job
// records on disk as the real one does (pause, resume, serve-busy), each job's behaviour scripted.
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, cp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { runAutoUpdate } from '../src/auto-update.js';
import { FactoryError } from '../src/errors.js';
import type { Notification } from '../src/notify.js';
import { QueueStore } from '../src/queue.js';
import type { IpcResponse } from '../src/ipc.js';
import { type Job, type JobState, JobStore, now } from '../src/jobs.js';
import { liveOwner, tryLock } from '../src/pid-lock.js';
import { lockPath } from '../src/runner.js';
import {
  type JobRef, markerAtServeStart, markerLines, MarkerWatch, readMarker, runUpdate, testAhead, UPDATE_LOG_FILE, type UpdateMarker, type UpdateOptions, updateOwner, type UpdateServer, type UpdateService, writeMarker,
} from '../src/update.js';
import type { TestsRecord } from '../src/test-command.js';
import { type RunCommand, type ServeBusy, unitDir, updateService } from '../src/service.js';
import { callSocket } from '../src/ipc.js';
import { fileURLToPath } from 'node:url';
import { git, newEnv, newRepo, processEnv, putTask, runCli, script, serve, type Served, stop, temp, turnsStarted } from './support/harness.js';

const COMMIT = 'a'.repeat(40);

// ---------------------------------------------------------------- the repositories

interface Repos {
  origin: string;
  install: string;
  // A clone that pushes new commits to origin.
  dev: string;
  state: string;
}

let counter = 0;

async function repos(name: string): Promise<Repos> {
  counter += 1;
  const root = join(temp, `update-${counter}-${name}`);
  const dev = join(root, 'dev');
  await mkdir(join(dev, 'factory'), { recursive: true });
  git(root, 'init', '-q', '-b', 'main', dev);
  await writeFile(join(dev, '.gitignore'), 'node_modules/\ndist/\n');
  await writeFile(join(dev, 'factory', 'package.json'), '{"name":"f"}\n');
  await writeFile(join(dev, 'factory', 'package-lock.json'), '{"lockfileVersion":3}\n');
  await writeFile(join(dev, 'factory', 'code.txt'), 'v1\n');
  git(dev, 'add', '.');
  git(dev, 'commit', '-q', '-m', 'first');
  const origin = join(root, 'origin.git');
  execFileSync('git', ['clone', '-q', '--bare', dev, origin]);
  git(dev, 'remote', 'add', 'origin', origin);
  git(dev, 'fetch', '-q', 'origin');
  git(dev, 'branch', '-q', '--set-upstream-to=origin/main', 'main');
  const install = join(root, 'install');
  execFileSync('git', ['clone', '-q', origin, install]);
  const state = join(root, 'state');
  await mkdir(state, { recursive: true });
  return { origin, install, dev, state };
}

// A new commit on origin/main; files: path (under the repository) to content.
async function push(r: Repos, subject: string, files: Record<string, string>): Promise<string> {
  for (const [path, content] of Object.entries(files)) {
    await writeFile(join(r.dev, path), content);
  }
  git(r.dev, 'add', '.');
  git(r.dev, 'commit', '-q', '-m', subject);
  git(r.dev, 'push', '-q', 'origin', 'main');
  return git(r.dev, 'rev-parse', 'HEAD').trim();
}

const head = (r: Repos): string => git(r.install, 'rev-parse', 'HEAD').trim();

// ---------------------------------------------------------------- the jobs

function job(workspace: string, ticket: string, state: JobState, extra: Partial<Job> = {}): Job {
  const at = now();
  return {
    workspace, ticket, branch: `${ticket}-x`, base: 'main', continues: null, builds_on: null, builds_on_commit: null,base_commit: COMMIT, worktree: null, prepared_commit: null, target_commit: null, mr_attempts: 0, mr_conflict_turn: false,
    fixes: 0, gate_fixes: 0, gate_tokens: 0, state, iteration: 1, session_id: null, mr: null, created_at: at, updated_at: at, ...extra,
  };
}

async function setState(jobs: JobStore, ref: JobRef, state: JobState, extra: Partial<Job> = {}): Promise<void> {
  const current = (await jobs.read(ref.workspace, ref.ticket))!;
  const { paused: _paused, ...rest } = current;
  await jobs.write({ ...rest, state, ...(state === 'paused' ? { paused: { from: current.state as 'working' | 'awaiting_review', step: 'turn', at: now() } } : {}), ...extra });
}

// A live process standing for a job's runner: its pid in runner.pid. end() ends it.
async function liveRunner(jobs: JobStore, ref: JobRef): Promise<{ end(): Promise<void>; child: ChildProcess }> {
  const child = spawn('sleep', ['120'], { stdio: 'ignore' });
  await new Promise((resolve) => child.once('spawn', resolve));
  await writeFile(lockPath(jobs.dir(ref.workspace, ref.ticket)), `${child.pid}\n`);
  return {
    child,
    end: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const ended = new Promise((resolve) => child.once('exit', resolve));
        child.kill('SIGKILL');
        await ended;
      }
    },
  };
}

// A pid that names no process: a child that has ended.
async function deadPid(): Promise<number> {
  const child = spawn('true', [], { stdio: 'ignore' });
  await new Promise((resolve) => child.once('exit', resolve));
  return child.pid!;
}

// ---------------------------------------------------------------- the fake sf serve

type Handler = (ref: JobRef, jobs: JobStore) => Promise<IpcResponse | undefined>;

class FakeServer implements UpdateServer {
  up = true;
  readonly calls: string[] = [];
  readonly jobs: JobStore;
  readonly state: string;
  // What serve-busy answers, read at each call.
  busy: () => ServeBusy = () => ({ checks: [], handovers: [], revisions: [] });
  // A job's own pause behaviour, by "<workspace>/<ticket>"; undefined: the default.
  readonly onPause = new Map<string, Handler>();
  // The marker as it was when each pause was sent.
  readonly markerAtPause = new Map<string, UpdateMarker | undefined>();

  constructor(state: string) {
    this.state = state;
    this.jobs = new JobStore(state);
  }

  async answers(): Promise<boolean> {
    return this.up;
  }

  async request(command: string, args: string[]): Promise<IpcResponse> {
    if (!this.up) {
      throw new FactoryError('serve_not_running', 'sf serve is not running.');
    }
    this.calls.push([command, ...args].join(' '));
    const [workspace = '', ticket = ''] = args;
    const ref = { workspace, ticket };
    if (command === 'serve-busy') {
      return { ok: true, result: this.busy() };
    }
    if (command === 'pause') {
      this.markerAtPause.set(`${workspace}/${ticket}`, await readMarker(this.state));
      const own = await this.onPause.get(`${workspace}/${ticket}`)?.(ref, this.jobs);
      if (own !== undefined) {
        return own;
      }
      const current = await this.jobs.read(workspace, ticket);
      if (current === undefined || !['working', 'awaiting_review'].includes(current.state)) {
        return { ok: false, error: { code: 'invalid_state', message: `not pausable: ${current?.state}` } };
      }
      await setState(this.jobs, ref, 'paused');
      return { ok: true, result: { state: 'paused' } };
    }
    if (command === 'resume') {
      const current = await this.jobs.read(workspace, ticket);
      if (current?.state !== 'paused') {
        return { ok: false, error: { code: 'invalid_state', message: `not paused: ${current?.state}` } };
      }
      await setState(this.jobs, ref, current.paused?.from ?? 'working');
      return { ok: true, result: { state: 'working' } };
    }
    return { ok: false, error: { code: 'bad_request', message: command } };
  }

  // The commands but the polls of serve-busy.
  sent(): string[] {
    return this.calls.filter((call) => call !== 'serve-busy');
  }
}

// A new sf serve on the fake one's state: it answers, then finishes the update as sf serve does (markerAtServeStart, MarkerWatch.finish).
async function newServe(server: FakeServer): Promise<void> {
  const { finish } = await markerAtServeStart(server.state, () => undefined);
  server.up = true;
  if (finish !== undefined) {
    await new MarkerWatch(server.state, false, {
      resume: ({ workspace, ticket }) => server.request('resume', [workspace, ticket]), catchUp: async () => undefined, log: () => undefined,
    }).finish(finish);
  }
}

// The fake service: installed and active by default; restart stands for the new sf serve.
class FakeService implements UpdateService {
  isInstalled = true;
  isActive = true;
  // Whether the sf serve that answers is the service's own (false: one started by hand).
  isOwn = true;
  readonly calls: string[] = [];
  readonly server: FakeServer;
  // The new sf serve answers after the restart (false: it never comes up).
  comesUp = true;

  constructor(server: FakeServer) {
    this.server = server;
  }

  async installed(): Promise<boolean> {
    return this.isInstalled;
  }

  async active(): Promise<boolean> {
    return this.isActive;
  }

  async ownsServe(): Promise<boolean> {
    return this.isInstalled && this.isActive && this.isOwn && this.server.up;
  }

  async #newServe(): Promise<void> {
    this.server.up = false;
    if (!this.comesUp) {
      return;
    }
    await newServe(this.server);
  }

  async restart(): Promise<void> {
    this.calls.push('restart');
    await this.#newServe();
  }

  async start(): Promise<void> {
    this.calls.push('start');
    await this.#newServe();
  }
}

interface Run {
  options: UpdateOptions;
  server: FakeServer;
  service: FakeService;
  npm: string[];
  lines: string[];
  smokes: number;
}

// The options of one run; the fake npm fails a step named in failOn (by the tree: a file
// factory/BROKEN makes npm run build fail, unless the step is told otherwise).
function setup(r: Repos, extra: Partial<UpdateOptions> & { failOn?: (args: string[], cwd: string) => boolean } = {}): Run {
  const server = new FakeServer(r.state);
  const service = new FakeService(server);
  const run: Run = { server, service, npm: [], lines: [], smokes: 0, options: undefined as unknown as UpdateOptions };
  const failOn = extra.failOn ?? ((args, cwd) => args.join(' ') === 'run build' && existsSync(join(cwd, 'BROKEN')));
  run.options = {
    stateDir: r.state, install: r.install, packageDir: 'factory', mode: 'update', smoke: true, server, service,
    npm: async (args, cwd) => {
      run.npm.push(`${args.join(' ')} @${git(r.install, 'rev-parse', '--short', 'HEAD').trim()}`);
      assert.equal(cwd, join(r.install, 'factory'));
      if (args[0] === 'ci') {
        // What npm ci leaves: ignored files only.
        await mkdir(join(cwd, 'node_modules'), { recursive: true });
        await writeFile(join(cwd, 'node_modules', 'x.js'), '');
      }
      return failOn(args, cwd) ? { code: 1, output: 'error TS2322: broken\nlast line of the failure' } : { code: 0, output: `${args.join(' ')} done` };
    },
    runSmoke: async () => {
      run.smokes += 1;
      return true;
    },
    print: (line) => run.lines.push(line),
    pollMs: 20, drainTimeoutMs: 5_000, serveStartMs: 2_000,
    ...extra,
  };
  return run;
}

const A = { workspace: 'app', ticket: 'A-1' };
const B = { workspace: 'app', ticket: 'B-1' };

async function rejectsWith(promise: Promise<unknown>, code: string): Promise<FactoryError> {
  let caught: unknown;
  await assert.rejects(promise, (error: unknown) => {
    caught = error;
    return error instanceof FactoryError && error.code === code;
  });
  return caught as FactoryError;
}

// ---------------------------------------------------------------- the tests

test('sf update refuses a dirty install, another branch and a diverged one before it pauses anything or writes the marker', async () => {
  const r = await repos('refusals');
  await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  const run = setup(r);
  await run.server.jobs.write(job('app', 'A-1', 'working'));

  await writeFile(join(r.install, 'factory', 'code.txt'), 'local edit\n');
  const dirty = await rejectsWith(runUpdate(run.options), 'install_not_clean');
  assert.match(dirty.message, /factory\/code\.txt/);
  git(r.install, 'checkout', '-q', '--', '.');

  git(r.install, 'switch', '-q', '-c', 'other');
  const branch = await rejectsWith(runUpdate(run.options), 'install_not_on_main');
  assert.match(branch.message, /branch other/);
  git(r.install, 'switch', '-q', 'main');

  await writeFile(join(r.install, 'local.txt'), 'x\n');
  git(r.install, 'add', '.');
  git(r.install, 'commit', '-q', '-m', 'local commit');
  const diverged = await rejectsWith(runUpdate(run.options), 'install_diverged');
  assert.match(diverged.message, /cannot fast-forward/);

  assert.deepEqual(run.server.sent(), []);
  assert.deepEqual(run.npm, []);
  assert.equal(await readMarker(r.state), undefined);
  assert.equal((await run.server.jobs.read('app', 'A-1'))!.state, 'working');
});

test('sf update does nothing when the install is up to date; --check reports how far behind and changes nothing', async () => {
  const r = await repos('uptodate');
  const run = setup(r);
  await run.server.jobs.write(job('app', 'A-1', 'working'));
  assert.equal(await runUpdate(run.options), 0);
  assert.match(run.lines.join('\n'), /up to date with origin\/main/);
  assert.deepEqual(run.server.sent(), []);

  const before = head(r);
  await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  await push(r, 'third: the newest', { 'factory/code.txt': 'v3\n' });
  const check = setup(r, { mode: 'check' });
  assert.equal(await runUpdate(check.options), 0);
  assert.match(check.lines.join('\n'), /2 commit\(s\) behind origin\/main; newest: third: the newest/);
  assert.equal(head(r), before);
  assert.deepEqual(check.server.sent(), []);
  assert.deepEqual(check.npm, []);
  assert.equal(await readMarker(r.state), undefined);
});

test('acceptance: one job working, one paused by the user: the first is paused, its runner awaited, the install pulled, built, the service restarted, only it resumed, sf smoke run', async () => {
  const r = await repos('acceptance');
  const target = await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  const start = head(r);
  const run = setup(r);
  const jobs = run.server.jobs;
  await jobs.write(job('app', 'A-1', 'working'));
  await jobs.write(job('app', 'B-1', 'paused', { paused: { from: 'working', step: 'turn', at: now() } }));
  await jobs.write(job('web', 'C-1', 'needs_human'));
  const runner = await liveRunner(jobs, A);
  // The runner ends a little after the pause; nothing is pulled before.
  run.server.onPause.set('app/A-1', async (ref) => {
    await setState(jobs, ref, 'paused');
    setTimeout(() => void runner.end(), 300);
    return { ok: true, result: { state: 'paused' } };
  });
  let pulledUnderRunner = false;
  const npm = run.options.npm;
  run.options.npm = async (args, cwd) => {
    pulledUnderRunner ||= runner.child.exitCode === null && runner.child.signalCode === null;
    return npm(args, cwd);
  };
  assert.equal(await runUpdate(run.options), 0, run.lines.join('\n'));
  assert.equal(pulledUnderRunner, false);
  assert.equal(head(r), target);
  assert.deepEqual(run.npm, [`run build @${target.slice(0, 7)}`, `run typecheck @${target.slice(0, 7)}`]);
  assert.deepEqual(run.service.calls, ['restart']);
  // Only the job it paused was paused and resumed; the user's paused job stays paused.
  assert.deepEqual(run.server.sent(), ['pause app A-1', 'resume app A-1']);
  assert.equal((await jobs.read('app', 'A-1'))!.state, 'working');
  assert.equal((await jobs.read('app', 'B-1'))!.state, 'paused');
  assert.equal((await jobs.read('web', 'C-1'))!.state, 'needs_human');
  // The marker held the job before its pause was sent, and is gone now.
  assert.deepEqual(run.server.markerAtPause.get('app/A-1')?.paused, [A]);
  assert.equal(run.server.markerAtPause.get('app/A-1')?.start_commit, start);
  assert.equal(await readMarker(r.state), undefined);
  assert.equal(run.smokes, 1);
  assert.match(run.lines.join('\n'), /smoke: PASS/);
  assert.equal(git(r.install, 'status', '--porcelain'), '');
  assert.match(await readFile(join(r.state, UPDATE_LOG_FILE), 'utf8'), /\$ npm run typecheck/);
});

test('--no-smoke skips the smoke; npm ci runs only when the lockfile changed, and the install is clean afterwards', async () => {
  const r = await repos('lockfile');
  const run = setup(r, { smoke: false });
  const second = await push(r, 'code only', { 'factory/code.txt': 'v2\n' });
  assert.equal(await runUpdate(run.options), 0, run.lines.join('\n'));
  assert.equal(run.smokes, 0);
  assert.match(run.lines.join('\n'), /smoke: skipped \(--no-smoke\)/);
  assert.deepEqual(run.npm, [`run build @${second.slice(0, 7)}`, `run typecheck @${second.slice(0, 7)}`]);

  const third = await push(r, 'a dependency', { 'factory/package-lock.json': '{"lockfileVersion":3,"x":1}\n' });
  const again = setup(r, { smoke: false });
  assert.equal(await runUpdate(again.options), 0, again.lines.join('\n'));
  assert.deepEqual(again.npm, [`ci @${third.slice(0, 7)}`, `run build @${third.slice(0, 7)}`, `run typecheck @${third.slice(0, 7)}`]);
  assert.equal(git(r.install, 'status', '--porcelain'), '');
  assert.ok(existsSync(join(r.install, 'factory', 'node_modules', 'x.js')));
});

test('acceptance: a broken build on origin/main resets the install to the start commit, rebuilds it, resumes the job and reports update_failed', async () => {
  const r = await repos('broken');
  const start = head(r);
  await push(r, 'broken', { 'factory/BROKEN': 'x\n', 'factory/package-lock.json': '{"lockfileVersion":3,"y":2}\n' });
  const run = setup(r);
  await run.server.jobs.write(job('app', 'A-1', 'awaiting_review'));
  const failure = await rejectsWith(runUpdate(run.options), 'update_failed');
  assert.match(failure.message, /last line of the failure/);
  assert.match(failure.message, /update\.log/);
  assert.equal(head(r), start);
  assert.equal(git(r.install, 'status', '--porcelain'), '');
  assert.equal(existsSync(join(r.install, 'factory', 'BROKEN')), false);
  // npm ci for the new lockfile, the build that failed, then npm ci and the build of the old commit.
  const short = start.slice(0, 7);
  assert.deepEqual(run.npm.slice(-2), [`ci @${short}`, `run build @${short}`]);
  assert.equal(run.npm.length, 4);
  assert.deepEqual(run.server.sent(), ['pause app A-1', 'resume app A-1']);
  assert.equal((await run.server.jobs.read('app', 'A-1'))!.state, 'awaiting_review');
  assert.equal(await readMarker(r.state), undefined);
  assert.deepEqual(run.service.calls, []);
  assert.equal(run.smokes, 0);
});

test('a failed rollback leaves the marker in rollback_failed and says so; sf status shows it; --abandon removes it and resumes', async () => {
  const r = await repos('rollback-failed');
  const start = head(r);
  await push(r, 'broken', { 'factory/BROKEN': 'x\n' });
  // Every build fails, the old one too.
  const run = setup(r, { failOn: (args) => args.join(' ') === 'run build' });
  await run.server.jobs.write(job('app', 'A-1', 'working'));
  const failure = await rejectsWith(runUpdate(run.options), 'rollback_failed');
  assert.match(failure.message, /the install may not run/);
  const marker = (await readMarker(r.state))!;
  assert.equal(marker.phase, 'rollback_failed');
  assert.deepEqual(marker.paused, [A]);
  assert.equal(head(r), start);
  assert.equal((await run.server.jobs.read('app', 'A-1'))!.state, 'paused');
  const lines = (await markerLines(r.state)).join('\n');
  assert.match(lines, /update interrupted \(rollback_failed\)/);
  assert.match(lines, new RegExp(start));
  assert.match(lines, /check the install, then sf update --abandon/);
  // sf update again refuses; --abandon removes the marker, then resumes.
  await rejectsWith(runUpdate(setup(r).options), 'update_interrupted');
  const abandon = setup(r, { mode: 'abandon' });
  assert.equal(await runUpdate(abandon.options), 0);
  assert.deepEqual(abandon.server.sent(), ['resume app A-1']);
  assert.equal(await readMarker(r.state), undefined);
  assert.equal((await abandon.server.jobs.read('app', 'A-1'))!.state, 'working');
});

test('a pause that does not pause drops the job from the list and names it: the job moved on, or the pause cut off an MR preparation (mr_interrupted)', async () => {
  const r = await repos('not-paused');
  const target = await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  const run = setup(r);
  const jobs = run.server.jobs;
  await jobs.write(job('app', 'A-1', 'working'));
  await jobs.write(job('app', 'B-1', 'awaiting_review'));
  run.server.onPause.set('app/A-1', async (ref) => {
    await setState(jobs, ref, 'ready_for_human_review');
    return { ok: true, result: { state: 'ready_for_human_review' } };
  });
  run.server.onPause.set('app/B-1', async (ref) => {
    await setState(jobs, ref, 'needs_human', { error: { code: 'mr_interrupted', message: 'paused as its MR preparation began' } });
    return { ok: true, result: { state: 'needs_human' } };
  });
  assert.equal(await runUpdate(run.options), 0, run.lines.join('\n'));
  assert.equal(head(r), target);
  const out = run.lines.join('\n');
  assert.match(out, /app\/A-1: not paused by the update; it is ready_for_human_review/);
  assert.match(out, /app\/B-1: not paused by the update: .*mr_interrupted.*sf say goes on with it/);
  // Neither is resumed.
  assert.deepEqual(run.server.sent(), ['pause app A-1', 'pause app B-1']);
  assert.deepEqual(run.server.markerAtPause.get('app/B-1')?.paused, [B]);
});

test('a pause refused with invalid_state is classified again; a job that parks meanwhile does not hold the drain', async () => {
  const r = await repos('invalid-state');
  await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  const run = setup(r);
  const jobs = run.server.jobs;
  await jobs.write(job('app', 'A-1', 'working'));
  await jobs.write(job('app', 'B-1', 'working'));
  let first = true;
  // A-1 went from working to awaiting_review as the pause arrived: refused, then paused next round.
  run.server.onPause.set('app/A-1', async (ref) => {
    if (first) {
      first = false;
      await setState(jobs, ref, 'awaiting_review');
      return { ok: false, error: { code: 'invalid_state', message: 'moved' } };
    }
    return undefined;
  });
  // B-1 hit a usage limit: parked, idle.
  run.server.onPause.set('app/B-1', async (ref) => {
    await setState(jobs, ref, 'waiting_limit', { paused: { from: 'working', step: 'turn', at: now() }, limit: { provider: 'claude', resets_at: new Date(Date.now() + 3600_000).toISOString() } });
    return { ok: false, error: { code: 'invalid_state', message: 'parked' } };
  });
  assert.equal(await runUpdate(run.options), 0, run.lines.join('\n'));
  assert.deepEqual(run.server.sent(), ['pause app A-1', 'pause app B-1', 'pause app A-1', 'resume app A-1']);
  assert.equal((await jobs.read('app', 'B-1'))!.state, 'waiting_limit');
  assert.equal((await jobs.read('app', 'A-1'))!.state, 'awaiting_review');
});

test('a job that prepares its MR is paused like a working one and resumed after the restart; one whose Pause is refused is asked again at each look until it is idle', async () => {
  const r = await repos('preparing');
  const target = await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  const run = setup(r);
  const jobs = run.server.jobs;
  await jobs.write(job('app', 'A-1', 'preparing_mr'));
  await jobs.write(job('app', 'B-1', 'preparing_mr'));
  run.server.onPause.set('app/A-1', async (ref) => {
    await setState(jobs, ref, 'paused', { paused: { from: 'preparing_mr', step: null, at: now() } });
    return { ok: true, result: { state: 'paused' } };
  });
  // B-1 makes its commit: refused twice, then it is ready and asked no more.
  let asked = 0;
  run.server.onPause.set('app/B-1', async (ref) => {
    asked += 1;
    if (asked === 2) {
      await setState(jobs, ref, 'ready_for_human_review');
    }
    return { ok: false, error: { code: 'invalid_state', message: 'The job is preparing the MR' } };
  });
  assert.equal(await runUpdate(run.options), 0, run.lines.join('\n'));
  assert.equal(head(r), target);
  assert.match(run.lines.join('\n'), /paused app\/A-1 \(it was preparing_mr\)/);
  assert.deepEqual(run.server.sent(), ['pause app A-1', 'pause app B-1', 'pause app B-1', 'resume app A-1']);
  assert.deepEqual([(await jobs.read('app', 'A-1'))!.state, (await jobs.read('app', 'B-1'))!.state], ['preparing_mr', 'ready_for_human_review']);
});

test('a job in starting is waited for, reaches working with its first turn and is then paused; a runner started past a gate is paused too', async () => {
  const r = await repos('starting');
  await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  const run = setup(r);
  const jobs = run.server.jobs;
  await jobs.write(job('app', 'A-1', 'starting'));
  await jobs.write(job('app', 'B-1', 'needs_human'));
  setTimeout(() => void setState(jobs, A, 'working'), 200);
  // A say already past the gate relaunches B-1's runner while A-1 is paused.
  let runner: Awaited<ReturnType<typeof liveRunner>> | undefined;
  run.server.onPause.set('app/A-1', async (ref) => {
    await setState(jobs, ref, 'paused');
    runner = await liveRunner(jobs, B);
    await setState(jobs, B, 'working');
    return { ok: true, result: { state: 'paused' } };
  });
  run.server.onPause.set('app/B-1', async (ref) => {
    await setState(jobs, ref, 'paused');
    await runner?.end();
    return { ok: true, result: { state: 'paused' } };
  });
  assert.equal(await runUpdate(run.options), 0, run.lines.join('\n'));
  const sent = run.server.sent();
  assert.ok(sent.includes('pause app A-1') && sent.includes('pause app B-1'), sent.join(', '));
  assert.deepEqual(sent.filter((call) => call.startsWith('resume')).sort(), ['resume app A-1', 'resume app B-1']);
});

test('sf update waits for a running Task check and a hand-over in sf serve; a handover.step without a live runner does not hold the drain', async () => {
  const r = await repos('busy');
  const target = await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  const run = setup(r);
  const jobs = run.server.jobs;
  const handover = {
    branch: 'C-1-x', saved: COMMIT, base: COMMIT, previous: { branch: 'main' }, untracked: [], template: null, cleanup: null, at: now(), checked_at: null, step: 'handing_over' as const,
  };
  await jobs.write(job('web', 'C-1', 'ready_for_human_review', { handover }));
  const startedAt = Date.now();
  run.server.busy = () => (Date.now() - startedAt < 400 ? { checks: [{ workspace: 'app', ticket: 'T-9' }], handovers: [{ ...B, step: 'take_back' }] } : { checks: [], handovers: [] });
  let pulledAt = 0;
  const npm = run.options.npm;
  run.options.npm = async (args, cwd) => {
    pulledAt ||= Date.now();
    return npm(args, cwd);
  };
  assert.equal(await runUpdate(run.options), 0, run.lines.join('\n'));
  assert.ok(pulledAt - startedAt >= 400, `pulled after ${pulledAt - startedAt} ms`);
  assert.equal(head(r), target);
});

test('sf update waits for a plan revision at work in sf serve and names one that does not end; an answer of serve-busy without revisions, from an earlier sf serve, has none', async () => {
  const r = await repos('revision');
  const start = head(r);
  const target = await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  const held = setup(r, { drainTimeoutMs: 300 });
  held.server.busy = () => ({ checks: [], handovers: [], revisions: [{ workspace: 'app', ticket: 'T-9' }] });
  const failure = await rejectsWith(runUpdate(held.options), 'drain_timeout');
  assert.match(failure.message, /did not settle within 0 s: the plan revision of app\/T-9\. Nothing was pulled/);
  assert.deepEqual([head(r), held.npm, await readMarker(r.state)], [start, [], undefined]);

  const run = setup(r);
  let looks = 0;
  run.server.busy = () => ((looks += 1) < 5 ? { checks: [], handovers: [], revisions: [{ workspace: 'app', ticket: 'T-9' }] } : { checks: [], handovers: [] });
  const npm = run.options.npm;
  let looksAtBuild = 0;
  run.options.npm = async (args, cwd) => {
    looksAtBuild ||= looks;
    return npm(args, cwd);
  };
  assert.equal(await runUpdate(run.options), 0, run.lines.join('\n'));
  assert.ok(looksAtBuild >= 5, `built after ${looksAtBuild} looks`);
  assert.equal(head(r), target);
});

test('sf update gives up when a runner outlives the timeout: the marker removed, the paused jobs resumed, nothing pulled', async () => {
  const r = await repos('timeout');
  const start = head(r);
  await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  const run = setup(r, { drainTimeoutMs: 600 });
  const jobs = run.server.jobs;
  await jobs.write(job('app', 'A-1', 'working'));
  await jobs.write(job('app', 'B-1', 'needs_human'));
  // A-1 pauses; B-1's runner never ends.
  const runner = await liveRunner(jobs, B);
  try {
    const failure = await rejectsWith(runUpdate(run.options), 'drain_timeout');
    assert.match(failure.message, /the runner of app\/B-1/);
    assert.match(failure.message, /Nothing was pulled/);
  } finally {
    await runner.end();
  }
  assert.equal(head(r), start);
  assert.deepEqual(run.npm, []);
  assert.equal(await readMarker(r.state), undefined);
  assert.deepEqual(run.server.sent(), ['pause app A-1', 'resume app A-1']);
  assert.equal((await jobs.read('app', 'A-1'))!.state, 'working');
});

test('an existing marker is never overwritten: a live update refuses with update_in_progress, a dead one in building with update_interrupted', async () => {
  const r = await repos('marker');
  await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  const live: UpdateMarker = { phase: 'draining', pid: process.pid, pid_start: null, start_commit: COMMIT, paused: [A], at: now() };
  await writeMarker(r.state, live);
  await rejectsWith(runUpdate(setup(r).options), 'update_in_progress');
  assert.deepEqual(await readMarker(r.state), live);

  const building: UpdateMarker = { ...live, phase: 'building', pid: await deadPid(), pid_start: '1' };
  await writeMarker(r.state, building);
  const interrupted = await rejectsWith(runUpdate(setup(r).options), 'update_interrupted');
  assert.match(interrupted.message, /sf update --abandon/);
  assert.deepEqual(await readMarker(r.state), building);
  // A dead draining update without a running sf serve: update_interrupted too.
  const draining: UpdateMarker = { ...building, phase: 'draining' };
  await writeMarker(r.state, draining);
  const run = setup(r);
  run.server.up = false;
  await rejectsWith(runUpdate(run.options), 'update_interrupted');
  assert.deepEqual(await readMarker(r.state), draining);
});

test('while sf serve resumes the jobs of the last update, sf update refuses with update_in_progress and leaves the marker; sf status shows the phase and the jobs that are left', async () => {
  const r = await repos('resuming');
  await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  for (const [pid, pidStart, runs] of [[await deadPid(), '1', 'ended'], [process.pid, null, 'running']] as const) {
    const resuming: UpdateMarker = { phase: 'resuming', pid, pid_start: pidStart, start_commit: COMMIT, paused: [A, B], at: now() };
    await writeMarker(r.state, resuming);
    const run = setup(r);
    const refused = await rejectsWith(runUpdate(run.options), 'update_in_progress');
    assert.equal(refused.message, 'update_in_progress: sf serve is resuming the jobs that the last update paused; run sf update again in a moment.');
    assert.deepEqual([await readMarker(r.state), run.server.sent()], [resuming, []]);
    assert.deepEqual(await markerLines(r.state), [
      `update: resuming (sf update pid ${pid}, ${runs}; from ${COMMIT.slice(0, 12)}; paused by it: app/A-1, app/B-1)`,
      'while it runs, sf serve refuses the commands that change something (update_in_progress)',
    ]);
  }
});

test('beside a live sf update that holds update.lock, sf update refuses with the text of the resumes while the marker is in resuming, and with the pid of the other one in any other phase', async () => {
  const r = await repos('resuming-locked');
  await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  const lock = await tryLock(join(r.state, 'update.lock'));
  assert.ok('held' in lock);
  try {
    const other = `update_in_progress: another sf update (pid ${process.pid}) runs; wait for it to end.`;
    for (const [phase, message] of [
      ['resuming', 'update_in_progress: sf serve is resuming the jobs that the last update paused; run sf update again in a moment.'],
      ['draining', other], ['building', other], ['restart_pending', other],
    ] as const) {
      const written: UpdateMarker = { phase, pid: process.pid, pid_start: null, start_commit: COMMIT, paused: [A, B], at: now() };
      await writeMarker(r.state, written);
      const run = setup(r);
      assert.equal((await rejectsWith(runUpdate(run.options), 'update_in_progress')).message, message, phase);
      assert.deepEqual([await readMarker(r.state), run.server.calls], [written, []], phase);
    }
    await writeFile(join(r.state, 'updating'), 'no marker\n');
    assert.equal((await rejectsWith(runUpdate(setup(r).options), 'update_in_progress')).message, other);
  } finally {
    await lock.held.release();
  }
});

test('--abandon removes the marker, then resumes the recorded jobs', async () => {
  const r = await repos('abandon');
  const run = setup(r, { mode: 'abandon' });
  await run.server.jobs.write(job('app', 'A-1', 'paused', { paused: { from: 'awaiting_review', step: 'review', at: now() } }));
  await run.server.jobs.write(job('app', 'B-1', 'paused', { paused: { from: 'working', step: 'turn', at: now() } }));
  await writeMarker(r.state, { phase: 'building', pid: await deadPid(), pid_start: '1', start_commit: COMMIT, paused: [A], at: now() });
  let markerAtResume: boolean | undefined;
  const request = run.server.request.bind(run.server);
  run.server.request = async (command, args) => {
    markerAtResume ??= command === 'resume' ? (await readMarker(r.state)) !== undefined : undefined;
    return request(command, args);
  };
  assert.equal(await runUpdate(run.options), 0);
  assert.equal(markerAtResume, false);
  assert.deepEqual(run.server.sent(), ['resume app A-1']);
  assert.equal((await run.server.jobs.read('app', 'A-1'))!.state, 'awaiting_review');
  assert.equal((await run.server.jobs.read('app', 'B-1'))!.state, 'paused');
  assert.equal(await readMarker(r.state), undefined);
});

test('the new sf serve does not answer within its time: serve_not_started, no smoke, the marker stays in restart_pending', async () => {
  const r = await repos('not-started');
  await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  const run = setup(r, { serveStartMs: 300 });
  run.service.comesUp = false;
  await run.server.jobs.write(job('app', 'A-1', 'working'));
  const failure = await rejectsWith(runUpdate(run.options), 'serve_not_started');
  assert.match(failure.message, /journalctl --user -u software-factory/);
  assert.equal(run.smokes, 0);
  const marker = (await readMarker(r.state))!;
  assert.equal(marker.phase, 'restart_pending');
  assert.deepEqual(marker.paused, [A]);
});

test('the smoke waits for the whole start: an sf serve that answers while the marker is in restart_pending has not started yet, and one that stays so is serve_not_started', async () => {
  const r = await repos('whole-start');
  await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  const run = setup(r);
  await run.server.jobs.write(job('app', 'A-1', 'working'));
  const phases: Array<string | undefined> = [];
  const smoke = run.options.runSmoke;
  run.options.runSmoke = async () => {
    phases.push((await readMarker(r.state))?.phase);
    return smoke();
  };
  let started: Promise<void> = Promise.resolve();
  run.service.restart = async () => {
    // The socket answers at once; the rest of the start takes a while.
    started = new Promise((resolve) => setTimeout(resolve, 400)).then(async () => {
      phases.push(`smokes before: ${run.smokes}`);
      await newServe(run.server);
    });
  };
  assert.equal(await runUpdate(run.options), 0, run.lines.join('\n'));
  await started;
  assert.equal(phases[0], 'smokes before: 0');
  assert.equal(phases.length, 2);
  assert.notEqual(phases[1], 'restart_pending');
  assert.equal(run.smokes, 1);

  await push(r, 'third', { 'factory/code.txt': 'v3\n' });
  const stuck = setup(r, { serveStartMs: 300 });
  stuck.service.restart = async () => undefined;
  await rejectsWith(runUpdate(stuck.options), 'serve_not_started');
  assert.deepEqual([stuck.smokes, (await readMarker(r.state))!.phase], [0, 'restart_pending']);
});

test('without the service, sf update leaves the marker for a restart by hand; an inactive service with a hand-started sf serve is not touched; an inactive one alone is started', async () => {
  const r = await repos('no-service');
  await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  const run = setup(r);
  run.service.isInstalled = false;
  await run.server.jobs.write(job('app', 'A-1', 'working'));
  assert.equal(await runUpdate(run.options), 0);
  assert.match(run.lines.join('\n'), /Restart sf serve now/);
  assert.equal((await readMarker(r.state))!.phase, 'restart_pending');
  assert.deepEqual(run.service.calls, []);
  assert.equal(run.smokes, 0);
  // The hand restart: the new sf serve takes the marker and resumes.
  await newServe(run.server);
  assert.deepEqual(run.server.sent(), ['pause app A-1', 'resume app A-1']);
  assert.equal(await readMarker(r.state), undefined);

  await push(r, 'third', { 'factory/code.txt': 'v3\n' });
  const handStarted = setup(r);
  handStarted.service.isActive = false;
  assert.equal(await runUpdate(handStarted.options), 0);
  assert.deepEqual(handStarted.service.calls, []);
  assert.equal((await readMarker(r.state))!.phase, 'restart_pending');
  await newServe(handStarted.server);

  // No sf serve answers and the service is inactive: updated directly, then started (3h).
  await push(r, 'fourth', { 'factory/code.txt': 'v4\n' });
  const alone = setup(r);
  alone.server.up = false;
  alone.service.isActive = false;
  assert.equal(await runUpdate(alone.options), 0, alone.lines.join('\n'));
  assert.deepEqual(alone.service.calls, ['restart']);
  assert.equal(await readMarker(r.state), undefined);
  assert.equal(alone.smokes, 1);
});

test('without a running sf serve: jobs_running while a runner lives; otherwise updated directly, with the marker in building meanwhile', async () => {
  const r = await repos('direct');
  const target = await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  const run = setup(r);
  run.server.up = false;
  run.service.isInstalled = false;
  const jobs = run.server.jobs;
  await jobs.write(job('app', 'A-1', 'working'));
  const runner = await liveRunner(jobs, A);
  try {
    const refusal = await rejectsWith(runUpdate(run.options), 'jobs_running');
    assert.match(refusal.message, /app\/A-1 \(working\)/);
    assert.match(refusal.message, /start sf serve and run sf update again/);
  } finally {
    await runner.end();
  }
  assert.equal(await readMarker(r.state), undefined);
  let phase: string | undefined;
  const npm = run.options.npm;
  run.options.npm = async (args, cwd) => {
    phase ??= (await readMarker(r.state))?.phase;
    return npm(args, cwd);
  };
  assert.equal(await runUpdate(run.options), 0, run.lines.join('\n'));
  assert.equal(phase, 'building');
  assert.equal(head(r), target);
  assert.equal(await readMarker(r.state), undefined);
  assert.match(run.lines.join('\n'), /Start sf serve/);
  assert.deepEqual(run.server.calls, []);
});

test('end to end with a real sf serve: the working job is paused and its runner ends, the install is pulled and built, the restarted sf serve resumes only that job; the user\'s paused job stays paused', { timeout: 120_000 }, async () => {
  const r = await repos('real-serve');
  const target = await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  const env = await newEnv('update-real-serve');
  const repo = await newRepo(env, 'update-real-serve-repo', false);
  await putTask(env, repo, 'W-1', 'Working');
  await putTask(env, repo, 'U-1', 'Paused by the user');
  await script(env, [{ delayMs: 60_000, write: { 'w.txt': 'x\n' } }, { delayMs: 60_000, write: { 'u.txt': 'x\n' } }, { write: { 'w2.txt': 'w\n' }, text: 'Went on.' }]);
  let served: Served = await serve(env);
  try {
    assert.equal((await runCli(env, ['start', 'app', 'W-1'])).code, 0);
    await turnsStarted(env, 1);
    assert.equal((await runCli(env, ['start', 'app', 'U-1'])).code, 0);
    await turnsStarted(env, 2);
    assert.equal((await runCli(env, ['pause', 'app', 'U-1'])).code, 0);
    const jobs = new JobStore(env.state);
    const lines: string[] = [];
    const npm: string[] = [];
    let runnerAtBuild: boolean | undefined;
    const restarts: string[] = [];
    const answers = async (): Promise<boolean> => callSocket(env.state, { command: 'ping', args: [] }).then((response) => response.ok, () => false);
    const service: UpdateService = {
      installed: async () => true,
      active: async () => true,
      ownsServe: async () => assert.fail('asked with --auto only'),
      restart: async () => {
        restarts.push('restart');
        await stop(served);
        served = await serve(env);
      },
      start: async () => assert.fail('not started'),
    };
    const code = await runUpdate({
      stateDir: env.state, install: r.install, packageDir: 'factory', mode: 'update', smoke: false,
      server: { answers, request: (command, args) => callSocket(env.state, { command, args }) },
      service,
      npm: async (args) => {
        runnerAtBuild ??= existsSync(lockPath(jobs.dir('app', 'W-1')));
        npm.push(args.join(' '));
        return { code: 0, output: '' };
      },
      runSmoke: async () => assert.fail('no smoke with --no-smoke'),
      print: (line) => lines.push(line),
      pollMs: 100,
    });
    assert.equal(code, 0, lines.join('\n'));
    assert.equal(runnerAtBuild, false);
    assert.equal(head(r), target);
    assert.deepEqual(npm, ['run build', 'run typecheck']);
    assert.deepEqual(restarts, ['restart']);
    assert.match(lines.join('\n'), /paused app\/W-1 \(it was working\)/);
    // The new sf serve resumed W-1, and only it.
    const deadline = Date.now() + 20_000;
    while ((await jobs.read('app', 'W-1'))!.state !== 'awaiting_review') {
      assert.ok(Date.now() < deadline, `W-1 is ${(await jobs.read('app', 'W-1'))!.state}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal((await jobs.read('app', 'U-1'))!.state, 'paused');
    assert.equal(await readMarker(env.state), undefined);
    assert.match(served.output, /finishing the update/);
  } finally {
    await stop(served);
  }
});

test('sf serve gone while the update gives up: the marker stays in draining with the jobs it paused, for the next sf serve to resume', async () => {
  const r = await repos('gone');
  const start = head(r);
  await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  const run = setup(r, { drainTimeoutMs: 2_000 });
  const jobs = run.server.jobs;
  await jobs.write(job('app', 'A-1', 'working'));
  await jobs.write(job('app', 'B-1', 'starting'));
  // sf serve stops right after it paused A-1; the next serve-busy fails.
  run.server.onPause.set('app/A-1', async (ref) => {
    await setState(jobs, ref, 'paused');
    setTimeout(() => void (run.server.up = false), 50);
    return { ok: true, result: { state: 'paused' } };
  });
  await assert.rejects(runUpdate(run.options));
  assert.equal(head(r), start);
  const marker = (await readMarker(r.state))!;
  assert.deepEqual([marker.phase, marker.paused], ['draining', [A]]);
  assert.match(run.lines.join('\n'), /the next sf serve resumes them: app\/A-1/);
  assert.equal((await jobs.read('app', 'A-1'))!.state, 'paused');
  // Without sf serve, --abandon leaves it so too.
  const abandon = setup(r, { mode: 'abandon' });
  abandon.server.up = false;
  assert.equal(await runUpdate(abandon.options), 1);
  assert.deepEqual((await readMarker(r.state))!.paused, [A]);
});

test('an sf update killed mid-drain leaves every job it paused in the marker, and the running sf serve resumes them', { timeout: 120_000 }, async () => {
  const r = await repos('killed');
  const start = head(r);
  await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  const env = await newEnv('update-killed', { SF_TEST_MARKER_POLL_MS: '200' });
  const repo = await newRepo(env, 'update-killed-repo', false);
  await putTask(env, repo, 'W-1', 'Working');
  await putTask(env, repo, 'V-1', 'Working too');
  await script(env, [{ delayMs: 60_000, write: { 'w.txt': 'x\n' } }, { delayMs: 60_000, write: { 'v.txt': 'x\n' } }, { write: { 'w2.txt': 'w\n' }, text: 'Went on.' }, { write: { 'v2.txt': 'v\n' }, text: 'Went on.' }]);
  const served = await serve(env);
  const child = { process: undefined as ChildProcess | undefined };
  try {
    assert.equal((await runCli(env, ['start', 'app', 'W-1'])).code, 0);
    await turnsStarted(env, 1);
    assert.equal((await runCli(env, ['start', 'app', 'V-1'])).code, 0);
    await turnsStarted(env, 2);
    const jobs = new JobStore(env.state);
    // A job left in starting, with no runner, holds the drain after the pauses.
    await jobs.write(job('app', 'S-1', 'starting'));
    // sf update in a process of its own, against the real sf serve.
    const updater = join(temp, 'updater.mjs');
    const dist = (path: string): string => JSON.stringify(fileURLToPath(new URL(path, import.meta.url)));
    await writeFile(updater, [
      `import { runUpdate } from ${dist('../src/update.js')};`,
      `import { callSocket } from ${dist('../src/ipc.js')};`,
      'const [state, install] = process.argv.slice(2);',
      'await runUpdate({ stateDir: state, install, packageDir: "factory", mode: "update", smoke: false, pollMs: 100,',
      '  server: { answers: () => callSocket(state, { command: "ping", args: [] }).then((r) => r.ok, () => false), request: (command, args) => callSocket(state, { command, args }) },',
      '  service: { installed: async () => false, active: async () => false, restart: async () => {}, start: async () => {} },',
      '  npm: async () => ({ code: 0, output: "" }), runSmoke: async () => true, print: (line) => console.log(line) });',
    ].join('\n'));
    child.process = spawn(process.execPath, [updater, env.state, r.install], { env: processEnv(env), stdio: 'ignore' });
    const deadline = Date.now() + 30_000;
    for (;;) {
      const marker = await readMarker(env.state).catch(() => undefined);
      if (marker?.paused.length === 2 && (await jobs.read('app', 'W-1'))!.state === 'paused' && (await jobs.read('app', 'V-1'))!.state === 'paused') {
        assert.deepEqual(marker.paused.map((ref) => ref.ticket).sort(), ['V-1', 'W-1']);
        break;
      }
      assert.ok(Date.now() < deadline, 'the drain did not pause both jobs');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const ended = new Promise((resolve) => child.process!.once('exit', resolve));
    child.process.kill('SIGKILL');
    await ended;
    const until = Date.now() + 30_000;
    while ((await readMarker(env.state).catch(() => undefined)) !== undefined || (await jobs.read('app', 'W-1'))!.state === 'paused' || (await jobs.read('app', 'V-1'))!.state === 'paused') {
      assert.ok(Date.now() < until, 'sf serve did not resume the jobs of the killed update');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // Killed before the pull: the install is where it was.
    assert.equal(head(r), start);
    // The resumed turns go on to their end ("Went on."), and their runners end: nothing this test
    // started still writes in its folders when the file's cleanup removes them.
    const settled = Date.now() + 30_000;
    for (;;) {
      const states = await Promise.all(['W-1', 'V-1'].map(async (ticket) => (await jobs.read('app', ticket))!.state));
      const owners = await Promise.all(['W-1', 'V-1'].map((ticket) => liveOwner(lockPath(jobs.dir('app', ticket)))));
      if (states.every((state) => state !== 'working' && state !== 'paused') && owners.every((owner) => owner === undefined)) {
        break;
      }
      assert.ok(Date.now() < settled, `the resumed turns did not end: ${states.join(', ')}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } finally {
    child.process?.kill('SIGKILL');
    await stop(served);
  }
});

// ---------------------------------------------------------------- the memory drop-in (SF-410)

const STALE = '[Service]\nstale\n';

// The real service of sf update (updateService, SF_SERVICE_MEMORY_MAX=48G) over a fake systemctl,
// in a unit directory of its own: the unit file there unless not installed, memory.conf holding
// STALE. Every systemctl call and npm step is logged in order with what memory.conf held then. The
// fake restart and start stand for the new sf serve, as FakeService's do. pid: what the ping of the
// sf serve that answers reports; mainPid: what systemctl show prints ('': it fails).
async function realService(r: Repos, run: Run, opts: { installed?: boolean; active?: boolean; pid?: number | undefined; mainPid?: string } = {}): Promise<{ events: string[]; dropin: string }> {
  const home = join(r.state, '..', 'home');
  const env = { XDG_CONFIG_HOME: join(home, 'cfg') };
  const dir = unitDir(env, home);
  const dropin = join(dir, 'software-factory.service.d', 'memory.conf');
  await mkdir(join(dropin, '..'), { recursive: true });
  await writeFile(dropin, STALE);
  if (opts.installed !== false) {
    await writeFile(join(dir, 'software-factory.service'), '[Service]\n');
  }
  const events: string[] = [];
  const held = async (): Promise<string> => {
    const text = await readFile(dropin, 'utf8');
    return text === STALE ? 'stale' : (text.split('\n').find((line) => line.startsWith('MemoryMax=')) ?? 'no MemoryMax');
  };
  const server = run.server;
  const systemctl: RunCommand = async (file, args) => {
    const line = [file, ...args].join(' ');
    events.push(`${line} <- ${await held()}`);
    if (line === 'systemctl --user is-active software-factory') {
      return { code: 0, stdout: opts.active === false ? 'inactive\n' : 'active\n', stderr: '' };
    }
    if (line === 'systemctl --user show software-factory --property=MainPID --value') {
      return { code: opts.mainPid ? 0 : 1, stdout: opts.mainPid ?? '', stderr: '' };
    }
    if (line === 'systemctl --user restart software-factory' || line === 'systemctl --user start software-factory') {
      server.up = false;
      await newServe(server);
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  const npm = run.options.npm;
  run.options.npm = async (args, cwd) => {
    events.push(`npm ${args.join(' ')} <- ${await held()}`);
    return npm(args, cwd);
  };
  run.options.service = updateService({ env, home, memoryMax: '48G', run: systemctl, serveAnswers: () => server.answers(), servePid: async () => (server.up ? opts.pid : undefined) });
  return { events, dropin };
}

const BUILD = ['npm run build <- stale', 'npm run typecheck <- stale'];

test('sf update with the real service: after a good build memory.conf is rewritten and systemd reloaded, then the service restarted (with or without sf serve) or started', async () => {
  const r = await repos('memory-restart');
  await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  const run = setup(r);
  const { events, dropin } = await realService(r, run);
  assert.equal(await runUpdate(run.options), 0, run.lines.join('\n'));
  assert.deepEqual(events, [...BUILD, 'systemctl --user is-active software-factory <- stale', 'systemctl --user daemon-reload <- MemoryMax=48G', 'systemctl --user restart software-factory <- MemoryMax=48G']);
  assert.equal(await readFile(dropin, 'utf8'), '# Written by sf service install (Software Factory); sf service uninstall removes it.\n[Service]\nOOMPolicy=continue\nMemoryMax=48G\n');

  // No sf serve answers: updated directly, then restarted the same way.
  await push(r, 'third', { 'factory/code.txt': 'v3\n' });
  const direct = setup(r);
  direct.server.up = false;
  const second = await realService(r, direct);
  assert.equal(await runUpdate(direct.options), 0, direct.lines.join('\n'));
  assert.deepEqual(second.events, [...BUILD, 'systemctl --user daemon-reload <- MemoryMax=48G', 'systemctl --user restart software-factory <- MemoryMax=48G']);

  // The service inactive and sf serve gone during the build: started.
  await push(r, 'fourth', { 'factory/code.txt': 'v4\n' });
  const started = setup(r);
  const third = await realService(r, started, { active: false });
  const npm = started.options.npm;
  started.options.npm = async (args, cwd) => {
    started.server.up = false;
    return npm(args, cwd);
  };
  assert.equal(await runUpdate(started.options), 0, started.lines.join('\n'));
  assert.deepEqual(third.events, [...BUILD, 'systemctl --user is-active software-factory <- stale', 'systemctl --user daemon-reload <- MemoryMax=48G', 'systemctl --user start software-factory <- MemoryMax=48G']);
});

test('sf update with the real service leaves memory.conf alone after a failed build, with a hand-started sf serve and without the unit', async () => {
  const r = await repos('memory-untouched');
  const start = head(r);
  await push(r, 'broken', { 'factory/BROKEN': 'x\n' });
  const broken = setup(r);
  const first = await realService(r, broken);
  await rejectsWith(runUpdate(broken.options), 'update_failed');
  assert.ok(first.events.every((event) => event.startsWith('npm ')), first.events.join('\n'));
  assert.equal(await readFile(first.dropin, 'utf8'), STALE);
  assert.equal(head(r), start);

  git(r.dev, 'rm', '-q', 'factory/BROKEN');
  git(r.dev, 'commit', '-q', '-m', 'unbroken');
  git(r.dev, 'push', '-q', 'origin', 'main');
  const handStarted = setup(r);
  const second = await realService(r, handStarted, { active: false });
  assert.equal(await runUpdate(handStarted.options), 0, handStarted.lines.join('\n'));
  assert.match(handStarted.lines.join('\n'), /Restart sf serve now/);
  assert.deepEqual(second.events, [...BUILD, 'systemctl --user is-active software-factory <- stale']);
  assert.equal(await readFile(second.dropin, 'utf8'), STALE);
  await newServe(handStarted.server);

  for (const up of [true, false]) {
    await push(r, `no unit ${up}`, { 'factory/code.txt': `v-${up}\n` });
    const noUnit = setup(r);
    noUnit.server.up = up;
    const third = await realService(r, noUnit, { installed: false });
    await rm(join(r.state, '..', 'home', 'cfg', 'systemd', 'user', 'software-factory.service'), { force: true });
    assert.equal(await runUpdate(noUnit.options), 0, noUnit.lines.join('\n'));
    assert.deepEqual(third.events, BUILD);
    assert.equal(await readFile(third.dropin, 'utf8'), STALE);
    await newServe(noUnit.server);
  }
});

// sf of an install of its own: a clone of origin holding this package's package.json, its built
// dist/src copied in and node_modules linked (both ignored), so sf update looks up that clone, not
// this checkout. Git on PATH is a wrapper that logs each call, then runs the real one.
async function isolatedInstall(r: Repos): Promise<{ cli: string; gitLog: string; gitBin: string }> {
  const ownPackage = fileURLToPath(new URL('../..', import.meta.url));
  await push(r, 'the package', { '.gitignore': 'node_modules\ndist/\n', 'factory/package.json': await readFile(join(ownPackage, 'package.json'), 'utf8') });
  git(r.install, 'pull', '-q', '--ff-only');
  await cp(join(ownPackage, 'dist', 'src'), join(r.install, 'factory', 'dist', 'src'), { recursive: true });
  await symlink(join(ownPackage, 'node_modules'), join(r.install, 'factory', 'node_modules'));
  assert.equal(git(r.install, 'status', '--porcelain'), '');
  const gitBin = join(r.state, '..', 'git-bin');
  const gitLog = join(gitBin, 'calls.log');
  await mkdir(gitBin, { recursive: true });
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  await writeFile(join(gitBin, 'git'), `#!/bin/sh\necho "git $*" >> "${gitLog}"\nexec "${realGit}" "$@"\n`);
  await chmod(join(gitBin, 'git'), 0o755);
  return { cli: join(r.install, 'factory', 'dist', 'src', 'cli.js'), gitLog, gitBin };
}

function runSf(cli: string, env: NodeJS.ProcessEnv, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('the CLI: an invalid SF_SERVICE_MEMORY_MAX refuses a normal sf update before Git is asked or a marker written; --check and --abandon succeed with it', { timeout: 60_000 }, async () => {
  const r = await repos('memory-cli');
  const fixture = await isolatedInstall(r);
  await push(r, 'newer', { 'factory/code.txt': 'v2\n' });
  const env = await newEnv('update-memory-cli');
  const sfEnv = { ...processEnv(env), PATH: `${fixture.gitBin}:${process.env.PATH}`, SF_SERVICE_MEMORY_MAX: '48g' };
  const refused = await runSf(fixture.cli, sfEnv, ['update']);
  assert.equal(refused.code, 1, refused.stdout);
  assert.match(refused.stderr, /^sf: SF_SERVICE_MEMORY_MAX must be off, .*got "48g"\.$/m);
  assert.equal(refused.stdout, '');
  // Not a Git call, so no install looked up and nothing pulled; no marker, so nothing drained.
  assert.equal(existsSync(fixture.gitLog), false);
  assert.equal(await readMarker(env.state), undefined);

  const checked = await runSf(fixture.cli, sfEnv, ['update', '--check']);
  assert.equal(checked.code, 0, checked.stderr);
  assert.match(checked.stdout, /1 commit\(s\) behind origin\/main; newest: newer/);
  assert.match(await readFile(fixture.gitLog, 'utf8'), /^git /m);
  const abandoned = await runSf(fixture.cli, sfEnv, ['update', '--abandon']);
  assert.equal(abandoned.code, 0, abandoned.stderr);
  assert.match(abandoned.stdout, /There is no updating marker; nothing to abandon\./);
});

test('the CLI: the npm of sf update gets no SF_* variable, neither the shell\'s nor one of secrets.env, and everything else as it was', { timeout: 60_000 }, async () => {
  const r = await repos('npm-env');
  const fixture = await isolatedInstall(r);
  await push(r, 'newer', { 'factory/package-lock.json': '{"lockfileVersion":3,"packages":{}}\n' });
  const env = await newEnv('update-npm-env');
  await mkdir(env.config, { recursive: true });
  await writeFile(join(env.config, 'secrets.env'), 'SF_GITHUB_TOKEN=github-secret\nSF_GITLAB_TOKEN=gitlab-secret\nSF_NTFY_URL=http://127.0.0.1:1/topic\nOTHER_TOKEN=other\n');
  // Each call of npm: its arguments and its environment, as one line of JSON.
  const npmLog = join(fixture.gitBin, 'npm.log');
  await writeFile(join(fixture.gitBin, 'npm'), `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(npmLog)}, JSON.stringify([process.argv.slice(2).join(' '), process.env]) + '\\n');\n`);
  await chmod(join(fixture.gitBin, 'npm'), 0o755);
  // No systemd user services for this home.
  await writeFile(join(fixture.gitBin, 'systemctl'), '#!/bin/sh\nexit 1\n');
  await chmod(join(fixture.gitBin, 'systemctl'), 0o755);
  const sfEnv: NodeJS.ProcessEnv = { ...processEnv(env), PATH: `${fixture.gitBin}:${process.env.PATH}`, SF_MODEL: 'm', HTTPS_PROXY: 'http://proxy.example:3128' };
  const updated = await runSf(fixture.cli, sfEnv, ['update', '--no-smoke']);
  assert.equal(updated.code, 0, updated.stdout + updated.stderr);
  const calls = (await readFile(npmLog, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as [string, NodeJS.ProcessEnv]);
  assert.deepEqual(calls.map(([args]) => args), ['ci', 'run build', 'run typecheck']);
  for (const [args, seen] of calls) {
    assert.deepEqual(Object.keys(seen).filter((name) => name.startsWith('SF_')), [], args);
    assert.deepEqual(
      [seen.OTHER_TOKEN, seen.HTTPS_PROXY, seen.PATH, seen.HOME],
      ['other', 'http://proxy.example:3128', sfEnv.PATH, sfEnv.HOME], args,
    );
  }
});

test('the CLI: sf update --auto that fails before the update begins holds the run queue and tells the user, for an invalid SF_SERVICE_MEMORY_MAX and a broken secrets.env, whose line it does not show; without sf serve it still tells', { timeout: 120_000 }, async () => {
  const r = await repos('auto-preflight');
  const fixture = await isolatedInstall(r);
  const received: Array<{ title: unknown; priority: unknown; body: string }> = [];
  const ntfy = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
    req.on('end', () => {
      received.push({ title: req.headers.title, priority: req.headers.priority, body });
      res.writeHead(200).end('{}');
    });
  });
  await new Promise<void>((resolve) => ntfy.listen(0, '127.0.0.1', resolve));
  const env = await newEnv('auto-preflight-cli');
  const sfEnv = { ...processEnv(env), PATH: `${fixture.gitBin}:${process.env.PATH}`, SF_NTFY_URL: `http://127.0.0.1:${(ntfy.address() as AddressInfo).port}/sf` };
  const invalid = { ...sfEnv, SF_SERVICE_MEMORY_MAX: '48g' };
  const store = new QueueStore(env.state, 3);
  const second = '\nThe run queue is held; release it to go on.';
  let served: Served | undefined;
  try {
    served = await serve(env);
    // By hand the refusal does neither.
    assert.equal((await runSf(fixture.cli, invalid, ['update'])).code, 1);
    assert.deepEqual([(await store.read()).held, received], [false, []]);

    const refused = await runSf(fixture.cli, invalid, ['update', '--auto']);
    assert.equal(refused.code, 1, refused.stdout);
    const line = /^sf: (SF_SERVICE_MEMORY_MAX must be off, .*got "48g"\.)$/m.exec(refused.stderr)![1]!;
    const held = await store.read();
    assert.deepEqual([held.held, held.hold_reason], [true, `auto_land: the update failed: ${line}`]);
    assert.deepEqual(received, [{ title: 'Factory update failed', priority: 'high', body: `${line}${second}` }]);
    assert.equal(existsSync(fixture.gitLog), false);
    assert.equal(await readMarker(env.state), undefined);

    assert.equal((await runCli(env, ['queue', 'release'])).code, 0);
    await mkdir(env.config, { recursive: true });
    await writeFile(join(env.config, 'secrets.env'), 'SF_NTFY_TOKEN a-secret-value\n');
    const broken = await runSf(fixture.cli, sfEnv, ['update', '--auto']);
    const words = 'invalid_env_file: secrets.env has a line that is not KEY=VALUE; correct it.';
    assert.deepEqual([broken.code, broken.stderr], [1, `sf: ${words}\n`]);
    assert.equal((await store.read()).hold_reason, `auto_land: the update failed: ${words}`);
    assert.deepEqual(received.slice(1).map(({ body }) => body), [`${words}${second}`]);
    assert.doesNotMatch(broken.stdout, /a-secret-value/);
    await rm(join(env.config, 'secrets.env'));

    // The file that failed is named, whichever of them it is; one that cannot be read and one that says
    // where the files are keep the words of loadEnvFile.
    const machine = join(env.config, 'machine.env');
    const told = async (words: string): Promise<void> => {
      const before = received.length;
      const failed = await runSf(fixture.cli, sfEnv, ['update', '--auto']);
      assert.deepEqual([failed.code, failed.stderr], [1, `sf: ${words}\n`]);
      assert.deepEqual(received.slice(before).map(({ body }) => body), [`${words}${second}`]);
      assert.doesNotMatch(failed.stdout, /a-secret-value/);
    };
    await writeFile(machine, 'SF_NTFY_TOKEN a-secret-value\n');
    await told('invalid_env_file: machine.env has a line that is not KEY=VALUE; correct it.');
    await writeFile(machine, 'SF_CONFIG_DIR=/a-secret-value\n');
    await told('machine.env: SF_CONFIG_DIR says where the settings files are. Set it in the environment, not in a file.');
    await rm(machine);
    await mkdir(machine);
    await told('machine.env could not be read.');
    await rm(machine, { recursive: true });
    received.splice(2);

    // A Git that does not start is told as that, not as an install in no clone; the hold in force stays.
    assert.equal((await runSf(fixture.cli, { ...sfEnv, PATH: env.config }, ['update', '--auto'])).code, 1);
    assert.deepEqual(received.slice(2).map(({ body }) => body), [`spawn git ENOENT${second}`]);
    assert.equal((await store.read()).hold_reason, `auto_land: the update failed: ${words}`);

    await stop(served);
    served = undefined;
    assert.equal((await runSf(fixture.cli, invalid, ['update', '--auto'])).code, 1);
    assert.deepEqual(received.slice(3).map(({ body }) => body), [line]);
  } finally {
    if (served !== undefined) {
      await stop(served);
    }
    await new Promise((resolve) => ntfy.close(resolve));
  }
});

// ---------------------------------------------------------------- one update at a time, the limits, --auto

test('one sf update at a time, its smoke included: a second one is refused before it fetches; the next runs once the first has ended; a dead process\'s lock is taken over', async () => {
  const r = await repos('lock');
  await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  let smokeBegun: () => void = () => undefined;
  let endSmoke: () => void = () => undefined;
  const begun = new Promise<void>((resolve) => (smokeBegun = resolve));
  const ends = new Promise<void>((resolve) => (endSmoke = resolve));
  const first = runUpdate(setup(r, { runSmoke: async () => (smokeBegun(), await ends, true) }).options);
  await begun;
  assert.equal(await readMarker(r.state), undefined); // the marker is gone already: the lock alone refuses
  assert.equal(await updateOwner(r.state), process.pid);
  const target = await push(r, 'third', { 'factory/code.txt': 'v3\n' });
  const before = git(r.install, 'rev-parse', 'origin/main').trim();
  for (const auto of [undefined, true] as const) {
    const second = setup(r, auto === true ? { auto } : {});
    const refused = await rejectsWith(runUpdate(second.options), 'update_in_progress');
    assert.equal(refused.message, `update_in_progress: another sf update (pid ${process.pid}) runs; wait for it to end.`);
    assert.deepEqual([second.server.calls, git(r.install, 'rev-parse', 'origin/main').trim()], [[], before]);
  }
  // --check and --abandon take no lock.
  assert.equal(await runUpdate(setup(r, { mode: 'abandon' }).options), 0);
  assert.equal(await runUpdate(setup(r, { mode: 'check' }).options), 0);
  endSmoke();
  assert.equal(await first, 0);
  assert.equal(await updateOwner(r.state), undefined);

  await writeFile(join(r.state, 'update.lock'), `${await deadPid()}\n`);
  assert.equal(await updateOwner(r.state), undefined);
  assert.equal(await runUpdate(setup(r).options), 0);
  assert.equal(head(r), target);
  assert.equal(existsSync(join(r.state, 'update.lock')), false);
});

test('the fetch and the pull have a limit, by hand and with --auto: what Git started ends with it; a fetch that reaches it is fetch_failed, a pull rolls back', async () => {
  for (const auto of [undefined, true] as const) {
    for (const hanging of ['fetch', 'pull'] as const) {
      const name = `${hanging} ${auto === true ? '--auto' : 'by hand'}`;
      const r = await repos(`limit-${hanging}`);
      await push(r, 'second', { 'factory/code.txt': 'v2\n' });
      const start = head(r);
      const dir = join(r.state, '..');
      const ssh = join(dir, 'ssh');
      const pidFile = join(dir, 'ssh.pid');
      // The connections: the hanging one keeps Git's pipes open until it is ended itself.
      await writeFile(ssh, `#!/bin/sh\nif [ '${hanging}' = pull ] && [ ! -e '${dir}/fetched' ]; then touch '${dir}/fetched'; exec git-upload-pack '${r.origin}'; fi\necho $$ $(cut -d' ' -f6 /proc/$$/stat) > '${pidFile}'\nexec sleep 120\n`);
      await chmod(ssh, 0o755);
      git(r.install, 'remote', 'set-url', 'origin', 'git@example.invalid:o/r.git');
      git(r.install, 'config', 'core.sshCommand', ssh);
      git(r.install, 'config', 'ssh.variant', 'simple');
      const run = setup(r, { gitTimeoutMs: 1_500, ...(auto === true ? { auto } : {}) });
      const failure = await rejectsWith(runUpdate(run.options), hanging === 'fetch' ? 'fetch_failed' : 'update_failed');
      assert.match(failure.message, /it did not end within 2 s and was stopped/, name);
      const [pid, session] = readFileSync(pidFile, 'utf8').trim().split(' ');
      assert.throws(() => process.kill(Number(pid), 0), { code: 'ESRCH' }, name);
      // In this process's session, so ssh can ask in the terminal of an update by hand.
      assert.equal(session, readFileSync('/proc/self/stat', 'utf8').split(' ')[5], name);
      assert.deepEqual([head(r), await readMarker(r.state)], [start, undefined], name);
      if (hanging === 'pull') {
        // A whole sentence on the first line, the log on lines of its own.
        assert.deepEqual(failure.message.split('\n').slice(0, 2), [`update_failed: a step of the update failed; the install is back at ${start.slice(0, 12)}. See update.log in the state directory.`, 'Its last lines:']);
      }
    }
  }
});

test('the limit holds where the processes cannot be looked up: what Git started and holds its pipes open delays the end by two short waits only', async () => {
  const r = await repos('limit-no-proc');
  await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  const start = head(r);
  const dir = join(r.state, '..');
  const pidFile = join(dir, 'ssh.pid');
  await writeFile(join(dir, 'ssh'), `#!/bin/sh\necho $$ $PPID > '${pidFile}'\nexec sleep 120\n`);
  await chmod(join(dir, 'ssh'), 0o755);
  git(r.install, 'remote', 'set-url', 'origin', 'git@example.invalid:o/r.git');
  git(r.install, 'config', 'core.sshCommand', join(dir, 'ssh'));
  git(r.install, 'config', 'ssh.variant', 'simple');
  const failure = await rejectsWith(runUpdate(setup(r, { gitTimeoutMs: 1_000, descendants: () => [] }).options), 'fetch_failed');
  assert.match(failure.message, /it did not end within 1 s and was stopped/);
  const [ssh, gitPid] = readFileSync(pidFile, 'utf8').trim().split(' ').map(Number) as [number, number];
  process.kill(ssh, 'SIGKILL'); // it lived on, with Git's pipes: the update did not wait for it
  assert.throws(() => process.kill(gitPid, 0), { code: 'ESRCH' }); // Git itself was ended by its own limit
  assert.deepEqual([head(r), await readMarker(r.state), await updateOwner(r.state)], [start, undefined, undefined]);
});

test('a Git that reaches its limit has failed, also when it ends with exit code 0 then', async () => {
  const r = await repos('limit-exit-0');
  const bin = join(r.state, '..', 'slow-git');
  await mkdir(bin);
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  await writeFile(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *' fetch '*) trap 'exit 0' TERM; sleep 60 & wait $!;; *) exec '${realGit}' "$@";; esac\n`);
  await chmod(join(bin, 'git'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    const failure = await rejectsWith(runUpdate(setup(r, { gitTimeoutMs: 1_000 }).options), 'fetch_failed');
    assert.match(failure.message, /it did not end within 1 s and was stopped/);
  } finally {
    process.env.PATH = path;
  }
});

const SF = 'software-factory';

function testsRecord(outcome: TestsRecord['outcome']): TestsRecord {
  return { command: 'npm test', started_at: now(), ended_at: now(), duration_ms: 1, exit_code: outcome === 'passed' ? 0 : 1, timed_out: false, outcome, output: '', output_truncated: false };
}

// The registry in a folder of its own, which testAhead reads as sf does, for the length of work.
async function withRegistry(r: Repos, workspaces: Record<string, Record<string, unknown>>, work: (file: string) => Promise<void>): Promise<void> {
  const config = join(r.state, '..', 'config');
  await mkdir(config, { recursive: true });
  const file = join(config, 'workspaces.json');
  await writeFile(file, JSON.stringify({ workspaces: Object.fromEntries(Object.entries(workspaces).map(([name, entry]) => [name, { read_checkout: r.dev, ...entry }])) }));
  const before = process.env.SF_CONFIG_DIR;
  process.env.SF_CONFIG_DIR = config;
  try {
    await work(file);
  } finally {
    if (before === undefined) {
      delete process.env.SF_CONFIG_DIR;
    } else {
      process.env.SF_CONFIG_DIR = before;
    }
  }
}

// A pause that every job grants, one in MR preparation too.
const pauses: Handler = async (ref, jobs) => {
  const { state } = (await jobs.read(ref.workspace, ref.ticket))!;
  await setState(jobs, ref, 'paused', { paused: { from: state as 'working', step: null, at: now() } });
  return { ok: true, result: { state: 'paused' } };
};

test('testAhead: only a workflow job of the factory\'s own workspace with a test_command and no test on record, or a failed one; what cannot be read is no', async () => {
  const r = await repos('test-ahead');
  const jobs = new JobStore(r.state);
  await withRegistry(r, { [SF]: { test_command: 'npm test' }, app: { test_command: 'npm test' } }, async (file) => {
    const one = job(SF, 'P-1', 'preparing_mr', { engine: 'workflow', iteration: 2 });
    await jobs.write(one);
    assert.equal(await testAhead(jobs, one), true);
    await jobs.writeTests(SF, 'P-1', 1, testsRecord('passed')); // an earlier iteration's
    assert.equal(await testAhead(jobs, one), true);
    for (const [outcome, ahead] of [['failed', true], ['unavailable', true], ['passed', false], ['accepted_failing', false]] as const) {
      await jobs.writeTests(SF, 'P-1', 2, testsRecord(outcome));
      assert.equal(await testAhead(jobs, one), ahead, outcome);
    }
    await writeFile(join(jobs.dir(SF, 'P-1'), 'tests-2.json'), '{ "outcome"');
    assert.equal(await testAhead(jobs, one), false);
    await writeFile(join(jobs.dir(SF, 'P-1'), 'tests-2.json'), '{}');
    assert.equal(await testAhead(jobs, one), false);
    await rm(join(jobs.dir(SF, 'P-1'), 'tests-2.json'));
    for (const other of [{ workspace: 'app' }, { engine: undefined }, { engine: 'classic' }, { workflow_superseded: 'move' }]) {
      assert.equal(await testAhead(jobs, { ...one, ...other } as Job), false, JSON.stringify(other));
    }
    assert.equal(await testAhead(jobs, one), true);
    await writeFile(file, '{ not json');
    assert.equal(await testAhead(jobs, one), false);
    await writeFile(file, JSON.stringify({ workspaces: { [SF]: { read_checkout: r.dev } } }));
    assert.equal(await testAhead(jobs, one), false);
  });
});

test('the drain of --auto pauses no job in MR preparation whose whole test is not ahead: it waits for them until drain_timeout; sf update by hand asks them all', async () => {
  for (const auto of [undefined, true] as const) {
    const r = await repos('auto-drain');
    await push(r, 'second', { 'factory/code.txt': 'v2\n' });
    await withRegistry(r, { [SF]: { test_command: 'npm test' }, app: { test_command: 'npm test' } }, async () => {
      const run = setup(r, auto === true ? { auto, drainTimeoutMs: 400 } : {});
      const jobs = run.server.jobs;
      const workflow = { engine: 'workflow' as const };
      await jobs.write(job('app', 'A-1', 'working'));
      await jobs.write(job('app', 'B-1', 'awaiting_review'));
      await jobs.write(job('app', 'M-1', 'preparing_mr', workflow));
      await jobs.write(job(SF, 'P-1', 'preparing_mr', workflow));
      await jobs.write(job(SF, 'P-2', 'preparing_mr', workflow));
      await jobs.writeTests(SF, 'P-2', 1, testsRecord('passed'));
      await jobs.write(job(SF, 'P-3', 'preparing_mr', workflow));
      await jobs.writeTests(SF, 'P-3', 1, testsRecord('accepted_failing'));
      await jobs.write(job(SF, 'P-4', 'preparing_mr'));
      for (const one of await jobs.list()) {
        run.server.onPause.set(`${one.workspace}/${one.ticket}`, pauses);
      }
      const paused = (): string[] => run.server.sent().filter((call) => call.startsWith('pause')).map((call) => call.slice('pause '.length));
      if (auto === undefined) {
        assert.equal(await runUpdate(run.options), 0, run.lines.join('\n'));
        assert.deepEqual(paused(), ['app A-1', 'app B-1', 'app M-1', `${SF} P-1`, `${SF} P-2`, `${SF} P-3`, `${SF} P-4`]);
        return;
      }
      const start = head(r);
      const failure = await rejectsWith(runUpdate(run.options), 'drain_timeout');
      assert.deepEqual(paused(), ['app A-1', 'app B-1', `${SF} P-1`]);
      for (const waited of ['app/M-1', `${SF}/P-2`, `${SF}/P-3`, `${SF}/P-4`]) {
        assert.ok(failure.message.includes(`${waited} (preparing_mr)`), failure.message);
      }
      // What it paused goes on as it was.
      assert.deepEqual([(await jobs.read(SF, 'P-1'))!.state, (await jobs.read('app', 'B-1'))!.state, head(r), await readMarker(r.state)], ['preparing_mr', 'awaiting_review', start, undefined]);
    });
  }
});

test('the drain of --auto reads each job again right before its pause: one in review when the drain begins and in MR preparation with a passed test when its turn comes gets none', async () => {
  const r = await repos('auto-turn');
  const target = await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  await withRegistry(r, { [SF]: { test_command: 'npm test' } }, async () => {
    const run = setup(r, { auto: true });
    const jobs = run.server.jobs;
    await jobs.write(job('app', 'A-1', 'working'));
    await jobs.write(job(SF, 'P-1', 'awaiting_review', { engine: 'workflow' }));
    run.server.onPause.set(`${SF}/P-1`, pauses);
    run.server.onPause.set('app/A-1', async (ref) => {
      await jobs.writeTests(SF, 'P-1', 1, testsRecord('passed'));
      await setState(jobs, { workspace: SF, ticket: 'P-1' }, 'preparing_mr');
      setTimeout(() => void setState(jobs, { workspace: SF, ticket: 'P-1' }, 'ready_for_human_review'), 200); // its commit is made
      return pauses(ref, jobs);
    });
    assert.equal(await runUpdate(run.options), 0, run.lines.join('\n'));
    assert.deepEqual(run.server.sent(), ['pause app A-1', 'resume app A-1']);
    assert.equal(head(r), target);
  });
});

test('the drain of --auto asks once more when the pause is on record in the marker: a test that passes, or a review that turns clean, during that write gets no pause and leaves the marker', async () => {
  const r = await repos('auto-marker-write');
  const target = await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  await withRegistry(r, { [SF]: { test_command: 'npm test' } }, async () => {
    const run = setup(r, { auto: true });
    const jobs = run.server.jobs;
    const P1 = { workspace: SF, ticket: 'P-1' };
    const P2 = { workspace: SF, ticket: 'P-2' };
    await jobs.write(job(SF, 'P-1', 'preparing_mr', { engine: 'workflow' }));
    await jobs.write(job(SF, 'P-2', 'awaiting_review', { engine: 'workflow' }));
    for (const ref of [P1, P2]) {
      run.server.onPause.set(`${SF}/${ref.ticket}`, pauses);
    }
    // Each job's first question is answered as it was; then its test passes, and its commit is made a little later.
    const [read, readTests] = [JobStore.prototype.read, JobStore.prototype.readTests];
    const moved = new Set<string>();
    const recorded = new Set<string>(); // asked again while the marker names it
    const move = async (ref: JobRef): Promise<void> => {
      if (moved.has(ref.ticket)) {
        if ((await readMarker(r.state))?.paused.some((one) => one.ticket === ref.ticket) === true) {
          recorded.add(ref.ticket);
        }
        return;
      }
      moved.add(ref.ticket);
      await jobs.writeTests(SF, ref.ticket, 1, testsRecord('passed'));
      await setState(jobs, ref, 'preparing_mr');
      setTimeout(() => void setState(jobs, ref, 'ready_for_human_review'), 300);
    };
    const mocks = [
      mock.method(JobStore.prototype, 'readTests', async function (this: JobStore, ...args: Parameters<typeof readTests>) {
        const found = await readTests.apply(this, args);
        await move({ workspace: args[0], ticket: args[1] });
        return found;
      }),
      mock.method(JobStore.prototype, 'read', async function (this: JobStore, ...args: Parameters<typeof read>) {
        const found = await read.apply(this, args);
        if (args[1] === 'P-2' && !moved.has('P-2')) {
          await move(P2);
        }
        return found;
      }),
    ];
    try {
      assert.equal(await runUpdate(run.options), 0, run.lines.join('\n'));
    } finally {
      mocks.forEach((one) => one.mock.restore());
    }
    assert.deepEqual([...recorded].sort(), ['P-1', 'P-2']);
    assert.deepEqual(run.server.sent(), []); // no pause, and no resume of a job that the update did not pause
    assert.equal(head(r), target);
  });
});

test('--auto without an sf serve that answers as the installed, active service: service_not_active, nothing fetched, no marker', async () => {
  const cases: Array<[string, (run: Run) => void]> = [
    ['no answer', (run) => void (run.server.up = false)], ['not installed', (run) => void (run.service.isInstalled = false)], ['not active', (run) => void (run.service.isActive = false)],
    ['another sf serve than the service\'s own', (run) => void (run.service.isOwn = false)],
  ];
  const r = await repos('auto-service');
  const before = git(r.install, 'rev-parse', 'origin/main').trim();
  const target = await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  for (const [name, change] of cases) {
    const run = setup(r, { auto: true });
    change(run);
    const refused = await rejectsWith(runUpdate(run.options), 'service_not_active');
    assert.equal(refused.message, 'service_not_active: sf serve does not run as the active service, so the factory does not update itself. Nothing was changed.');
    assert.deepEqual([git(r.install, 'rev-parse', 'origin/main').trim(), head(r), await readMarker(r.state), run.server.sent(), run.npm], [before, before, undefined, [], []], name);
  }
  // It stops while the update looks, or another sf serve takes its place: no job is touched, and never the way without a running sf serve.
  for (const answering of [false, true]) {
    const run = setup(r, { auto: true });
    let looks = 0;
    run.service.ownsServe = async () => {
      run.server.up = (looks += 1) === 1 || answering;
      return looks === 1;
    };
    await rejectsWith(runUpdate(run.options), 'service_not_active');
    assert.deepEqual([looks, head(r), await readMarker(r.state), run.server.sent(), run.npm, run.service.calls], [2, before, undefined, [], [], []]);
  }
  // By hand nothing of this holds: without a running sf serve the install is updated directly.
  const direct = setup(r);
  direct.server.up = false;
  assert.equal(await runUpdate(direct.options), 0);
  assert.equal(head(r), target);
});

test('--auto with the real service and an sf serve started by hand that answers beside the active one: its pid is not the MainPID, or one of the two is not known: service_not_active, nothing fetched, no marker; by hand the update goes on', async () => {
  const r = await repos('auto-foreign');
  const before = head(r);
  await push(r, 'second', { 'factory/code.txt': 'v2\n' });
  const cases: Array<[string, { pid: number | undefined; mainPid: string }]> = [
    ['another pid', { pid: 4242, mainPid: '4243\n' }], ['no main pid', { pid: 4242, mainPid: '0\n' }], ['no answer of systemctl show', { pid: 4242, mainPid: '' }], ['no pid in the ping', { pid: undefined, mainPid: '4243\n' }],
  ];
  for (const [name, pids] of cases) {
    const run = setup(r, { auto: true });
    await run.server.jobs.write(job('app', 'A-1', 'working'));
    const { events } = await realService(r, run, pids);
    await rejectsWith(runUpdate(run.options), 'service_not_active');
    assert.deepEqual([git(r.install, 'rev-parse', 'origin/main').trim(), head(r), await readMarker(r.state), run.server.sent(), run.npm], [before, before, undefined, [], []], name);
    assert.ok(!events.some((event) => /daemon-reload|restart|start software/.test(event)), `${name}: ${events.join(', ')}`);
  }
  // The service's own sf serve: the update goes through to the restart.
  const own = setup(r, { auto: true });
  const { events } = await realService(r, own, { pid: 4243, mainPid: '4243\n' });
  assert.equal(await runUpdate(own.options), 0, own.lines.join('\n'));
  assert.ok(events.some((event) => event.startsWith('systemctl --user restart software-factory')), events.join(', '));
  // By hand nobody asks whose sf serve answers.
  await push(r, 'third', { 'factory/code.txt': 'v3\n' });
  const byHand = setup(r);
  const second = await realService(r, byHand, { pid: 4242, mainPid: '4243\n' });
  assert.equal(await runUpdate(byHand.options), 0, byHand.lines.join('\n'));
  assert.ok(!second.events.some((event) => event.includes('MainPID')) && second.events.some((event) => event.startsWith('systemctl --user restart')), second.events.join(', '));
});

test('the CLI: sf update --auto beside a real sf serve started by hand, with another service active: service_not_active before Git is asked to fetch; it goes on when that sf serve is the service\'s own', { timeout: 120_000 }, async () => {
  const r = await repos('auto-foreign-cli');
  const fixture = await isolatedInstall(r);
  const env = await newEnv('auto-foreign-cli');
  const units = unitDir({ XDG_CONFIG_HOME: join(env.home, '.config') });
  await mkdir(units, { recursive: true });
  await writeFile(join(units, 'software-factory.service'), '[Service]\n');
  const mainPid = join(env.home, 'main-pid');
  await writeFile(join(fixture.gitBin, 'systemctl'), `#!/bin/sh\ncase "$*" in *is-active*) echo active;; *MainPID*) cat "${mainPid}";; esac\n`);
  await chmod(join(fixture.gitBin, 'systemctl'), 0o755);
  const sfEnv = { ...processEnv(env), PATH: `${fixture.gitBin}:${process.env.PATH}`, XDG_CONFIG_HOME: join(env.home, '.config') };
  const served = await serve(env);
  try {
    await writeFile(mainPid, `${process.pid}\n`);
    const refused = await runSf(fixture.cli, sfEnv, ['update', '--auto']);
    assert.equal(refused.code, 1, refused.stdout);
    assert.match(refused.stderr, /service_not_active: sf serve does not run as the active service/);
    assert.doesNotMatch(await readFile(fixture.gitLog, 'utf8'), /fetch/);
    assert.equal(await readMarker(env.state), undefined);

    const ping = await callSocket(env.state, { command: 'ping', args: [] });
    assert.ok(ping.ok);
    await writeFile(mainPid, `${(ping.result as { pid: number }).pid}\n`);
    const own = await runSf(fixture.cli, sfEnv, ['update', '--auto']);
    assert.equal(own.code, 0, own.stderr);
    assert.match(own.stdout, /The install is up to date with origin\/main/);
  } finally {
    await stop(served);
  }
});

test('--auto whose service is gone or inactive once the install is built, or no longer the one that answers, with an sf serve that still answers: serve_not_started, told as a failed update, the marker kept; by hand the restart stays with the user', async () => {
  const cases: Array<[string, (run: Run) => void]> = [
    ['not active', (run) => void (run.service.isActive = false)], ['not installed', (run) => void (run.service.isInstalled = false)], ['another sf serve', (run) => void (run.service.isOwn = false)],
  ];
  for (const [name, change] of cases) {
    for (const byHand of name === 'another sf serve' ? [false] : [false, true]) { // by hand nobody asks whose sf serve answers
      const r = await repos('auto-restart');
      const target = await push(r, 'second', { 'factory/code.txt': 'v2\n' });
      const run = setup(r);
      const npm = run.options.npm;
      run.options.npm = (args, cwd) => {
        change(run); // active at the look before the update, gone during the build
        return npm(args, cwd);
      };
      await run.server.jobs.write(job('app', 'A-1', 'working'));
      const told: Notification[] = [];
      if (byHand) {
        assert.equal(await runUpdate(run.options), 0, name);
        assert.match(run.lines.join('\n'), /Restart sf serve now/);
      } else {
        const failure = await rejectsWith(runAutoUpdate(run.options, { notify: async (notification) => void told.push(notification) }), 'serve_not_started');
        assert.deepEqual(told.map(({ title, body }) => [title, body]), [['Factory update failed', failure.message]], name);
        assert.match(failure.message, /^serve_not_started: sf serve does not run as the active service any more, so it was not restarted\. The smoke was skipped and the marker stays \(restart_pending\)/);
        assert.doesNotMatch(run.lines.join('\n'), /Restart sf serve now/);
      }
      const marker = (await readMarker(r.state))!;
      assert.deepEqual([head(r), marker.phase, marker.paused, run.service.calls, run.smokes], [target, 'restart_pending', [A], [], 0], name);
    }
  }
});

test('--auto whose sf serve no longer answers once the install is built, the service stopped with it or still active: neither started nor restarted, serve_not_started, told, the marker kept for the next sf serve; by hand the service is started or restarted', async () => {
  for (const [stopped, step] of [[true, 'start'], [false, 'restart']] as const) {
    for (const byHand of [false, true]) {
      const name = `${step}, ${byHand ? 'by hand' : '--auto'}`;
      const r = await repos('auto-stopped');
      const target = await push(r, 'second', { 'factory/code.txt': 'v2\n' });
      const run = setup(r);
      await run.server.jobs.write(job('app', 'A-1', 'working'));
      const systemd = { active: true, pid: 4243, mainPid: '4243\n' };
      const { events, dropin } = await realService(r, run, systemd);
      const npm = run.options.npm;
      run.options.npm = (args, cwd) => {
        run.server.up = false; // answered at the look before the update, gone during the build
        Object.assign(systemd, stopped ? { active: false, mainPid: '0\n' } : {});
        return npm(args, cwd);
      };
      const asked = (): string[] => events.filter((event) => /daemon-reload|--user (re)?start /.test(event)).map((event) => event.split(' ')[2]!);
      if (byHand) {
        assert.equal(await runUpdate(run.options), 0, name);
        assert.deepEqual([asked(), run.smokes, await readMarker(r.state), head(r)], [['daemon-reload', step], 1, undefined, target], name);
        continue;
      }
      const told: Notification[] = [];
      const failure = await rejectsWith(runAutoUpdate(run.options, { notify: async (notification) => void told.push(notification) }), 'serve_not_started');
      assert.match(failure.message, /^serve_not_started: sf serve does not run as the active service any more, so it was not restarted\./);
      assert.deepEqual(told.map(({ title, body }) => [title, body]), [['Factory update failed', failure.message]], name);
      const marker = (await readMarker(r.state))!;
      assert.deepEqual([asked(), run.smokes, marker.phase, marker.paused, head(r), await readFile(dropin, 'utf8')], [[], 0, 'restart_pending', [A], target, STALE], name);
      // The user starts it again: the paused job goes on.
      await newServe(run.server);
      assert.deepEqual([await readMarker(r.state), (await run.server.jobs.read('app', 'A-1'))!.state], [undefined, 'working'], name);
    }
  }
});

test('a smoke that fails runs once more with --auto only: passed then, 0; failed twice, smoke_failed; by hand one run and exit code 1', async () => {
  const cases = [[true, [true], 0], [true, [false, true], 0], [true, [false, false], 'smoke_failed'], [undefined, [false], 1]] as const;
  for (const [auto, results, end] of cases) {
    const r = await repos('auto-smoke');
    const target = await push(r, 'second', { 'factory/code.txt': 'v2\n' });
    let smokes = 0;
    const run = setup(r, { ...(auto === true ? { auto } : {}), runSmoke: async () => results[(smokes += 1) - 1]! });
    if (end === 'smoke_failed') {
      const failure = await rejectsWith(runUpdate(run.options), end);
      assert.equal(failure.message, 'smoke_failed: the smoke test of the updated install failed twice; nothing was rolled back.');
    } else {
      assert.equal(await runUpdate(run.options), end);
    }
    assert.deepEqual([smokes, head(r), await readMarker(r.state)], [results.length, target, undefined]);
  }
});
