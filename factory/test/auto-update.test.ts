// The factory installs by itself what it has landed (src/auto-update.ts): what is due (on a real clone), what is in the way and its words,
// the moment, the setting, the start beside a landing's claim, how an updater ended, runAutoUpdate's failures with their hold and
// notification, a marker that needs a person; queue-hold-free and releaseOldHold on a real RunQueue. The start is a port with a clock the
// test moves: no test starts a real sf update.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { chmod, link, mkdir, mkdtemp, open, readFile, rm, stat, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { releaseOldHold } from '../src/auto-land-serve.js';
import {
  AFTER_LANDING_MS, AutoUpdate, type AutoUpdatePorts, installedClone, LOOK_EVERY_MS, PAUSE_AFTER_MS, PLANNER_QUIET_MS, RETRY_AFTER_MS, runAutoUpdate, startUpdater, UPDATE_AUTO_LOG_FILE,
} from '../src/auto-update.js';
import { FactoryError } from '../src/errors.js';
import { landingId, type LandingRecord, scrubDetail, writeLanding } from '../src/execution/auto-land.js';
import { runGit } from '../src/git.js';
import type { IpcResponse } from '../src/ipc.js';
import { socketHandler, type SocketHandlerOptions } from '../src/ipc-handlers.js';
import { type Job, type JobState, JobStore } from '../src/jobs.js';
import { localTime } from '../src/local-time.js';
import type { Notification } from '../src/notify.js';
import { tryLock } from '../src/pid-lock.js';
import { plannerActivity, plannerSession, sessionFile } from '../src/planner-session.js';
import { QueueStore, RunQueue } from '../src/queue.js';
import type { Registry } from '../src/registry.js';
import { Setup } from '../src/setup.js';
import type { TestsRecord } from '../src/test-command.js';
import { markerLines, newMarker, removeMarker, type UpdateOptions, type UpdatePhase, writeMarker } from '../src/update.js';

const root = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 'sf-auto-update-'));
after(() => rm(root, { recursive: true, force: true }));
let counter = 0;
const fresh = async (name: string): Promise<string> => {
  counter += 1;
  const dir = join(root, `${name}-${counter}`);
  await mkdir(dir, { recursive: true });
  return dir;
};

