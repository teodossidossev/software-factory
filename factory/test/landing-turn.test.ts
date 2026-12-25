// The landing turn (src/execution/landing-turn.ts): which job is about to land, and the test step
// (src/execution/test-step.ts) that waits for it, reads the target again and tests on it. The step is
// built by hand on Core's real job store, locks and gate (one Core per job, as each job has its runner),
// for a job of the workflow engine at its tests step, its runner's lock held for the whole test, with a
// real checkout and its bare origin, a test lane in the test's own state directory, and a fake bubblewrap
// that runs the command in its folder. The other job is written into the store; its landing is a push to
// origin's main and its folder gone, or its landing record past the merge. The runs that take the lane
// skip where flock --no-fork is not supported (util-linux before 2.38).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, mock, test } from 'node:test';
import type { Config } from '../src/config.js';
import { Core } from '../src/execution/core.js';
import { AUTO_LAND_DIR, landingId, type LandingKey, landingPath, type LandingRecord, writeLanding } from '../src/execution/auto-land.js';
import { LANDING_TURN_MS, landingBefore } from '../src/execution/landing-turn.js';
import type { FixOptions } from '../src/execution/shared.js';
import { type TestsContext, TestStep, type TestStepPorts } from '../src/execution/test-step.js';
import { worktreeTree } from '../src/guard.js';
import { type IterationMeta, type Job, JobStore } from '../src/jobs.js';
import { type HeldLock, liveOwner, tryLock } from '../src/pid-lock.js';
import type { Workspace } from '../src/registry.js';
import type { TestsRecord } from '../src/test-command.js';
import { TEST_LANE_FILE, takeTestLane } from '../src/test-lane.js';
import { RUN_TESTS, seedWorkflow, type SeededWorkflow, TESTS_WORKFLOW } from './support/workflow-job.js';

const LANE_SKIP = spawnSync('flock', ['--no-fork', '--nonblock', '/dev/null', 'true']).status === 0 ? false : 'flock --no-fork is not supported (util-linux before 2.38)';
const MINUTE = 60_000;
const { PATH, HOME } = process.env;
let temp: string;

before(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), 'sf-landing-turn-')));
  // A home of the tests' own: the path denials read the user's agent settings there.
  await mkdir(join(temp, 'home'));
  await writeFile(join(temp, 'home', '.gitconfig'), '[user]\n\tname = Test\n\temail = test@example.invalid\n[init]\n\tdefaultBranch = main\n');
  await mkdir(join(temp, 'bin'));
  await writeFile(join(temp, 'bin', 'bwrap'), ['#!/bin/sh', 'dir=', 'while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do', '  if [ "$1" = --chdir ]; then dir=$2; fi', '  shift', 'done', 'shift', 'cd "$dir" || exit 1', 'exec "$@"', ''].join('\n'));
  await chmod(join(temp, 'bin', 'bwrap'), 0o755);
  process.env.HOME = join(temp, 'home');
  process.env.PATH = `${join(temp, 'bin')}:${PATH ?? ''}`;
});

// The runner's lock of each job of the running test (prepared), held until the test, which waits for its runs, has ended.
const runners: SeededWorkflow[] = [];

afterEach(async () => {
  for (const runner of runners.splice(0)) {
    await runner.release();
  }
});

