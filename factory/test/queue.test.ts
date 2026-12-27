// The run queue (SF-071): the scheduler with fake jobs (an Execution whose start writes a job
// record, a real JobStore, a real Setup over a real registry) and a real temporary repository with a
// bare origin for the merged check of lands_after; then the composition in sf serve, end to end
// with the fake Claude Code: the CLI, the limit that gates only the queue's own starts, a runner's
// transition that frees the slot, and a restart.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { answerLines, COMMANDS } from '../src/commands.js';
import { ticketsPayload } from '../src/dashboard-payloads.js';
import { createQueueResourceCheck, GB, RESOURCE_RECHECK_MS, type ResourceSample } from '../src/machine-resources.js';
import type { Config } from '../src/config.js';
import { FactoryError } from '../src/errors.js';
import { type ExclusiveScope, Execution } from '../src/execution.js';
import { type Job, type JobState, JobStore, LIMIT_RETRY_MS, now } from '../src/jobs.js';
import { localTime } from '../src/local-time.js';
import type { Notification } from '../src/notify.js';
import { LIMIT_RESET_HOLD_REASON, passWanted, type PlanCheck, QueueStore, RunQueue, type RunQueueOptions } from '../src/queue.js';
import { QUEUE_REMOVED_FILE, RemovedStore } from '../src/queue-by-itself.js';
import { QueueReads } from '../src/queue-reads.js';
import { loadRegistry, resolveWorkspace, saveRegistry, setWorkspaceNotify, type Workspace, workspaceNotifyMode } from '../src/registry.js';
import { followJobs, type Launch } from '../src/runner.js';
import { Setup } from '../src/setup.js';
import { TaskChecks, taskSha256 } from '../src/task-check.js';
import { planCheck } from '../src/task-check-auto.js';
import { writeTask } from '../src/task-file.js';
import { TicketHistory } from '../src/ticket-history.js';
import { call, type Env, FAKE, git, newEnv, newRepo, putTask, readyCheck, refused, runCli, script, serve, stop, task, temp, turnsStarted, waitFor, wholeFlow } from './support/harness.js';
import { coldest, startupFixture, startupReaders, timed } from './support/dashboard-startup-fixture.js';

wholeFlow();

const TIMEOUT = { timeout: 60_000 };
// The end-to-end test below makes some 25 sf CLI calls, three sf serve starts, six turns and four
// aborts: about 30 s alone, over 60 s under the whole suite's load. Its guard is npm test's.
const END_TO_END_TIMEOUT = { timeout: 120_000 };

function config(env: Env): Config {
  return {
    stateDir: env.state, checkAfterStartMin: 15, checkAfterFixMin: 5, maxTurns: 10, turnLimitContinues: 1, maxIterations: 5, quickFixMaxLines: 30, quickFixMaxFiles: 2, claudePath: FAKE,
    sandbox: undefined, model: undefined, worktreeRoot: join(env.state, 'worktrees'), maxJobs: 3, sensitivePaths: [],
    review: false, reviewModel: undefined, reviewMaxTurns: 60, simplify: false, taskCheckMaxTurns: 30, taskCheckAuto: false, taskCheckParallel: 1, rulesMaxBytes: 49152,
    gate: { on: false, reason: 'SF_GATE=off' }, codexModel: undefined, gateMaxRounds: 3, gateMaxTokens: 5_000_000, gateTimeoutMs: 900_000, gateLevel: 'auto', gateFullPaths: [],
    forge: { githubToken: undefined, githubApi: 'https://api.github.com', gitlabToken: undefined, gitlabUrl: undefined }, handoff: 'off', smokeProbeAllow: undefined,
  };
}

function jobRecord(workspace: string, ticket: string, state: JobState, extra: Partial<Job> = {}): Job {
  const at = now();
  return {
    workspace, ticket, branch: `${ticket}-branch`, base: 'main', continues: null, builds_on: null, builds_on_commit: null,base_commit: null, state, worktree: null, prepared_commit: null,
    iteration: 0, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, mr: null, target_commit: null, mr_attempts: 0, mr_conflict_turn: false, created_at: at, updated_at: at, ...extra,
  };
}

// The Execution the queue drives: start writes the job in working (or throws what refuse holds for
// the ticket, or waits on hang); fetchBase is a real Execution's.
class FakeExecution {
  readonly starts: string[] = [];
  readonly fetches: string[] = [];
  readonly refuse = new Map<string, FactoryError>();
  hang: Promise<void> | undefined;
  readonly #jobs: JobStore;
  readonly #real: Execution;

  constructor(jobs: JobStore, real: Execution) {
    this.#jobs = jobs;
    this.#real = real;
  }

  async start(workspace: string, ticket: string, options: { queued?: boolean } = {}): Promise<{ branch: string; state: JobState; check_after_minutes: number; worktree: string }> {
    assert.equal(options.queued, true);
    this.starts.push(`${workspace}/${ticket}`);
    const refusal = this.refuse.get(`${workspace}/${ticket}`);
    if (refusal !== undefined) {
      throw refusal;
    }
    if (this.hang !== undefined) {
      await this.hang;
    }
    await this.#jobs.write(jobRecord(workspace, ticket, 'working'));
    return { branch: `${ticket}-branch`, state: 'working', check_after_minutes: 15, worktree: '/nowhere' };
  }

  fetchBase(workspace: string, base: string): Promise<void> {
    this.fetches.push(`${workspace} ${base}`);
    return this.#real.fetchBase(workspace, base);
  }

  // The reset of a parked job's usage limit (SF-072), as Execution.limitReset does it on the record:
  // skipped unless still parked with the park the queue saw; resumed (to its paused.from, or
  // needs_human with failResume's error), or marked reset_seen.
  readonly resets: string[] = [];
  failResume: FactoryError | undefined;
  async limitReset(workspace: string, ticket: string, parkedAt: string, resume: boolean): Promise<'resumed' | 'waiting' | 'failed' | 'skipped'> {
    const job = await this.#jobs.read(workspace, ticket);
    if (job === undefined || job.state !== 'waiting_limit' || job.limit === undefined || job.limit.reset_seen === true || job.paused?.at !== parkedAt) {
      return 'skipped';
    }
    this.resets.push(`${workspace}/${ticket} ${resume ? 'resume' : 'wait'}`);
    if (!resume) {
      await this.#jobs.write({ ...job, limit: { ...job.limit, reset_seen: true, notified_at: now() } });
      return 'waiting';
    }
    const { paused, limit: _limit, ...rest } = job;
    if (this.failResume !== undefined) {
      await this.#jobs.write({ ...rest, state: 'needs_human', error: { code: this.failResume.code, message: this.failResume.message } });
      return 'failed';
    }
    await this.#jobs.write({ ...rest, state: paused?.from ?? 'working' });
    return 'resumed';
  }
}

interface World {
  env: Env;
  repo: string;
  origin: string;
  jobs: JobStore;
  store: QueueStore;
  execution: FakeExecution;
  setup: Setup;
  queue: RunQueue;
  // Another queue on the same state, as after an sf serve restart.
  again(): RunQueue;
}

// Workspace app (a checkout cloned from a bare origin) and, with web, workspace web too.
async function world(name: string, options: { web?: boolean; recheckMs?: number } & Pick<RunQueueOptions, 'planCheck' | 'planApproval' | 'onAdded' | 'onUnchecked' | 'history' | 'resourceCheck' | 'onChange' | 'updating'> = {}): Promise<World> {
  const env = await newEnv(name);
  const repo = await newRepo(env, `${name}-repo`, true);
  if (options.web === true) {
    const web = await newRepo(env, `${name}-web`, false);
    await saveRegistry({ workspaces: { app: { read_checkout: repo }, web: { read_checkout: web } } }, env.config);
  }
  const jobs = new JobStore(env.state);
  const store = new QueueStore(env.state, 3);
  const resolve = (workspace: string) => resolveWorkspace(workspace, env.config);
  const execution = new FakeExecution(jobs, new Execution(config(env), resolve, undefined, undefined, { maxRunning: async () => (await store.read()).max_running }));
  const setup = new Setup({ configDir: env.config, jobs, exclusive: (work) => work({} as ExclusiveScope) });
  const make = (): RunQueue => new RunQueue(store, execution, setup, jobs, {
    resolve, ...(options.recheckMs !== undefined ? { recheckMs: options.recheckMs } : {}),
    ...(options.planCheck !== undefined ? { planCheck: options.planCheck } : {}), ...(options.onAdded !== undefined ? { onAdded: options.onAdded } : {}),
    ...(options.planApproval !== undefined ? { planApproval: options.planApproval } : {}),
    ...(options.onUnchecked !== undefined ? { onUnchecked: options.onUnchecked } : {}),
    ...(options.history !== undefined ? { history: options.history } : {}),
    ...(options.resourceCheck !== undefined ? { resourceCheck: options.resourceCheck } : {}),
    ...(options.onChange !== undefined ? { onChange: options.onChange } : {}),
    ...(options.updating !== undefined ? { updating: options.updating } : {}),
  });
  return { env, repo, origin: join(temp, `${name}-repo-origin.git`), jobs, store, execution, setup, queue: make(), again: make };
}

async function plan(w: World, ticket: string, options: { workspace?: string; landsAfter?: string; buildsOn?: string; draft?: boolean } = {}): Promise<void> {
  const name = options.workspace ?? 'app';
  const workspace = await resolveWorkspace(name, w.env.config);
  let content = task(ticket, `Job ${ticket}`);
  if (options.landsAfter !== undefined) {
    content = content.replace('base: main\n', `base: main\nlands_after: ${options.landsAfter}\n`);
  }
  if (options.buildsOn !== undefined) {
    content = content.replace('base: main\n', `base: main\nbuilds_on: ${options.buildsOn}\n`);
  }
  if (options.draft === true) {
    content += '\n## Status: waiting for the Context owner\n';
  }
  await writeTask(workspace, ticket, content, w.jobs);
}

const queued = async (w: World): Promise<string[]> => (await w.store.read()).entries.map((entry) => `${entry.workspace}/${entry.ticket}`);
const setState = async (w: World, workspace: string, ticket: string, state: JobState): Promise<void> => {
  await w.jobs.write({ ...(await w.jobs.read(workspace, ticket))!, state });
};
const settle = async (queue: RunQueue): Promise<void> => {
  await queue.schedule();
  await queue.idle();
};

test('the scheduler fills the free slots in queue order, across workspaces, and a starting job counts as running', TIMEOUT, async () => {
  const w = await world('queue-fill', { web: true });
  for (const ticket of ['A-1', 'A-2']) {
    await plan(w, ticket);
  }
  await plan(w, 'W-1', { workspace: 'web' });
  // A job of web is starting: it holds one of the two slots.
  await w.jobs.write(jobRecord('web', 'W-0', 'starting'));
  await w.queue.limit(2);
  await w.queue.hold('setting up');
  assert.deepEqual(await w.queue.add('app', 'A-1'), { position: 1 });
  assert.deepEqual(await w.queue.add('web', 'W-1'), { position: 2 });
  assert.deepEqual(await w.queue.add('app', 'A-2', 2), { position: 2 });
  assert.deepEqual(await queued(w), ['app/A-1', 'app/A-2', 'web/W-1']);
  await w.queue.release();
  await w.queue.idle();
  assert.deepEqual(w.execution.starts, ['app/A-1']);
  assert.deepEqual(await queued(w), ['app/A-2', 'web/W-1']);
  // W-0 waits for the user: not running, the next entry starts.
  await setState(w, 'web', 'W-0', 'needs_human');
  await settle(w.queue);
  assert.deepEqual(w.execution.starts, ['app/A-1', 'app/A-2']);
  // A-1 reaches ready_for_human_review: its slot frees and web's ticket starts.
  await setState(w, 'app', 'A-1', 'ready_for_human_review');
  await settle(w.queue);
  assert.deepEqual(w.execution.starts, ['app/A-1', 'app/A-2', 'web/W-1']);
  assert.deepEqual(await queued(w), []);
  const view = await w.queue.view();
  assert.deepEqual([view.max_running, view.running, view.next, view.entries], [2, 2, null, []]);
});

test('SF-233: a ticket with builds_on waits, as a lands_after one, while the ticket it builds on works, and starts once that one is ready_for_human_review with a prepared commit, or merged', TIMEOUT, async () => {
  const w = await world('queue-builds-on');
  await plan(w, 'B-1');
  await plan(w, 'B-2', { buildsOn: 'B-1' });
  await plan(w, 'B-3', { buildsOn: 'B-9' });
  await plan(w, 'B-9');
  await w.queue.limit(5);
  await w.jobs.write(jobRecord('app', 'B-1', 'working'));
  // B-9's last job is pushed and its merge request merged.
  await w.jobs.write(jobRecord('app', 'B-9', 'pushed', { prepared_commit: 'b'.repeat(40), mr: { host: 'github', number: 9, url: 'https://github.com/acme/app/pull/9', state: 'merged' } }));
  await w.queue.hold();
  await w.queue.add('app', 'B-2');
  await w.queue.add('app', 'B-3');
  const view = await w.queue.view();
  assert.deepEqual(view.entries.map((row) => [row.ticket, row.waits_for]), [['B-2', [{ workspace: 'app', ticket: 'B-1', state: 'running' }]], ['B-3', []]]);
  assert.deepEqual(view.next, { workspace: 'app', ticket: 'B-3' });
  await w.queue.release();
  await w.queue.idle();
  // The merged one starts; B-2 waits while B-1 works.
  assert.deepEqual(w.execution.starts, ['app/B-3']);
  assert.deepEqual(await queued(w), ['app/B-2']);
  // In ready_for_human_review without a prepared commit it still waits.
  await setState(w, 'app', 'B-1', 'ready_for_human_review');
  await settle(w.queue);
  assert.deepEqual(await queued(w), ['app/B-2']);
  await w.jobs.write({ ...(await w.jobs.read('app', 'B-1'))!, prepared_commit: 'a'.repeat(40) });
  assert.deepEqual((await w.queue.view()).entries.map((row) => row.waits_for), [[]]);
  await settle(w.queue);
  assert.deepEqual(w.execution.starts, ['app/B-3', 'app/B-2']);
  assert.deepEqual(await queued(w), []);
});

test('SF-086: a queued ticket starts only when its plan is ready or it is forced; the others stay in place with the reason; force survives a restart, holds for any version, ends when the entry leaves', TIMEOUT, async () => {
  const plans = new Map<string, PlanCheck>([
    ['app/P-1', { state: 'not_ready', blockers: 2, majors: 1 }],
    ['app/P-2', { state: 'failed', blockers: 0, majors: 0 }],
    ['app/P-3', { state: 'checking', blockers: 0, majors: 0 }],
    ['app/P-5', { state: 'ready', blockers: 0, majors: 0 }],
  ]);
  const added: string[] = [];
  const w = await world('queue-plan', {
    planCheck: async (workspace, ticket) => plans.get(`${workspace}/${ticket}`) ?? { state: 'none', blockers: 0, majors: 0 },
    onAdded: (workspace, ticket) => added.push(`${workspace}/${ticket}`),
  });
  for (const ticket of ['P-1', 'P-2', 'P-3', 'P-4', 'P-5']) {
    await plan(w, ticket);
  }
  await w.queue.limit(5);
  await w.queue.hold();
  for (const ticket of ['P-1', 'P-2', 'P-3', 'P-4', 'P-5']) {
    await w.queue.add('app', ticket);
  }
  assert.deepEqual(added, ['app/P-1', 'app/P-2', 'app/P-3', 'app/P-4', 'app/P-5']);
  const reasons = async (queue: RunQueue): Promise<Array<[string, string | null, boolean]>> => (await queue.view()).entries.map((row) => [row.ticket, row.plan_reason, row.force]);
  assert.deepEqual(await reasons(w.queue), [
    ['P-1', 'plan not ready: 2 blocker, 1 major', false], ['P-2', 'plan check failed', false], ['P-3', 'plan being checked', false], ['P-4', 'plan not checked', false], ['P-5', null, false],
  ]);
  assert.deepEqual((await w.queue.view()).next, { workspace: 'app', ticket: 'P-5' });
  // Only the ready one starts, though every slot is free; the others keep their places.
  await w.queue.release();
  await w.queue.idle();
  assert.deepEqual(w.execution.starts, ['app/P-5']);
  assert.deepEqual(await queued(w), ['app/P-1', 'app/P-2', 'app/P-3', 'app/P-4']);
  assert.equal((await w.queue.view()).next, null);
  // Start anyway, while held: stored in queue.json; a restart keeps it, and a new Task file too.
  await w.queue.hold();
  assert.deepEqual(await w.queue.force('app', 'P-2'), { force: true });
  await assert.rejects(w.queue.force('app', 'P-9'), { code: 'not_queued' });
  await assert.rejects(w.queue.force('app', 'P-5'), { code: 'not_queued' });
  assert.deepEqual((await w.store.read()).entries.map((entry) => entry.force ?? false), [false, true, false, false]);
  await writeTask(await resolveWorkspace('app', w.env.config), 'P-2', task('P-2', 'Job P-2, rewritten'), w.jobs);
  const again = w.again();
  assert.deepEqual((await reasons(again))[1], ['P-2', null, true]);
  await again.release();
  await again.idle();
  assert.deepEqual(w.execution.starts, ['app/P-5', 'app/P-2']);
  // A check that ends ready: the next pass starts it.
  plans.set('app/P-3', { state: 'ready', blockers: 0, majors: 0 });
  await settle(again);
  assert.deepEqual(w.execution.starts, ['app/P-5', 'app/P-2', 'app/P-3']);
  // Forced, removed and added again: not forced any more.
  await again.hold();
  await again.force('app', 'P-4');
  assert.deepEqual((await reasons(again)).find((row) => row[0] === 'P-4'), ['P-4', null, true]);
  await again.remove('app', 'P-4');
  await again.add('app', 'P-4');
  assert.deepEqual((await reasons(again)).find((row) => row[0] === 'P-4'), ['P-4', 'plan not checked', false]);
  // A plan check that throws counts as not checked.
  const broken = new RunQueue(w.store, w.execution, w.setup, w.jobs, { resolve: (name) => resolveWorkspace(name, w.env.config), planCheck: async () => { throw new FactoryError('workspace_not_found', 'gone'); } });
  assert.deepEqual((await reasons(broken)).map((row) => row[1]), ['plan not checked', 'plan not checked']);
});