const WS = 'software-factory';
const MINUTE = 60_000;
const NOW = Date.parse('2026-12-25T14:00:00.000Z');
const ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false'];
const git = (cwd: string, ...args: string[]): string => execFileSync('git', [...ID, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const time = (ms: number): string => localTime(new Date(ms).toISOString())!.slice(11, 16);
const iso = (ms: number): string => new Date(ms).toISOString();

// The registry testAhead reads (src/update.ts) in this process: the factory's workspace and app, both with a test_command.
const config = await fresh('config');
await writeFile(join(config, 'workspaces.json'), JSON.stringify({ workspaces: { [WS]: { read_checkout: root, test_command: 'npm test' }, app: { read_checkout: root, test_command: 'npm test' } } }));
process.env.SF_CONFIG_DIR = config;

const registry = (entry: Record<string, unknown>): Registry => ({ workspaces: { [WS]: { read_checkout: root, ...entry } } }) as unknown as Registry;

// A landing record written, archived at the time (undefined: released, without an archive); the commit not in the fake clone.
async function landed(state: string, ticket: string, at: number | undefined, extra: Partial<LandingRecord> = {}): Promise<string> {
  const key = { workspace: WS, ticket, created_at: '2026-12-25T09:00:00.000Z', iteration: 1, sha: ticket.replace(/\D/gu, '').padStart(40, 'a') };
  const id = landingId(key);
  await writeLanding(state, id, {
    key, status: 'finished', ready_at: '2026-12-25T10:00:00.000Z', retries: 0, check_deadline: null, update_deadline: null, update_started_at: null, request_id: null, merge_commit: null,
    archive_dir: at === undefined ? null : `jobs/${WS}/${ticket}.${iso(at).replace(/[-:]|\.\d+/gu, '')}`, mr: null, updater: null, steps: {}, result: { code: 'landed', reason: 'Merged and archived.' }, ...extra,
  });
  return id;
}

interface Rig {
  state: string; jobs: JobStore; clock: { now: number }; registry: { value: Registry | Error };
  // What is in the way, each port's answer.
  facts: { held: boolean; planning: boolean; handingOver: boolean; mergeChecking: boolean; reporting: boolean; planner: number | undefined };
  // Git: the commits HEAD contains, another answer in its place, the questions asked.
  contained: Set<string>; answer: { code: number | null | 'throws' | undefined }; asked: string[];
  notes: Notification[]; logged: string[];
  // The updaters started: each ends when the test calls it.
  started: Array<(code: number | null) => void>;
  updates: AutoUpdate;
  // A look at the next moment one is due.
  look(ms?: number): Promise<void>;
}

async function rig(over: Partial<AutoUpdatePorts> = {}): Promise<Rig> {
  const state = await fresh('state');
  const jobs = new JobStore(state);
  const r: Omit<Rig, 'updates' | 'look'> = {
    state, jobs, clock: { now: NOW }, registry: { value: registry({ auto_land: true }) },
    facts: { held: false, planning: false, handingOver: false, mergeChecking: false, reporting: false, planner: undefined },
    contained: new Set(), answer: { code: undefined }, asked: [], notes: [], logged: [], started: [],
  };
  const updates = new AutoUpdate({
    stateDir: state, clone: async () => root, cli: join(root, 'cli.js'), env: {}, jobs,
    registry: async () => {
      if (r.registry.value instanceof Error) {
        throw r.registry.value;
      }
      return r.registry.value;
    },
    queueHeld: async () => r.facts.held, planning: () => r.facts.planning, handingOver: () => r.facts.handingOver, mergeChecking: () => r.facts.mergeChecking, reporting: () => r.facts.reporting,
    plannerActivity: async () => r.facts.planner, exclusive: (work) => work(),
    notify: async (notification) => void r.notes.push(notification),
    start: (_state, _cli, ended) => void r.started.push(ended),
    git: async (_cwd, args) => {
      r.asked.push(args.join(' '));
      if (r.answer.code === 'throws') {
        throw new Error('spawn git ENOENT');
      }
      return { code: r.answer.code !== undefined ? r.answer.code : r.contained.has(args[2]!) ? 0 : 1, stdout: Buffer.from(''), stderr: '', truncated: false };
    },
    clock: () => r.clock.now, log: (line) => void r.logged.push(line), ...over,
  });
  return { ...r, updates, look: (ms = LOOK_EVERY_MS) => ((r.clock.now += ms), updates.pass()) };
}

const waitsFor = async (r: Rig): Promise<string | null | undefined> => (await r.updates.waiting())?.waits_for;

async function putJob(jobs: JobStore, workspace: string, ticket: string, state: JobState, extra: Partial<Job> = {}): Promise<void> {
  const at = iso(NOW);
  await jobs.write({
    workspace, ticket, branch: `${ticket}-x`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null, prepared_commit: null,
    mr_attempts: 0, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state, iteration: 1, session_id: null, mr: null, created_at: at, updated_at: at, ...extra,
  });
}

const testsRecord = (outcome: TestsRecord['outcome']): TestsRecord =>
  ({ command: 'npm test', started_at: iso(NOW), ended_at: iso(NOW), duration_ms: 1, exit_code: outcome === 'passed' ? 0 : 1, timed_out: false, outcome, output: '', output_truncated: false });

// A pid that names no process: a child that has ended.
async function deadPid(): Promise<number> {
  const child = spawn('true', [], { stdio: 'ignore' });
  await new Promise((resolve) => child.once('exit', resolve));
  return child.pid!;
}

const COMMIT = 'c'.repeat(40);
const markerOf = async (phase: UpdatePhase, alive: boolean) => ({ ...newMarker(phase, COMMIT), ...(alive ? {} : { pid: await deadPid(), pid_start: null }) });

test('due on a real clone: the newest landings up to the first whose commit HEAD contains, by merge_commit or the revision; one question when nothing is due', async () => {
  const clone = await fresh('clone');
  git(clone, 'init', '-q', '-b', 'main');
  const commit = async (text: string): Promise<string> => {
    await writeFile(join(clone, 'code.txt'), text);
    git(clone, 'add', '.');
    git(clone, 'commit', '-q', '-m', text);
    return git(clone, 'rev-parse', 'HEAD');
  };
  const installed = await commit('installed');
  git(clone, 'checkout', '-q', '-b', 'later');
  const later = await commit('later');
  git(clone, 'checkout', '-q', 'main');
  const questions: string[][] = [];
  const r = await rig({
    clone: () => installedClone(clone),
    git: (cwd, args, ...rest) => {
      assert.equal(cwd, clone);
      questions.push(args);
      return runGit(cwd, args, ...rest);
    },
  });
  await landed(r.state, 'SF-1', NOW - 90 * MINUTE); // unknown, but before the installed one: the look stops there
  await landed(r.state, 'SF-2', NOW - 80 * MINUTE, { merge_commit: installed });
  await landed(r.state, 'SF-3', NOW - 50 * MINUTE, { merge_commit: 'd'.repeat(40) }); // unknown to the clone
  await landed(r.state, 'SF-4', NOW - 40 * MINUTE); // no merge_commit: its revision, unknown too
  await landed(r.state, 'SF-5', NOW - 30 * MINUTE, { merge_commit: later }); // known, not in HEAD
  await landed(r.state, 'SF-6', undefined, { result: { code: 'remote_moved', reason: 'Moved.' } }); // released: nothing landed
  assert.deepEqual(await r.updates.waiting(), { tickets: ['SF-3', 'SF-4', 'SF-5'], since: '2026-12-25T13:10:00.000Z', waits_for: null });
  assert.deepEqual(questions.map((args) => args[2]), [later, '4'.padStart(40, 'a'), 'd'.repeat(40), installed]);
  assert.deepEqual(questions[0], ['merge-base', '--is-ancestor', later, 'HEAD']);
  // The newest one contained: nothing is due, one question.
  git(clone, 'merge', '-q', '--ff-only', 'later');
  questions.length = 0;
  assert.equal(await r.updates.waiting(), undefined);
  assert.equal(questions.length, 1);
  assert.deepEqual(r.started, []);
});

test('a package in no Git clone, and a state without landings: nothing is ever due, and Git is not asked', async () => {
  const outside = await rig({ clone: async () => undefined });
  await landed(outside.state, 'SF-1', NOW - MINUTE);
  const empty = await rig();
  for (const r of [outside, empty]) {
    assert.equal(await r.updates.waiting(), undefined);
    await r.updates.pass();
    assert.deepEqual([r.asked, r.started, r.logged], [[], [], []]);
  }
});

test('a Git that gives no answer, or does not start, starts nothing and is logged once', async () => {
  for (const [code, message] of [[null, /exit none/], [129, /exit 129/], ['throws', /ENOENT/]] as const) {
    const r = await rig();
    await landed(r.state, 'SF-1', NOW - MINUTE);
    r.answer.code = code;
    await r.look();
    await r.look();
    assert.deepEqual([r.started.length, r.logged.length, r.asked.length], [0, 1, 2]);
    assert.match(r.logged[0]!, message);
    await assert.rejects(r.updates.waiting(), message);
    r.answer.code = undefined;
    await r.look();
    assert.equal(r.started.length, 1);
  }
});

test('a look makes no network call: a commit that a partial clone lacks is due, and its promisor remote is not contacted', async () => {
  const dir = await fresh('partial');
  const origin = join(dir, 'origin');
  const clone = join(dir, 'clone');
  git(dir, 'init', '-q', '-b', 'main', origin);
  git(origin, 'commit', '-q', '--allow-empty', '-m', 'installed');
  git(origin, 'config', 'uploadpack.allowFilter', 'true');
  git(dir, 'clone', '-q', '--filter=blob:none', `file://${origin}`, clone);
  const contacted = join(dir, 'contacted');
  await writeFile(join(dir, 'ssh'), `#!/bin/sh\ntouch '${contacted}'\nexit 1\n`);
  await chmod(join(dir, 'ssh'), 0o755);
  git(clone, 'remote', 'set-url', 'origin', 'git@example.invalid:o/r.git');
  git(clone, 'config', 'core.sshCommand', join(dir, 'ssh'));
  git(clone, 'config', 'ssh.variant', 'simple');
  const r = await rig({ clone: () => installedClone(clone), git: runGit });
  await landed(r.state, 'SF-1', NOW - MINUTE);
  assert.deepEqual((await r.updates.waiting())?.tickets, ['SF-1']);
  await r.look();
  assert.equal(r.started.length, 1);
  assert.equal(existsSync(contacted), false);
  // The same question of a Git that may fetch does contact it.
  await runGit(clone, ['merge-base', '--is-ancestor', '1'.padStart(40, 'a'), 'HEAD']);
  assert.equal(existsSync(contacted), true);
});

test('installedClone: the clone around the package; undefined only outside any; a Git that does not start, or a .git that points nowhere, fails the look, is logged once and keeps what was due', async () => {
  const outside = await fresh('no-clone');
  const clone = await fresh('installed');
  git(clone, 'init', '-q');
  const inside = join(clone, 'factory');
  await mkdir(inside);
  assert.deepEqual([await installedClone(inside), await installedClone(outside)], [clone, undefined]);
  const lost = await fresh('lost');
  await writeFile(join(lost, '.git'), `gitdir: ${join(lost, 'nowhere')}\n`);
  await assert.rejects(installedClone(lost), /did not say which clone.*exit 128/);

  let ended: () => void = () => assert.fail('nothing started');
  const r = await rig({ clone: () => installedClone(inside), start: (_state, _cli, end) => void (ended = () => end(1)) });
  await landed(r.state, 'SF-1', NOW - MINUTE);
  await r.look();
  ended();
  const path = process.env.PATH;
  process.env.PATH = outside; // no Git there
  try {
    r.logged.length = 0;
    await r.look(RETRY_AFTER_MS);
    await r.look();
    assert.equal(r.logged.length, 1);
    assert.match(r.logged[0]!, /starts nothing: .*ENOENT/);
    await assert.rejects(r.updates.waiting(), /ENOENT/);
  } finally {
    process.env.PATH = path;
  }
  // The tries before it still count: the third one is told.
  for (let tries = 0; tries < 2; tries += 1) {
    await r.look(RETRY_AFTER_MS);
    ended();
  }
  assert.deepEqual(r.notes.map((note) => note.title), ['Factory update does not go through']);
});

test('while an update runs a look asks Git nothing and keeps what was due: a landing that HEAD held only during a build that was rolled back is due again', async () => {
  const r = await rig();
  await landed(r.state, 'SF-1', NOW - MINUTE);
  const sha = '1'.padStart(40, 'a');
  r.facts.held = true;
  assert.deepEqual((await r.updates.waiting())?.tickets, ['SF-1']);
  r.facts.held = false;
  const count = r.asked.length;
  r.contained.add(sha); // pulled
  await writeMarker(r.state, await markerOf('building', true));
  assert.deepEqual([(await r.updates.waiting())?.tickets, await waitsFor(r)], [['SF-1'], 'an update runs']);
  await r.look();
  await removeMarker(r.state);
  // The lock alone, the smoke: an update runs still.
  const lock = await tryLock(join(r.state, 'update.lock'));
  assert.ok('held' in lock);
  assert.equal(await waitsFor(r), 'an update runs');
  await r.look();
  await lock.held.release();
  assert.deepEqual([r.asked.length, r.started.length], [count, 0]);
  r.contained.delete(sha); // rolled back
  await r.look();
  assert.equal(r.started.length, 1);
});

test('an update that begins by hand while a look asks Git: its answer does not count, and nothing starts beside it', async () => {
  const r: Rig = await rig({
    git: async () => {
      await writeFile(join(r.state, 'update.lock'), `${process.pid}\n`);
      return { code: 0, stdout: Buffer.from(''), stderr: '', truncated: false }; // the HEAD of the update's build
    },
  });
  await landed(r.state, 'SF-1', NOW - MINUTE);
  await r.look();
  assert.deepEqual([r.started, r.updates.starting()], [[], false]);
  // The look again under the operation lock: the due landing is known, the update begins while Git is asked once more.
  let asked = 0;
  const later: Rig = await rig({
    git: async () => {
      asked += 1;
      if (asked === 2) {
        await writeFile(join(later.state, 'update.lock'), `${process.pid}\n`);
      }
      return { code: 1, stdout: Buffer.from(''), stderr: '', truncated: false };
    },
  });
  await landed(later.state, 'SF-1', NOW - MINUTE);
  await later.look();
  assert.deepEqual([asked, later.started], [2, []]);
  assert.equal(await waitsFor(later), 'an update runs');
});

test('each thing in the way, alone, keeps an idle factory from starting, with its own words; the first of several is named', async () => {
  const cases: Array<[string, (r: Rig) => Promise<unknown> | unknown, (r: Rig) => Promise<unknown> | unknown]> = [
    ['the run queue is held', (r) => (r.facts.held = true), (r) => (r.facts.held = false)],
    ['the last update was interrupted', async (r) => writeMarker(r.state, await markerOf('building', false)), (r) => removeMarker(r.state)],
    ['an update runs', async (r) => writeMarker(r.state, await markerOf('draining', true)), (r) => removeMarker(r.state)],
    ['an update runs', async (r) => writeMarker(r.state, await markerOf('draining', false)), (r) => removeMarker(r.state)],
    ['an update runs', async (r) => writeFile(join(r.state, 'update.lock'), `${process.pid}\n`), (r) => unlink(join(r.state, 'update.lock'))],
    ['a landing is not finished', (r) => landed(r.state, 'SF-2', undefined, { status: 'pending', result: null }), (r) => landed(r.state, 'SF-2', undefined)],
    ['a landing is not finished', (r) => writeFile(join(r.state, 'auto-land', `${'f'.repeat(64)}.json`), '{'), (r) => unlink(join(r.state, 'auto-land', `${'f'.repeat(64)}.json`))],
    ['a plan is checked or revised', (r) => (r.facts.planning = true), (r) => (r.facts.planning = false)],
    ['a job is handed over', (r) => (r.facts.handingOver = true), (r) => (r.facts.handingOver = false)],
    ['a merge request is checked', (r) => (r.facts.mergeChecking = true), (r) => (r.facts.mergeChecking = false)],
    ['a digest or a worklog is written', (r) => (r.facts.reporting = true), (r) => (r.facts.reporting = false)],
    ['a planner was at work in the last ten minutes', (r) => (r.facts.planner = r.clock.now - 8 * MINUTE), (r) => (r.facts.planner = r.clock.now - PLANNER_QUIET_MS - LOOK_EVERY_MS)],
  ];
  for (const [index, [words, put, take]] of cases.entries()) {
    const r = await rig();
    await landed(r.state, 'SF-1', NOW - 3 * 60 * MINUTE);
    await r.updates.waiting(); // known as due before an update runs
    await put(r);
    assert.equal(await waitsFor(r), words, String(index));
    await r.look();
    assert.deepEqual(r.started, [], words);
    await take(r);
    assert.equal(await waitsFor(r), null, words);
    await r.look();
    assert.equal(r.started.length, 1, words);
  }
  // The table's order.
  const r = await rig();
  await landed(r.state, 'SF-1', NOW - MINUTE);
  Object.assign(r.facts, { held: true, planning: true, handingOver: true, mergeChecking: true, reporting: true, planner: NOW });
  const named: Array<string | null | undefined> = [];
  for (const fact of ['held', 'planning', 'handingOver', 'mergeChecking', 'reporting', 'planner'] as const) {
    named.push(await waitsFor(r));
    Object.assign(r.facts, { [fact]: fact === 'planner' ? undefined : false });
  }
  assert.deepEqual(named, ['the run queue is held', 'a plan is checked or revised', 'a job is handed over', 'a merge request is checked', 'a digest or a worklog is written', 'a planner was at work in the last ten minutes']);
  assert.equal(await waitsFor(r), null);
});

test('the moment: an idle factory at once, whatever stands still; a job at work waits for the hour after the oldest landing that is due', async () => {
  const idle = await rig();
  await landed(idle.state, 'SF-1', NOW);
  await putJob(idle.jobs, 'app', 'A-1', 'needs_human');
  await putJob(idle.jobs, WS, 'SF-9', 'ready_for_human_review');
  await idle.updates.pass();
  assert.equal(idle.started.length, 1);
  assert.match(idle.logged[0]!, /SF-1/);

  for (const state of ['starting', 'working', 'awaiting_review'] as const) {
    const r = await rig();
    await landed(r.state, 'SF-1', NOW - 20 * MINUTE);
    await landed(r.state, 'SF-2', NOW - MINUTE);
    await putJob(r.jobs, 'app', 'A-1', state);
    const from = NOW - 20 * MINUTE + PAUSE_AFTER_MS;
    assert.equal(await waitsFor(r), `jobs are at work; from ${time(from)} on they are paused for it`);
    r.clock.now = from - LOOK_EVERY_MS - 1;
    await r.look();
    assert.deepEqual(r.started, [], state);
    await r.look(LOOK_EVERY_MS + 1);
    assert.equal(r.started.length, 1, state);
  }
});

test('the moment with a job in MR preparation: held back after the hour too; within five minutes after a landing it starts when every such job has its test ahead', async () => {
  const workflow = { engine: 'workflow' as const };
  const cases: Array<[string, boolean, (jobs: JobStore) => Promise<void>]> = [
    ['no test on record', true, async () => undefined],
    ['a failed test', true, (jobs) => jobs.writeTests(WS, 'SF-9', 1, testsRecord('failed'))],
    ['a passed test', false, (jobs) => jobs.writeTests(WS, 'SF-9', 1, testsRecord('passed'))],
    ['an accepted failing test', false, (jobs) => jobs.writeTests(WS, 'SF-9', 1, testsRecord('accepted_failing'))],
    ['the classic engine', false, (jobs) => putJob(jobs, WS, 'SF-9', 'preparing_mr', { created_at: iso(NOW + 1) })],
    ['a second one of another workspace', false, (jobs) => putJob(jobs, 'app', 'A-1', 'preparing_mr', workflow)],
  ];
  for (const [name, starts, change] of cases) {
    const r = await rig();
    await landed(r.state, 'SF-1', NOW - 2 * PAUSE_AFTER_MS);
    await landed(r.state, 'SF-2', NOW - AFTER_LANDING_MS);
    await putJob(r.jobs, WS, 'SF-9', 'preparing_mr', workflow);
    await putJob(r.jobs, 'app', 'B-1', 'working');
    await change(r.jobs);
    const words = `${name.includes('workspace') ? 'app/A-1' : `${WS}/SF-9`} prepares its merge request`;
    assert.equal(await waitsFor(r), starts ? null : words, name);
    // A moment past the five minutes: every one is waited for.
    r.clock.now += 1;
    assert.equal(await waitsFor(r), words, name);
    await r.look();
    assert.deepEqual(r.started, [], name);
    // A new landing: the five minutes again.
    await landed(r.state, 'SF-3', r.clock.now);
    await r.look();
    assert.equal(r.started.length, starts ? 1 : 0, name);
  }
  // Before the hour the five minutes count for nothing.
  const early = await rig();
  await landed(early.state, 'SF-1', NOW);
  await putJob(early.jobs, WS, 'SF-9', 'preparing_mr', workflow);
  assert.match((await waitsFor(early))!, /^jobs are at work; from/);
});

test('the setting is read at each look: auto_land_update false, auto_land off and a registry that cannot be read start nothing; true or absent do', async () => {
  const r = await rig();
  await landed(r.state, 'SF-1', NOW - MINUTE);
  for (const entry of [{ auto_land: true, auto_land_update: false }, { auto_land_update: true }, { auto_land: false }, {}]) {
    r.registry.value = registry(entry);
    await r.look();
    assert.equal(await r.updates.waiting(), undefined);
  }
  r.registry.value = { workspaces: {} } as Registry;
  await r.look();
  assert.deepEqual([r.started, r.asked, r.logged], [[], [], []]);
  r.registry.value = new FactoryError('registry_invalid', 'registry_invalid: not JSON');
  await r.look();
  await r.look();
  assert.deepEqual([r.started.length, r.logged.length], [0, 1]);
  assert.match(r.logged[0]!, /registry_invalid/);
  r.registry.value = registry({ auto_land: true, auto_land_update: true });
  await r.look();
  assert.equal(r.started.length, 1);
});

test('the start: what changes between the look and its last step under the operation lock prevents it; waiting() starts and tells nothing', async () => {
  const changes: Array<[string, (r: Rig) => Promise<unknown> | unknown]> = [
    ['a landing claimed', (r) => landed(r.state, 'SF-2', undefined, { status: 'pending', result: null })],
    ['a marker', async (r) => writeMarker(r.state, await markerOf('draining', true))],
    ['a hold', (r) => (r.facts.held = true)],
    ['the setting', (r) => (r.registry.value = registry({ auto_land: true, auto_land_update: false }))],
    ['the end of sf serve', (r) => r.updates.close()],
  ];
  for (const [name, change] of changes) {
    let locked = 0;
    const r: Rig = await rig({
      exclusive: async (work) => {
        locked += 1;
        await change(r);
        return work();
      },
    });
    await landed(r.state, 'SF-1', NOW - MINUTE);
    assert.equal(await waitsFor(r), null);
    assert.equal(locked, 0, name);
    await r.updates.pass();
    assert.deepEqual([locked, r.started, r.updates.starting()], [1, [], false], name);
  }
});

test('while a started updater lives starting() is true and no second one starts; a look at most every 30 seconds, never two at once; none after close', async () => {
  const r = await rig();
  await landed(r.state, 'SF-1', NOW - MINUTE);
  await Promise.all([r.updates.pass(), r.updates.pass()]);
  assert.deepEqual([r.started.length, r.updates.starting()], [1, true]);
  assert.equal(await waitsFor(r), 'an update runs');
  const count = r.asked.length;
  await r.look(LOOK_EVERY_MS - 1);
  await r.look();
  assert.deepEqual([r.started.length, r.asked.length], [1, count]);
  r.started[0]!(1);
  assert.equal(r.updates.starting(), false);
  r.updates.close();
  await r.look(RETRY_AFTER_MS);
  assert.equal(r.started.length, 1);
});

test('an updater that ends with exit code 0 found the clone up to date: what was due counts as installed; a later landing is due by itself', async () => {
  const r = await rig();
  await landed(r.state, 'SF-1', NOW - 3 * MINUTE);
  await landed(r.state, 'SF-2', NOW - 2 * MINUTE);
  await r.updates.pass();
  r.started[0]!(0);
  assert.equal(await r.updates.waiting(), undefined);
  await r.look();
  assert.equal(r.started.length, 1);
  await landed(r.state, 'SF-3', r.clock.now);
  assert.deepEqual((await r.updates.waiting())?.tickets, ['SF-3']);
  assert.deepEqual(r.notes, []);
});

test('an updater that ends otherwise waits 30 minutes for the next try, whatever became of it; the third in a row is told once; the count starts again when nothing is due', async () => {
  const r = await rig();
  await landed(r.state, 'SF-1', NOW - MINUTE);
  await r.updates.pass();
  const fail = async (code: number | null): Promise<void> => {
    r.started.at(-1)!(code);
    r.started.at(-1)!(code); // an error and an exit of one updater count once
    const next = r.clock.now + RETRY_AFTER_MS;
    assert.equal(await waitsFor(r), `the last try did not go through; the next one is at ${time(next)}`);
    assert.ok(r.logged.at(-1)!.includes(code === null ? 'no exit code' : `exit code ${code}`) && r.logged.at(-1)!.includes(time(next)), r.logged.at(-1));
    const tries = r.started.length;
    await r.look(RETRY_AFTER_MS - 1);
    assert.equal(r.started.length, tries);
    await r.look();
    assert.equal(r.started.length, tries + 1);
  };
  await fail(1);
  await fail(null);
  assert.deepEqual(r.notes, []);
  await fail(1);
  const told: Notification = {
    title: 'Factory update does not go through', body: 'Three tries in a row installed nothing. The reasons are in update-auto.log in the state directory.', priority: 'high', tags: 'warning',
  };
  assert.deepEqual(r.notes, [told]);
  await fail(1);
  assert.equal(r.notes.length, 1);
  // Installed by hand meanwhile: nothing is due, and the count begins anew.
  r.started.at(-1)!(1);
  r.contained.add('1'.padStart(40, 'a'));
  await r.look();
  await landed(r.state, 'SF-2', r.clock.now);
  await r.look(RETRY_AFTER_MS);
  await fail(1);
  await fail(1);
  assert.equal(r.notes.length, 1);
  await fail(1);
  assert.deepEqual(r.notes, [told, told]);
});

test('an updater that cannot be started counts as a try, and a notification that fails is logged', async () => {
  const r = await rig({ start: () => { throw new Error('ELOOP: update-auto.log'); }, notify: async () => { throw new Error('no network'); } });
  await landed(r.state, 'SF-1', NOW - MINUTE);
  await r.look();
  await r.look(RETRY_AFTER_MS);
  await r.look(RETRY_AFTER_MS);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(r.updates.starting(), false);
  assert.equal(r.logged.filter((line) => line.includes('ELOOP')).length, 3);
  assert.match(r.logged.at(-1)!, /Factory update does not go through.*no network/);
});

test('a marker that needs a person, each of its four kinds: told once with the line of sf status, also with nothing due, and nothing starts', async () => {
  const kinds: Array<[string, (state: string) => Promise<void>, RegExp]> = [
    ['rollback_failed', async (state) => writeMarker(state, await markerOf('rollback_failed', true)), /^update interrupted \(rollback_failed\)/],
    ['building', async (state) => writeMarker(state, await markerOf('building', false)), /^update interrupted \(building\)/],
    ['restart_pending', async (state) => writeMarker(state, await markerOf('restart_pending', false)), /^update built: restart sf serve/],
    ['unreadable', (state) => writeFile(join(state, 'updating'), '{'), /^update: the updating marker cannot be read/],
  ];
  for (const [name, put, words] of kinds) {
    for (const due of [true, false]) {
      const r = await rig();
      if (due) {
        await landed(r.state, 'SF-1', NOW - MINUTE);
        await r.updates.waiting();
      }
      await put(r.state);
      assert.equal(await waitsFor(r), due ? 'the last update was interrupted' : undefined, name);
      assert.equal(r.notes.length, 0);
      await r.look();
      await r.look();
      assert.deepEqual([r.started, r.notes.length], [[], 1], name);
      assert.match(r.notes[0]!.body, words);
      assert.deepEqual(r.notes[0], { title: 'Factory update interrupted', body: (await markerLines(r.state)).at(-1)!, priority: 'high', tags: 'warning' });
    }
  }
  // One whose updater lives, and a drain that died (sf serve ends it), need nobody.
  for (const [phase, alive] of [['building', true], ['restart_pending', true], ['draining', false]] as const) {
    const r = await rig();
    await writeMarker(r.state, await markerOf(phase, alive));
    await r.look();
    assert.deepEqual(r.notes, [], phase);
  }
});

test('the ten quiet minutes count from a planner\'s last activity, also once its session record is gone', async () => {
  let planners = '';
  const r = await rig({ plannerActivity: () => plannerActivity(planners) });
  planners = r.state;
  r.clock.now = Date.now();
  await landed(r.state, 'SF-1', r.clock.now - 5 * 60 * MINUTE);
  const recent = r.clock.now - 2 * MINUTE;
  const file = sessionFile(r.state, WS, 'SF-1');
  await mkdir(join(r.state, 'planner', WS), { recursive: true });
  await writeFile(file, JSON.stringify({ workspace: WS, ticket: 'SF-1', id: 'p1', pid: await deadPid(), start: 'x', name: 'n', started_at: iso(recent) }));
  await utimes(file, new Date(recent), new Date(recent));
  assert.equal(await plannerSession(WS, 'SF-1', { env: {}, stateDir: r.state, configDir: r.state }), undefined); // removes the record
  await assert.rejects(stat(file), { code: 'ENOENT' });
  await r.updates.pass();
  assert.deepEqual([r.started.length, await waitsFor(r)], [0, 'a planner was at work in the last ten minutes']);
  r.clock.now = recent + PLANNER_QUIET_MS + 1_000;
  await r.updates.pass();
  assert.equal(r.started.length, 1);
});

test('startUpdater: sf update --auto in a process group of its own, its output appended to update-auto.log for the user alone, never through a link; its end told', async () => {
  const state = await fresh('updater');
  const cli = join(state, 'cli.js'); // stands for the sf entry point
  await writeFile(cli, 'console.log(JSON.stringify([process.argv.slice(2), require("node:fs").readFileSync("/proc/self/stat", "utf8").split(") ")[1].split(" ")[2] === String(process.pid)])); process.exitCode = 3;\n');
  await writeFile(join(state, 'package.json'), '{"type":"commonjs"}');
  for (let run = 0; run < 2; run += 1) {
    assert.equal(await new Promise((resolve) => startUpdater(state, cli, resolve, process.env)), 3);
  }
  const log = join(state, UPDATE_AUTO_LOG_FILE);
  assert.equal(await readFile(log, 'utf8'), '[["update","--auto"],true]\n'.repeat(2));
  assert.equal((await stat(log)).mode & 0o777, 0o600);
  const target = join(state, 'target');
  await writeFile(target, '');
  await unlink(log);
  await symlink(target, log);
  assert.throws(() => startUpdater(state, cli, () => assert.fail('nothing started'), process.env), { code: 'ELOOP' });
  assert.equal(await readFile(target, 'utf8'), '');
});

test('startUpdater: a log that others could read is closed to them before the updater writes; a hard link or a FIFO in its place starts nothing and blocks nothing', async () => {
  const state = await fresh('updater-log');
  const cli = join(state, 'cli.js');
  await writeFile(cli, 'console.log(`mode ${(require("node:fs").fstatSync(1).mode & 0o777).toString(8)}`);\n');
  await writeFile(join(state, 'package.json'), '{"type":"commonjs"}');
  const log = join(state, UPDATE_AUTO_LOG_FILE);
  await writeFile(log, 'before\n');
  await chmod(log, 0o644);
  assert.equal(await new Promise((resolve) => startUpdater(state, cli, resolve, process.env)), 0);
  assert.equal(await readFile(log, 'utf8'), 'before\nmode 600\n');

  const refused = (): void => assert.throws(() => startUpdater(state, cli, () => assert.fail('nothing started'), process.env), /update-auto\.log in the state directory is not a regular file with one link/);
  const other = join(state, 'other');
  await unlink(log);
  await writeFile(other, 'theirs\n');
  await chmod(other, 0o644);
  await link(other, log);
  refused();
  assert.deepEqual([await readFile(other, 'utf8'), (await stat(other)).mode & 0o777], ['theirs\n', 0o644]); // neither written nor changed

  // In a process of its own, which a blocking open would hold until the timeout ends it.
  await unlink(log);
  execFileSync('mkfifo', [log]);
  const script = `import { startUpdater } from ${JSON.stringify(new URL('../src/auto-update.js', import.meta.url).href)};
try { startUpdater(${JSON.stringify(state)}, ${JSON.stringify(cli)}, () => {}, process.env); console.log('started'); } catch (error) { console.log(error.code); }`;
  assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL' }), 'ENXIO\n');
  const reader = await open(log, constants.O_RDONLY | constants.O_NONBLOCK); // with a reader the FIFO opens
  try {
    refused();
  } finally {
    await reader.close();
  }
});

// The updater's side: the options of a run whose sf serve answers queue-hold-free as given, or refuses.
function updaterOptions(state: string, answer: () => IpcResponse): { options: UpdateOptions; requests: string[][]; printed: string[] } {
  const requests: string[][] = [];
  const printed: string[] = [];
  const options = {
    stateDir: state, print: (line: string) => void printed.push(line),
    server: { answers: async () => true, request: async (command: string, args: string[]) => (requests.push([command, ...args]), answer()) },
  } as unknown as UpdateOptions;
  return { options, requests, printed };
}

test('runAutoUpdate: each failure holds the run queue with its first line and notifies, but for the six that a later try or the marker answers; the failure is thrown on', async () => {
  const state = await fresh('run-auto');
  const thrown = (error: Error) => async (options: UpdateOptions): Promise<number> => {
    assert.deepEqual([options.auto, options.mode], [true, 'update']);
    throw error;
  };
  const held = (reason: string): IpcResponse => ({ ok: true, result: { held: true, hold_reason: reason } });
  for (const code of ['drain_timeout', 'fetch_failed', 'update_in_progress', 'update_interrupted', 'rollback_failed', 'service_not_active']) {
    const notes: Notification[] = [];
    const { options, requests } = updaterOptions(state, () => held('x'));
    const failure = new FactoryError(code, `${code}: it did not go through.`);
    await assert.rejects(runAutoUpdate(options, { run: thrown(failure), notify: async (note) => void notes.push(note) }), (error) => error === failure);
    assert.deepEqual([requests, notes], [[], []], code);
  }
  const loud = ['update_failed', 'smoke_failed', 'install_not_clean', 'install_not_on_main', 'install_diverged', 'serve_not_started', 'jobs_running', 'something_new'].map((code) => new FactoryError(code, `${code}: in ${state}/x.\nIts last lines:\nerror TS2322`));
  for (const failure of [...loud, new Error('EACCES: update.lock')]) {
    const notes: Notification[] = [];
    const line = scrubDetail(failure.message.split('\n')[0]!, state);
    assert.ok(line.startsWith(failure instanceof FactoryError ? `${failure.code}: in ` : 'EACCES') && !line.includes(state), line);
    const reason = `auto_land: the update failed: ${line}`;
    const { options, requests } = updaterOptions(state, () => held(reason));
    await assert.rejects(runAutoUpdate(options, { run: thrown(failure), notify: async (note) => void notes.push(note) }), (error) => error === failure);
    assert.deepEqual(requests, [['queue-hold-free', reason]]);
    assert.deepEqual(notes, [{ title: 'Factory update failed', body: `${line}\nThe run queue is held; release it to go on.`, priority: 'high', tags: 'warning' }]);
  }
  // An update that goes through, or had nothing to do.
  const { options, requests } = updaterOptions(state, () => held('x'));
  assert.equal(await runAutoUpdate(options, { run: async () => 0, notify: async () => assert.fail('nothing to tell') }), 0);
  assert.deepEqual(requests, []);
});

test('runAutoUpdate: a hold that cannot be placed is logged, and the notification goes out without its second line; one that fails to go out changes nothing', async () => {
  const state = await fresh('run-auto-hold');
  const failure = new FactoryError('serve_not_started', 'serve_not_started: the new sf serve did not answer.');
  const answers: Array<[() => IpcResponse, RegExp]> = [
    [() => { throw new FactoryError('serve_not_running', 'sf serve is not running.'); }, /could not be held: sf serve is not running/],
    [() => ({ ok: false, error: { code: 'update_in_progress', message: 'The factory is being updated.' } }), /could not be held: update_in_progress/],
  ];
  for (const [answer, words] of answers) {
    const notes: Notification[] = [];
    const { options, printed } = updaterOptions(state, answer);
    await assert.rejects(runAutoUpdate(options, { run: async () => Promise.reject(failure), notify: async (note) => void notes.push(note) }), (error) => error === failure);
    assert.deepEqual(notes.map((note) => note.body), [failure.message]);
    assert.match(printed.join('\n'), words);
  }
  const { options, printed } = updaterOptions(state, answers[1]![0]);
  await assert.rejects(runAutoUpdate(options, { run: async () => Promise.reject(failure), notify: async () => Promise.reject(new Error('no network')) }), (error) => error === failure);
  assert.match(printed.join('\n'), /notification could not be sent: no network/);
});

// A real RunQueue on a state folder of its own.
async function runQueue(name: string): Promise<{ state: string; queue: RunQueue; store: QueueStore; hold(): Promise<[boolean, string | null]> }> {
  const state = await fresh(name);
  const jobs = new JobStore(state);
  const store = new QueueStore(state, 3);
  const setup = new Setup({ configDir: config, jobs, exclusive: () => assert.fail('no change of the setup') });
  const queue = new RunQueue(store, { start: async () => ({}) as never, fetchBase: async () => undefined, limitReset: async () => 'skipped' as const }, setup, jobs);
  return { state, queue, store, hold: async () => [(await store.read()).held, (await store.read()).hold_reason] };
}

test('queue-hold-free on a real run queue: a free one is held with the reason, a held one keeps its own; the answer says which holds; refused under the updating marker', async () => {
  const { state, queue, hold } = await runQueue('hold-free');
  try {
    let refreshed = 0;
    const handle = socketHandler({ queue, stateDir: state, testHooks: {}, onQueueChange: () => void (refreshed += 1) } as unknown as SocketHandlerOptions);
    const ask = (reason: string): Promise<unknown> => handle({ command: 'queue-hold-free', args: [reason] } as Parameters<typeof handle>[0]);
    const reason = 'auto_land: the update failed: smoke_failed: the smoke test of the updated install failed twice; nothing was rolled back.';
    assert.deepEqual(await ask(reason), { held: true, hold_reason: reason });
    assert.deepEqual([await hold(), refreshed], [[true, reason], 1]);
    await queue.release();
    // The user's hold, asked for right before it.
    const [, answer] = await Promise.all([queue.hold('mine'), ask(reason)]);
    assert.deepEqual([answer, await hold()], [{ held: true, hold_reason: 'mine' }, [true, 'mine']]);
    await queue.release();
    await queue.hold(undefined); // without a reason
    assert.deepEqual([await ask(reason), await hold()], [{ held: true, hold_reason: null }, [true, null]]);
    await queue.release();
    await writeMarker(state, await markerOf('restart_pending', false));
    await assert.rejects(ask(reason), (error: unknown) => error instanceof FactoryError && error.code === 'update_in_progress');
    assert.deepEqual(await hold(), [false, null]);
  } finally {
    queue.close();
  }
});

test('releaseOldHold on a real run queue: only the hold that a landing of an earlier version took for its update goes; a user\'s and a failure\'s stay', async () => {
  const { queue, hold } = await runQueue('old-hold');
  try {
    await releaseOldHold(queue);
    assert.deepEqual(await hold(), [false, null]);
    await queue.hold('auto_land:software-factory/SF-405 0123456789ab holds the run queue until its update\'s outcome is applied');
    await releaseOldHold(queue);
    assert.deepEqual(await hold(), [false, null]);
    const kept = [
      'mine', undefined, 'auto_land: the update failed: smoke_failed: x', 'auto_land:software-factory/SF-405 The automatic landing\'s update smoke_failed: x',
      'my note: auto_land:software-factory/SF-405 0123456789ab holds the run queue until its update\'s outcome is applied',
      'auto_land:software-factory/SF-405 0123456789ab holds the run queue until its update\'s outcome is applied, I think',
    ];
    for (const reason of kept) {
      await queue.hold(reason);
      await releaseOldHold(queue);
      assert.deepEqual(await hold(), [true, reason ?? null]);
      await queue.release();
    }
  } finally {
    queue.close();
  }
});