after(async () => {
  process.env.HOME = HOME;
  process.env.PATH = PATH;
  await rm(temp, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean | Promise<boolean>, what: string, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await sleep(25);
  }
}

const jobOf = (ticket: string, extra: Partial<Job> = {}): Job => ({
  workspace: 'app', ticket, branch: `${ticket}-x`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null,
  prepared_commit: null, mr_attempts: 1, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state: 'preparing_mr', iteration: 1, session_id: null, mr: null,
  created_at: '2026-12-20T09:00:00.000Z', updated_at: '2026-12-20T09:00:00.000Z', engine: 'workflow', ...extra,
});

// A record of a run of the tests that ended at ended (ms).
const recordOf = (ended: number, extra: Partial<TestsRecord> = {}): TestsRecord => ({
  command: 'true', started_at: new Date(ended - 1000).toISOString(), ended_at: new Date(ended).toISOString(), duration_ms: 1000, exit_code: 0, timed_out: false, outcome: 'passed', output: '', output_truncated: false, ...extra,
});

test('landingBefore names the other job in each landing state with a pass within the limit; nobody for an old, future, failed, missing, unreadable or earlier pass, a conflict turn, another workspace, another state and the job itself', async () => {
  const jobs = new JobStore(join(temp, 'before'));
  const now = Date.parse('2026-12-23T12:00:00.000Z');
  const job = { workspace: 'app', ticket: 'T-1' };
  const look = async (other: Job, record: TestsRecord | string | undefined, iteration = other.iteration): Promise<string | undefined> => {
    await rm(jobs.root, { recursive: true, force: true });
    await jobs.write(other);
    if (typeof record === 'string') {
      await writeFile(join(jobs.dir(other.workspace, other.ticket), `tests-${iteration}.json`), record);
    } else if (record !== undefined) {
      await jobs.writeTests(other.workspace, other.ticket, iteration, record);
    }
    return landingBefore(jobs, job, now);
  };
  const recent = recordOf(now - 9 * MINUTE);
  for (const state of ['preparing_mr', 'ready_for_human_review', 'pushed'] as const) {
    assert.equal(await look(jobOf('T-2', { state }), recent), 'app/T-2', state);
  }
  assert.equal(await look(jobOf('T-2'), recordOf(now - LANDING_TURN_MS)), 'app/T-2', 'at the limit');
  for (const state of ['working', 'awaiting_review', 'needs_human'] as const) {
    assert.equal(await look(jobOf('T-2', { state }), recent), undefined, state);
  }
  assert.equal(await look(jobOf('T-2'), recordOf(now - 11 * MINUTE)), undefined, 'eleven minutes old');
  assert.equal(await look(jobOf('T-2'), recordOf(now + MINUTE)), undefined, 'in the future');
  assert.equal(await look(jobOf('T-2'), { ...recent, ended_at: 'yesterday' }), undefined, 'no time');
  for (const outcome of ['failed', 'unavailable', 'accepted_failing'] as const) {
    assert.equal(await look(jobOf('T-2'), { ...recent, outcome }), undefined, outcome);
  }
  assert.equal(await look(jobOf('T-2'), undefined), undefined, 'no record');
  assert.equal(await look(jobOf('T-2', { iteration: 2 }), recent, 1), undefined, 'an earlier iteration');
  assert.equal(await look(jobOf('T-2', { mr_conflict_turn: true }), recent), undefined, 'a conflict turn');
  assert.equal(await look(jobOf('T-2', { workspace: 'other' }), recent), undefined, 'another workspace');
  assert.equal(await look(jobOf('T-1'), recent), undefined, 'the job itself');
  const logged = mock.method(console, 'error', () => undefined);
  try {
    assert.equal(await look(jobOf('T-2'), '{ not json'), undefined, 'a record that cannot be read');
    // A job list that cannot be read counts as none too.
    await look(jobOf('T-2'), recent);
    await mkdir(jobs.dir('app', 'T-3'), { recursive: true });
    await writeFile(join(jobs.dir('app', 'T-3'), 'job.json'), '{ not json');
    assert.equal(await landingBefore(jobs, job, now), undefined);
    assert.equal(logged.mock.callCount(), 2);
  } finally {
    logged.mock.restore();
  }
});

// The record of job's automatic landing, pending, the job ready at ready (ms).
const landingOf = (job: Job, ready: number, extra: Partial<LandingRecord> = {}, key: Partial<LandingKey> = {}): LandingRecord => ({
  key: { workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, iteration: job.iteration, sha: 'a'.repeat(40), ...key }, status: 'pending', ready_at: new Date(ready).toISOString(),
  retries: 0, check_deadline: null, update_deadline: null, update_started_at: null, request_id: null, merge_commit: null, archive_dir: null, mr: null, updater: null, steps: {}, result: null, ...extra,
});

test('landingBefore names the job whose automatic landing is under way, whatever its test record says; nobody for a landing in another status, of another run, iteration, workspace or ticket, ready more than an hour ago or after now, for a conflict turn, another state, the job itself and a landing record that cannot be read', async () => {
  const stateDir = join(temp, 'under-way');
  const jobs = new JobStore(stateDir);
  const now = Date.parse('2026-12-23T12:00:00.000Z');
  const old = recordOf(now - 11 * MINUTE);
  const look = async (other: Job, landing: LandingRecord | string, record: TestsRecord | undefined = old): Promise<string | undefined> => {
    await rm(stateDir, { recursive: true, force: true });
    await jobs.write(other);
    if (record !== undefined) {
      await jobs.writeTests(other.workspace, other.ticket, other.iteration, record);
    }
    if (typeof landing === 'string') {
      await mkdir(join(stateDir, AUTO_LAND_DIR), { recursive: true });
      await writeFile(landingPath(stateDir, 'c'.repeat(64)), landing);
    } else {
      await writeLanding(stateDir, landingId(landing.key), landing);
    }
    return landingBefore(jobs, { workspace: 'app', ticket: 'T-1' }, now);
  };
  const other = jobOf('T-2', { state: 'pushed' });
  const ready = now - 10 * MINUTE;
  assert.equal(await look(other, landingOf(other, ready)), 'app/T-2', 'a pass of eleven minutes ago');
  assert.equal(await look(other, landingOf(other, ready), { ...old, outcome: 'accepted_failing' }), 'app/T-2', 'an accepted failure');
  assert.equal(await look(other, landingOf(other, now - 60 * MINUTE)), 'app/T-2', 'ready an hour ago');
  assert.equal(await look(other, landingOf(other, now)), 'app/T-2', 'ready now');
  assert.equal(await look(other, landingOf(other, ready, { retries: 1 })), 'app/T-2', 'its second merge check');
  for (const status of ['retry_wait', 'recovering', 'archiving', 'planner_wait', 'updating', 'finished'] as const) {
    assert.equal(await look(other, landingOf(other, ready, { status })), undefined, status);
  }
  for (const key of [{ created_at: '2026-12-19T09:00:00.000Z' }, { iteration: 2 }, { workspace: 'other' }, { ticket: 'T-3' }]) {
    assert.equal(await look(other, landingOf(other, ready, {}, key)), undefined, JSON.stringify(key));
  }
  assert.equal(await look(other, landingOf(other, now - 61 * MINUTE)), undefined, 'ready 61 minutes ago');
  assert.equal(await look(other, landingOf(other, now + MINUTE)), undefined, 'ready after now');
  for (const [what, job] of [['a conflict turn', jobOf('T-2', { state: 'pushed', mr_conflict_turn: true })], ['another state', jobOf('T-2', { state: 'needs_human' })], ['another workspace', jobOf('T-2', { state: 'pushed', workspace: 'other' })], ['the job itself', jobOf('T-1', { state: 'pushed' })]] as const) {
    assert.equal(await look(job, landingOf(job, ready)), undefined, what);
  }
  assert.equal(await look(other, '{ not json'), undefined, 'a landing record that cannot be read');
  // No test record at all, and one that cannot be read.
  await look(other, landingOf(other, ready));
  const tests = join(jobs.dir('app', 'T-2'), 'tests-1.json');
  await rm(tests);
  assert.equal(await landingBefore(jobs, { workspace: 'app', ticket: 'T-1' }, now), 'app/T-2', 'no test record');
  await writeFile(tests, '{ not json');
  const logged = mock.method(console, 'error', () => undefined);
  try {
    assert.equal(await landingBefore(jobs, { workspace: 'app', ticket: 'T-1' }, now), 'app/T-2', 'a test record that cannot be read');
  } finally {
    logged.mock.restore();
  }
});

interface World {
  stateDir: string;
  repo: string;
  bare: string;
  base: string;
  jobs: JobStore;
  config: Config;
  workspace: Workspace;
  // A commit on origin's main from another clone, its file named file: the commit.
  moveMain: (file: string) => string;
}

// A checkout whose origin's main has README.md, for a workspace that lands its jobs by itself.
async function world(name: string, registry: Partial<Workspace> = {}): Promise<World> {
  const root = join(temp, name);
  const stateDir = join(root, 'state');
  const bare = join(root, 'origin.git');
  const pusher = join(root, 'pusher');
  const repo = join(root, 'repo');
  await mkdir(join(stateDir, 'worktrees', 'app'), { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  execFileSync('git', ['clone', '-q', bare, pusher], { stdio: 'ignore' });
  const moveMain = (file: string): string => {
    execFileSync('sh', ['-c', 'echo "$1" > "$1"', 'sh', file], { cwd: pusher });
    git(pusher, 'add', '.');
    git(pusher, 'commit', '-q', '-m', `add ${file}`);
    git(pusher, 'push', '-q', 'origin', 'HEAD:main');
    return git(pusher, 'rev-parse', 'HEAD');
  };
  const base = moveMain('README.md');
  execFileSync('git', ['clone', '-q', bare, repo]);
  const config = {
    stateDir, worktreeRoot: join(stateDir, 'worktrees'), testLane: true, testTimeoutMs: 60_000,
    // What the gate of Core reads.
    review: true, gate: { on: true }, maxIterations: 3, gateMaxRounds: 5, checkAfterStartMin: 15, checkAfterFixMin: 5,
  } as Config;
  return { stateDir, repo, bare, base, jobs: new JobStore(stateDir), config, moveMain, workspace: { name: 'app', workCheckout: repo, autoLand: true, testMerged: true, ...registry } as Workspace };
}

// A job in MR preparation in w's store: its worktree on w's base with <ticket>.txt as its change, its
// iteration with that change's commit_tree, and its workflow with the attempt of its tests step begun.
async function prepared(w: World, ticket: string, extra: Partial<Job> = {}, tree = true): Promise<Job> {
  const worktree = join(w.config.worktreeRoot, 'app', ticket);
  git(w.repo, 'worktree', 'add', '-q', '-b', `${ticket}-x`, worktree, w.base);
  await writeFile(join(worktree, `${ticket}.txt`), `${ticket}\n`);
  git(worktree, 'add', '.');
  const commitTree = git(worktree, 'write-tree');
  git(worktree, 'reset', '-q');
  const job = jobOf(ticket, { worktree, base_commit: w.base, target_commit: w.base, ...extra });
  await w.jobs.write(job);
  await w.jobs.writeIteration('app', ticket, { report: '', patch: Buffer.alloc(0), meta: { iteration: 1, base_commit: w.base, ...(tree ? { commit_tree: commitTree } : {}) } as IterationMeta });
  const seeded = await seedWorkflow(w.jobs, w.config, job, TESTS_WORKFLOW, RUN_TESTS);
  runners.push(seeded);
  await seeded.begin();
  return job;
}

// T-2 in w's store: passed age ms ago, on its way to its landing.
async function aboutToLand(w: World, age = 0): Promise<void> {
  await w.jobs.write(jobOf('T-2', { state: 'pushed' }));
  await w.jobs.writeTests('app', 'T-2', 1, recordOf(Date.now() - age));
}

interface Started {
  core: Core;
  // How the run's end applied: passed, a Tests Fix, or the stop's code.
  ended: () => string | undefined;
}

// The test step of the job started on a Core of its own, as in its runner. passed: what follows its pass;
// ports: in place of the step's own.
function start(w: World, job: Job, command: string, context: Partial<TestsContext> = {}, passed: () => void = () => undefined, ports: Partial<TestStepPorts> = {}): Started {
  let ended: string | undefined;
  const core = new Core(w.config, async () => w.workspace, (stopped) => void (ended = stopped.error?.code ?? stopped.state), '', { runner: { workspace: 'app', ticket: job.ticket } });
  const step = new TestStep({ store: core, locks: core, sessions: core, runner: core, settings: core, stop: core, fix: async () => (ended = 'fix'), ...ports });
  step.start(job, w.workspace, command, { attempts: 0, passed: () => {
    ended = 'passed';
    passed();
  }, ...context });
  return { core, ended: () => ended };
}

async function events(w: World, type: string, ticket = 'T-1'): Promise<Array<Record<string, any>>> {
  const text = await readFile(w.jobs.eventsPath('app', ticket), 'utf8').catch(() => '');
  return text.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, any>).filter((event) => event.type === type);
}

// The worktrees of runs on the merge, on disk or registered.
async function mergeWorktrees(w: World): Promise<string[]> {
  return [...(await readdir(join(w.config.worktreeRoot, 'app'))), ...git(w.repo, 'worktree', 'list', '--porcelain').split('\n')].filter((entry) => entry.includes('.tests-merge-'));
}

const laneHeld = (w: World): boolean => spawnSync('flock', ['--nonblock', join(w.stateDir, TEST_LANE_FILE), 'true']).status !== 0;

const gitLock = (w: World): string => join(w.stateDir, 'locks', 'git-app.lock');

// The workspace's Git lock taken as another live process holds it.
async function occupy(w: World): Promise<HeldLock> {
  let held: HeldLock | undefined;
  await until(async () => {
    const taken = await tryLock(gitLock(w));
    held = 'held' in taken ? taken.held : undefined;
    return held !== undefined;
  }, 'the Git lock');
  return held!;
}

// The job's landing as the others see it: origin's main with its change, its folder gone.
async function land(w: World, ticket: string): Promise<string> {
  const commit = w.moveMain(`${ticket}.txt`);
  await rm(w.jobs.dir('app', ticket), { recursive: true });
  return commit;
}

// The run is on commit in every place that names it, and nothing of it is left.
async function assertOn(w: World, commit: string): Promise<void> {
  const record = await w.jobs.readTests('app', 'T-1', 1);
  assert.deepEqual([(await events(w, 'tests_merge')).at(-1)?.commit, record?.merged_into?.commit, (await w.jobs.read('app', 'T-1'))?.target_commit], [commit, commit, commit]);
  assert.equal((await events(w, 'tests_started')).length, 1);
  assert.deepEqual(await mergeWorktrees(w), []);
  await until(() => !laneHeld(w), 'the lane to be free');
}

for (const moved of [true, false]) {
  test(`a run waits for the job about to land and then goes on the merge with the new main, its target ${moved ? 'moved' : 'still its base'} when it starts`, { skip: LANE_SKIP }, async () => {
    const w = await world(`wait-${moved}`);
    const job = await prepared(w, 'T-1', moved ? { target_commit: w.moveMain('earlier.txt') } : {});
    await aboutToLand(w);
    const run = start(w, job, 'test -f T-1.txt && test -f T-2.txt');
    await until(async () => (await events(w, 'tests_waiting')).length > 0, 'the wait');
    await sleep(1000);
    assert.deepEqual([await events(w, 'tests_started'), await events(w, 'tests_merge'), run.ended()], [[], [], undefined]);
    // It waits without the lane.
    assert.equal(laneHeld(w), false);
    const main = await land(w, 'T-2');
    await until(() => run.ended() !== undefined, 'the end of the run');
    assert.equal(run.ended(), 'passed');
    assert.deepEqual((await events(w, 'tests_waiting')).map((event) => event.holder), ['app/T-2, which lands first']);
    await assertOn(w, main);
  });
}

test('a run waits for a landing under way although the other job passed eleven minutes ago, without the lane, and goes on the merge with the new main once the landing is over', { skip: LANE_SKIP }, async () => {
  const w = await world('under-way-run');
  const job = await prepared(w, 'T-1');
  await aboutToLand(w, 11 * MINUTE);
  const landing = landingOf((await w.jobs.read('app', 'T-2'))!, Date.now() - 10 * MINUTE);
  const id = landingId(landing.key);
  await writeLanding(w.stateDir, id, landing);
  const run = start(w, job, 'test -f T-1.txt && test -f T-2.txt');
  await until(async () => (await events(w, 'tests_waiting')).length > 0, 'the wait');
  await sleep(1000);
  assert.deepEqual([await events(w, 'tests_started'), await events(w, 'tests_merge'), run.ended(), laneHeld(w)], [[], [], undefined, false]);
  // The merge, then the record's next step; the job's folder is still there.
  const main = w.moveMain('T-2.txt');
  await writeLanding(w.stateDir, id, { ...landing, status: 'archiving' });
  await until(() => run.ended() !== undefined, 'the end of the run');
  assert.equal(run.ended(), 'passed');
  assert.deepEqual((await events(w, 'tests_waiting')).map((event) => event.holder), ['app/T-2, which lands first']);
  await assertOn(w, main);
});

test('main moves while the run waits for the lane: after the release it lets its first merge go and runs on the new main', { skip: LANE_SKIP }, async () => {
  const w = await world('lane-moved');
  const first = w.moveMain('first.txt');
  const job = await prepared(w, 'T-1');
  const lane = await takeTestLane({ stateDir: w.stateDir, holder: 'the test', kind: 'tests', signal: new AbortController().signal, onWait: () => undefined });
  const run = start(w, job, 'test -f first.txt && test -f second.txt');
  try {
    await until(async () => (await events(w, 'tests_waiting')).length > 0, 'the wait for the lane');
    assert.equal((await mergeWorktrees(w)).length, 2, 'the first merge, on disk and registered');
  } finally {
    // Before the release: the run's next look at origin finds it.
    w.moveMain('second.txt');
    await lane!.release();
  }
  await until(() => run.ended() !== undefined, 'the end of the run');
  assert.equal(run.ended(), 'passed');
  const second = git(w.bare, 'rev-parse', 'main');
  assert.deepEqual((await events(w, 'tests_merge')).map((event) => [event.commit, event.outcome]), [[first, 'merged'], [second, 'merged']]);
  const waits = await events(w, 'tests_waiting');
  assert.equal(waits.length, 1);
  assert.match(String(waits[0]!.holder), /^the test \(pid \d+\) since /u);
  await assertOn(w, second);
});

// The ports of a run whose conflict is its end (SF-538): a workflow that takes a Fix, no gate asked, and each
// Fix kept in fixes, with whether the lane was held as it was asked for.
type AskedFix = { content: string; options: FixOptions; held: boolean };
const conflictPorts = (w: World, fixes: AskedFix[]): Partial<TestStepPorts> => ({
  settings: {
    config: w.config, handbook: '', resolve: async () => w.workspace, maxRunning: undefined, archiveTicket: undefined,
    steps: { gate: () => assert.fail('a conflict asks no gate'), override: () => assert.fail('no launch here'), takesGuardFix: async () => true },
  },
  fix: async (_job, content, options) => void fixes.push({ content, options, held: laneHeld(w) }),
});

// The one Fix of the conflict with commit in T-1.txt, and nothing of a run that never happened.
async function assertConflict(w: World, commit: string, fixes: AskedFix[]): Promise<void> {
  assert.equal(fixes.length, 1);
  const { content, options: { onto, ...options } } = fixes[0]!;
  assert.deepEqual([options, onto?.target, onto?.files], [{ title: 'Conflict', fromTests: true }, commit, ['T-1.txt']]);
  assert.ok(content.includes('- CONFLICT (add/add): Merge conflict in T-1.txt'), content);
  assert.deepEqual([(await events(w, 'tests_started')).length, (await events(w, 'tests')).length, await w.jobs.readTests('app', 'T-1', 1), await mergeWorktrees(w)], [0, 0, undefined, []]);
}

test('another job holds the lane and the merge conflicts: the Fix is asked for while the lane is still held, no wait for it is written and no command runs', { skip: LANE_SKIP }, async () => {
  const w = await world('conflict-lane-held');
  const target = w.moveMain('T-1.txt');
  const job = await prepared(w, 'T-1', { target_commit: target });
  const lane = await takeTestLane({ stateDir: w.stateDir, holder: 'the test', kind: 'tests', signal: new AbortController().signal, onWait: () => undefined });
  const fixes: AskedFix[] = [];
  try {
    const run = start(w, job, 'true', {}, undefined, conflictPorts(w, fixes));
    await until(() => fixes.length > 0, 'the Fix');
    await run.core.locked(async () => undefined);
  } finally {
    await lane!.release();
  }
  assert.equal(fixes[0]!.held, true);
  await assertConflict(w, target, fixes);
  assert.deepEqual([(await events(w, 'tests_waiting')).length, (await events(w, 'tests_merge')).map((event) => [event.outcome, event.files])], [0, [['conflict', ['T-1.txt']]]]);
});

test('main moves onto a conflict while the run waits for the lane: after the release one Fix is asked for, the lane is free, no worktree of a merge is left, and no command ran', { skip: LANE_SKIP }, async () => {
  const w = await world('conflict-lane-moved');
  w.moveMain('first.txt');
  const job = await prepared(w, 'T-1');
  const lane = await takeTestLane({ stateDir: w.stateDir, holder: 'the test', kind: 'tests', signal: new AbortController().signal, onWait: () => undefined });
  const fixes: AskedFix[] = [];
  const run = start(w, job, 'true', {}, undefined, conflictPorts(w, fixes));
  let second = '';
  try {
    await until(async () => (await events(w, 'tests_waiting')).length > 0, 'the wait for the lane');
  } finally {
    second = w.moveMain('T-1.txt');
    await lane!.release();
  }
  await until(() => fixes.length > 0, 'the Fix');
  await run.core.locked(async () => undefined);
  await assertConflict(w, second, fixes);
  assert.deepEqual([laneHeld(w), (await events(w, 'tests_waiting')).length, (await events(w, 'tests_merge')).map((event) => [event.outcome, event.files])], [false, 1, [['merged', undefined], ['conflict', ['T-1.txt']]]]);
});

test('an ignored file stands under the name that Git gives a file in conflict, which neither side has: no conflict\'s Fix, the tests run on the worktree, and the file stays', { skip: LANE_SKIP }, async () => {
  const w = await world('conflict-name-taken');
  const target = w.moveMain('spot');
  const job = await prepared(w, 'T-1', { target_commit: target });
  await writeFile(join(w.repo, '.git', 'info', 'exclude'), 'spot~*\n');
  await mkdir(join(job.worktree!, 'spot'));
  await writeFile(join(job.worktree!, 'spot', 'in.txt'), 'mine\n');
  await w.jobs.writeIteration('app', 'T-1', { report: '', patch: Buffer.alloc(0), meta: { iteration: 1, base_commit: w.base, commit_tree: await worktreeTree(job.worktree!, w.base) } as IterationMeta });
  const taken = join(job.worktree!, `spot~${target}`);
  await writeFile(taken, 'unseen\n');
  const fixes: AskedFix[] = [];
  const logged = mock.method(console, 'error', () => undefined);
  let run: Started;
  try {
    // The Fix's spy with the real gate: the pass of the command settles.
    run = start(w, job, 'true', {}, undefined, { fix: conflictPorts(w, fixes).fix! });
    await until(async () => fixes.length > 0 || (await events(w, 'tests')).length > 0, 'the end of the run');
    await run.core.locked(async () => undefined);
    // It is this file that rules the conflict's Fix out, not a workflow that takes none.
    assert.equal(logged.mock.calls.filter((call) => String(call.arguments[0]).includes(`the merge would overwrite spot~${target}`)).length, 1);
  } finally {
    logged.mock.restore();
  }
  assert.equal(run.ended(), 'passed');
  assert.deepEqual([fixes.length, (await events(w, 'tests_merge')).map((event) => [event.outcome, 'files' in event])], [0, [['conflict', false]]]);
  assert.deepEqual([(await events(w, 'tests')).length, (await w.jobs.readTests('app', 'T-1', 1))?.merged_into, await readFile(taken, 'utf8')], [1, undefined, 'unseen\n']);
});

test('two jobs at the same time: the second command starts only after the first job\'s pass is on record and its landing is over, on a main with its change; each run says one wait at most', { skip: LANE_SKIP }, async () => {
  const w = await world('two');
  const log = join(temp, 'two.log');
  const command = `echo "run $(ls *.txt | tr '\\n' ' ')" >> '${log}'; sleep 1`;
  const landings: Array<Promise<string>> = [];
  const runs = await Promise.all(['T-1', 'T-2'].map(async (ticket) => ({ ticket, job: await prepared(w, ticket) })));
  // The landing takes a while after the pass, as a landing does.
  const lands = (ticket: string) => (): void => void landings.push((async () => {
    await sleep(2000);
    assert.equal((await w.jobs.readTests('app', ticket, 1))?.outcome, 'passed');
    await appendFile(log, `pass of ${ticket} on record, landed\n`);
    return land(w, ticket);
  })());
  const waits: number[] = [];
  const started = runs.map(({ ticket, job }) => start(w, job, command, {}, () => {
    waits.push(Number(spawnSync('grep', ['-c', '"tests_waiting"', w.jobs.eventsPath('app', ticket)], { encoding: 'utf8' }).stdout));
    lands(ticket)();
  }));
  await until(() => landings.length === 2, 'both passes', 40_000);
  await Promise.all(landings);
  assert.deepEqual(started.map((run) => run.ended()), ['passed', 'passed']);
  const lines = (await readFile(log, 'utf8')).trimEnd().split('\n');
  const winner = lines[0] === 'run T-1.txt ' ? 'T-1' : 'T-2';
  const other = winner === 'T-1' ? 'T-2' : 'T-1';
  assert.deepEqual(lines, [`run ${winner}.txt `, `pass of ${winner} on record, landed`, 'run T-1.txt T-2.txt ', `pass of ${other} on record, landed`]);
  assert.ok(waits.every((count) => count <= 1) && waits.includes(1), JSON.stringify(waits));
  assert.deepEqual(await mergeWorktrees(w), []);
});

test('a job that stopped on its way holds nobody past the limit: the run goes on by itself', { skip: LANE_SKIP }, async () => {
  const w = await world('limit');
  const job = await prepared(w, 'T-1');
  await aboutToLand(w, LANDING_TURN_MS - 3000);
  const over = Date.parse((await w.jobs.readTests('app', 'T-2', 1))!.ended_at) + LANDING_TURN_MS;
  const run = start(w, job, 'true');
  await until(() => run.ended() !== undefined, 'the end of the run');
  assert.equal(run.ended(), 'passed');
  assert.equal((await events(w, 'tests_waiting')).length, 1);
  assert.ok(Date.parse(String((await events(w, 'tests_started'))[0]!.ts)) > over);
});

test('an Abort during the wait for a landing ends the run: no tests_started, no record, no worktree, the lane free', { skip: LANE_SKIP }, async () => {
  const w = await world('abort');
  const job = await prepared(w, 'T-1', { target_commit: w.moveMain('earlier.txt') });
  await aboutToLand(w);
  const run = start(w, job, 'true');
  await until(async () => (await events(w, 'tests_waiting')).length > 0, 'the wait');
  const aborted = Date.now();
  run.core.reviews.get('app/T-1')!.controller.abort();
  // The run's end is queued on the operation lock, as stop() and Abort wait for it.
  await run.core.locked(async () => undefined);
  assert.ok(Date.now() - aborted < 4000, 'the wait ended at once');
  assert.deepEqual([await events(w, 'tests_started'), await w.jobs.readTests('app', 'T-1', 1), await mergeWorktrees(w), run.ended()], [[], undefined, [], undefined]);
  assert.equal(laneHeld(w), false);
});

test('an Abort while the moved target waits for the operation lock ends the run too, the job\'s target as it was', { skip: LANE_SKIP }, async () => {
  const w = await world('abort-lock');
  const job = await prepared(w, 'T-1');
  w.moveMain('later.txt');
  const run = start(w, job, 'true');
  let free: () => void = () => undefined;
  const holding = run.core.locked(() => new Promise<void>((resolve) => (free = resolve)));
  await until(() => run.core.pending === 2, 'the run to ask for the lock');
  run.core.reviews.get('app/T-1')!.controller.abort();
  free();
  await holding;
  await run.core.locked(async () => undefined);
  assert.deepEqual([(await w.jobs.read('app', 'T-1'))!.target_commit, await events(w, 'tests_started'), await w.jobs.readTests('app', 'T-1', 1), await mergeWorktrees(w)], [w.base, [], undefined, []]);
});

for (const at of ['start', 'lane', 'lane-merge'] as const) {
  test(`an Abort while another process holds the Git lock (${at === 'start' ? 'the first reading' : `with the lane, ${at === 'lane' ? 'on the worktree' : 'on the merge'}`}) lets the lane go without waiting for that process, and the target is neither fetched nor saved later`, { skip: LANE_SKIP }, async () => {
    const w = await world(`abort-git-${at}`);
    const job = await prepared(w, 'T-1', at === 'lane-merge' ? { target_commit: w.moveMain('earlier.txt') } : {});
    let git1: HeldLock;
    let run: Started;
    if (at === 'start') {
      git1 = await occupy(w);
      run = start(w, job, 'true');
    } else {
      const lane = await takeTestLane({ stateDir: w.stateDir, holder: 'the test', kind: 'tests', signal: new AbortController().signal, onWait: () => undefined });
      run = start(w, job, 'true');
      await until(async () => (await events(w, 'tests_waiting')).length > 0, 'the wait for the lane');
      git1 = await occupy(w);
      await lane!.release();
      await until(async () => (await readFile(join(w.stateDir, TEST_LANE_FILE), 'utf8')).startsWith('app/T-1 tests'), 'the run to hold the lane');
    }
    const fetched = git(w.repo, 'rev-parse', 'origin/main');
    w.moveMain('later.txt');
    await sleep(500);
    assert.deepEqual([laneHeld(w), await events(w, 'tests_started')], [at !== 'start', []], 'the run waits for the Git lock');
    run.core.reviews.get('app/T-1')!.controller.abort();
    await until(() => !laneHeld(w), 'the lane to be free', 3000);
    if (at !== 'lane-merge') {
      // Its end needs no Git call: it does not wait for the lock either.
      await Promise.race([run.core.locked(async () => undefined), sleep(3000).then(() => assert.fail('the run did not end'))]);
    }
    assert.equal(await liveOwner(gitLock(w)), process.pid, 'the Git lock is still held');
    await git1.release();
    await run.core.locked(async () => undefined);
    // Behind the cancelled reading's turn in the queue.
    await run.core.gitLocked('app', async () => undefined);
    assert.deepEqual([git(w.repo, 'rev-parse', 'origin/main'), (await w.jobs.read('app', 'T-1'))!.target_commit], [fetched, job.target_commit]);
    assert.deepEqual([await events(w, 'tests_started'), await w.jobs.readTests('app', 'T-1', 1), await mergeWorktrees(w), run.ended()], [[], undefined, [], undefined]);
  });
}

// A run on the merge whose command has started, with the Git lock then taken as by another process.
async function onMergeOccupied(name: string, command: string, ports: Partial<TestStepPorts> = {}): Promise<{ w: World; run: Started; held: HeldLock }> {
  const w = await world(name);
  const job = await prepared(w, 'T-1', { target_commit: w.moveMain('earlier.txt') });
  const run = start(w, job, command, {}, undefined, ports);
  await until(async () => (await events(w, 'tests_started')).length > 0, 'the command');
  const held = await occupy(w);
  assert.deepEqual([laneHeld(w), (await mergeWorktrees(w)).length], [true, 2]);
  return { w, run, held };
}

// The folder of the run's merge is gone (the clean-up's first step, which needs no lock): its command has ended.
const removing = (w: World): Promise<void> => until(async () => !(await readdir(join(w.config.worktreeRoot, 'app'))).some((name) => name.startsWith('.tests-merge-')), 'the removal of the merge');

test('the Git lock is held for good when a command on the merge ends: the clean-up waits for it a limited time, the run stops the job as not applied, and the lane goes while the lock is still held', { skip: LANE_SKIP }, async () => {
  const { w, run, held } = await onMergeOccupied('cleanup-limit', 'sleep 2', { gitLockWaitMs: 1500 });
  const logged = mock.method(console, 'error', () => undefined);
  try {
    await removing(w);
    assert.deepEqual([laneHeld(w), await w.jobs.readTests('app', 'T-1', 1)], [true, undefined], 'the lane is held until the end is applied');
    await until(() => run.ended() !== undefined, 'the end of the run', 8000);
    await until(() => !laneHeld(w), 'the lane to be free', 3000);
    assert.equal(await liveOwner(gitLock(w)), process.pid, 'the Git lock is still held');
  } finally {
    logged.mock.restore();
    await held.release();
  }
  assert.equal(run.ended(), 'tests_unavailable');
  const record = await w.jobs.readTests('app', 'T-1', 1);
  assert.equal(record?.outcome, 'unavailable');
  assert.match(record.reason!, /the workspace's Git lock was not free within 2 s.*; the run \(passed\) is not applied$/u);
  // The clean-up's cancelled turns come to nothing.
  await run.core.gitLocked('app', async () => undefined);
  assert.equal((await mergeWorktrees(w)).length, 1, 'still registered: the next run removes it');
});

test('the Git lock is let go in time when a command on the merge ends: the pass is applied, with the lane held until then', { skip: LANE_SKIP }, async () => {
  const { w, run, held } = await onMergeOccupied('cleanup-wait', 'sleep 2');
  await removing(w);
  await sleep(500);
  assert.deepEqual([laneHeld(w), run.ended()], [true, undefined]);
  await held.release();
  await until(() => run.ended() !== undefined, 'the end of the run');
  assert.equal(run.ended(), 'passed');
  await assertOn(w, git(w.bare, 'rev-parse', 'main'));
});

for (const when of ['its command on the merge runs', 'the clean-up of the merge waits'] as const) {
  test(`an Abort while ${when} and another process holds the Git lock: the lane goes without waiting for that process, and nothing of the run is applied`, { skip: LANE_SKIP }, async () => {
    const running = when === 'its command on the merge runs';
    const { w, run, held } = await onMergeOccupied(`cleanup-abort-${running}`, running ? 'sleep 60' : 'sleep 2');
    if (!running) {
      await removing(w);
      assert.equal(laneHeld(w), true);
    }
    run.core.reviews.get('app/T-1')!.controller.abort();
    await until(() => !laneHeld(w), 'the lane to be free', 5000);
    assert.equal(await liveOwner(gitLock(w)), process.pid, 'the Git lock is still held');
    await held.release();
    await run.core.locked(async () => undefined);
    assert.deepEqual([run.ended(), await w.jobs.readTests('app', 'T-1', 1), await mergeWorktrees(w)], [undefined, undefined, []]);
  });
}

test('the Git lock is held for good while the run has the lane: the target is not read again and the proof is not captured, both logged, and the run goes on with the target it has', { skip: LANE_SKIP }, async () => {
  const w = await world('lane-git-limit');
  const job = await prepared(w, 'T-1');
  const held = await occupy(w);
  const logged = mock.method(console, 'error', () => undefined);
  try {
    const run = start(w, job, 'true', {}, undefined, { gitLockWaitMs: 1000 });
    await until(() => run.ended() !== undefined, 'the end of the run', 10_000);
    assert.equal(run.ended(), 'passed');
    await until(() => !laneHeld(w), 'the lane to be free', 3000);
    assert.equal(await liveOwner(gitLock(w)), process.pid, 'the Git lock is still held');
    const lines = logged.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes('the workspace\'s Git lock was not free within 1 s'));
    assert.deepEqual(lines.map((line) => /could not be (?:read again|captured)/u.exec(line)?.[0]), ['could not be read again', 'could not be read again', 'could not be captured']);
  } finally {
    logged.mock.restore();
    await held.release();
  }
});

test('what follows the event of a run (a Fix) does not hold the lane', { skip: LANE_SKIP }, async () => {
  const w = await world('end-fix');
  const job = await prepared(w, 'T-1');
  let release: (() => void) | undefined;
  const run = start(w, job, 'exit 1', {}, undefined, { fix: () => new Promise<void>((resolve) => (release = resolve)) });
  await until(() => release !== undefined, 'the Fix');
  assert.deepEqual([laneHeld(w), run.core.pending, (await w.jobs.readTests('app', 'T-1', 1))?.outcome, (await events(w, 'tests')).length], [false, 1, 'failed', 1]);
  release!();
  await run.core.locked(async () => undefined);
});

for (const end of ['an Abort', 'the limit'] as const) {
  test(`a pass taken over on the worktree while another process holds the Git lock: the wait for its proof ends at ${end}, and its Git work never runs later`, { skip: LANE_SKIP }, async () => {
    const aborts = end === 'an Abort';
    const w = await world(`reuse-${aborts}`);
    const job = await prepared(w, 'T-1');
    const { commit_tree: tree } = (await w.jobs.readMeta('app', 'T-1', 1))!;
    await w.jobs.writeTests('app', 'T-1', 1, recordOf(Date.now() - MINUTE, { tree: tree! }));
    const held = await occupy(w);
    const logged = mock.method(console, 'error', () => undefined);
    const lines = (what: string): number => logged.mock.calls.filter((call) => String(call.arguments[0]).includes(what)).length;
    try {
      const run = start(w, job, 'true', {}, undefined, { gitLockWaitMs: aborts ? 5000 : 1500 });
      // The target is not read again; then the lookup finds the pass, whose proof waits for the lock.
      await until(() => lines('could not be read again') === 1, 'the reading of the target to end');
      await sleep(500);
      assert.deepEqual([run.ended(), run.core.reviews.has('app/T-1')], [undefined, true], 'the proof waits');
      if (aborts) {
        run.core.reviews.get('app/T-1')!.controller.abort();
        await Promise.race([run.core.locked(async () => undefined), sleep(2000).then(() => assert.fail('the run did not end'))]);
      } else {
        await until(() => run.ended() !== undefined, 'the end of the run', 5000);
      }
      assert.equal(await liveOwner(gitLock(w)), process.pid, 'the Git lock is still held');
      assert.equal(lines(`could not be captured for its proof: ${aborts ? 'the wait for the workspace\'s Git lock was cancelled' : 'the workspace\'s Git lock was not free within 2 s'}`), 1);
      // A capture that ran later would write this file's blob.
      await writeFile(join(job.worktree!, 'later.txt'), 'later\n');
      await held.release();
      await run.core.gitLocked('app', async () => undefined);
      assert.notEqual(spawnSync('git', ['cat-file', '-e', git(job.worktree!, 'hash-object', 'later.txt')], { cwd: w.repo }).status, 0);
      assert.deepEqual([run.ended(), (await events(w, 'tests_reused')).length, (await events(w, 'tests_started')).length], [aborts ? undefined : 'passed', aborts ? 0 : 1, 0]);
    } finally {
      logged.mock.restore();
      await held.release();
    }
  });
}

// A run whose command has ended while another turn holds the job's operation lock, so that its end waits.
async function endWaiting(name: string, gitLockWaitMs?: number): Promise<{ w: World; run: Started; free: () => void }> {
  const w = await world(name);
  const job = await prepared(w, 'T-1');
  const done = join(temp, `${name}.done`);
  const run = start(w, job, `sleep 1; touch '${done}'`, {}, undefined, gitLockWaitMs === undefined ? {} : { gitLockWaitMs });
  await until(async () => (await events(w, 'tests_started')).length > 0, 'the command');
  let free: () => void = () => undefined;
  void run.core.locked(() => new Promise<void>((resolve) => (free = resolve)));
  await until(() => run.core.pending === 2 && spawnSync('test', ['-e', done]).status === 0, 'the end of the run to wait');
  assert.deepEqual([laneHeld(w), await w.jobs.readTests('app', 'T-1', 1)], [true, undefined]);
  return { w, run, free };
}

test('the end of a run waits for the operation lock: the lane stays held for as long, the pass is published as it is, and only then does the next job get the lane', { skip: LANE_SKIP }, async () => {
  // Longer than the limit of the waits for the Git lock: none lets the lane go here.
  const { w, run, free } = await endWaiting('publish-wait', 1000);
  let got = false;
  const next = takeTestLane({ stateDir: w.stateDir, holder: 'the next job', kind: 'tests', signal: new AbortController().signal, onWait: () => undefined }).then(async (lane) => {
    got = true;
    const seen = [(await w.jobs.readTests('app', 'T-1', 1))?.outcome, (await events(w, 'tests')).map((event) => event.outcome)];
    await lane!.release();
    return seen;
  });
  await sleep(3000);
  assert.deepEqual([laneHeld(w), got, run.ended(), await w.jobs.readTests('app', 'T-1', 1)], [true, false, undefined, undefined]);
  free();
  assert.deepEqual(await next, ['passed', ['passed']]);
  await until(() => run.ended() !== undefined, 'the end of the run');
  assert.equal(run.ended(), 'passed');
});

test('an Abort while the end of a run waits for the operation lock lets the lane go at once, and nothing of the run is applied', { skip: LANE_SKIP }, async () => {
  const { w, run, free } = await endWaiting('publish-abort');
  run.core.reviews.get('app/T-1')!.controller.abort();
  await until(() => !laneHeld(w), 'the lane to be free', 3000);
  free();
  await run.core.locked(async () => undefined);
  assert.deepEqual([run.ended(), await w.jobs.readTests('app', 'T-1', 1), await events(w, 'tests')], [undefined, undefined, []]);
});

test('the operation lock is held past the limit while a run with the lane saves a moved target: no command starts, the target is not saved later, and the lane goes once the end is on record', { skip: LANE_SKIP }, async () => {
  const w = await world('save-limit');
  const job = await prepared(w, 'T-1');
  const lane = await takeTestLane({ stateDir: w.stateDir, holder: 'the test', kind: 'tests', signal: new AbortController().signal, onWait: () => undefined });
  const run = start(w, job, 'true', {}, undefined, { gitLockWaitMs: 1500 });
  await until(async () => (await events(w, 'tests_waiting')).length > 0, 'the wait for the lane');
  const moved = w.moveMain('later.txt');
  let free: () => void = () => undefined;
  void run.core.locked(() => new Promise<void>((resolve) => (free = resolve)));
  await lane!.release();
  await until(() => run.core.pending === 2, 'the run to ask for the operation lock');
  // The save is given up at the limit; its turn and the end's are then both queued behind the lock.
  await until(() => run.core.pending === 3, 'the end of the run to wait', 8000);
  assert.equal(laneHeld(w), true);
  free();
  await until(() => run.ended() !== undefined, 'the end of the run');
  assert.deepEqual([run.ended(), laneHeld(w)], ['tests_unavailable', false]);
  assert.equal((await w.jobs.readTests('app', 'T-1', 1))?.reason, `main moved to ${moved.slice(0, 12)}, but the job's operation lock was not free within 2 s; the test command did not run`);
  assert.deepEqual([await events(w, 'tests_started'), (await w.jobs.read('app', 'T-1'))!.target_commit], [[], w.base]);
});

for (const why of ['cannot be saved', 'finds the job out of its step'] as const) {
  test(`main moves while the run waits for the lane and the new target ${why}: no command starts on the old merge, and the lane and the merge go`, { skip: LANE_SKIP }, async () => {
    const saving = why === 'cannot be saved';
    const w = await world(`unsaved-${saving}`);
    const first = w.moveMain('first.txt');
    const job = await prepared(w, 'T-1');
    const lane = await takeTestLane({ stateDir: w.stateDir, holder: 'the test', kind: 'tests', signal: new AbortController().signal, onWait: () => undefined });
    const run = start(w, job, 'true');
    await until(async () => (await events(w, 'tests_waiting')).length > 0, 'the wait for the lane');
    const second = w.moveMain('second.txt');
    const { jobs } = run.core;
    const write = jobs.write.bind(jobs);
    if (saving) {
      jobs.write = async (next) => {
        if (next.target_commit === second) {
          throw Object.assign(new Error(`ENOSPC: no space left on device, open '${w.stateDir}'`), { code: 'ENOSPC' });
        }
        return write(next);
      };
    } else {
      await w.jobs.write({ ...(await w.jobs.read('app', 'T-1'))!, state: 'needs_human' });
    }
    const logged = mock.method(console, 'error', () => undefined);
    try {
      await lane!.release();
      await until(() => run.core.reviews.get('app/T-1') === undefined && run.core.pending === 0, 'the end of the run');
      await until(() => !laneHeld(w), 'the lane to be free');
      assert.equal(logged.mock.calls.filter((call) => String(call.arguments[0]).includes(`the new target ${second} of iteration 1 could not be saved: ENOSPC`)).length, saving ? 1 : 0);
    } finally {
      logged.mock.restore();
    }
    assert.deepEqual([await events(w, 'tests_started'), await mergeWorktrees(w), (await w.jobs.read('app', 'T-1'))!.target_commit], [[], [], first]);
    const record = await w.jobs.readTests('app', 'T-1', 1);
    if (saving) {
      assert.equal(run.ended(), 'tests_unavailable');
      assert.deepEqual([record?.outcome, record?.reason, record?.merged_into], ['unavailable', `main moved to ${second.slice(0, 12)}, but it could not be saved as the job's target (ENOSPC); the test command did not run`, undefined]);
    } else {
      assert.deepEqual([run.ended(), record], [undefined, undefined]);
    }
  });
}

test('an origin that cannot be reached is logged, and the run ends on the target the job had', { skip: LANE_SKIP }, async () => {
  const w = await world('unreachable');
  const target = w.moveMain('earlier.txt');
  const job = await prepared(w, 'T-1', { target_commit: target });
  git(w.repo, 'fetch', '-q', 'origin');
  git(w.repo, 'remote', 'set-url', 'origin', join(temp, 'no-such-origin.git'));
  const logged = mock.method(console, 'error', () => undefined);
  try {
    const run = start(w, job, 'test -f earlier.txt');
    await until(() => run.ended() !== undefined, 'the end of the run');
    assert.equal(run.ended(), 'passed');
    const lines = logged.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes('could not be read again'));
    // At its start, and once more with the lane.
    assert.equal(lines.length, 2);
    assert.match(lines[0]!, /^app\/T-1: the target of the tests of iteration 1 could not be read again; .*: git fetch origin failed\.$/u);
  } finally {
    logged.mock.restore();
  }
  await assertOn(w, target);
});

test('a run outside the rule neither waits nor reads the target again: without auto_land, test_merged or the lane, with an e2e command, on another ticket\'s change, a recovered landing, without a commit_tree, held on the worktree, a Move\'s', { skip: LANE_SKIP }, async () => {
  const commit = 'a'.repeat(40);
  const recovery: Job['landing_recovery'] = { landing_id: 'b'.repeat(64), pushed_sha: commit, base_sha: commit, fix_parent_sha: null, mr: { host: 'github', number: 1, url: 'https://github.com/acme/app/pull/1' } };
  const cases: Array<[string, { registry?: Partial<Workspace>; job?: Partial<Job>; tree?: false; lane?: false; context?: Partial<TestsContext> }]> = [
    ['no-auto-land', { registry: { autoLand: undefined } }],
    ['not-merged', { registry: { testMerged: undefined } }],
    ['e2e', { registry: { e2eCommand: 'npm run e2e' } }],
    ['no-lane', { lane: false }],
    ['builds-on', { job: { builds_on: 'T-9' } }],
    ['recovery', { job: { landing_recovery: recovery } }],
    ['no-tree', { tree: false }],
    ['on-worktree', { context: { onWorktree: true } }],
    ['classic', { context: { classic: true } }],
  ];
  for (const [name, each] of cases) {
    const w = await world(`outside-${name}`, each.registry);
    w.config = { ...w.config, testLane: each.lane !== false };
    const job = await prepared(w, 'T-1', each.job, each.tree !== false);
    await aboutToLand(w);
    w.moveMain('later.txt');
    const run = start(w, job, 'test ! -e later.txt', each.context);
    await until(() => run.ended() !== undefined, `the end of the run (${name})`, 4000);
    assert.equal(run.ended(), 'passed', name);
    assert.deepEqual([await events(w, 'tests_waiting'), (await w.jobs.read('app', 'T-1'))!.target_commit, (await events(w, 'tests_started')).length], [[], w.base, 1], name);
    assert.equal(git(w.repo, 'rev-parse', 'origin/main'), w.base, `${name}: origin is not fetched`);
  }
});

test('the lane is held until the run\'s event is written, and free after a pass, a failure, a run that could not happen and an Abort, also for a run outside the rule', { skip: LANE_SKIP }, async () => {
  for (const autoLand of [true, undefined]) {
    for (const [name, command, end] of [['pass', 'true', 'passed'], ['failure', 'exit 1', 'fix'], ['unavailable', 'exit 127', 'command_unavailable'], ['abort', 'sleep 60', undefined]] as const) {
      const w = await world(`held-${name}-${autoLand === true}`, { autoLand });
      const job = await prepared(w, 'T-1');
      const run = start(w, job, command);
      const held: boolean[] = [];
      const { jobs } = run.core;
      const append = jobs.appendEvent.bind(jobs);
      jobs.appendEvent = async (workspace, ticket, event) => {
        if ((event as { type?: string }).type === 'tests') {
          held.push(laneHeld(w));
        }
        return append(workspace, ticket, event);
      };
      if (end === undefined) {
        await until(async () => (await events(w, 'tests_started')).length > 0, 'the command');
        assert.equal(laneHeld(w), true);
        run.core.reviews.get('app/T-1')!.controller.abort();
        await run.core.locked(async () => undefined);
      } else {
        await until(() => run.ended() !== undefined, `the end of the run (${name})`);
      }
      assert.deepEqual([run.ended(), held], [end, end === undefined ? [] : [true]], name);
      await until(() => !laneHeld(w), `the lane to be free after ${name}`);
    }
  }
});