// A plan approval check over the tickets approved (by "<workspace>/<ticket>"): plan_approval_required for any
// other, except those given another failure.
function approvals(approved: Set<string>, failures: Map<string, unknown> = new Map()): (workspace: string, ticket: string) => Promise<void> {
  return async (workspace, ticket) => {
    const key = `${workspace}/${ticket}`;
    if (failures.has(key)) {
      throw failures.get(key);
    }
    if (!approved.has(key)) {
      throw new FactoryError('plan_approval_required', `app requires plan approval: ${ticket} is not approved.`);
    }
  };
}

test('plan approval in the queue: the approval holds before the plan check, a ready, a not needed, a revision-forced and a forced entry alike, and in a queue without a plan check; other failures are plan unavailable; onUnchecked still asks; an approval lets it start', TIMEOUT, async () => {
  const plans = new Map<string, PlanCheck>([
    ['app/A-1', { state: 'ready', blockers: 0, majors: 0 }],
    ['app/A-2', { state: 'not_needed', blockers: 0, majors: 0 }],
    ['app/A-3', { state: 'not_ready', blockers: 0, majors: 2, revision: { state: 'forced', rounds: 2, majors: 2 } }],
    ['app/A-4', { state: 'not_ready', blockers: 1, majors: 0 }],
    ['app/A-6', { state: 'ready', blockers: 0, majors: 0 }],
    ['app/A-7', { state: 'ready', blockers: 0, majors: 0 }],
  ]);
  const approved = new Set<string>();
  const failures = new Map<string, unknown>([['app/A-6', new FactoryError('task_not_found', 'gone')], ['app/A-7', new Error('a bug')]]);
  const asked: string[] = [];
  const w = await world('queue-approval', {
    planCheck: async (workspace, ticket) => plans.get(`${workspace}/${ticket}`) ?? { state: 'none', blockers: 0, majors: 0 },
    planApproval: approvals(approved, failures),
    onUnchecked: (workspace, ticket) => asked.push(`${workspace}/${ticket}`),
  });
  const tickets = ['A-1', 'A-2', 'A-3', 'A-4', 'A-5', 'A-6', 'A-7'];
  for (const ticket of tickets) {
    await plan(w, ticket);
  }
  await w.queue.limit(10);
  await w.queue.hold();
  // Admission stays open: every ticket joins without an approval.
  for (const ticket of tickets) {
    await w.queue.add('app', ticket);
  }
  // Start anyway refused without the approval: queue.json's bytes unchanged.
  const before = await readFile(w.store.path);
  await assert.rejects(w.queue.force('app', 'A-4'), { code: 'plan_approval_required', message: 'app requires plan approval: A-4 is not approved.' });
  assert.deepEqual(await readFile(w.store.path), before);
  await assert.rejects(w.queue.force('app', 'A-9'), { code: 'not_queued' });
  const rows = async (queue: RunQueue): Promise<Array<[string, string | null, boolean]>> => (await queue.view()).entries.map((row) => [row.ticket, row.plan_reason, row.force]);
  const HELD = 'plan approval required';
  assert.deepEqual(await rows(w.queue), [
    ['A-1', HELD, false], ['A-2', HELD, false], ['A-3', HELD, false], ['A-4', HELD, false], ['A-5', HELD, false], ['A-6', 'plan unavailable', false], ['A-7', 'plan unavailable', false],
  ]);
  assert.equal((await w.queue.view()).next, null);
  await w.queue.release();
  await settle(w.queue);
  assert.deepEqual(w.execution.starts, []);
  // The check of an unchecked plan is asked for all the same (the plan check alone decides it).
  assert.ok(asked.length > 0 && asked.every((key) => key === 'app/A-5'), asked.join(','));
  // Approved, A-4 can be forced; it starts, as the approved ready, not needed and revision-forced ones.
  await w.queue.hold();
  for (const ticket of ['A-1', 'A-2', 'A-3', 'A-4']) {
    approved.add(`app/${ticket}`);
  }
  assert.deepEqual(await w.queue.force('app', 'A-4'), { force: true });
  assert.deepEqual(await rows(w.queue), [
    ['A-1', null, false], ['A-2', null, false], ['A-3', 'forced after 2 revisions: 2 majors', false], ['A-4', null, true], ['A-5', HELD, false], ['A-6', 'plan unavailable', false], ['A-7', 'plan unavailable', false],
  ]);
  await w.queue.release();
  await settle(w.queue);
  assert.deepEqual(w.execution.starts, ['app/A-1', 'app/A-2', 'app/A-3', 'app/A-4']);
  assert.deepEqual(await queued(w), ['app/A-5', 'app/A-6', 'app/A-7']);
});

test('plan approval in the queue: a queue without a plan check holds an unapproved entry; without the callback nothing waits for an approval; a forced entry whose approval goes stale is held again, still forced', TIMEOUT, async () => {
  const approved = new Set<string>(['app/C-2']);
  const w = await world('queue-approval-checkerless', { planApproval: approvals(approved) });
  for (const ticket of ['C-1', 'C-2']) {
    await plan(w, ticket);
  }
  await w.queue.hold();
  await w.queue.add('app', 'C-1');
  await w.queue.add('app', 'C-2');
  assert.deepEqual((await w.queue.view()).entries.map((row) => [row.ticket, row.plan_reason]), [['C-1', 'plan approval required'], ['C-2', null]]);
  assert.deepEqual((await w.queue.view()).next, { workspace: 'app', ticket: 'C-2' });
  // Forced while approved; its Task edited (approval stale): held again, still forced.
  approved.add('app/C-1');
  await w.queue.force('app', 'C-1');
  approved.delete('app/C-1');
  assert.deepEqual((await w.queue.view()).entries.map((row) => [row.ticket, row.plan_reason, row.force]), [['C-1', 'plan approval required', true], ['C-2', null, false]]);
  await w.queue.release();
  await settle(w.queue);
  assert.deepEqual(w.execution.starts, ['app/C-2']);
  assert.deepEqual(await queued(w), ['app/C-1']);
  // The same queue.json read without the callback: nothing waits for an approval.
  const plain = new RunQueue(w.store, w.execution, w.setup, w.jobs, { resolve: (name) => resolveWorkspace(name, w.env.config) });
  assert.deepEqual((await plain.view()).entries.map((row) => [row.ticket, row.plan_reason, row.force]), [['C-1', null, true]]);
  await settle(plain);
  assert.deepEqual(w.execution.starts, ['app/C-2', 'app/C-1']);
});

test('plan approval in the queue: a start refused for its approval after the entry left queue.json puts it back as it was (its fields, its place, last_start present or absent), with no error, tried once in the pass, which goes on to the next entry', TIMEOUT, async () => {
  const plans = new Map<string, PlanCheck>([['app/D-2', { state: 'not_ready', blockers: 1, majors: 0 }]]);
  const w = await world('queue-approval-dequeued', {
    planCheck: async (workspace, ticket) => plans.get(`${workspace}/${ticket}`) ?? { state: 'ready', blockers: 0, majors: 0 },
    // The look finds every Task approved; the Start reads the file again and refuses D-1's (an edit in between).
    planApproval: async () => undefined,
  });
  for (const ticket of ['D-1', 'D-2', 'D-3']) {
    await plan(w, ticket);
  }
  w.execution.refuse.set('app/D-1', new FactoryError('plan_approval_required', 'app requires plan approval: D-1 is not approved.'));
  await w.queue.limit(10);
  await w.queue.hold();
  await w.queue.add('app', 'D-1');
  await w.queue.force('app', 'D-1');
  // An earlier next try that is due, kept as it was.
  const file = await w.store.read();
  await w.store.write({ ...file, entries: file.entries.map((entry) => ({ ...entry, retry_at: new Date(Date.now() - 60_000).toISOString(), retries: 2 })) });
  // The hold lifted in queue.json alone, so each settle below is one pass.
  const unhold = async (): Promise<void> => w.store.write({ ...(await w.store.read()), held: false, hold_reason: null });
  // last_start absent: D-1 alone, refused; queue.json back to its bytes.
  await unhold();
  const absent = await readFile(w.store.path);
  assert.equal(Object.hasOwn(JSON.parse(absent.toString('utf8')) as object, 'last_start'), false);
  await settle(w.queue);
  assert.deepEqual(w.execution.starts, ['app/D-1']);
  assert.deepEqual(await readFile(w.store.path), absent);
  // last_start present: D-1 refused once in the pass, D-2 held by its plan check, D-3 starts.
  await w.queue.hold();
  await w.queue.add('app', 'D-2');
  await w.queue.add('app', 'D-3');
  const stamped = await w.store.read();
  const lastStart = '2026-12-01T08:00:00.000Z';
  await w.store.write({ ...stamped, last_start: lastStart });
  // D-3 waits for a ticket not merged yet: the pass stops after D-1 and D-2; last_start as it was.
  await plan(w, 'D-3', { landsAfter: 'D-0' });
  await plan(w, 'D-0');
  await unhold();
  const entries = (await w.store.read()).entries;
  await settle(w.queue);
  assert.deepEqual(w.execution.starts, ['app/D-1', 'app/D-1']);
  const kept = await w.store.read();
  assert.deepEqual([kept.entries, kept.last_start, kept.errors], [entries, lastStart, []]);
  // D-3 free: the pass tries D-1 once, passes D-2 and starts D-3.
  await plan(w, 'D-3');
  await settle(w.queue);
  assert.deepEqual(w.execution.starts, ['app/D-1', 'app/D-1', 'app/D-1', 'app/D-3']);
  const after = await w.store.read();
  assert.deepEqual([after.entries, after.errors], [entries.slice(0, 2), []]);
  assert.notEqual(after.last_start, lastStart);
});

test('SF-086: the plan is asked again just before the start: a Task file written while the pass looked at the dependencies holds the entry', TIMEOUT, async () => {
  let asked = 0;
  const w = await world('queue-plan-again', {
    // Ready when the pass first looks, being checked when it asks again (a write_task meanwhile).
    planCheck: async () => (asked++ % 2 === 0 ? { state: 'ready', blockers: 0, majors: 0 } : { state: 'checking', blockers: 0, majors: 0 }),
  });
  await plan(w, 'R-1');
  await w.queue.hold();
  await w.queue.add('app', 'R-1');
  asked = 0;
  await w.queue.release();
  await w.queue.idle();
  assert.deepEqual(w.execution.starts, []);
  assert.deepEqual(await queued(w), ['app/R-1']);
});

test('SF-239: a pass asks for the check of a queued ticket whose plan is not checked once nothing else holds it, whatever the free slots; never for one that waits, waits for its next try, is forced or has another plan state; nothing under a hold', TIMEOUT, async () => {
  const plans = new Map<string, PlanCheck>([
    ['app/U-6', { state: 'ready', blockers: 0, majors: 0 }],
    ['app/U-7', { state: 'not_ready', blockers: 1, majors: 0 }],
    ['app/U-8', { state: 'failed', blockers: 0, majors: 0 }],
    ['app/U-9', { state: 'checking', blockers: 0, majors: 0 }],
    ['app/U-10', { state: 'not_needed', blockers: 0, majors: 0 }],
  ]);
  const asked: string[] = [];
  const w = await world('queue-unchecked', {
    planCheck: async (workspace, ticket) => plans.get(`${workspace}/${ticket}`) ?? { state: 'none', blockers: 0, majors: 0 },
    onUnchecked: (workspace, ticket) => asked.push(`${workspace}/${ticket}`),
  });
  await plan(w, 'U-0');
  await plan(w, 'B-1');
  await plan(w, 'U-1');
  await plan(w, 'U-2', { landsAfter: 'U-0' });
  await plan(w, 'U-3', { buildsOn: 'B-1' });
  for (const ticket of ['U-4', 'U-5', 'U-6', 'U-7', 'U-8', 'U-9', 'U-10']) {
    await plan(w, ticket);
  }
  // No slot is free: another ticket's job works and the limit is 1.
  await w.queue.limit(1);
  await w.jobs.write(jobRecord('app', 'X-1', 'working'));
  await w.jobs.write(jobRecord('app', 'B-1', 'working'));
  await w.queue.hold();
  for (const ticket of ['U-1', 'U-2', 'U-3', 'U-4', 'U-5', 'U-6', 'U-7', 'U-8', 'U-9', 'U-10']) {
    await w.queue.add('app', ticket);
  }
  await w.queue.force('app', 'U-4');
  // U-5's next try is an hour ahead.
  const file = await w.store.read();
  await w.store.write({ ...file, entries: file.entries.map((entry) => (entry.ticket === 'U-5' ? { ...entry, retry_at: new Date(Date.now() + 3_600_000).toISOString(), retries: 1 } : entry)) });
  // Held: nothing is asked for.
  await settle(w.queue);
  assert.deepEqual(asked, []);
  // Released: only the unchecked one that waits for nothing, though no slot is free; again in the next pass.
  await w.queue.release();
  await w.queue.idle();
  assert.deepEqual(asked, ['app/U-1']);
  await settle(w.queue);
  assert.deepEqual(asked, ['app/U-1', 'app/U-1']);
  assert.deepEqual(w.execution.starts, []);
  // The ticket U-3 builds on has a prepared commit to build on: it is asked for too, after U-1.
  await w.jobs.write({ ...(await w.jobs.read('app', 'B-1'))!, state: 'ready_for_human_review', prepared_commit: 'a'.repeat(40) });
  await settle(w.queue);
  assert.deepEqual(asked, ['app/U-1', 'app/U-1', 'app/U-1', 'app/U-3']);
});

test('Fix 1 R2: the last look at the plan and the start hold the ticket\'s lock: a write under it before the look holds the entry; one asked during the start waits for the job\'s claim', TIMEOUT, async () => {
  // The plan is ready for the version "checked" only; a write makes it unchecked.
  let version = 'checked';
  const w = await world('queue-plan-lock', {
    planCheck: async () => (version === 'checked' ? { state: 'ready', blockers: 0, majors: 0 } : { state: 'none', blockers: 0, majors: 0 }),
  });
  await plan(w, 'L-1');
  await w.queue.hold();
  await w.queue.add('app', 'L-1');
  // A write_task under the lock, still writing when the pass reaches the start.
  let finishWrite!: () => void;
  const writeGate = new Promise<void>((resolve) => (finishWrite = resolve));
  const write = w.queue.withTicket('app', 'L-1', async () => {
    await writeGate;
    version = 'rewritten';
  });
  const pass = w.queue.release();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(w.execution.starts, []);
  finishWrite();
  await write;
  await pass;
  await w.queue.idle();
  // The last look saw the new version: not started, still queued, its reason shown.
  assert.deepEqual(w.execution.starts, []);
  assert.deepEqual(await queued(w), ['app/L-1']);
  assert.equal((await w.queue.view()).entries[0]!.plan_reason, 'plan not checked');
  // Checked again: the start runs under the lock, and a write asked meanwhile waits for it.
  version = 'checked';
  let finishStart!: () => void;
  w.execution.hang = new Promise<void>((resolve) => (finishStart = resolve));
  const started = settle(w.queue);
  for (const deadline = Date.now() + 5_000; w.execution.starts.length === 0;) {
    assert.ok(Date.now() < deadline, 'L-1 did not start');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  let wrote = false;
  // The write runs once the start has ended: it sees the claimed job (write_task's guard refuses then).
  const late = w.queue.withTicket('app', 'L-1', async () => {
    wrote = true;
    return (await w.jobs.read('app', 'L-1'))?.state;
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(wrote, false);
  finishStart();
  await started;
  assert.equal(await late, 'working');
  // Another ticket's work never waits for it.
  assert.equal(await w.queue.withTicket('app', 'L-2', async () => 'free'), 'free');
});

test('a limit change starts more at once; lowering it stops nothing and starts nothing until the count is below it', TIMEOUT, async () => {
  const w = await world('queue-limit');
  for (const ticket of ['L-1', 'L-2', 'L-3']) {
    await plan(w, ticket);
  }
  await w.queue.limit(1);
  await w.queue.add('app', 'L-1');
  await w.queue.add('app', 'L-2');
  await w.queue.idle();
  assert.deepEqual(w.execution.starts, ['app/L-1']);
  await w.queue.limit(2);
  await w.queue.idle();
  assert.deepEqual(w.execution.starts, ['app/L-1', 'app/L-2']);
  await w.queue.limit(1);
  await w.queue.add('app', 'L-3');
  await w.queue.idle();
  assert.deepEqual(w.execution.starts, ['app/L-1', 'app/L-2']);
  assert.deepEqual([(await w.jobs.read('app', 'L-1'))!.state, (await w.jobs.read('app', 'L-2'))!.state], ['working', 'working']);
  await setState(w, 'app', 'L-1', 'ready_for_human_review');
  await settle(w.queue);
  assert.deepEqual(w.execution.starts, ['app/L-1', 'app/L-2']);
  await setState(w, 'app', 'L-2', 'paused');
  await settle(w.queue);
  assert.deepEqual(w.execution.starts, ['app/L-1', 'app/L-2', 'app/L-3']);
  for (const bad of [0, 21, 1.5, Number.NaN]) {
    await assert.rejects(w.queue.limit(bad), { code: 'invalid_limit' });
  }
  assert.equal((await w.store.read()).max_running, 1);
});

test('lands_after: an entry waits until every ticket it lands after is merged into origin (a fetch moves origin/<base>), the next entry starts meanwhile', TIMEOUT, async () => {
  const w = await world('queue-deps', { recheckMs: 50 });
  // D-1 was pushed on its branch, not merged.
  git(w.repo, 'switch', '-q', '-c', 'D-1-branch');
  await writeFile(join(w.repo, 'dep.txt'), 'dep\n');
  git(w.repo, 'add', 'dep.txt');
  git(w.repo, 'commit', '-q', '-m', 'D-1');
  const tip = git(w.repo, 'rev-parse', 'HEAD').trim();
  git(w.repo, 'push', '-q', 'origin', 'D-1-branch');
  git(w.repo, 'switch', '-q', 'main');
  await plan(w, 'D-1');
  await w.jobs.write(jobRecord('app', 'D-1', 'pushed', { branch: 'D-1-branch', prepared_commit: tip }));
  await plan(w, 'Q-1', { landsAfter: 'D-1' });
  await plan(w, 'Q-2');
  await w.queue.limit(1);
  await w.queue.hold();
  await w.queue.add('app', 'Q-1');
  await w.queue.add('app', 'Q-2');
  await w.queue.release();
  await w.queue.idle();
  // Q-1 waits (pushed is not merged); Q-2 starts; origin was asked once.
  assert.deepEqual(w.execution.starts, ['app/Q-2']);
  assert.deepEqual(w.execution.fetches, ['app main']);
  let view = await w.queue.view();
  assert.deepEqual(view.entries.map((entry) => [entry.ticket, entry.position, entry.waits_for]), [['Q-1', 1, [{ workspace: 'app', ticket: 'D-1', state: 'pushed' }]]]);
  assert.equal(view.next, null);
  // Q-2 is ready for review: a slot is free, D-1 is still not merged.
  await setState(w, 'app', 'Q-2', 'ready_for_human_review');
  await settle(w.queue);
  assert.deepEqual(w.execution.starts, ['app/Q-2']);
  assert.ok(w.execution.fetches.length >= 2 && w.execution.fetches.every((fetch) => fetch === 'app main'), String(w.execution.fetches));
  // D-1 is merged on the host; the checkout's origin/main does not know yet. The timer's pass
  // fetches, sees it merged past the cache of the last answer, and starts Q-1.
  const other = join(temp, 'queue-deps-other');
  execFileSync('git', ['clone', '-q', w.origin, other]);
  git(other, 'merge', '-q', '--ff-only', 'origin/D-1-branch');
  git(other, 'push', '-q', 'origin', 'main');
  assert.notEqual(git(w.repo, 'rev-parse', 'origin/main').trim(), tip);
  const deadline = Date.now() + 10_000;
  while (w.execution.starts.length < 2 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  w.queue.close();
  assert.deepEqual(w.execution.starts, ['app/Q-2', 'app/Q-1']);
  assert.equal(git(w.repo, 'rev-parse', 'origin/main').trim(), tip);
  view = await w.queue.view();
  assert.deepEqual(view.entries, []);
});

test('passWanted: a state change and an announce of a merged merge request ask for a pass; any other announce does not', () => {
  const mr = (state: 'open' | 'merged' | 'closed') => ({ host: 'github' as const, number: 7, url: 'https://example.test/pr/7', state });
  assert.equal(passWanted(jobRecord('app', 'P-1', 'ready_for_human_review'), 'working'), true);
  assert.equal(passWanted(jobRecord('app', 'P-1', 'working'), null), true);
  assert.equal(passWanted(jobRecord('app', 'P-1', 'pushed', { mr: mr('merged') }), 'pushed'), true);
  assert.equal(passWanted(jobRecord('app', 'P-1', 'pushed', { mr: mr('open') }), 'pushed'), false);
  assert.equal(passWanted(jobRecord('app', 'P-1', 'pushed', { mr: mr('closed') }), 'pushed'), false);
  assert.equal(passWanted(jobRecord('app', 'P-1', 'pushed'), 'pushed'), false);
});

test('lands_after: once the recorded merge request of the ticket it lands after is merged, the next pass starts the entry, without the timer and without a fetch', TIMEOUT, async () => {
  // An hour: no timer's pass can run during the test.
  const w = await world('queue-merged-mr', { recheckMs: 3_600_000 });
  const mr = { host: 'github' as const, number: 7, url: 'https://example.test/pr/7', state: 'open' as const };
  await plan(w, 'D-1');
  await w.jobs.write(jobRecord('app', 'D-1', 'pushed', { mr }));
  await plan(w, 'Q-1', { landsAfter: 'D-1' });
  await w.queue.add('app', 'Q-1');
  await w.queue.idle();
  // Q-1 waits for D-1 (its merge request is open); the pass fetched D-1's base once.
  assert.deepEqual(w.execution.starts, []);
  assert.deepEqual(w.execution.fetches, ['app main']);
  assert.deepEqual((await w.queue.view()).entries.map((entry) => [entry.ticket, entry.waits_for]), [['Q-1', [{ workspace: 'app', ticket: 'D-1', state: 'pushed' }]]]);
  // sf mr merge records the merge; the announce asks for one pass, which starts Q-1 and fetches nothing.
  const merged = { ...(await w.jobs.read('app', 'D-1'))!, mr: { ...mr, state: 'merged' as const } };
  await w.jobs.write(merged);
  assert.equal(passWanted(merged, merged.state), true);
  await settle(w.queue);
  w.queue.close();
  assert.deepEqual(w.execution.starts, ['app/Q-1']);
  assert.deepEqual(w.execution.fetches, ['app main']);
  assert.deepEqual((await w.queue.view()).entries, []);
});

test('lands_after: a ticket that completes without a change starts what waits for it at the next pass, without a fetch; beside an open one the entry waits for that one alone; builds_on, also of the same ticket, waits until it has a change; sf queue list names only what is open', TIMEOUT, async () => {
  // An hour: no timer's pass can run during the test.
  const w = await world('queue-completed', { recheckMs: 3_600_000 });
  await plan(w, 'D-1');
  await w.jobs.write(jobRecord('app', 'D-1', 'running_step'));
  await w.jobs.write(jobRecord('app', 'D-2', 'running_step'));
  await plan(w, 'Q-1', { landsAfter: '[D-1, D-2]' });
  await plan(w, 'Q-2', { buildsOn: 'D-1' });
  await plan(w, 'Q-3', { landsAfter: 'D-1' });
  await plan(w, 'Q-4', { landsAfter: 'D-1', buildsOn: 'D-1' });
  await w.queue.limit(5);
  await w.queue.hold();
  for (const ticket of ['Q-1', 'Q-2', 'Q-3', 'Q-4']) {
    await w.queue.add('app', ticket);
  }
  await w.queue.release();
  await w.queue.idle();
  const [completed, running] = (['completed', 'running'] as const).map((state) => ({ workspace: 'app', ticket: 'D-1', state }));
  const other = { workspace: 'app', ticket: 'D-2', state: 'running' };
  assert.deepEqual([w.execution.starts, (await w.queue.view()).entries.map((entry) => entry.waits_for)], [[], [[running, other], [running], [running], [running]]]);

  // D-1 completes: Q-3 is next and starts; the two that build on D-1 stay, and nothing is fetched.
  await setState(w, 'app', 'D-1', 'completed');
  assert.deepEqual((await w.queue.view()).next, { workspace: 'app', ticket: 'Q-3' });
  await settle(w.queue);
  assert.deepEqual([w.execution.starts, w.execution.fetches, await queued(w)], [['app/Q-3'], [], ['app/Q-1', 'app/Q-2', 'app/Q-4']]);
  const view = await w.queue.view();
  assert.deepEqual([view.next, view.entries.map((entry) => entry.waits_for)], [null, [[other], [completed], [completed]]]);
  assert.deepEqual(answerLines(COMMANDS.queueList, view as unknown as Record<string, unknown>, {}).lines.filter((line) => /^ {2}\d/.test(line)), [
    '  1. app/Q-1  waits for app/D-2 (running)', '  2. app/Q-2  waits for app/D-1 (completed without a change)', '  3. app/Q-4  waits for app/D-1 (completed without a change)',
  ]);

  // D-1 runs again: each that names it waits for a running ticket. Its run lands: what waited for it starts.
  await w.jobs.archive('app', 'D-1');
  await w.jobs.write(jobRecord('app', 'D-1', 'working'));
  assert.deepEqual((await w.queue.view()).entries.map((entry) => entry.waits_for), [[running, other], [running], [running]]);
  const mr = (number: number) => ({ mr: { host: 'github' as const, number, url: `https://example.test/pr/${number}`, state: 'merged' as const } });
  await w.jobs.write(jobRecord('app', 'D-1', 'pushed', mr(1)));
  await w.jobs.write(jobRecord('app', 'D-2', 'pushed', mr(2)));
  await settle(w.queue);
  w.queue.close();
  assert.deepEqual([w.execution.starts, w.execution.fetches, await queued(w)], [['app/Q-3', 'app/Q-1', 'app/Q-2', 'app/Q-4'], [], []]);
});

test('lands_after: beside a completed ticket a pushed one is still fetched for, and its merge on the host starts the entry', TIMEOUT, async () => {
  const w = await world('queue-completed-pushed', { recheckMs: 3_600_000 });
  git(w.repo, 'switch', '-q', '-c', 'D-2-branch');
  git(w.repo, 'commit', '-q', '--allow-empty', '-m', 'D-2');
  const tip = git(w.repo, 'rev-parse', 'HEAD').trim();
  git(w.repo, 'push', '-q', 'origin', 'D-2-branch');
  git(w.repo, 'switch', '-q', 'main');
  await w.jobs.write(jobRecord('app', 'D-1', 'completed', { base: 'never-fetched' }));
  await w.jobs.write(jobRecord('app', 'D-2', 'pushed', { prepared_commit: tip }));
  await plan(w, 'Q-1', { landsAfter: '[D-1, D-2]' });
  await w.queue.add('app', 'Q-1');
  await w.queue.idle();
  assert.deepEqual([w.execution.starts, w.execution.fetches], [[], ['app main']]);
  git(w.origin, 'update-ref', 'refs/heads/main', tip);
  await settle(w.queue);
  w.queue.close();
  assert.deepEqual([w.execution.starts, w.execution.fetches], [['app/Q-1'], ['app main', 'app main']]);
});

test('lands_after: a run after the completed one decides: active, paused, failed or aborted, the entry waits for the ticket again, and starts once a run completes', TIMEOUT, async () => {
  const w = await world('queue-completed-again', { recheckMs: 3_600_000 });
  const again = [['working', 'running'], ['running_step', 'running'], ['paused', 'running'], ['failed', 'planned'], ['aborted', 'planned']] as const;
  await w.queue.limit(20);
  for (const [index, [state]] of again.entries()) {
    await plan(w, `D-${index}`);
    await w.jobs.write(jobRecord('app', `D-${index}`, 'completed'));
    await w.jobs.archive('app', `D-${index}`);
    await w.jobs.write(jobRecord('app', `D-${index}`, state));
    await plan(w, `Q-${index}`, { landsAfter: `D-${index}` });
    await w.queue.add('app', `Q-${index}`);
  }
  await w.queue.idle();
  assert.deepEqual(w.execution.starts, []);
  assert.deepEqual((await w.queue.view()).entries.map((entry) => entry.waits_for.map((row) => row.state)), again.map(([, word]) => [word]));
  for (const index of again.keys()) {
    await setState(w, 'app', `D-${index}`, 'completed');
  }
  await settle(w.queue);
  w.queue.close();
  assert.deepEqual([w.execution.starts, await queued(w)], [again.map((_, index) => `app/Q-${index}`), []]);
});

test('lands_after: a completed ticket that starts again between the queue\'s look and the claim holds the entry in its place, without an error, its last run kept; so does a merged one that the entry also builds on; each starts by itself once that run completes', TIMEOUT, async () => {
  const w = await world('queue-completed-race');
  const launch: Launch = () => spawn(process.execPath, ['-e', '']);
  // The real start, which claims under the operation lock.
  const execution = new Execution(config(w.env), (workspace) => resolveWorkspace(workspace, w.env.config), undefined, undefined, { launch, maxRunning: async () => 5 });
  await plan(w, 'D-1');
  await w.jobs.write(jobRecord('app', 'D-1', 'completed'));
  await plan(w, 'Q-1', { landsAfter: 'D-1' });
  await plan(w, 'Q-2', { landsAfter: 'D-1' });
  await w.jobs.write(jobRecord('app', 'Q-1', 'failed'));
  await plan(w, 'D-2');
  await w.jobs.write(jobRecord('app', 'D-2', 'pushed', { mr: { host: 'github', number: 2, url: 'https://example.test/pr/2', state: 'merged' } }));
  await plan(w, 'Q-3', { landsAfter: 'D-2', buildsOn: 'D-2' });
  const restarts: Array<Promise<void>> = [];
  const restart = (ticket: string): void => void restarts.push(execution.exclusive(async () => {
    await w.jobs.archive('app', ticket);
    await w.jobs.write(jobRecord('app', ticket, 'running_step'));
  }));
  let chosen = 0;
  const queue = new RunQueue(w.store, execution, w.setup, w.jobs, {
    resolve: (workspace) => resolveWorkspace(workspace, w.env.config), recheckMs: 100,
    // An entry is chosen: Q-1 first, then Q-3. The new run of the ticket it waits for takes the
    // operation lock before the entry's start asks for it.
    resourceCheck: async () => {
      chosen += 1;
      if (chosen <= 2) {
        restart(chosen === 1 ? 'D-1' : 'D-2');
      }
      return { breach: null, unreadable: [] };
    },
  });
  try {
    await queue.limit(5);
    await queue.hold();
    await queue.add('app', 'Q-1');
    await queue.add('app', 'Q-2');
    await queue.add('app', 'Q-3');
    const before = await w.store.read();
    // The hold lifted in queue.json alone, so the settle below is the first pass that can start.
    await w.store.write({ ...before, held: false, hold_reason: null });
    await settle(queue);
    await Promise.all(restarts);
    const kept = await w.store.read();
    // Q-2 was never chosen: D-1 ran again by the time the queue looked at it.
    assert.deepEqual([chosen, restarts.length], [2, 2]);
    assert.deepEqual([kept.entries, kept.errors, kept.last_start], [before.entries, [], before.last_start]);
    assert.deepEqual([(await w.jobs.read('app', 'Q-1'))?.state, await w.jobs.read('app', 'Q-2'), await w.jobs.read('app', 'Q-3')], ['failed', undefined, undefined]);
    assert.deepEqual((await queue.view()).entries.map((entry) => entry.waits_for), ['D-1', 'D-1', 'D-2'].map((ticket) => [{ workspace: 'app', ticket, state: 'running' }]));

    // Nothing asks for a pass here: the queue's own timer finds both completed. D-2's merge still counts for builds_on.
    await setState(w, 'app', 'D-1', 'completed');
    await setState(w, 'app', 'D-2', 'completed');
    const deadline = Date.now() + 20_000;
    while ((await queued(w)).length > 0) {
      assert.ok(Date.now() < deadline, 'the queue did not look again by itself');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await queue.idle();
    assert.deepEqual((await w.store.read()).errors, []);
    assert.deepEqual(await Promise.all(['Q-1', 'Q-2', 'Q-3'].map(async (ticket) => (await w.jobs.read('app', ticket))?.state)), ['working', 'working', 'working']);
  } finally {
    queue.close();
  }
});

test('lands_after: once the ticket has completed without a change the missing check of the waiting plan is asked for, never before; the entry waits for that check and starts when it is ready', TIMEOUT, async () => {
  const plans = new Map<string, PlanCheck>();
  const asked: string[] = [];
  const w = await world('queue-completed-unchecked', {
    recheckMs: 3_600_000, planCheck: async (workspace, ticket) => plans.get(`${workspace}/${ticket}`) ?? { state: 'none', blockers: 0, majors: 0 },
    onUnchecked: (workspace, ticket) => asked.push(`${workspace}/${ticket}`),
  });
  await w.jobs.write(jobRecord('app', 'D-1', 'running_step'));
  await plan(w, 'Q-1', { landsAfter: 'D-1' });
  await plan(w, 'Q-2', { buildsOn: 'D-1' });
  await w.queue.limit(5);
  await w.queue.add('app', 'Q-1');
  await w.queue.add('app', 'Q-2');
  await w.queue.idle();
  assert.deepEqual(asked, []);
  await setState(w, 'app', 'D-1', 'completed');
  await settle(w.queue);
  assert.deepEqual([asked, w.execution.starts], [['app/Q-1'], []]);
  assert.deepEqual((await w.queue.view()).entries.map((entry) => [entry.plan_reason, entry.waits_for.length]), [['plan not checked', 0], ['plan not checked', 1]]);
  plans.set('app/Q-1', { state: 'ready', blockers: 0, majors: 0 });
  await settle(w.queue);
  w.queue.close();
  assert.deepEqual([asked, w.execution.starts, w.execution.fetches], [['app/Q-1'], ['app/Q-1'], []]);
});

test('a failed start leaves the ticket out of the queue with its error and the pass goes on; adding it again clears the error; job_limit keeps the entry in place; job_exists drops it without an error', TIMEOUT, async () => {
  const w = await world('queue-fail');
  for (const ticket of ['F-1', 'F-2', 'F-3', 'F-4']) {
    await plan(w, ticket);
  }
  await w.queue.limit(1);
  await w.queue.hold();
  for (const ticket of ['F-1', 'F-2']) {
    await w.queue.add('app', ticket);
  }
  w.execution.refuse.set('app/F-1', new FactoryError('branch_exists', 'The branch F-1-job-f-1 already exists in the checkout.'));
  await w.queue.release();
  await w.queue.idle();
  assert.deepEqual(w.execution.starts, ['app/F-1', 'app/F-2']);
  let file = await w.store.read();
  assert.deepEqual(file.entries, []);
  assert.deepEqual(file.errors.map(({ workspace, ticket, code, message }) => ({ workspace, ticket, code, message })), [
    { workspace: 'app', ticket: 'F-1', code: 'branch_exists', message: 'The branch F-1-job-f-1 already exists in the checkout.' },
  ]);
  assert.deepEqual((await w.queue.view()).errors.length, 1);
  // Added again: the error goes.
  await w.queue.hold();
  await w.queue.add('app', 'F-1');
  assert.deepEqual((await w.store.read()).errors, []);
  // job_limit (a start by hand took the slot): the entry stays where it was, the pass ends.
  await w.queue.add('app', 'F-3');
  await setState(w, 'app', 'F-2', 'ready_for_human_review');
  w.execution.refuse.set('app/F-1', new FactoryError('job_limit', '1 job run (X-1 working); the limit is 1.'));
  await w.queue.release();
  await w.queue.idle();
  assert.deepEqual(w.execution.starts.slice(2), ['app/F-1']);
  file = await w.store.read();
  assert.deepEqual(file.entries.map((entry) => entry.ticket), ['F-1', 'F-3']);
  assert.deepEqual(file.errors, []);
  // job_exists (started by hand after the pass read the jobs): out of the queue without an error.
  w.execution.refuse.set('app/F-1', new FactoryError('job_exists', 'The job for app/F-1 is working.'));
  await settle(w.queue);
  assert.deepEqual(w.execution.starts.slice(3), ['app/F-1', 'app/F-3']);
  file = await w.store.read();
  assert.deepEqual([file.entries, file.errors], [[], []]);
});

// The run queue of the world with a clock and the notifications it sends.
function clockQueue(w: World, clock: { now: number }): { queue: RunQueue; notes: Notification[] } {
  const notes: Notification[] = [];
  const queue = new RunQueue(w.store, w.execution, w.setup, w.jobs, {
    resolve: (workspace) => resolveWorkspace(workspace, w.env.config), clock: () => clock.now,
    notify: async (notification) => {
      notes.push(notification);
    },
    notifyMode: (workspace) => workspaceNotifyMode(workspace, w.env.config),
  });
  return { queue, notes };
}

const MINUTE = 60_000;
const FETCH_FAILED = new FactoryError('fetch_failed', 'git fetch origin failed.');

test('SF-236: a start that cannot fetch keeps its entry in its place with retry_at and retries, no job and no error; it is passed over until retry_at while the next one starts; the schedule is 5, 10, 15, 15 minutes; one notification', TIMEOUT, async () => {
  const w = await world('queue-retry');
  const clock = { now: Date.parse('2026-11-14T19:00:00.000Z') };
  const { queue, notes } = clockQueue(w, clock);
  try {
    for (const ticket of ['R-1', 'R-2', 'R-3']) {
      await plan(w, ticket);
    }
    await queue.limit(1);
    await queue.hold();
    for (const ticket of ['R-1', 'R-2', 'R-3']) {
      await queue.add('app', ticket);
    }
    w.execution.refuse.set('app/R-1', FETCH_FAILED);
    await queue.release();
    await queue.idle();
    // R-1 failed and stays first; R-2 started in the free slot, R-3 waits for a slot.
    assert.deepEqual(w.execution.starts, ['app/R-1', 'app/R-2']);
    let file = await w.store.read();
    assert.deepEqual(file.entries.map(({ ticket, retry_at, retries }) => ({ ticket, retry_at, retries })), [
      { ticket: 'R-1', retry_at: '2026-11-14T19:05:00.000Z', retries: 1 },
      { ticket: 'R-3', retry_at: undefined, retries: undefined },
    ]);
    assert.deepEqual(file.errors, []);
    assert.equal(await w.jobs.read('app', 'R-1'), undefined);
    assert.deepEqual(notes.map((note) => note.body), ['R-1 could not fetch main; the queue tries again']);
    let view = await queue.view();
    assert.deepEqual(view.entries.map((row) => row.retry), [{ code: 'fetch_failed', at: '2026-11-14T19:05:00.000Z', retries: 1 }, null]);
    // The next one to start passes R-1 over.
    assert.deepEqual(view.next, { workspace: 'app', ticket: 'R-3' });
    // sf queue list says it where the waits are.
    const hhmm = (iso: string): string => localTime(iso)!.slice(11, 16);
    const lines = answerLines(COMMANDS.queueList, view as unknown as Record<string, unknown>, {}).lines;
    assert.ok(lines.includes(`  1. app/R-1  start failed (fetch_failed); next try ${hhmm('2026-11-14T19:05:00.000Z')}`), lines.join('\n'));
    assert.ok(lines.includes('  2. app/R-3'), lines.join('\n'));
    // Once due, while no slot is free (R-2 runs), the row names no next try in the past.
    clock.now += 6 * MINUTE;
    view = await queue.view();
    assert.deepEqual(view.entries.map((row) => row.retry), [null, null]);
    assert.ok(answerLines(COMMANDS.queueList, view as unknown as Record<string, unknown>, {}).lines.includes('  1. app/R-1'));
    clock.now -= 6 * MINUTE;
    // R-2 ends: a slot is free, but R-1 is not due yet: R-3 starts.
    await setState(w, 'app', 'R-2', 'ready_for_human_review');
    clock.now += 4 * MINUTE;
    await settle(queue);
    assert.deepEqual(w.execution.starts.slice(2), ['app/R-3']);
    await setState(w, 'app', 'R-3', 'ready_for_human_review');
    // The schedule: 5 minutes after the first failure, then 10, then 15, 15, ...; no error, one notification.
    const tries: Array<[number, string]> = [];
    for (const wait of [1, 10, 15, 15]) {
      clock.now += wait * MINUTE;
      const before = w.execution.starts.length;
      await settle(queue);
      assert.deepEqual(w.execution.starts.slice(before), ['app/R-1']);
      const entry = (await w.store.read()).entries[0]!;
      tries.push([entry.retries!, entry.retry_at!]);
      // Not due yet: passed over.
      clock.now += MINUTE;
      await settle(queue);
      assert.equal(w.execution.starts.length, before + 1);
      clock.now -= MINUTE;
    }
    assert.deepEqual(tries, [
      [2, '2026-11-14T19:15:00.000Z'], [3, '2026-11-14T19:30:00.000Z'], [4, '2026-11-14T19:45:00.000Z'], [5, '2026-11-14T20:00:00.000Z'],
    ]);
    assert.equal(notes.length, 1);
    file = await w.store.read();
    assert.deepEqual([file.entries.map((entry) => entry.ticket), file.errors], [['R-1'], []]);
    // The network is back: at its next try R-1 starts and leaves the queue.
    w.execution.refuse.delete('app/R-1');
    clock.now += 15 * MINUTE;
    await settle(queue);
    assert.deepEqual(w.execution.starts.at(-1), 'app/R-1');
    file = await w.store.read();
    assert.deepEqual([file.entries, file.errors], [[], []]);
    assert.equal((await w.jobs.read('app', 'R-1'))?.state, 'working');
  } finally {
    queue.close();
  }
});

test('SF-236: removing an entry that waits for its next try stops it; an entry added again starts afresh; base_not_found and the other start errors still fail at once', TIMEOUT, async () => {
  const w = await world('queue-retry-stop');
  const clock = { now: Date.parse('2026-11-14T19:00:00.000Z') };
  const { queue, notes } = clockQueue(w, clock);
  try {
    for (const ticket of ['S-1', 'S-2']) {
      await plan(w, ticket);
    }
    await queue.limit(1);
    w.execution.refuse.set('app/S-1', FETCH_FAILED);
    await queue.add('app', 'S-1');
    await queue.idle();
    assert.equal((await w.store.read()).entries[0]?.retries, 1);
    await queue.remove('app', 'S-1');
    clock.now += 30 * MINUTE;
    await settle(queue);
    assert.deepEqual(w.execution.starts, ['app/S-1']);
    assert.deepEqual((await w.store.read()).entries, []);
    // Added again: a fresh entry, tried at once; its first failure notifies again.
    await queue.add('app', 'S-1');
    await queue.idle();
    assert.deepEqual(w.execution.starts, ['app/S-1', 'app/S-1']);
    assert.deepEqual((await w.store.read()).entries.map(({ ticket, retries }) => [ticket, retries]), [['S-1', 1]]);
    assert.equal(notes.length, 2);
    // At its next try the base is gone: base_not_found fails as before, out of the queue with its error.
    w.execution.refuse.set('app/S-1', new FactoryError('base_not_found', 'The base "main" does not exist on origin.'));
    clock.now += 5 * MINUTE;
    await settle(queue);
    let file = await w.store.read();
    assert.deepEqual(file.entries, []);
    assert.deepEqual(file.errors.map(({ ticket, code }) => [ticket, code]), [['S-1', 'base_not_found']]);
    // A start error other than fetch_failed on a first try fails at once too.
    w.execution.refuse.set('app/S-2', new FactoryError('invalid_ticket', '"S-2-x" is not a valid branch name.'));
    await queue.add('app', 'S-2');
    await queue.idle();
    file = await w.store.read();
    assert.deepEqual([file.entries, file.errors.map(({ ticket, code }) => [ticket, code])], [[], [['S-1', 'base_not_found'], ['S-2', 'invalid_ticket']]]);
    assert.equal(notes.length, 2);
    // The workspace's notify setting: brief sends ntfy the workspace and the code only; off sends nothing.
    await setWorkspaceNotify('app', 'brief', w.env.config);
    w.execution.refuse.set('app/S-2', FETCH_FAILED);
    await queue.add('app', 'S-2');
    await queue.idle();
    assert.deepEqual([notes.length, notes.at(-1)?.body, notes.at(-1)?.ntfyBody], [3, 'S-2 could not fetch main; the queue tries again', 'app · fetch_failed']);
    await queue.remove('app', 'S-2');
    await setWorkspaceNotify('app', 'off', w.env.config);
    await queue.add('app', 'S-2');
    await queue.idle();
    assert.deepEqual([notes.length, (await w.store.read()).entries[0]?.retries], [3, 1]);
  } finally {
    queue.close();
  }
});

test('SF-236: the reset timer also fires at the earliest retry_at by itself, and a restarted queue keeps the next try', TIMEOUT, async () => {
  const w = await world('queue-retry-timer');
  await plan(w, 'T-1');
  const queue = w.queue;
  try {
    // As a start that could not fetch left it: due in 300 ms (the real clock).
    const file = await w.store.read();
    await w.store.write({ ...file, entries: [{ workspace: 'app', ticket: 'T-1', queued_at: now(), retry_at: new Date(Date.now() + 300).toISOString(), retries: 2 }] });
    await settle(queue);
    assert.deepEqual(w.execution.starts, []);
    const deadline = Date.now() + 5000;
    while (w.execution.starts.length === 0) {
      assert.ok(Date.now() < deadline, 'the timer did not fire');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await queue.idle();
    assert.deepEqual(w.execution.starts, ['app/T-1']);
    assert.deepEqual((await w.store.read()).entries, []);
  } finally {
    queue.close();
  }
});

test('SF-236: the run queue\'s own start that cannot fetch the base leaves no job record, branch or worktree; a start by hand still fails its job', TIMEOUT, async () => {
  const w = await world('queue-retry-record');
  await plan(w, 'N-1');
  const execution = new Execution(config(w.env), (workspace) => resolveWorkspace(workspace, w.env.config), undefined, undefined, { maxRunning: async () => 3 });
  // The network is gone: origin cannot be reached.
  await rename(w.origin, `${w.origin}.away`);
  try {
    // A failed job of the ticket before: the start archives it, and leaves none of its own.
    await w.jobs.write(jobRecord('app', 'N-1', 'failed'));
    await assert.rejects(execution.start('app', 'N-1', { queued: true }), { code: 'fetch_failed' });
    assert.equal(await w.jobs.read('app', 'N-1'), undefined);
    assert.equal(git(w.repo, 'branch', '--list', 'N-1*').trim(), '');
    assert.equal(git(w.repo, 'worktree', 'list').trim().split('\n').length, 1);
    // A start by hand: the job fails, as before.
    await assert.rejects(execution.start('app', 'N-1'), { code: 'fetch_failed' });
    assert.deepEqual([(await w.jobs.read('app', 'N-1'))?.state, (await w.jobs.read('app', 'N-1'))?.error?.code], ['failed', 'fetch_failed']);
  } finally {
    await rename(`${w.origin}.away`, w.origin);
  }
});

test('add refuses a missing Task file, a skeleton, a live job and a ticket already queued; remove and move refuse one not queued; move reorders', TIMEOUT, async () => {
  const w = await world('queue-add');
  await w.queue.hold();
  await plan(w, 'S-1', { draft: true });
  await plan(w, 'S-2');
  await plan(w, 'S-3');
  await plan(w, 'S-4');
  await w.jobs.write(jobRecord('app', 'S-3', 'needs_human'));
  await assert.rejects(w.queue.add('app', 'S-9'), { code: 'task_not_found' });
  await assert.rejects(w.queue.add('app', 'S-1'), { code: 'task_draft' });
  await assert.rejects(w.queue.add('app', 'S-3'), { code: 'job_exists' });
  // Asked for its first run alone, a ticket whose job has ended is refused; a ticket without a job is not.
  await plan(w, 'S-5');
  await w.queue.add('app', 'S-5', undefined, true);
  await w.queue.remove('app', 'S-5');
  await w.jobs.write(jobRecord('app', 'S-5', 'completed'));
  await assert.rejects(w.queue.add('app', 'S-5', undefined, true), { code: 'job_exists' });
  await w.queue.add('app', 'S-5');
  await w.queue.remove('app', 'S-5');
  // The archive keeps that job when the ticket is restored; a job of a longer key is another ticket's.
  const archiving = new Setup({ configDir: w.env.config, jobs: w.jobs, exclusive: (work) => work({
    retireFinished: async (workspace, ticket) => ({ archived: await w.jobs.archive(workspace, ticket), branch: `${ticket}-branch` }),
  }) });
  assert.equal((await archiving.archiveTicket('app', 'S-5')).jobArchived, true);
  await archiving.restoreTicket('app', 'S-5');
  assert.equal(await w.jobs.read('app', 'S-5'), undefined);
  await assert.rejects(w.queue.add('app', 'S-5', undefined, true), { code: 'job_exists' });
  await w.queue.add('app', 'S-5');
  await w.queue.remove('app', 'S-5');
  await w.jobs.write(jobRecord('app', 'S-60', 'completed'));
  await w.jobs.archive('app', 'S-60');
  await plan(w, 'S-6');
  await w.queue.add('app', 'S-6', undefined, true);
  await w.queue.remove('app', 'S-6');
  await w.queue.add('app', 'S-2');
  await assert.rejects(w.queue.add('app', 'S-2'), { code: 'already_queued' });
  await assert.rejects(w.queue.add('nope', 'S-2'), { code: 'workspace_not_found' });
  await assert.rejects(w.queue.add('app', 'S-4', 0), { code: 'invalid_position' });
  await assert.rejects(w.queue.remove('app', 'S-4'), { code: 'not_queued' });
  await assert.rejects(w.queue.move('app', 'S-4', 1), { code: 'not_queued' });
  // A finished job does not keep a ticket out.
  await w.jobs.write(jobRecord('app', 'S-4', 'failed'));
  assert.deepEqual(await w.queue.add('app', 'S-4', 1), { position: 1 });
  assert.deepEqual(await queued(w), ['app/S-4', 'app/S-2']);
  assert.deepEqual(await w.queue.move('app', 'S-4', 9), { position: 2 });
  assert.deepEqual(await queued(w), ['app/S-2', 'app/S-4']);
  assert.deepEqual(await w.queue.remove('app', 'S-2'), { removed: true });
  assert.deepEqual(await queued(w), ['app/S-4']);
});

test('hold and release; a deleted or archived Task file and a start by hand drop the entry at the next pass, without an error', TIMEOUT, async () => {
  const w = await world('queue-hold');
  for (const ticket of ['H-1', 'H-2', 'H-3', 'H-4']) {
    await plan(w, ticket);
  }
  await w.queue.limit(1);
  await w.queue.hold('usage limit');
  for (const ticket of ['H-1', 'H-2', 'H-3', 'H-4']) {
    await w.queue.add('app', ticket);
  }
  await settle(w.queue);
  assert.deepEqual(w.execution.starts, []);
  assert.deepEqual([(await w.queue.view()).held, (await w.queue.view()).hold_reason], [true, 'usage limit']);
  // Held, nothing is dropped either; the user's changes meanwhile:
  await rm(join(w.repo, '.software-factory', 'H-1.md'));
  await mkdir(join(w.repo, '.software-factory', 'archive'), { recursive: true });
  await rename(join(w.repo, '.software-factory', 'H-2.md'), join(w.repo, '.software-factory', 'archive', 'H-2.md'));
  await w.jobs.write(jobRecord('app', 'H-3', 'working'));
  await settle(w.queue);
  assert.deepEqual(await queued(w), ['app/H-1', 'app/H-2', 'app/H-3', 'app/H-4']);
  await w.queue.release();
  await w.queue.idle();
  // H-3 runs (started by hand) and holds the one slot: nothing starts, the three are gone.
  assert.deepEqual(await queued(w), ['app/H-4']);
  assert.deepEqual(w.execution.starts, []);
  assert.deepEqual((await w.store.read()).errors, []);
  assert.deepEqual([(await w.queue.view()).held, (await w.queue.view()).hold_reason], [false, null]);
});

test('the queue survives a restart (entries, limit, held); a ticket out of the queue whose start was cut off is never started again; concurrent passes start a ticket once', TIMEOUT, async () => {
  const w = await world('queue-restart');
  for (const ticket of ['R-1', 'R-2', 'R-3']) {
    await plan(w, ticket);
  }
  await w.queue.limit(1);
  await w.queue.hold('restart');
  await w.queue.add('app', 'R-1');
  await w.queue.add('app', 'R-2');
  w.queue.close();
  const first = w.again();
  let view = await first.view();
  assert.deepEqual([view.max_running, view.held, view.hold_reason, view.entries.map((entry) => entry.ticket)], [1, true, 'restart', ['R-1', 'R-2']]);
  await settle(first);
  assert.deepEqual(w.execution.starts, []);
  // sf serve stops while R-1's start runs: R-1 is out of queue.json before its start.
  let release!: () => void;
  w.execution.hang = new Promise((resolve) => (release = resolve));
  const released = first.release();
  while (w.execution.starts.length === 0) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  first.close();
  assert.deepEqual(await queued(w), ['app/R-2']);
  // The next sf serve: R-1 has no job and is not queued; it is not started again.
  w.execution.hang = undefined;
  const queue = w.again();
  await settle(queue);
  assert.deepEqual(w.execution.starts, ['app/R-1', 'app/R-2']);
  release();
  await released;
  await first.idle();
  assert.deepEqual(w.execution.starts, ['app/R-1', 'app/R-2']);
  // Many events at once: one start of R-3.
  await setState(w, 'app', 'R-2', 'ready_for_human_review');
  await setState(w, 'app', 'R-1', 'ready_for_human_review');
  await Promise.all([queue.add('app', 'R-3'), ...Array.from({ length: 8 }, () => queue.schedule())]);
  await queue.idle();
  assert.deepEqual(w.execution.starts, ['app/R-1', 'app/R-2', 'app/R-3']);
  view = await queue.view();
  assert.deepEqual([view.entries, view.running], [[], 1]);
});

test('a runner-side transition read through followJobs (ready_for_human_review) frees the slot and starts the next entry', TIMEOUT, async () => {
  const w = await world('queue-follow');
  await plan(w, 'J-1');
  await plan(w, 'J-2');
  await w.queue.limit(1);
  await w.queue.add('app', 'J-1');
  await w.queue.add('app', 'J-2');
  await w.queue.idle();
  assert.deepEqual(w.execution.starts, ['app/J-1']);
  const followed = followJobs(w.jobs, (job, from) => {
    if (from !== job.state) {
      void w.queue.schedule();
    }
  }, 20);
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    // The runner process writes the job's new state to disk.
    await setState(w, 'app', 'J-1', 'ready_for_human_review');
    const deadline = Date.now() + 5_000;
    while (w.execution.starts.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(w.execution.starts, ['app/J-1', 'app/J-2']);
  } finally {
    followed.close();
  }
});

// SF-072: a job parked on a usage limit, as Execution's park leaves it.
function parked(workspace: string, ticket: string, at: string, resetsAt: string, from: 'working' | 'awaiting_review' = 'working', provider: 'claude' | 'codex' = 'claude'): Job {
  return {
    ...jobRecord(workspace, ticket, 'waiting_limit', { iteration: 1 }),
    paused: { from, step: from === 'working' ? 'turn' : 'review', at }, limit: { provider, resets_at: resetsAt },
  };
}

// A queue with a clock the test sets and the notifications it sends.
function limitQueue(w: World, clock: { now: number }): { queue: RunQueue; notes: string[] } {
  const notes: string[] = [];
  const queue = new RunQueue(w.store, w.execution, w.setup, w.jobs, {
    resolve: (workspace) => resolveWorkspace(workspace, w.env.config), clock: () => clock.now,
    notify: async (notification) => {
      notes.push(notification.body);
    },
  });
  return { queue, notes };
}

const T0 = Date.parse('2026-11-05T00:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

test('usage limit (SF-072): a parked job holds its slot and the queue; releasing the hold by hand starts nothing; a start by hand goes and counts', TIMEOUT, async () => {
  const w = await world('queue-limit-hold');
  const clock = { now: T0 };
  const { queue } = limitQueue(w, clock);
  try {
    for (const ticket of ['H-1', 'H-2']) {
      await plan(w, ticket);
    }
    await w.jobs.write(parked('app', 'P-1', iso(T0 - 1000), iso(T0 + 3_600_000)));
    await queue.limit(3);
    await queue.add('app', 'H-1');
    await queue.idle();
    assert.deepEqual(w.execution.starts, [], 'nothing starts while a job is parked, slots free or not');
    let view = await queue.view();
    assert.deepEqual([view.running, view.held, view.on_limit, view.limit_hold], [1, false, 'resume-then-queue', { parked: 1, resets_at: iso(T0 + 3_600_000) }]);
    // The hold by hand and its release never end the limit hold.
    await queue.hold('night');
    await queue.release();
    await queue.idle();
    assert.deepEqual(w.execution.starts, []);
    // A start by hand (the user's choice) goes, and counts against max_running with the parked job.
    await w.jobs.write(jobRecord('app', 'M-1', 'working'));
    await queue.limit(2);
    await queue.add('app', 'H-2');
    await queue.idle();
    view = await queue.view();
    assert.deepEqual([view.running, w.execution.starts], [2, []]);
    // The parked job is aborted: the limit hold ends, and the queue fills the one free slot.
    await w.jobs.write({ ...(await w.jobs.read('app', 'P-1'))!, state: 'aborted' });
    await queue.schedule();
    await queue.idle();
    assert.deepEqual(w.execution.starts, ['app/H-1']);
    await setState(w, 'app', 'M-1', 'needs_human');
    await queue.schedule();
    await queue.idle();
    assert.deepEqual(w.execution.starts, ['app/H-1', 'app/H-2']);
    assert.equal((await queue.view()).limit_hold, null);
  } finally {
    queue.close();
  }
});

test('usage limit (SF-072): resume-then-queue at a simulated reset resumes the due jobs in park order, then the queue goes on; one notification', TIMEOUT, async () => {
  const w = await world('queue-limit-rtq');
  const clock = { now: T0 };
  const { queue, notes } = limitQueue(w, clock);
  try {
    await plan(w, 'N-1');
    await w.jobs.write(parked('app', 'P-2', iso(T0 - 1000), iso(T0 + 60_000), 'awaiting_review', 'codex'));
    await w.jobs.write(parked('app', 'P-1', iso(T0 - 2000), iso(T0 + 60_000)));
    // P-3 resets later: it stays parked and keeps the queue held.
    await w.jobs.write(parked('app', 'P-3', iso(T0 - 500), iso(T0 + 120_000)));
    await queue.add('app', 'N-1');
    await queue.idle();
    assert.deepEqual([w.execution.resets, w.execution.starts], [[], []]);
    clock.now = T0 + 60_000;
    await queue.schedule();
    await queue.idle();
    assert.deepEqual(w.execution.resets, ['app/P-1 resume', 'app/P-2 resume']);
    assert.deepEqual([(await w.jobs.read('app', 'P-1'))!.state, (await w.jobs.read('app', 'P-2'))!.state], ['working', 'awaiting_review']);
    assert.deepEqual(notes, ['Usage limit reset: 2 jobs resumed']);
    assert.deepEqual(w.execution.starts, [], 'P-3 still holds the queue');
    assert.equal((await w.store.read()).held, false);
    clock.now = T0 + 120_000;
    await queue.schedule();
    await queue.idle();
    assert.deepEqual(notes, ['Usage limit reset: 2 jobs resumed', 'Usage limit reset: 1 job resumed']);
    // Three running against the limit 3: N-1 waits for a slot, not for the limit.
    assert.deepEqual(w.execution.starts, []);
    await setState(w, 'app', 'P-3', 'ready_for_human_review');
    await queue.schedule();
    await queue.idle();
    assert.deepEqual(w.execution.starts, ['app/N-1']);
  } finally {
    queue.close();
  }
});

test('usage limit (SF-072): the reset timer fires by itself at the earliest reset, and a job with no parsed reset is retried 30 minutes after its park', TIMEOUT, async () => {
  const w = await world('queue-limit-timer');
  // The real clock: the timer fires by itself.
  const { queue, notes } = limitQueue(w, { get now() { return Date.now(); } });
  try {
    // No parsed reset: the park stored paused.at + 30 minutes (LIMIT_RETRY_MS).
    const at = Date.now() - LIMIT_RETRY_MS + 150;
    await w.jobs.write(parked('app', 'P-1', iso(at), iso(at + LIMIT_RETRY_MS)));
    await queue.schedule();
    await queue.idle();
    assert.deepEqual(w.execution.resets, []);
    const deadline = Date.now() + 5000;
    while (w.execution.resets.length === 0) {
      assert.ok(Date.now() < deadline, 'the timer did not fire');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await queue.idle();
    assert.deepEqual(w.execution.resets, ['app/P-1 resume']);
    assert.deepEqual(notes, ['Usage limit reset: 1 job resumed']);
  } finally {
    queue.close();
  }
});

test('usage limit (SF-072): resume-only resumes and holds the queue by hand; wait resumes nothing, marks the jobs and holds the queue; the timer skips them', TIMEOUT, async () => {
  const w = await world('queue-limit-rules');
  const clock = { now: T0 };
  const { queue, notes } = limitQueue(w, clock);
  try {
    await plan(w, 'N-1');
    await w.jobs.write(parked('app', 'P-1', iso(T0 - 1000), iso(T0 + 1000)));
    await queue.add('app', 'N-1');
    await assert.rejects(queue.rule('later'), { code: 'invalid_rule' });
    assert.deepEqual(await queue.rule('resume-only'), { on_limit: 'resume-only' });
    clock.now = T0 + 1000;
    await queue.schedule();
    await queue.idle();
    assert.deepEqual(w.execution.resets, ['app/P-1 resume']);
    assert.deepEqual(notes, ['Usage limit reset: 1 job resumed']);
    let file = await w.store.read();
    assert.deepEqual([file.held, file.hold_reason], [true, LIMIT_RESET_HOLD_REASON]);
    assert.deepEqual(w.execution.starts, []);

    // wait: nothing resumes.
    await queue.rule('wait');
    await w.jobs.write(parked('app', 'P-2', iso(T0 + 2000), iso(T0 + 3000)));
    await queue.release();
    await queue.idle();
    assert.deepEqual(w.execution.starts, [], 'P-2 holds the queue');
    clock.now = T0 + 3000;
    await queue.schedule();
    await queue.idle();
    assert.deepEqual(w.execution.resets, ['app/P-1 resume', 'app/P-2 wait']);
    const waiting = (await w.jobs.read('app', 'P-2'))!;
    assert.deepEqual([waiting.state, waiting.limit?.reset_seen, typeof waiting.limit?.notified_at], ['waiting_limit', true, 'string']);
    assert.deepEqual(notes, ['Usage limit reset: 1 job resumed', 'Usage limit reset: 1 job waits for you']);
    file = await w.store.read();
    assert.deepEqual([file.held, file.hold_reason], [true, LIMIT_RESET_HOLD_REASON]);
    assert.deepEqual((await queue.view()).limit_hold, { parked: 1, resets_at: null });
    // Later passes skip it: no second mark, no second notification; released by hand, the queue
    // still starts nothing while it is parked.
    await queue.release();
    clock.now = T0 + 60_000;
    await queue.schedule();
    await queue.idle();
    assert.deepEqual([w.execution.resets.length, notes.length, w.execution.starts], [2, 2, []]);
    // The user resumes it: the queue goes on.
    await setState(w, 'app', 'P-2', 'working');
    await queue.schedule();
    await queue.idle();
    assert.deepEqual(w.execution.starts, ['app/N-1']);
  } finally {
    queue.close();
  }
});

test('usage limit: a parked MR preparation is resumed by the timer under resume-then-queue and resume-only, back to preparing_mr, and only marked under wait', TIMEOUT, async () => {
  const w = await world('queue-limit-mr');
  const clock = { now: T0 };
  const { queue, notes } = limitQueue(w, clock);
  // As the workflow engine parks it: at the MR text turn, the only one of the preparation that parks.
  const mrParked = (ticket: string, at: string, resetsAt: string): Job => ({ ...parked('app', ticket, at, resetsAt), engine: 'workflow', paused: { from: 'preparing_mr', step: 'mr_text', at } });
  try {
    // resume-then-queue (the default): resumed into preparing_mr, the queue not held.
    await w.jobs.write(mrParked('M-1', iso(T0 - 1000), iso(T0 + 1000)));
    clock.now = T0 + 1000;
    await queue.schedule();
    await queue.idle();
    assert.deepEqual([w.execution.resets, (await w.jobs.read('app', 'M-1'))!.state, (await w.store.read()).held], [['app/M-1 resume'], 'preparing_mr', false]);
    // resume-only: resumed too, the queue held by hand.
    await queue.rule('resume-only');
    await w.jobs.write(mrParked('M-2', iso(T0 + 1500), iso(T0 + 2000)));
    clock.now = T0 + 2000;
    await queue.schedule();
    await queue.idle();
    assert.deepEqual([w.execution.resets.at(-1), (await w.jobs.read('app', 'M-2'))!.state, (await w.store.read()).hold_reason], ['app/M-2 resume', 'preparing_mr', LIMIT_RESET_HOLD_REASON]);
    // wait: marked, still parked, the queue held by hand.
    await queue.rule('wait');
    await queue.release();
    await w.jobs.write(mrParked('M-3', iso(T0 + 2500), iso(T0 + 3000)));
    clock.now = T0 + 3000;
    await queue.schedule();
    await queue.idle();
    const waiting = (await w.jobs.read('app', 'M-3'))!;
    assert.deepEqual([w.execution.resets.at(-1), waiting.state, waiting.limit?.reset_seen, waiting.paused?.from, (await w.store.read()).held], ['app/M-3 wait', 'waiting_limit', true, 'preparing_mr', true]);
    assert.deepEqual(notes, ['Usage limit reset: 1 job resumed', 'Usage limit reset: 1 job resumed', 'Usage limit reset: 1 job waits for you']);
  } finally {
    queue.close();
  }
});

test('usage limit (SF-072): a job aborted, reset or resumed by hand before its reset is skipped; a timed resume that fails leaves the job in needs_human', TIMEOUT, async () => {
  const w = await world('queue-limit-skip');
  const clock = { now: T0 };
  const { queue, notes } = limitQueue(w, clock);
  try {
    await w.jobs.write(parked('app', 'P-1', iso(T0 - 1000), iso(T0 + 1000)));
    await w.jobs.write(parked('app', 'P-2', iso(T0 - 900), iso(T0 + 1000)));
    await w.jobs.write(parked('app', 'P-3', iso(T0 - 800), iso(T0 + 1000)));
    await queue.idle();
    // Meanwhile: P-1 aborted, P-2 resumed by hand, P-3 reset (archived).
    await setState(w, 'app', 'P-1', 'aborted');
    await setState(w, 'app', 'P-2', 'working');
    await w.jobs.archive('app', 'P-3');
    clock.now = T0 + 1000;
    await queue.schedule();
    await queue.idle();
    assert.deepEqual([w.execution.resets, notes], [[], []]);
    assert.deepEqual([(await w.jobs.read('app', 'P-1'))!.state, (await w.jobs.read('app', 'P-2'))!.state], ['aborted', 'working']);
    // A timed resume that throws: the job needs the user with that error; the timer moves on.
    await w.jobs.write(parked('app', 'P-4', iso(T0 + 1000), iso(T0 + 2000)));
    w.execution.failResume = new FactoryError('worktree_missing', 'The worktree of app/P-4 is missing; sf restart the ticket.');
    clock.now = T0 + 2000;
    await queue.schedule();
    await queue.idle();
    const failed = (await w.jobs.read('app', 'P-4'))!;
    assert.deepEqual([failed.state, failed.error?.code], ['needs_human', 'worktree_missing']);
    assert.deepEqual(notes, []);
    assert.equal((await queue.view()).limit_hold, null);
  } finally {
    queue.close();
  }
});

test('usage limit (SF-072): a restarted sf serve keeps the parked jobs and its queue resumes a reset that passed while it was down', TIMEOUT, async () => {
  const w = await world('queue-limit-restart');
  const clock = { now: T0 };
  const first = limitQueue(w, clock);
  await w.jobs.write(parked('app', 'P-1', iso(T0 - 1000), iso(T0 + 1000)));
  await first.queue.schedule();
  await first.queue.idle();
  first.queue.close();
  assert.equal((await w.jobs.read('app', 'P-1'))!.state, 'waiting_limit');
  clock.now = T0 + 5000;
  const second = limitQueue(w, clock);
  try {
    await second.queue.schedule();
    await second.queue.idle();
    assert.deepEqual(w.execution.resets, ['app/P-1 resume']);
    assert.deepEqual(second.notes, ['Usage limit reset: 1 job resumed']);
  } finally {
    second.queue.close();
  }
});

test('sf queue on-limit (SF-072): the rule is checked by the CLI, stored by sf serve and shown by sf queue list', TIMEOUT, async () => {
  const env = await newEnv('queue-on-limit');
  await newRepo(env, 'queue-on-limit-repo', false);
  const served = await serve(env);
  try {
    assert.equal((await runCli(env, ['queue', 'on-limit', 'wait'])).stdout, 'on_limit: wait\n');
    assert.match((await runCli(env, ['queue', 'list'])).stdout, /^held: no\non limit reset: wait$/m);
    assert.equal(JSON.parse(await readFile(join(env.state, 'queue.json'), 'utf8')).on_limit, 'wait');
    const bad = await runCli(env, ['queue', 'on-limit', 'later']);
    assert.deepEqual([bad.code, /queue on-limit needs resume-then-queue\|resume-only\|wait\./.test(bad.stderr)], [2, true]);
    assert.equal(JSON.parse(await readFile(join(env.state, 'queue.json'), 'utf8')).on_limit, 'wait');
  } finally {
    await stop(served);
  }
});

test('an invalid queue.json is an error; a missing one is an empty queue whose limit is SF_MAX_JOBS within 1-20', async () => {
  const env = await newEnv('queue-file');
  await mkdir(env.state, { recursive: true });
  assert.deepEqual(await new QueueStore(env.state, 3).read(), { version: 1, max_running: 3, held: false, hold_reason: null, on_limit: 'resume-then-queue', entries: [], errors: [] });
  assert.equal((await new QueueStore(env.state, 50).read()).max_running, 20);
  await writeFile(join(env.state, 'queue.json'), '{"version": 1, "max_running": 0, "held": false, "hold_reason": null, "entries": [], "errors": []}');
  await assert.rejects(new QueueStore(env.state, 3).read(), { code: 'queue_invalid' });
  await writeFile(join(env.state, 'queue.json'), 'not json');
  await assert.rejects(new QueueStore(env.state, 3).read(), { code: 'queue_invalid' });
  // A queue.json written before SF-072 has no on_limit: the default; an unknown rule is invalid.
  await writeFile(join(env.state, 'queue.json'), '{"version": 1, "max_running": 2, "held": false, "hold_reason": null, "entries": [], "errors": []}');
  assert.equal((await new QueueStore(env.state, 3).read()).on_limit, 'resume-then-queue');
  await writeFile(join(env.state, 'queue.json'), '{"version": 1, "max_running": 2, "held": false, "hold_reason": null, "on_limit": "later", "entries": [], "errors": []}');
  await assert.rejects(new QueueStore(env.state, 3).read(), { code: 'queue_invalid' });
  // SF-236: an entry written before state format 5 has no retry_at nor retries: it reads, without them.
  const entry = '{"workspace": "app", "ticket": "A-1", "queued_at": "2026-11-14T18:00:00.000Z"}';
  await writeFile(join(env.state, 'queue.json'), `{"version": 1, "max_running": 2, "held": false, "hold_reason": null, "on_limit": "wait", "entries": [${entry}], "errors": [], "last_start": "2026-11-14T18:00:00.000Z"}`);
  assert.deepEqual((await new QueueStore(env.state, 3).read()).entries, [{ workspace: 'app', ticket: 'A-1', queued_at: '2026-11-14T18:00:00.000Z' }]);
  const retrying = '{"workspace": "app", "ticket": "A-1", "queued_at": "2026-11-14T18:00:00.000Z", "retry_at": "2026-11-14T18:05:00.000Z", "retries": 1}';
  await writeFile(join(env.state, 'queue.json'), `{"version": 1, "max_running": 2, "held": false, "hold_reason": null, "entries": [${retrying}], "errors": []}`);
  assert.deepEqual((await new QueueStore(env.state, 3).read()).entries[0], { workspace: 'app', ticket: 'A-1', queued_at: '2026-11-14T18:00:00.000Z', retry_at: '2026-11-14T18:05:00.000Z', retries: 1 });
  await writeFile(join(env.state, 'queue.json'), `{"version": 1, "max_running": 2, "held": false, "hold_reason": null, "entries": [${retrying.replace('"retries": 1', '"retries": 0')}], "errors": []}`);
  await assert.rejects(new QueueStore(env.state, 3).read(), { code: 'queue_invalid' });
});

// Waits until the queue's start of the ticket has made its job.
async function started(env: Env, ticket: string): Promise<void> {
  const jobs = new JobStore(env.state);
  const deadline = Date.now() + 20_000;
  while ((await jobs.read('app', ticket)) === undefined) {
    assert.ok(Date.now() < deadline, `${ticket} did not start`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// sf serve end to end: the queue's own start is limited, a start by hand, a resume or sf say on a
// needs_human job never; the job a runner takes to ready_for_human_review frees the slot (the
// coordinator's acceptance check); the queue and its limit survive a restart.
test('sf serve: queue two tickets with limit 1, the second starts by itself once the first is ready for review; starts by hand and sf say go over the limit', END_TO_END_TIMEOUT, async () => {
  const env = await newEnv('queue-serve');
  const repo = await newRepo(env, 'queue-serve-repo', true);
  for (const ticket of ['Q-1', 'Q-2', 'M-1', 'M-2']) {
    await putTask(env, repo, ticket, `Job ${ticket}`);
  }
  // The queue starts a ticket whose plan is ready (SF-086): Q-1 and Q-2 have a ready check.
  for (const ticket of ['Q-1', 'Q-2']) {
    await readyCheck(env, repo, ticket);
  }
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, 'S-1', `${task('S-1', 'Skeleton')}\n## Status: waiting for the Context owner\n`, new JobStore(env.state));
  const mrText = (ticket: string): string => [
    `feat(${ticket}): Job ${ticket}`, '',
    '## What', 'Changes the README.', '## Why', 'The ticket asks for it.', '## How', 'One line.', '## Why the change', 'Readers need it.',
    '## Special things to note', '- None.', '## Change outline', '- README.md', '## Testing', 'npm test: passed', '## Screenshots', 'N/A',
    '## Checklist', '- [x] Branch name', '- [x] Target branch', '',
  ].join('\n');
  await script(env, [
    { permissionMode: 'default' },
    { write: { 'q1.txt': 'q1\n' }, text: 'Q-1 iteration 1' },
    { delayMs: 1500, write: { 'm2.txt': 'm2\n' }, text: 'M-2 iteration 1' },
    { write: { 'm1.txt': 'm1\n' }, text: 'M-1 after say' },
    { write: { '.software-factory/Q-1.mr.md': mrText('Q-1') }, text: 'MR text' },
    { write: { 'q2.txt': 'q2\n' }, text: 'Q-2 iteration 1' },
  ]);
  let served = await serve(env);
  try {
    assert.equal((await runCli(env, ['queue', 'limit', '1'])).stdout, 'max_running: 1\n');
    assert.equal((await runCli(env, ['queue', 'limit', '0'])).code, 1);
    // M-1 by hand ends in needs_human (it does not run).
    await call(served, 'start', { workspace: 'app', ticket: 'M-1' });
    await waitFor(served, 'M-1', 'needs_human');
    assert.equal((await runCli(env, ['queue', 'add', 'app', 'Q-1'])).stdout, 'position: 1\n');
    await started(env, 'Q-1');
    await waitFor(served, 'Q-1', 'awaiting_review', 1);
    // The Context owner's tools: queue_add with its refusals, queue_list.
    assert.deepEqual(await call(served, 'queue_add', { workspace: 'app', ticket: 'Q-2' }), { position: 1 });
    assert.equal((await refused(served, 'queue_add', { workspace: 'app', ticket: 'Q-2' })).code, 'already_queued');
    assert.equal((await refused(served, 'queue_add', { workspace: 'app', ticket: 'Q-1' })).code, 'job_exists');
    assert.equal((await refused(served, 'queue_add', { workspace: 'app', ticket: 'S-1' })).code, 'task_draft');
    assert.equal((await refused(served, 'queue_add', { workspace: 'app', ticket: 'Q-9' })).code, 'task_not_found');
    const described = new Map((await served.client.listTools()).tools.map((tool) => [tool.name, tool.description ?? '']));
    assert.match(described.get('queue_list')!, /waits_for: what is still open, with each state: the tickets of its lands_after that have neither merged nor completed without a change, and the ticket of its builds_on while it has neither a merge nor a commit to build on/);
    assert.match(described.get('queue_add')!, /every ticket of its lands_after is merged, or completed without a change\./);
    const listed = await call(served, 'queue_list', {});
    assert.deepEqual({ ...listed, entries: listed.entries.map(({ queued_at: _at, ...entry }: Record<string, unknown>) => entry) }, {
      max_running: 1, running: 1, held: false, entries: [{ workspace: 'app', ticket: 'Q-2', position: 1, waits_for: [] }],
    });
    // The limit is reached: a start by hand still goes, and so does sf say on the needs_human job.
    assert.equal((await call(served, 'start', { workspace: 'app', ticket: 'M-2' })).state, 'working');
    await turnsStarted(env, 3);
    const said = await runCli(env, ['say', 'app', 'M-1', 'go', 'on']);
    assert.equal(said.code, 0, said.stderr);
    const list = await runCli(env, ['queue', 'list']);
    assert.match(list.stdout, /^limit: 1 job at once\nrunning: 3\nheld: no\non limit reset: resume-then-queue\nnext: app\/Q-2\nqueue:\n {2}1\. app\/Q-2\n$/);
    assert.equal((await refused(served, 'start', { workspace: 'app', ticket: 'M-2' })).code, 'job_exists');
    await waitFor(served, 'M-2', 'awaiting_review', 1);
    await waitFor(served, 'M-1', 'awaiting_review', 1);
    await runCli(env, ['abort', 'app', 'M-2']);
    await runCli(env, ['abort', 'app', 'M-1']);
    // Held across a restart: nothing starts.
    assert.equal((await runCli(env, ['queue', 'hold', 'until', 'tomorrow'])).code, 0);
    await stop(served);
    served = await serve(env);
    assert.match((await runCli(env, ['queue', 'list'])).stdout, /^limit: 1 job at once\nrunning: 1\nheld: yes \(until tomorrow\)\n/);
    assert.equal((await runCli(env, ['queue', 'release'])).code, 0);
    // Q-1 is clean; its MR turn runs in the runner, which takes it to ready_for_human_review: the
    // slot frees and Q-2 starts by itself.
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'Q-1' });
    await waitFor(served, 'Q-1', 'ready_for_human_review');
    await started(env, 'Q-2');
    await waitFor(served, 'Q-2', 'awaiting_review', 1);
    assert.match((await runCli(env, ['queue', 'list'])).stdout, /^limit: 1 job at once\nrunning: 1\nheld: no\non limit reset: resume-then-queue\nnext: nothing ready\nqueue: empty\n$/);
    const file = JSON.parse(await readFile(join(env.state, 'queue.json'), 'utf8'));
    assert.deepEqual([file.max_running, file.entries, file.held], [1, [], false]);
    await turnsStarted(env, 6);
  } finally {
    await runCli(env, ['abort', 'app', 'Q-2']);
    await runCli(env, ['abort', 'app', 'Q-1']);
    await stop(served);
  }
});

test('SF-130: with the plan check of sf serve, a small queued ticket with no check record starts; one with a not_ready record of its current version is held', TIMEOUT, async () => {
  let checks!: TaskChecks;
  const w = await world('queue-not-needed', { planCheck: (workspace, ticket) => planCheck(checks, undefined, workspace, ticket) });
  checks = new TaskChecks({
    resolve: (name) => resolveWorkspace(name, w.env.config), claudePath: undefined, sandbox: undefined, model: undefined, maxTurns: 1, rulesMaxBytes: 49152,
    stateDir: w.env.state, configDir: w.env.config, worktreeRoot: join(w.env.state, 'worktrees'),
  });
  const workspace = await resolveWorkspace('app', w.env.config);
  const small = (ticket: string): string => task(ticket, `Job ${ticket}`).replace('base: main\n', 'base: main\nscope: [README.md]\n');
  await writeTask(workspace, 'S-1', small('S-1'), w.jobs);
  await writeTask(workspace, 'S-2', small('S-2'), w.jobs);
  const at = new Date().toISOString();
  await checks.store.write({
    workspace: 'app', ticket: 'S-2', sha256: taskSha256(small('S-2')), commit: null, status: 'checked', error: null, model: null, cost_usd: 0.5, started_at: at, ended_at: at,
    output: { paraphrase: 'p', findings: [{ kind: 'decision', severity: 'blocker', where: 'w', problem: 'p', expected: 'e' }], files: [], verdict: 'not_ready' },
  });
  await w.queue.hold();
  await w.queue.add('app', 'S-1');
  await w.queue.add('app', 'S-2');
  assert.deepEqual((await w.queue.view()).entries.map((row) => [row.ticket, row.plan_reason]), [['S-1', null], ['S-2', 'plan not ready: 1 blocker, 0 major']]);
  await w.queue.release();
  await w.queue.idle();
  assert.deepEqual(w.execution.starts, ['app/S-1']);
  assert.deepEqual(await queued(w), ['app/S-2']);
});

// SF-234: workspace app gets auto_queue (web, when there, has none); the Task file of a ticket with
// extra front matter lines, written as write_task writes it; its text.
async function autoQueue(w: World): Promise<void> {
  const registry = await loadRegistry(w.env.config);
  registry.workspaces.app = { ...registry.workspaces.app!, auto_queue: true };
  await saveRegistry(registry, w.env.config);
}
async function put(w: World, ticket: string, extra = ''): Promise<string> {
  const content = task(ticket, `Job ${ticket}`).replace('base: main\n', `base: main\n${extra}`);
  await writeTask(await resolveWorkspace('app', w.env.config), ticket, content, w.jobs);
  return content;
}

test('SF-234: addByItself queues a ticket only in a workspace with auto_queue; never twice, nor with a live job, a skeleton or a Task changed since its check; records queued_by_itself', TIMEOUT, async () => {
  const added: string[] = [];
  const history = new TicketHistory(join(temp, 'queue-by-itself-history'));
  const w = await world('queue-by-itself', { web: true, history, onAdded: (workspace, ticket) => added.push(`${workspace}/${ticket}`) });
  await w.queue.hold();
  const a1 = await put(w, 'A-1');
  await plan(w, 'A-2', { draft: true });
  const a3 = await put(w, 'A-3');
  await w.jobs.write(jobRecord('app', 'A-3', 'working'));
  await put(w, 'A-4');
  await plan(w, 'W-1', { workspace: 'web' });
  // auto_queue absent: nothing changes.
  assert.deepEqual(await w.queue.addByItself('app', 'A-1', taskSha256(a1)), { queued: false, reason: 'auto_queue_off' });
  await autoQueue(w);
  assert.deepEqual(await w.queue.addByItself('web', 'W-1'), { queued: false, reason: 'auto_queue_off' });
  assert.deepEqual(await w.queue.addByItself('app', 'A-1', taskSha256(a1)), { queued: true, position: 1 });
  assert.deepEqual(await w.queue.addByItself('app', 'A-1', taskSha256(a1)), { queued: false, reason: 'already_queued' });
  assert.deepEqual(await w.queue.addByItself('app', 'A-2'), { queued: false, reason: 'task_draft' });
  assert.deepEqual(await w.queue.addByItself('app', 'A-3'), { queued: false, reason: 'job_exists' });
  assert.deepEqual(await w.queue.addByItself('app', 'A-4', taskSha256('an older version')), { queued: false, reason: 'task_changed' });
  assert.deepEqual(await w.queue.addByItself('app', 'A-9'), { queued: false, reason: 'task_not_found' });
  // A job that ended does not keep it out.
  await w.jobs.write(jobRecord('app', 'A-3', 'failed'));
  assert.deepEqual(await w.queue.addByItself('app', 'A-3', taskSha256(a3)), { queued: true, position: 2 });
  assert.deepEqual(await queued(w), ['app/A-1', 'app/A-3']);
  assert.deepEqual(added, ['app/A-1', 'app/A-3']);
  // The history: queued_by_itself by the factory with the Task text's sha256, and no change outside the factory.
  const events = await history.read('app', 'A-1');
  assert.deepEqual(events.map((event) => [event.kind, event.by, event.sha256]), [['queued_by_itself', 'factory', taskSha256(a1)]]);
  const timeline = await history.timeline('app', 'A-1', { sha256: taskSha256(a1), mtime: new Date().toISOString() });
  assert.deepEqual(timeline.filter((entry) => entry.ts !== null).map((entry) => [entry.kind, entry.text]), [['queued_by_itself', 'Queued by itself after a ready check']]);
  // Nothing was started: the queue is held.
  assert.deepEqual(w.execution.starts, []);
});

test('SF-234 Fix 1 R1: addByItself looks under the ticket\'s lock: a write while it waits for the lock is seen (task_changed), nothing queued; without a check sha256 a Task that needs a check is not queued', TIMEOUT, async () => {
  const w = await world('queue-by-itself-lock');
  await autoQueue(w);
  await w.queue.hold();
  const ready = await put(w, 'L-1');
  let pending!: ReturnType<RunQueue['addByItself']>;
  // As write_task does: the write under the ticket's lock. The ready check of the old text ends meanwhile.
  await w.queue.withTicket('app', 'L-1', async () => {
    pending = w.queue.addByItself('app', 'L-1', taskSha256(ready));
    // Long enough for addByItself to look and queue, were it not waiting for the lock.
    await new Promise((resolve) => setTimeout(resolve, 300));
    await put(w, 'L-1', 'scope: [README.md]\n');
  });
  assert.deepEqual(await pending, { queued: false, reason: 'task_changed' });
  assert.deepEqual(await queued(w), []);
  // The lock is free again: the entry of a ready version is written while addByItself holds it.
  const now = await readFile(join(w.repo, '.software-factory', 'L-1.md'), 'utf8');
  assert.deepEqual(await w.queue.addByItself('app', 'L-1', taskSha256(now)), { queued: true, position: 1 });
  // write_task's not_needed: a small Task joins; one that needs a check by the time of the look does not.
  await put(w, 'N-1', 'scope: [README.md]\n');
  assert.deepEqual(await w.queue.addByItself('app', 'N-1'), { queued: true, position: 2 });
  await put(w, 'N-2');
  assert.deepEqual(await w.queue.addByItself('app', 'N-2'), { queued: false, reason: 'task_changed' });
  assert.deepEqual(await queued(w), ['app/L-1', 'app/N-1']);
});

test('SF-234: a ticket the user removed does not join by itself again until its Task file changes; adding it by hand forgets the removal', TIMEOUT, async () => {
  const w = await world('queue-by-itself-removed');
  await autoQueue(w);
  await w.queue.hold();
  const first = await put(w, 'R-1');
  assert.equal((await w.queue.addByItself('app', 'R-1', taskSha256(first))).queued, true);
  await w.queue.remove('app', 'R-1');
  const removedFile = join(w.env.state, QUEUE_REMOVED_FILE);
  assert.deepEqual(JSON.parse(await readFile(removedFile, 'utf8')), [{ workspace: 'app', ticket: 'R-1', sha256: taskSha256(first) }]);
  // A re-check of the same text ends ready again: still out.
  assert.deepEqual(await w.queue.addByItself('app', 'R-1', taskSha256(first)), { queued: false, reason: 'removed_by_user' });
  assert.deepEqual(await queued(w), []);
  // The Task file changes: its ready check queues it, and the removal goes.
  const second = await put(w, 'R-1', 'scope: [README.md]\n');
  assert.deepEqual(await w.queue.addByItself('app', 'R-1', taskSha256(second)), { queued: true, position: 1 });
  assert.deepEqual(JSON.parse(await readFile(removedFile, 'utf8')), []);
  // Removed again, then added by hand: the removal is forgotten, so a later ready check is not refused for it.
  await w.queue.remove('app', 'R-1');
  await w.queue.add('app', 'R-1');
  assert.deepEqual(JSON.parse(await readFile(removedFile, 'utf8')), []);
  // A removal of a ticket whose Task file is gone records nothing.
  await put(w, 'R-2');
  await w.queue.add('app', 'R-2');
  await rm(join(w.repo, '.software-factory', 'R-2.md'));
  await w.queue.remove('app', 'R-2');
  assert.deepEqual(JSON.parse(await readFile(removedFile, 'utf8')), []);
  // An invalid file counts as empty.
  await writeFile(removedFile, 'not json');
  assert.deepEqual(await new RemovedStore(w.env.state).read(), []);
});

test('SF-234 Fix 4 R3: queued_by_itself is recorded under the ticket\'s lock: a Save asked for meanwhile waits, so the newest history entry is the saved Task and nothing reads as changed outside the factory', TIMEOUT, async () => {
  const history = new TicketHistory(join(temp, 'queue-by-itself-history-lock'));
  // The queued_by_itself append tells the test and waits for it.
  let reached!: () => void;
  const atAppend = new Promise<void>((resolve) => (reached = resolve));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const gated: Pick<TicketHistory, 'append'> = {
    append: async (workspace, ticket, event) => {
      if (event.kind === 'queued_by_itself') {
        reached();
        await gate;
      }
      await history.append(workspace, ticket, event);
    },
  };
  const w = await world('queue-by-itself-history-lock', { history: gated });
  await autoQueue(w);
  await w.queue.hold();
  const first = await put(w, 'H-1');
  const adding = w.queue.addByItself('app', 'H-1', taskSha256(first));
  await atAppend;
  // The dashboard's Save: its write and its "edited" record under the ticket's lock, asked for now.
  const second = task('H-1', 'Job H-1').replace('base: main\n', 'base: main\nscope: [README.md]\n');
  let saved = false;
  const saving = w.queue.withTicket('app', 'H-1', async () => {
    await writeTask(await resolveWorkspace('app', w.env.config), 'H-1', second, w.jobs, { record: (sha256) => history.append('app', 'H-1', { kind: 'edited', by: 'you', sha256 }) });
    saved = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(saved, false, 'the Save waits for the history entry');
  release();
  assert.deepEqual(await adding, { queued: true, position: 1 });
  await saving;
  const events = await history.read('app', 'H-1');
  assert.deepEqual(events.map((event) => [event.kind, event.sha256]), [['queued_by_itself', taskSha256(first)], ['edited', taskSha256(second)]]);
  const timeline = await history.timeline('app', 'H-1', { sha256: taskSha256(second), mtime: new Date().toISOString() });
  assert.equal(timeline.some((entry) => entry.kind === 'changed_outside'), false);
});

test('SF-234 Fix 3 R2: remove reads the Task text and records the removal under the ticket\'s lock: a Save meanwhile waits and lands after, so the changed Task joins by itself', TIMEOUT, async () => {
  const w = await world('queue-by-itself-remove-lock');
  await autoQueue(w);
  // While gated, the next resolve (remove's, after its splice) tells the test and waits for it.
  let gated = false;
  let reached!: () => void;
  const atRead = new Promise<void>((resolve) => (reached = resolve));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const queue = new RunQueue(w.store, w.execution, w.setup, w.jobs, {
    resolve: async (name) => {
      if (gated) {
        gated = false;
        reached();
        await gate;
      }
      return resolveWorkspace(name, w.env.config);
    },
  });
  await queue.hold();
  const first = await put(w, 'G-1');
  assert.equal((await queue.addByItself('app', 'G-1', taskSha256(first))).queued, true);
  gated = true;
  const removing = queue.remove('app', 'G-1');
  await atRead;
  // The dashboard's Save: its write under the ticket's lock, asked for while remove holds it.
  let second = '';
  const saving = queue.withTicket('app', 'G-1', async () => {
    second = await put(w, 'G-1', 'scope: [README.md]\n');
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(second, '', 'the Save waits for the removal');
  release();
  await Promise.all([removing, saving]);
  // The removal is of the text the user removed; the saved text is a change, and its ready check queues it.
  assert.deepEqual(JSON.parse(await readFile(join(w.env.state, QUEUE_REMOVED_FILE), 'utf8')), [{ workspace: 'app', ticket: 'G-1', sha256: taskSha256(first) }]);
  assert.notEqual(second, first);
  assert.deepEqual(await queue.addByItself('app', 'G-1', taskSha256(second)), { queued: true, position: 1 });
});

test('SF-234: three parts of one ticket whose checks end in the order 3, 1, 2 stand in the queue as 1, 2, 3; other tickets keep their place and a plain one goes to the end', TIMEOUT, async () => {
  const w = await world('queue-by-itself-parts');
  await autoQueue(w);
  await w.queue.hold();
  const part = (n: number): string => `part_of: P-0\nslice: ${n}/3\n`;
  await put(w, 'X-1');
  await w.queue.add('app', 'X-1');
  const parts = new Map<number, string>();
  for (const n of [1, 2, 3]) {
    parts.set(n, await put(w, `P-${n}`, part(n)));
  }
  // A part of another ticket, already queued, is not one of these.
  await put(w, 'Q-1', 'part_of: Q-0\nslice: 1/2\n');
  await w.queue.add('app', 'Q-1');
  for (const n of [3, 1, 2]) {
    assert.equal((await w.queue.addByItself('app', `P-${n}`, taskSha256(parts.get(n)!))).queued, true);
  }
  assert.deepEqual(await queued(w), ['app/X-1', 'app/Q-1', 'app/P-1', 'app/P-2', 'app/P-3']);
  const plain = await put(w, 'Y-1');
  assert.deepEqual(await w.queue.addByItself('app', 'Y-1', taskSha256(plain)), { queued: true, position: 6 });
});

// The resource gate: a machine whose readings a test sets, read through the production sampler
// (thresholds: load 30, memory 6 GB, disk 15 GB); memoryKb undefined leaves MemAvailable out
// (memory unreadable). samples counts the samples.
function machine(): { readings: { load: number; memoryKb: number | undefined; diskBytes: number }; samples: () => number; check: () => Promise<ResourceSample> } {
  const readings: { load: number; memoryKb: number | undefined; diskBytes: number } = { load: 1, memoryKb: 20 * 1024 * 1024, diskBytes: 100 * GB };
  let samples = 0;
  const sample = createQueueResourceCheck({ stateDir: '/state', maxLoad: 30, minMemoryGb: 6, minDiskGb: 15 }, {
    platform: 'linux',
    readMeminfo: async () => (readings.memoryKb === undefined ? 'MemFree: 1 kB\n' : `MemAvailable: ${readings.memoryKb} kB\n`),
    loadavg: () => [0, readings.load, 0],
    freeSpace: async () => ({ device: 1, free: readings.diskBytes, total: 1000 * GB }),
  });
  return { readings, samples: () => samples, check: () => {
    samples += 1;
    return sample();
  } };
}
const CALM_MEMORY_KB = 20 * 1024 * 1024;
const nextLine = async (w: World): Promise<string | undefined> => answerLines(COMMANDS.queueList, (await w.queue.view()) as unknown as Record<string, unknown>, {}).lines.find((line) => line.startsWith('next: '));

test('resource gate: a load, memory or disk breach starts no queued ticket of any workspace; order, last_start and the hold stay; sf queue list and the tickets payload name the reason', TIMEOUT, async () => {
  const m = machine();
  const w = await world('queue-resource-breach', { web: true, resourceCheck: m.check });
  await plan(w, 'A-1');
  await plan(w, 'W-1', { workspace: 'web' });
  await w.queue.hold();
  await w.queue.add('app', 'A-1');
  await w.queue.add('web', 'W-1');
  await w.store.write({ ...(await w.store.read()), last_start: '2026-12-01T08:00:00.000Z' });
  const breaches: Array<[() => void, string]> = [
    [() => void (m.readings.load = 31.2), 'load 31.2 over 30'],
    [() => Object.assign(m.readings, { load: 1, memoryKb: Math.round(3.2 * 1024 * 1024) }), 'memory 3.2 GB under 6'],
    [() => Object.assign(m.readings, { memoryKb: CALM_MEMORY_KB, diskBytes: 9.8 * GB }), 'disk 9.8 GB under 15 GB'],
  ];
  let released = false;
  for (const [busy, reason] of breaches) {
    busy();
    if (released) {
      await settle(w.queue);
    } else {
      await w.queue.release();
      await w.queue.idle();
      released = true;
    }
    assert.deepEqual(w.execution.starts, []);
    assert.deepEqual(await queued(w), ['app/A-1', 'web/W-1']);
    const file = await w.store.read();
    assert.deepEqual([file.last_start, file.held, file.hold_reason], ['2026-12-01T08:00:00.000Z', false, null]);
    const view = await w.queue.view();
    assert.deepEqual([view.next, view.resource_blocked, view.next_text], [{ workspace: 'app', ticket: 'A-1' }, true, `app/A-1 waits for a calm machine: ${reason}`]);
    const lines = answerLines(COMMANDS.queueList, view as unknown as Record<string, unknown>, {}).lines;
    assert.ok(lines.includes('held: no'), lines.join('\n'));
    assert.ok(lines.includes(`next: app/A-1 waits for a calm machine: ${reason}`), lines.join('\n'));
    const payload = await ticketsPayload(w.setup, undefined, w.queue);
    assert.deepEqual([payload.queue?.next, payload.queue?.next_text], [{ workspace: 'app', ticket: 'A-1' }, `app/A-1 waits for a calm machine: ${reason}`]);
  }
  // Calm again: both start in order, and the words go.
  m.readings.diskBytes = 100 * GB;
  await settle(w.queue);
  assert.deepEqual(w.execution.starts, ['app/A-1', 'web/W-1']);
  const view = await w.queue.view();
  assert.deepEqual([view.next_text, view.resource_blocked], [undefined, undefined]);
  assert.equal(await nextLine(w), 'next: nothing ready');
  assert.equal('next_text' in ((await ticketsPayload(w.setup, undefined, w.queue)).queue ?? {}), false);
});

test('resource gate: the pass stops at the gate whatever the order of the workspaces, a forced entry too, and asks for no Task check while blocked', TIMEOUT, async () => {
  const m = machine();
  const asked: string[] = [];
  const w = await world('queue-resource-order', {
    web: true, resourceCheck: m.check,
    planCheck: async (workspace, ticket) => (workspace === 'app' && ticket === 'A-1' ? { state: 'ready', blockers: 0, majors: 0 } : { state: 'none', blockers: 0, majors: 0 }),
    onUnchecked: (workspace, ticket) => asked.push(`${workspace}/${ticket}`),
  });
  await plan(w, 'A-1');
  await plan(w, 'U-1');
  await plan(w, 'W-1', { workspace: 'web' });
  await w.queue.hold();
  // web's forced entry first, then app's ready one; app/U-1 has no check and nothing else holds it.
  await w.queue.add('web', 'W-1');
  await w.queue.add('app', 'A-1');
  await w.queue.add('app', 'U-1');
  await w.queue.force('web', 'W-1');
  m.readings.load = 31.2;
  await w.queue.release();
  await w.queue.idle();
  assert.deepEqual([w.execution.starts, asked, m.samples()], [[], [], 1]);
  assert.equal(await nextLine(w), 'next: web/W-1 waits for a calm machine: load 31.2 over 30');
  // Reversed: app first.
  await w.queue.move('app', 'A-1', 1);
  await w.queue.idle();
  assert.deepEqual(await queued(w), ['app/A-1', 'web/W-1', 'app/U-1']);
  assert.deepEqual([w.execution.starts, asked, m.samples()], [[], [], 2]);
  assert.equal(await nextLine(w), 'next: app/A-1 waits for a calm machine: load 31.2 over 30');
  // Calm: both start, and U-1's check is asked for.
  m.readings.load = 1;
  await settle(w.queue);
  assert.deepEqual([w.execution.starts, asked], [['app/A-1', 'web/W-1'], ['app/U-1']]);
});

test('resource gate: the wake-up comes 60 s after the breach and no earlier, a pass meanwhile keeps it, a continuing breach arms it again, recovery starts at the next wake, close cancels it', TIMEOUT, async (t) => {
  const m = machine();
  const w = await world('queue-resource-timer', { resourceCheck: m.check });
  await plan(w, 'A-1');
  await plan(w, 'A-2');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  m.readings.load = 31.2;
  await w.queue.add('app', 'A-1');
  await w.queue.idle();
  assert.equal(m.samples(), 1);
  t.mock.timers.tick(RESOURCE_RECHECK_MS / 2);
  await w.queue.idle();
  assert.equal(m.samples(), 1);
  // A pass meanwhile (an event) samples again and keeps the pending wake-up.
  await settle(w.queue);
  assert.equal(m.samples(), 2);
  t.mock.timers.tick(RESOURCE_RECHECK_MS / 2 - 1);
  await w.queue.idle();
  assert.equal(m.samples(), 2);
  t.mock.timers.tick(1);
  await w.queue.idle();
  assert.deepEqual([m.samples(), w.execution.starts], [3, []]);
  // Still busy: armed again for another minute.
  t.mock.timers.tick(RESOURCE_RECHECK_MS - 1);
  await w.queue.idle();
  assert.equal(m.samples(), 3);
  m.readings.load = 1;
  t.mock.timers.tick(1);
  await w.queue.idle();
  assert.deepEqual([m.samples(), w.execution.starts], [4, ['app/A-1']]);
  // No breach, no wake-up.
  t.mock.timers.tick(10 * RESOURCE_RECHECK_MS);
  await w.queue.idle();
  assert.equal(m.samples(), 4);
  // A new breach arms it; close cancels it.
  m.readings.load = 31.2;
  await w.queue.add('app', 'A-2');
  await w.queue.idle();
  assert.equal(m.samples(), 5);
  w.queue.close();
  t.mock.timers.tick(10 * RESOURCE_RECHECK_MS);
  await w.queue.idle();
  assert.deepEqual([m.samples(), w.execution.starts], [5, ['app/A-1']]);
});

test('resource gate: the breach shows only while it holds next back; a hold clears it and tells onChange; the same words again tell nothing, new ones do', TIMEOUT, async () => {
  const m = machine();
  let changes = 0;
  const w = await world('queue-resource-change', { resourceCheck: m.check, onChange: () => void (changes += 1) });
  await plan(w, 'A-1');
  m.readings.load = 31.2;
  await w.queue.add('app', 'A-1');
  await w.queue.idle();
  assert.equal(changes, 1);
  assert.equal(await nextLine(w), 'next: app/A-1 waits for a calm machine: load 31.2 over 30');
  await settle(w.queue);
  assert.equal(changes, 1);
  m.readings.load = 32;
  await settle(w.queue);
  assert.equal(changes, 2);
  assert.equal(await nextLine(w), 'next: app/A-1 waits for a calm machine: load 32.0 over 30');
  // No free slot: the breach is not what holds next back.
  await w.store.write({ ...(await w.store.read()), max_running: 1 });
  await w.jobs.write(jobRecord('app', 'X-1', 'working'));
  assert.equal(await nextLine(w), 'next: app/A-1');
  await w.jobs.write(jobRecord('app', 'X-1', 'ready_for_human_review'));
  assert.equal(await nextLine(w), 'next: app/A-1 waits for a calm machine: load 32.0 over 30');
  // A hold: no sample, the words go, onChange is told though queue.json's change is the hold's.
  await w.queue.hold('lunch');
  await w.queue.idle();
  assert.equal(changes, 3);
  const view = await w.queue.view();
  assert.deepEqual([view.next_text, view.resource_blocked, m.samples()], [undefined, undefined, 3]);
  assert.deepEqual(w.execution.starts, []);
});

test('resource gate: an unreadable metric never blocks and is named after a breach, after a start (nothing ready) and beside next; a clean sample clears it', TIMEOUT, async () => {
  const m = machine();
  const w = await world('queue-resource-unreadable', { resourceCheck: m.check });
  await plan(w, 'A-1');
  await plan(w, 'A-2');
  Object.assign(m.readings, { load: 31.2, memoryKb: undefined });
  await w.queue.add('app', 'A-1');
  await w.queue.idle();
  assert.equal(await nextLine(w), 'next: app/A-1 waits for a calm machine: load 31.2 over 30; memory unreadable');
  m.readings.load = 1;
  await settle(w.queue);
  assert.deepEqual(w.execution.starts, ['app/A-1']);
  assert.equal(await nextLine(w), 'next: nothing ready; memory unreadable');
  assert.equal((await ticketsPayload(w.setup, undefined, w.queue)).queue?.next_text, 'nothing ready; memory unreadable');
  // Held, so nothing is sampled: the latest sample's words beside next.
  await w.queue.hold();
  await w.queue.add('app', 'A-2');
  await w.queue.idle();
  assert.equal(await nextLine(w), 'next: app/A-2; memory unreadable');
  m.readings.memoryKb = CALM_MEMORY_KB;
  await w.queue.release();
  await w.queue.idle();
  assert.deepEqual(w.execution.starts, ['app/A-1', 'app/A-2']);
  assert.equal(await nextLine(w), 'next: nothing ready');
  assert.equal((await w.queue.view()).next_text, undefined);
});

// A sampler that waits for the test: sampled settles when a sample began; answer ends it.
function pendingSampler(): { check: () => Promise<ResourceSample>; sampled: () => Promise<void>; answer: (sample: ResourceSample) => void; samples: () => number } {
  let samples = 0;
  let began: (() => void) | undefined;
  let begun = new Promise<void>((resolve) => (began = resolve));
  let answer: ((sample: ResourceSample) => void) | undefined;
  return {
    check: () => new Promise<ResourceSample>((resolve) => {
      samples += 1;
      answer = resolve;
      began?.();
    }),
    sampled: () => begun,
    answer: (sample) => {
      begun = new Promise<void>((resolve) => (began = resolve));
      answer!(sample);
    },
    samples: () => samples,
  };
}

test('resource gate: the update marker or a close that comes during a sample claims nothing and drops the sample; no wake-up is armed after a close', TIMEOUT, async (t) => {
  const sampler = pendingSampler();
  let updating = false;
  const w = await world('queue-resource-pending', { resourceCheck: sampler.check, updating: () => updating });
  await plan(w, 'A-1');
  await plan(w, 'A-2');
  await w.queue.add('app', 'A-1');
  await sampler.sampled();
  updating = true;
  sampler.answer({ breach: null, unreadable: ['memory'] });
  await w.queue.idle();
  assert.deepEqual([w.execution.starts, await queued(w), (await w.store.read()).last_start], [[], ['app/A-1'], undefined]);
  assert.equal((await w.queue.view()).next_text, undefined);
  // The marker gone: the catch-up's pass starts it.
  updating = false;
  const pass = w.queue.schedule();
  await sampler.sampled();
  sampler.answer({ breach: null, unreadable: [] });
  await pass;
  await w.queue.idle();
  assert.deepEqual(w.execution.starts, ['app/A-1']);
  // A close during a sample that finds a breach: nothing claimed, no wake-up.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await w.queue.add('app', 'A-2');
  await sampler.sampled();
  w.queue.close();
  sampler.answer({ breach: 'load 99.0 over 30', unreadable: [] });
  await w.queue.idle();
  t.mock.timers.tick(10 * RESOURCE_RECHECK_MS);
  await w.queue.idle();
  assert.deepEqual([w.execution.starts, await queued(w), sampler.samples()], [['app/A-1'], ['app/A-2'], 3]);
});

test('resource gate in sf serve: with a disk threshold no machine meets, a queued ticket waits with the reason while a start by hand goes', TIMEOUT, async () => {
  const env = await newEnv('queue-resource-serve', { SF_QUEUE_MIN_DISK_GB: '100000000' });
  const repo = await newRepo(env, 'queue-resource-serve-repo', true);
  for (const ticket of ['Q-1', 'M-1']) {
    await putTask(env, repo, ticket, `Job ${ticket}`);
  }
  await readyCheck(env, repo, 'Q-1');
  await script(env, [{ write: { 'm1.txt': 'm1\n' }, text: 'M-1 iteration 1' }]);
  const served = await serve(env);
  try {
    assert.equal((await runCli(env, ['queue', 'add', 'app', 'Q-1'])).stdout, 'position: 1\n');
    assert.equal((await call(served, 'start', { workspace: 'app', ticket: 'M-1' })).state, 'working');
    await waitFor(served, 'M-1', 'awaiting_review', 1);
    // M-1's state changes asked for passes: Q-1 is still queued, with the reason.
    const list = (await runCli(env, ['queue', 'list'])).stdout;
    assert.match(list, /^held: no\n/m);
    assert.match(list, /^next: app\/Q-1 waits for a calm machine: disk \d+\.\d GB under 100000000 GB\nqueue:\n {2}1\. app\/Q-1\n/m);
    assert.equal(await new JobStore(env.state).read('app', 'Q-1'), undefined);
  } finally {
    await runCli(env, ['abort', 'app', 'M-1']);
    await stop(served);
  }
});

// The startup budget of the queue view: a real RunQueue over a busy box's state (400 jobs, 25 queued
// tickets in lands_after chains, 400 checks), with the plan checks and approvals sf serve reads.
const VIEW_BUDGET_MS = 2000;
test('startup: the queue view over 400 jobs, 25 chained queued tickets and 400 checks is built within the budget, cold and warm, and says the same both times', TIMEOUT, async () => {
  const fixture = await startupFixture('queue-startup');
  const { queue } = startupReaders(fixture);
  // A cold view: readers of its own each time.
  const cold = await coldest(() => startupReaders(fixture).queue.view());
  await queue.view();
  const warm = await timed(() => queue.view());
  console.log(`queue view: cold ${cold.ms.toFixed(0)} ms, warm ${warm.ms.toFixed(0)} ms`);
  assert.equal(cold.value.entries.length, 25);
  assert.equal(cold.value.running, 3);
  assert.deepEqual(warm.value, cold.value);
  // Q-1 lands after J-10 (pushed, no recorded merge, not merged by Git) and J-11 (merged): it waits for J-10 only.
  assert.deepEqual(cold.value.entries[0]!.waits_for, [{ workspace: 'app', ticket: 'J-10', state: 'pushed' }]);
  assert.deepEqual(cold.value.entries[1]!.waits_for.map((row) => row.ticket), ['Q-1', 'J-20']);
  assert.equal(cold.value.entries[0]!.plan_reason, null);
  assert.equal(cold.value.next, null);
  assert.ok(cold.ms < VIEW_BUDGET_MS, `the cold view took ${cold.ms.toFixed(0)} ms`);
  assert.ok(warm.ms < VIEW_BUDGET_MS, `the warm view took ${warm.ms.toFixed(0)} ms`);
});

// A look's reads that count, per key, how often a read was asked for and how often it was made,
// and how often each workspace was put in the build's lookup.
class CountingReads extends QueueReads {
  readonly asked = new Map<string, number>();
  readonly made = new Map<string, number>();
  readonly resolved = new Map<string, number>();
  override readonly lookup = new (class extends Map<string, Promise<Workspace>> {
    constructor(readonly counts: Map<string, number>) {
      super();
    }

    override set(name: string, found: Promise<Workspace>): this {
      this.counts.set(name, (this.counts.get(name) ?? 0) + 1);
      return super.set(name, found);
    }
  })(this.resolved);

  override value<T>(key: string, make: () => Promise<T>): Promise<T> {
    this.asked.set(key, (this.asked.get(key) ?? 0) + 1);
    return super.value(key, () => {
      this.made.set(key, (this.made.get(key) ?? 0) + 1);
      return make();
    });
  }
}

test('startup: one look reads each queued Task file once and resolves its workspace once, for the queue view and the ticket list alike; an edit between looks is read again', TIMEOUT, async () => {
  const fixture = await startupFixture('queue-shared-reads', { jobs: 12, queued: 3, checks: 6 });
  const { setup, queue } = startupReaders(fixture);
  const reads = new CountingReads();
  const [view, rows] = await Promise.all([queue.view(reads), setup.tickets(reads)]);
  assert.equal(view.entries.length, 3);
  assert.deepEqual(rows.filter((row) => row.ticket.startsWith('Q-')).map((row) => row.title), ['Work Q-1', 'Work Q-2', 'Work Q-3']);
  for (const ticket of ['Q-1', 'Q-2', 'Q-3']) {
    const key = [...reads.asked.keys()].find((name) => name.startsWith('task:') && name.endsWith(`:${ticket}:false`));
    assert.ok(key !== undefined, `the Task file of ${ticket} is read through the look`);
    // Asked by the list's display read and by the queue's validated read (its info, plan check and approval), made once.
    assert.ok(reads.asked.get(key)! >= 2, `${ticket}: asked ${reads.asked.get(key)} times`);
    assert.equal(reads.made.get(key), 1, ticket);
  }
  assert.deepEqual([...reads.resolved], [['app', 1]]);
  // The display cache keeps what the shared read gave under the identity of the file it read: an edit is seen by the next look.
  const workspace = await resolveWorkspace('app', fixture.env.config);
  const path = join(workspace.workCheckout, '.software-factory', 'Q-1.md');
  await writeFile(path, (await readFile(path, 'utf8')).replace('title: Work Q-1', 'title: Work Q-1 renamed'));
  const again = await setup.tickets(new CountingReads());
  assert.equal(again.find((row) => row.ticket === 'Q-1')!.title, 'Work Q-1 renamed');
});
