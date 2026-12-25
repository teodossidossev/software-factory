// The job's runner (SF-042): each job's turns run in a detached `sf run`, which outlives sf serve,
// is the only runner of its job, stops on abort, takes say while a turn runs as the next turn, and
// whose job a restarted sf serve leaves alone. End to end with the real sf serve and CLI and the
// fake Claude Code, plus the lock and the request queue on their own. Each turn a runner starts
// leaves one Implementer record (src/implementer-results.ts), the Report and the decision rows name
// the last one, a park holds the record's reset, and a turn whose runner never settled it is
// recorded interrupted once. The workflow checkpoint (src/workflow-checkpoint.ts) is the runner's
// alone: two allocations in one resume commit one, another runner or a process without the lock
// changes no byte, and the classic routing neither makes nor reads one.
import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, copyFile, cp, link, mkdir, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { Config } from '../src/config.js';
import { verifiedScreenshots } from '../src/dashboard-screenshots.js';
import { DECISIONS_FILE } from '../src/decision-records.js';
import type { WorkflowPorts } from '../src/execution/workflow-dispatch-recovery.js';
import type { EngineSelector } from '../src/execution/workflow-dispatch.js';
import { WorkflowSteps } from '../src/execution/workflow-dispatch-steps.js';
import type { Workspace } from '../src/registry.js';
import { type FakeChromeMode, ONE_PIXEL_PNG, seedFixturePackage, writeFakeChrome } from './support/fake-chrome.js';
import { saveDashboardScreenshots } from '../src/result-evidence.js';
import { commandClassic, writeResult } from '../src/review-result-store.js';
import { commandResult } from '../src/review-results.js';
import { FactoryError } from '../src/errors.js';
import { ACTIVE_RECEIPT, type ImplementerResult, parseImplementerResult, recordImplementerResult, turnResult } from '../src/implementer-results.js';
import { type Job, JobStore, now } from '../src/jobs.js';
import { liveOwner, startTime, tryLock, withLock } from '../src/pid-lock.js';
import { Redactor } from '../src/redact.js';
import { saveRegistry } from '../src/registry.js';
import { advisoryPaths, enqueue, followJobs, hasRequests, heldSay, heldSays, lockPath, requeueSay, retireSay, runJob, type RunnerRequest, Runners, sayDelivered, sayMarker, sayScope, takeRequest } from '../src/runner.js';
import { advisoryOnly, MARKER_STUCK, RUNNER_REPLACED } from '../src/runner-advisory.js';
import { batchId, requestId } from '../src/workflow-decision-records.js';
import { readWorkflowConfirmation } from '../src/workflow-confirmation.js';
import { ARBITER_RULES_VERSION } from '../src/workflow-arbiter.js';
import { buildWorkflow } from '../src/workflow.js';
import { STOCK_EDGES } from '../src/workflow-graph.js';
import { attemptSessions, identityOf, refusalProvesZero } from '../src/execution/workflow-sessions.js';
import { readBoundResult, WorkflowCheckpointStore } from '../src/workflow-checkpoint.js';
import { jobActions, stopFields } from '../src/stops.js';
import { markerPath, writeMarker } from '../src/update.js';
import { authorizedAccept } from '../src/execution/workflow-dispatch-recovery.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { readVerifiedSnapshot, SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { writeTask } from '../src/task-file.js';
import { FACTORY_WORKSPACE } from '../src/workspace-engine.js';
import { LOGIN_EXHAUSTED_MESSAGE } from '../src/execution/implementer-adapter.js';
import {
  call, codexLog, codexScript, type Env, FAKE, fakeCodex, fakeLog, git, newEnv, newRepo, putTask, reviewScript, runCli, script, serve, stop, task, temp, turnsStarted, waitFor, jobPrompt,
} from './support/harness.js';
import { startFakeForge } from './support/fake-forge.js';
import { mrTurn, worktreeOf } from './support/handoff.js';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function until(what: string, condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!(await condition())) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const lockOf = (state: string, ticket: string): string => join(state, 'jobs', 'app', ticket, 'runner.pid');

// The Implementer records of a job directory in attempt order, each parsed (a record that does not
// parse fails the test) with its reference.
type Made = ImplementerResult & { ref: { path: string; sha256: string } };
async function records(dir: string): Promise<Made[]> {
  const names = (await readdir(dir)).filter((name) => /^implementer\.result-.+\.json$/.test(name)).sort();
  return Promise.all(names.map(async (name) => {
    const bytes = await readFile(join(dir, name));
    const parsed = parseImplementerResult(JSON.parse(bytes.toString('utf8')));
    assert.ok(parsed !== undefined, name);
    return { ...parsed, ref: { path: name, sha256: createHash('sha256').update(bytes).digest('hex') } };
  }));
}
const brief = (made: Made): string => `${made.implementer.kind}/${made.implementer.outcome}/${made.implementer.disposition}/${made.iteration}`;

// The decision rows of a job directory.
async function rows(dir: string): Promise<Array<Record<string, any>>> {
  const text = await readFile(join(dir, 'decisions.jsonl'), 'utf8').catch(() => '');
  return text.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, any>);
}

// The row of the nth (0-based) state change by action, once appended.
async function rowOf(dir: string, action: string, nth = 0): Promise<Record<string, any>> {
  await until(`the ${action} row`, async () => (await rows(dir)).filter((row) => row.action === action).length > nth);
  return (await rows(dir)).filter((row) => row.action === action)[nth]!;
}

// The pid of a process that has ended.
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', '']);
  await new Promise((resolve) => child.once('exit', resolve));
  return child.pid!;
}

test('a runner outlives sf serve and publishes; a second runner of the job is refused; a restarted sf serve leaves its job alone', async () => {
  const env = await newEnv('runner-survives');
  const repo = await newRepo(env, 'runner-survives-repo', false);
  await putTask(env, repo, 'S-1', 'Survive');
  await script(env, [{ delayMs: 6000, write: { 'a.txt': 'a\n' }, text: 'published without sf serve' }]);
  const jobs = new JobStore(env.state);
  let served = await serve(env);
  await call(served, 'start', { workspace: 'app', ticket: 'S-1' });
  await turnsStarted(env, 1);
  const pid = Number((await readFile(lockOf(env.state, 'S-1'), 'utf8')).trim().split(' ')[0]);
  // sf serve crashes while the turn runs; the runner, in a session of its own, goes on.
  await stop(served, 'SIGKILL');
  assert.ok(alive(pid));

  const second = await runCli(env, ['run', 'app', 'S-1']);
  assert.equal(second.code, 1);
  assert.equal(second.stderr, `sf: The job already has a runner (pid ${pid}).\n`);

  // At its start sf serve leaves the working job of the live runner alone.
  served = await serve(env);
  const checked = await call(served, 'check', { workspace: 'app', ticket: 'S-1' });
  assert.deepEqual([checked.state, checked.error], ['working', undefined]);
  await stop(served);

  // The runner publishes with no sf serve at all, then ends: nothing is left to run.
  await until('the iteration to be published', async () => (await jobs.read('app', 'S-1'))?.state === 'awaiting_review');
  assert.match((await jobs.readIteration('app', 'S-1', 1)).report, /^published without sf serve\n/);
  await until('the runner to end', async () => !alive(pid));
  assert.equal(await exists(lockOf(env.state, 'S-1')), false);
  assert.match(await readFile(join(env.state, 'jobs', 'app', 'S-1', 'runner.log'), 'utf8'), new RegExp(`runner ${pid} for app/S-1 started\\n(.|\\n)*runner ${pid} for app/S-1 ended\\n$`));
});

test('abort stops the runner: the turn ends unpublished, the lock goes, and so does every process the runner started', async () => {
  const env = await newEnv('runner-abort');
  const repo = await newRepo(env, 'runner-abort-repo', false);
  await putTask(env, repo, 'B-1', 'Abort');
  // The turn would write late.txt LATE_MS after its prompt. On abort the SDK closes Claude Code's
  // stdin and sends it SIGTERM only 2 s later, and the abort itself takes seconds under the whole
  // suite's load: a turn shorter than both writes before it ends.
  const LATE_MS = 15_000;
  await script(env, [{ delayMs: LATE_MS, write: { 'late.txt': 'never\n' } }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'B-1' });
    await turnsStarted(env, 1);
    const pid = Number((await readFile(lockOf(env.state, 'B-1'), 'utf8')).trim().split(' ')[0]);
    const aborted = await runCli(env, ['abort', 'app', 'B-1']);
    assert.equal(aborted.code, 0, aborted.stderr);
    assert.match(aborted.stdout, /^state: aborted$/m);
    // abort answers once the runner and its process group have ended.
    assert.equal(alive(pid), false);
    assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' });
    assert.equal(await exists(lockOf(env.state, 'B-1')), false);
    // Past the time the turn would have written, had it gone on: its prompt came before the abort.
    await new Promise((resolve) => setTimeout(resolve, LATE_MS + 500));
    assert.equal(await exists(join(env.state, 'worktrees', 'app', 'B-1', 'late.txt')), false);
    const job = await call(served, 'check', { workspace: 'app', ticket: 'B-1' });
    assert.deepEqual([job.state, job.iteration], ['aborted', 0]);
    // The aborted turn: one record, interrupted; no receipt left.
    const dir = join(env.state, 'jobs', 'app', 'B-1');
    assert.deepEqual((await records(dir)).map(brief), ['implementation/interrupted/interrupted/1']);
    assert.equal(await exists(join(dir, ACTIVE_RECEIPT)), false);
  } finally {
    await stop(served);
  }
});

test('say while a turn runs is queued in the runner and runs as the next turn of the same session', async () => {
  const env = await newEnv('runner-say');
  const repo = await newRepo(env, 'runner-say-repo', false);
  await putTask(env, repo, 'Q-1', 'Queue');
  await script(env, [{ delayMs: 2500, write: { 'a.txt': 'a\n' }, text: 'first turn' }, { text: 'the said turn' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'Q-1' });
    await turnsStarted(env, 1);
    const said = await runCli(env, ['say', 'app', 'Q-1', 'also', 'this']);
    assert.equal(said.code, 0, said.stderr);
    assert.equal(said.stdout, 'state: working\nqueued: true\n');
    // One iteration for both turns: published when the queue is empty, with the last turn's text.
    const published = await waitFor(served, 'Q-1', 'awaiting_review', 1);
    assert.match(published.report, /^the said turn\n/);
    const log = await fakeLog(env);
    assert.deepEqual(log.map((entry) => entry.prompt), [await jobPrompt(env, '/implement .software-factory/Q-1.md', 'Q-1', 1), await jobPrompt(env, 'also this', 'Q-1', 1)]);
    assert.ok(log[1]!.argv.includes(`--resume=${log[0]!.sessionId}`));
    // One record per turn, both of iteration 1; the Report and its publish row name the said turn's.
    const jobs = new JobStore(env.state);
    const dir = jobs.dir('app', 'Q-1');
    const made = await records(dir);
    assert.deepEqual(made.map(brief), ['implementation/done/completed/1', 'implementation/done/completed/1']);
    assert.deepEqual((await jobs.readMeta('app', 'Q-1', 1)).implementer_result, made[1]!.ref);
    assert.deepEqual((await rowOf(dir, 'publish')).results, [made[1]!.ref]);
    // The same session: the said turn's USD is the growth of its total (the fake reports 0.0123 for both).
    assert.deepEqual(made.map((record) => record.metrics.cost_usd), [0.0123, 0]);
    assert.deepEqual(made.map((record) => [record.metrics.model, record.metrics.model_version, record.metrics.effort, record.metrics.tokens]), [[null, 'fake-model', null, null], [null, 'fake-model', null, null]]);
    assert.equal(await exists(join(dir, ACTIVE_RECEIPT)), false);
  } finally {
    await stop(served);
  }
});

test('a killed runner leaves its turn\'s receipt: sf serve\'s start records the turn interrupted, once; a later start adds nothing', async () => {
  const env = await newEnv('runner-killed');
  const repo = await newRepo(env, 'runner-killed-repo', false);
  await putTask(env, repo, 'K-1', 'Killed');
  await script(env, [{ delayMs: 15_000, write: { 'late.txt': 'never\n' } }]);
  const dir = join(env.state, 'jobs', 'app', 'K-1');
  let served = await serve(env);
  await call(served, 'start', { workspace: 'app', ticket: 'K-1' });
  await turnsStarted(env, 1);
  const pid = Number((await readFile(lockOf(env.state, 'K-1'), 'utf8')).trim().split(' ')[0]);
  const receipt = JSON.parse(await readFile(join(dir, ACTIVE_RECEIPT), 'utf8')) as Record<string, unknown>;
  assert.deepEqual([receipt.iteration, receipt.kind], [1, 'implementation']);
  await stop(served, 'SIGKILL');
  process.kill(-pid, 'SIGKILL');
  await until('the runner to die', async () => !alive(pid));
  assert.deepEqual(await records(dir), []);
  served = await serve(env);
  try {
    const checked = await call(served, 'check', { workspace: 'app', ticket: 'K-1' });
    assert.deepEqual([checked.state, checked.error?.code], ['needs_human', 'serve_restarted']);
    const made = await records(dir);
    assert.deepEqual(made.map(brief), ['implementation/interrupted/interrupted/1']);
    assert.equal(made[0]!.attempt, receipt.attempt);
    assert.deepEqual(made[0]!.metrics, { seconds: null, cost_usd: null, tokens: null, model: null, model_version: null, effort: null, role: 'only' });
    assert.equal(await exists(join(dir, ACTIVE_RECEIPT)), false);
  } finally {
    await stop(served);
  }
  served = await serve(env);
  try {
    assert.equal((await records(dir)).length, 1);
  } finally {
    await stop(served);
  }
});

test('usage limits, Pause and Resume: each park holds its record\'s reset (parsed, then the 30-minute fallback) and names the record; a paused turn is interrupted; the Report names the resumed turn', async () => {
  const env = await newEnv('runner-parks');
  const repo = await newRepo(env, 'runner-parks-repo', false);
  await putTask(env, repo, 'P-1', 'Parks');
  await script(env, [
    { subtype: 'error_during_execution', errors: ["You've hit your limit · try again in 2 hours"] },
    { subtype: 'error_during_execution', errors: ["You've hit your limit"] },
    { delayMs: 15_000, write: { 'late.txt': 'never\n' } },
    { write: { 'a.txt': 'a\n' }, text: 'done after the resume' },
  ]);
  const jobs = new JobStore(env.state);
  const dir = jobs.dir('app', 'P-1');
  const parkedAt = async (other?: string): Promise<import('../src/jobs.js').Job> => {
    await until('the park', async () => {
      const job = await jobs.read('app', 'P-1');
      return job?.state === 'waiting_limit' && job.paused?.at !== other;
    });
    return (await jobs.read('app', 'P-1'))!;
  };
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'P-1' });
    const first = await parkedAt();
    let made = await records(dir);
    assert.deepEqual(made.map(brief), ['implementation/usage_limit/parked/1']);
    assert.deepEqual(made[0]!.implementer.provider_limit, { provider: 'claude', resets_at: first.limit!.resets_at });
    assert.equal(Date.parse(first.limit!.resets_at) - Date.parse(first.paused!.at), 2 * 3600_000);
    assert.deepEqual((await rowOf(dir, 'park')).results, [made[0]!.ref]);
    assert.equal((await runCli(env, ['resume', 'app', 'P-1'])).code, 0);
    const second = await parkedAt(first.paused!.at);
    made = await records(dir);
    assert.deepEqual(made.map(brief), ['implementation/usage_limit/parked/1', 'implementation/usage_limit/parked/1']);
    assert.deepEqual(made[1]!.implementer.provider_limit, { provider: 'claude', resets_at: second.limit!.resets_at });
    assert.equal(Date.parse(second.limit!.resets_at) - Date.parse(second.paused!.at), 30 * 60_000);
    assert.deepEqual((await rowOf(dir, 'park', 1)).results, [made[1]!.ref]);
    assert.equal((await runCli(env, ['resume', 'app', 'P-1'])).code, 0);
    await turnsStarted(env, 3);
    const paused = await runCli(env, ['pause', 'app', 'P-1']);
    assert.equal(paused.code, 0, paused.stderr);
    made = await records(dir);
    assert.deepEqual(made.map(brief).slice(2), ['implementation/interrupted/interrupted/1']);
    assert.equal(await exists(join(dir, ACTIVE_RECEIPT)), false);
    assert.equal((await runCli(env, ['resume', 'app', 'P-1'])).code, 0);
    await waitFor(served, 'P-1', 'awaiting_review', 1);
    made = await records(dir);
    assert.deepEqual(made.map(brief), ['implementation/usage_limit/parked/1', 'implementation/usage_limit/parked/1', 'implementation/interrupted/interrupted/1', 'implementation/done/completed/1']);
    assert.deepEqual((await jobs.readMeta('app', 'P-1', 1)).implementer_result, made[3]!.ref);
    assert.deepEqual((await rowOf(dir, 'publish')).results, [made[3]!.ref]);
  } finally {
    await stop(served);
  }
});

// SF-407: an expired Claude login in a turn of the factory's own workspace (FACTORY_WORKSPACE).
// The turn as SDK 0.3.316 ends it (fake-claude's loginExpired), and the usage limit before it.
const LOGIN_TURN = { loginExpired: {} };
const LIMIT_TURN = { subtype: 'error_during_execution', errors: ["You've hit your limit · try again in 2 hours"] };

// The login scenario on the engine of extra (SF_TEST_ENGINE): an ordinary usage limit keeps its
// route; three parks (resume-then-queue, resume-only, then wait and Resume now), each two minutes
// from its paused.at, holding the slot and the queue and resumed by a fresh process on the session;
// the fourth failure stops the job; Go on counts again; times older than 30 minutes drop out; a
// spent budget again, then Restart counts again.
async function loginScenario(name: string, extra: Record<string, string>): Promise<void> {
  const env = await newEnv(name, extra);
  const repo = await newRepo(env, `${name}-repo`, false);
  await saveRegistry({ workspaces: { [FACTORY_WORKSPACE]: { read_checkout: repo, work_checkout: repo } } }, env.config);
  await writeTask({ name: FACTORY_WORKSPACE, readCheckout: repo, workCheckout: repo }, 'S-1', task('S-1', 'Login'), new JobStore(env.state));
  await script(env, [LIMIT_TURN, LOGIN_TURN, LOGIN_TURN, LOGIN_TURN, LOGIN_TURN, LOGIN_TURN, LOGIN_TURN, LOGIN_TURN, LOGIN_TURN]);
  const jobs = new JobStore(env.state);
  const dir = jobs.dir(FACTORY_WORKSPACE, 'S-1');
  const read = async (): Promise<import('../src/jobs.js').Job> => (await jobs.read(FACTORY_WORKSPACE, 'S-1'))!;
  const parked = async (other?: string): Promise<import('../src/jobs.js').Job> => {
    await until('the park', async () => {
      const job = await jobs.read(FACTORY_WORKSPACE, 'S-1');
      return job?.state === 'waiting_limit' && job.paused?.at !== other;
    });
    return read();
  };
  const stopped = async (): Promise<import('../src/jobs.js').Job> => {
    await until('the stop', async () => (await jobs.read(FACTORY_WORKSPACE, 'S-1'))?.state === 'needs_human');
    return read();
  };
  // A login park: two minutes from its paused.at, retries counted with it last, its record parked
  // with the usual provider_limit, the slot and the queue held.
  const loginPark = async (job: import('../src/jobs.js').Job, retries: number): Promise<void> => {
    assert.deepEqual([job.limit?.provider, job.limit?.kind, job.paused?.from, job.paused?.step, job.error], ['claude', 'login', 'working', 'turn', undefined]);
    assert.equal(Date.parse(job.limit!.resets_at) - Date.parse(job.paused!.at), 2 * 60_000);
    assert.equal(job.login_retries?.length, retries);
    assert.equal(job.login_retries!.at(-1), job.paused!.at);
    const made = (await records(dir)).at(-1)!;
    assert.deepEqual([made.implementer.outcome, made.implementer.disposition, made.implementer.provider_limit], ['usage_limit', 'parked', { provider: 'claude', resets_at: job.limit!.resets_at }]);
    const queue = (await runCli(env, ['queue', 'list'])).stdout;
    assert.match(queue, /^running: 1$/m);
    assert.match(queue, /^usage limit: 1 parked job holds the queue, resets at /m);
  };
  // The reset due: once the parked runner exited, resets_at moved into the past in job.json and the
  // rule set again, which runs a pass of the run queue.
  const due = async (rule: string): Promise<void> => {
    await until('the parked runner to exit', async () => !(await exists(join(dir, 'runner.pid'))));
    const job = await read();
    await jobs.write({ ...job, limit: { ...job.limit!, resets_at: new Date(Date.now() - 1000).toISOString() } });
    const set = await runCli(env, ['queue', 'on-limit', rule]);
    assert.equal(set.code, 0, set.stderr);
  };
  // The last Implementer run: a new process resuming the job's session.
  const resumed = async (runs: number, session: string): Promise<void> => {
    const log = await fakeLog(env);
    assert.equal(log.length, runs);
    assert.equal(log.at(-1)!.sessionId, session);
    assert.ok(log.at(-1)!.argv.includes(`--resume=${session}`), 'the run resumes the job\'s session');
  };
  const minutesAgo = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: FACTORY_WORKSPACE, ticket: 'S-1' });
    // A usage limit keeps its route here too: its parsed reset, no kind, nothing counted.
    const limited = await parked();
    assert.deepEqual([limited.limit?.kind, limited.login_retries], [undefined, undefined]);
    assert.equal(Date.parse(limited.limit!.resets_at) - Date.parse(limited.paused!.at), 2 * 3600_000);
    const session = limited.session_id!;
    assert.equal(typeof session, 'string');
    assert.equal((await runCli(env, ['resume', FACTORY_WORKSPACE, 'S-1'])).code, 0);
    const first = await parked(limited.paused!.at);
    await loginPark(first, 1);
    await resumed(2, session);
    // resume-then-queue resumes it.
    await due('resume-then-queue');
    const second = await parked(first.paused!.at);
    await loginPark(second, 2);
    assert.deepEqual(second.login_retries, [first.paused!.at, second.paused!.at]);
    assert.equal(second.session_id, session);
    await resumed(3, session);
    // resume-only resumes it.
    await due('resume-only');
    const third = await parked(second.paused!.at);
    await loginPark(third, 3);
    await resumed(4, session);
    // wait marks the retry due and holds; Resume now keeps the history, so the fourth failure in the
    // window stops the job as an ordinary failed turn.
    await due('wait');
    await until('the retry to be due', async () => (await read()).limit?.reset_seen === true);
    assert.deepEqual([(await read()).state, (await read()).login_retries], ['waiting_limit', third.login_retries]);
    assert.equal((await runCli(env, ['resume', FACTORY_WORKSPACE, 'S-1'])).code, 0);
    const spent = await stopped();
    assert.deepEqual(spent.error, { code: 'session_failed', message: LOGIN_EXHAUSTED_MESSAGE });
    assert.deepEqual(spent.login_retries, third.login_retries);
    let made = (await records(dir)).at(-1)!;
    assert.deepEqual([made.implementer.outcome, made.implementer.disposition, made.implementer.provider_limit], ['execution_error', 'stopped', null]);
    await resumed(5, session);
    // Go on: the retries count again.
    const said = await runCli(env, ['say', FACTORY_WORKSPACE, 'S-1', 'Go on.']);
    assert.equal(said.code, 0, said.stderr);
    const renewed = await parked(third.paused!.at);
    await loginPark(renewed, 1);
    // Times older than 30 minutes no longer count at the next park.
    await until('the parked runner to exit', async () => !(await exists(join(dir, 'runner.pid'))));
    await jobs.write({ ...renewed, login_retries: [minutesAgo(45), minutesAgo(31), renewed.paused!.at] });
    await due('resume-then-queue');
    const expired = await parked(renewed.paused!.at);
    await loginPark(expired, 2);
    assert.deepEqual(expired.login_retries, [renewed.paused!.at, expired.paused!.at]);
    // Three in the window again: the next failure stops; Restart claims the job with none counted.
    await until('the parked runner to exit', async () => !(await exists(join(dir, 'runner.pid'))));
    await jobs.write({ ...expired, login_retries: [minutesAgo(3), minutesAgo(2), expired.paused!.at] });
    await due('resume-then-queue');
    assert.deepEqual((await stopped()).error, { code: 'session_failed', message: LOGIN_EXHAUSTED_MESSAGE });
    made = (await records(dir)).at(-1)!;
    assert.equal(made.implementer.outcome, 'execution_error');
    await until('the stopped runner to exit', async () => !(await exists(join(dir, 'runner.pid'))));
    const restarted = await runCli(env, ['restart', FACTORY_WORKSPACE, 'S-1']);
    assert.equal(restarted.code, 0, restarted.stdout + restarted.stderr);
    const fresh = await parked(expired.paused!.at);
    await loginPark(fresh, 1);
  } finally {
    await stop(served);
  }
}

test('an expired Claude login in the factory\'s workspace, classic engine: parks for two minutes holding the slot and the queue, goes on by itself on the same session three times per 30 minutes, then stops for the user; Go on and Restart count again', async () => {
  await loginScenario('runner-login-classic', {});
});

test('an expired Claude login in the factory\'s workspace, workflow engine: the same parks, resets, stop, Go on and Restart through the workflow\'s reset', async () => {
  await loginScenario('runner-login-workflow', WORKFLOW);
});

test('an expired Claude login outside the factory\'s workspace stops as an ordinary failed turn after an ordinary usage limit park; neither its token nor its credentials path is stored', async () => {
  const env = await newEnv('runner-login-app');
  const repo = await newRepo(env, 'runner-login-app-repo', false);
  await putTask(env, repo, 'A-1', 'Login elsewhere');
  const token = `sk-ant-oat01-${'Zq9x'.repeat(12)}`;
  // A relocated config directory whose name holds a space: the whole path goes.
  const credentials = join(env.home, 'claude config', '.credentials.json');
  await script(env, [LIMIT_TURN, { loginExpired: { append: ` Token ${token} read from ${credentials}` } }]);
  const jobs = new JobStore(env.state);
  const dir = jobs.dir('app', 'A-1');
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'A-1' });
    await until('the park', async () => (await jobs.read('app', 'A-1'))?.state === 'waiting_limit');
    const limited = (await jobs.read('app', 'A-1'))!;
    assert.deepEqual([limited.limit?.provider, limited.limit?.kind, limited.login_retries], ['claude', undefined, undefined]);
    assert.equal(Date.parse(limited.limit!.resets_at) - Date.parse(limited.paused!.at), 2 * 3600_000);
    assert.equal((await runCli(env, ['resume', 'app', 'A-1'])).code, 0);
    await until('the stop', async () => (await jobs.read('app', 'A-1'))?.state === 'needs_human');
    await until('the runner to exit', async () => !(await exists(join(dir, 'runner.pid'))));
  } finally {
    await stop(served);
  }
  const job = (await jobs.read('app', 'A-1'))!;
  assert.equal(job.error?.code, 'turn_failed');
  assert.match(job.error!.message, /^The turn ended with success: Failed to authenticate\. API Error: 401 OAuth token has expired\. .* Token \[redacted\] read from \[redacted\]$/);
  assert.deepEqual([job.limit, job.login_retries], [undefined, undefined]);
  const made = await records(dir);
  assert.deepEqual(made.map(brief), ['implementation/usage_limit/parked/1', 'implementation/execution_error/stopped/1']);
  const files = ['events.jsonl', 'job.json', 'runner.log', ...made.map((record) => record.ref.path)];
  for (const name of files) {
    const text = await readFile(join(dir, name), 'utf8');
    assert.ok(!text.includes(token), `${name} holds the token`);
    assert.ok(!text.includes(credentials), `${name} holds the credentials path`);
    assert.ok(!text.includes('claude config'), `${name} holds part of the credentials path`);
  }
  // The failed result reached events.jsonl, scrubbed.
  assert.match(await readFile(join(dir, 'events.jsonl'), 'utf8'), /OAuth token has expired\. [^"]* Token \[redacted\] read from \[redacted\]/);
});

test('fix rounds: a resumed session in a new runner has no USD baseline for its first turn; a fresh fix round\'s session starts from 0', async () => {
  for (const fresh of [false, true]) {
    const env = await newEnv(`runner-fix-${fresh ? 'fresh' : 'resume'}`, fresh ? { SF_FIX_SESSION: 'fresh' } : {});
    const repo = await newRepo(env, `runner-fix-${fresh ? 'fresh' : 'resume'}-repo`, false);
    await putTask(env, repo, 'F-1', 'Fix');
    await script(env, [{ write: { 'a.txt': 'a\n' }, costTotal: 0.25 }, { write: { 'a.txt': 'b\n' }, costTotal: 0.5 }]);
    const served = await serve(env);
    try {
      await call(served, 'start', { workspace: 'app', ticket: 'F-1' });
      await waitFor(served, 'F-1', 'awaiting_review', 1);
      // The first runner ends: the fix round runs in a new runner, which resumes or starts a session.
      await until('the first runner to end', async () => !(await exists(lockOf(env.state, 'F-1'))));
      await call(served, 'request_fix', { workspace: 'app', ticket: 'F-1', content: '1. a.txt: again.' });
      await waitFor(served, 'F-1', 'awaiting_review', 2);
    } finally {
      await stop(served);
    }
    const jobs = new JobStore(env.state);
    const made = await records(jobs.dir('app', 'F-1'));
    assert.deepEqual(made.map(brief), ['implementation/done/completed/1', 'implementation/done/completed/2']);
    assert.deepEqual(made.map((record) => record.metrics.cost_usd), [0.25, fresh ? 0.5 : null], fresh ? 'fresh' : 'resume');
    assert.deepEqual(await Promise.all([1, 2].map(async (n) => (await jobs.readMeta('app', 'F-1', n)).implementer_result)), made.map((record) => record.ref));
  }
});

test('reset while a turn runs: the archived directory holds the interrupted turn\'s record and no receipt; no job directory is made again', async () => {
  const env = await newEnv('runner-reset');
  const repo = await newRepo(env, 'runner-reset-repo', false);
  await putTask(env, repo, 'R-1', 'Reset');
  await script(env, [{ delayMs: 15_000, write: { 'late.txt': 'never\n' } }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'R-1' });
    await turnsStarted(env, 1);
    const reset = await runCli(env, ['reset', 'app', 'R-1']);
    assert.equal(reset.code, 0, reset.stderr);
    const archived = /^archived: (jobs\/app\/R-1\.\d{8}T\d{6}Z)$/m.exec(reset.stdout)![1]!;
    assert.deepEqual((await records(join(env.state, archived))).map(brief), ['implementation/interrupted/interrupted/1']);
    assert.equal(await exists(join(env.state, archived, ACTIVE_RECEIPT)), false);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(await exists(join(env.state, 'jobs', 'app', 'R-1')), false);
  } finally {
    await stop(served);
  }
});

test('a record that cannot be written (a job directory that is a link) leaves the classic routing as it is: the iteration is published, its Report and row name no record, and the gap is one line', async () => {
  const env = await newEnv('runner-gap');
  const repo = await newRepo(env, 'runner-gap-repo', false);
  await putTask(env, repo, 'G-1', 'Gap');
  await script(env, [{ write: { 'a.txt': 'a\n' }, text: 'first' }, { write: { 'b.txt': 'b\n' }, text: 'second' }]);
  const jobs = new JobStore(env.state);
  const dir = jobs.dir('app', 'G-1');
  let served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'G-1' });
    await waitFor(served, 'G-1', 'awaiting_review', 1);
  } finally {
    await stop(served);
  }
  const real = join(env.state, 'elsewhere-G-1');
  await rename(dir, real);
  await symlink(real, dir);
  served = await serve(env);
  try {
    const said = await runCli(env, ['say', 'app', 'G-1', 'more']);
    assert.equal(said.code, 0, said.stderr);
    const published = await waitFor(served, 'G-1', 'awaiting_review', 2);
    assert.match(published.report, /^second\n/);
  } finally {
    await stop(served);
  }
  assert.deepEqual((await records(real)).map(brief), ['implementation/done/completed/1']);
  assert.equal((await jobs.readMeta('app', 'G-1', 2)).implementer_result, undefined);
  const publish = (await rows(real)).filter((row) => row.action === 'publish');
  assert.equal(publish.length, 2);
  assert.equal(publish[1]!.results, undefined);
  assert.match(await readFile(join(real, 'runner.log'), 'utf8'), /review results: app\/G-1: implementer: an attempt's result could not be recorded; the classic outcome stands\n/);
});

test('the lock: refused while its owner lives, taken over when the owner is gone, released by its owner only', async () => {
  const dir = join(temp, 'locks');
  const path = join(dir, 'one.lock');
  const first = await tryLock(path);
  assert.ok('held' in first);
  assert.deepEqual(await tryLock(path), { owner: process.pid });
  assert.equal(await liveOwner(path), process.pid);
  await first.held.release();
  assert.equal(await exists(path), false);

  const dead = await deadPid();
  await writeFile(path, `${dead}\n`);
  assert.equal(await liveOwner(path), undefined);
  const taken = await tryLock(path);
  assert.ok('held' in taken);
  assert.equal((await readFile(path, 'utf8')).trim().split(' ')[0], String(process.pid));
  await taken.held.release();

  // A live pid that started after the lock was taken is a reused pid, not the owner.
  await writeFile(path, `${process.pid} 1\n`);
  assert.equal(await liveOwner(path), undefined);
  const reused = await tryLock(path);
  assert.ok('held' in reused);
  await reused.held.release();

  // A lock file without a pid (garbage, an empty file) has no live owner: it is stale and taken over.
  for (const garbage of ['not a pid\n', '']) {
    await writeFile(path, garbage);
    assert.equal(await liveOwner(path), undefined);
    const corrupt = await tryLock(path);
    assert.ok('held' in corrupt, JSON.stringify(garbage));
    assert.equal((await readFile(path, 'utf8')).trim().split(' ')[0], String(process.pid));
    await corrupt.held.release();
  }

  // withLock waits for the holder.
  const holder = await tryLock(path);
  assert.ok('held' in holder);
  const order: string[] = [];
  const waiting = withLock(path, async () => {
    order.push('second');
  }, 10);
  await new Promise((resolve) => setTimeout(resolve, 100));
  order.push('first');
  await holder.held.release();
  await waiting;
  assert.deepEqual(order, ['first', 'second']);
});

test('the queue: requests in order, a second runJob refused while one holds the job, the replies written, a request queued at the end taken', async () => {
  const dir = join(temp, 'queue-job');
  await mkdir(dir, { recursive: true });
  const requests: RunnerRequest[] = [{ kind: 'say', message: 'one' }, { kind: 'fix', content: 'two' }];
  const ids = [await enqueue(dir, requests[0]!), await enqueue(dir, requests[1]!)];
  assert.ok(await hasRequests(dir));
  const taken = [await takeRequest(dir), await takeRequest(dir), await takeRequest(dir)];
  assert.deepEqual(taken, [{ id: ids[0], request: requests[0] }, { id: ids[1], request: requests[1] }, undefined]);

  const applied: RunnerRequest[] = [];
  let resumed = 0;
  let late = false;
  let inner: Promise<unknown> | undefined;
  // What ran, in order: each recovery after a lock, before the requests that lock takes.
  const order: string[] = [];
  const work = {
    idle: true,
    async recover(): Promise<void> {
      order.push('recover');
    },
    async apply(request: RunnerRequest): Promise<unknown> {
      applied.push(request);
      order.push(request.kind);
      if (request.kind === 'say' && request.message === 'refused') {
        const { FactoryError } = await import('../src/errors.js');
        throw new FactoryError('invalid_state', 'not now');
      }
      return { applied: applied.length };
    },
    async resume(): Promise<void> {
      resumed += 1;
      // A second runner of the same job is refused while this one holds it.
      inner = runJob(dir, work).then(() => 'ran', (error: Error & { code?: string }) => error.code);
    },
    async stop(): Promise<void> {},
  };
  const first = await enqueue(dir, { kind: 'say', message: 'hello' });
  const refused = await enqueue(dir, { kind: 'say', message: 'refused' });
  await runJob(dir, work, {
    pollMs: 10,
    // A request queued while the runner lets go of the job: it takes the job again and answers it.
    settle: async () => {
      if (!late) {
        late = true;
        await enqueue(dir, { kind: 'review' });
      }
    },
  });
  assert.equal(await inner, 'runner_running');
  assert.equal(resumed, 1);
  // The Say taken above and never applied (a runner that stopped before it ran) is put back and
  // applied first, once; the refused one is retired with its reply.
  assert.deepEqual(applied, [{ kind: 'say', message: 'one' }, { kind: 'say', message: 'hello' }, { kind: 'say', message: 'refused' }, { kind: 'review' }]);
  // The lock taken twice: a recovery after each, before the first request each takes.
  assert.deepEqual(order, ['recover', 'say', 'say', 'say', 'recover', 'review']);
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'replies', `${first}.json`), 'utf8')), { ok: true, result: { applied: 2 } });
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'replies', `${refused}.json`), 'utf8')), { ok: false, error: { code: 'invalid_state', message: 'not now' } });
  assert.equal(await hasRequests(dir), false);
  assert.equal(await exists(join(dir, 'runner.pid')), false);
});

test('a Say taken off the queue is held (mode 0600, never taken twice) with its bytes\' SHA-256 until retired; put back, it is taken once more under its own ID', async () => {
  const env = await newEnv('runner-held-say');
  const dir = join(env.state, 'jobs', 'app', 'H-1');
  await mkdir(dir, { recursive: true });
  const id = await enqueue(dir, { kind: 'say', message: 'Tell it.' });
  const other = await enqueue(dir, { kind: 'review' });
  assert.deepEqual(await takeRequest(dir), { id, request: { kind: 'say', message: 'Tell it.' } });
  const held = await heldSay(dir, id);
  assert.deepEqual(held, { request_id: id, sha256: createHash('sha256').update(JSON.stringify({ kind: 'say', message: 'Tell it.' })).digest('hex'), message: 'Tell it.', kind: 'say' });
  assert.equal((await stat(join(dir, 'queue', `.say-${id}.json`))).mode & 0o777, 0o600);
  // Held, it is not taken again: the next request is the review, removed as it is taken.
  assert.deepEqual(await takeRequest(dir), { id: other, request: { kind: 'review' } });
  assert.equal(await takeRequest(dir), undefined);
  assert.deepEqual(await heldSays(dir), [id]);
  await requeueSay(dir, id);
  assert.deepEqual([await heldSays(dir), (await takeRequest(dir))?.id], [[], id]);
  await retireSay(dir, id);
  assert.deepEqual([await heldSays(dir), await heldSay(dir, id), await hasRequests(dir)], [[], undefined, false]);
  // A quick fix is held alike, and goes back on the queue as the quick fix it is.
  const quick = await enqueue(dir, { kind: 'quick_fix', message: 'Fix it.' });
  await takeRequest(dir);
  const { message, kind } = (await heldSay(dir, quick))!;
  assert.deepEqual([await heldSays(dir), message, kind], [[quick], 'Fix it.', 'quick_fix']);
  await requeueSay(dir, quick);
  assert.deepEqual(await takeRequest(dir), { id: quick, request: { kind: 'quick_fix', message: 'Fix it.' } });
});

test('a held Say counts as delivered only by its own marker (its request\'s ID, a continuation\'s ID too when bound) in a user prompt the session ran, never by its text; an earlier runner\'s undelivered Say goes back on the queue and is applied once under its own ID, a delivered one is retired', async () => {
  const env = await newEnv('runner-say-delivered');
  const dir = join(env.state, 'jobs', 'app', 'D-1');
  await mkdir(dir, { recursive: true });
  const id = await enqueue(dir, { kind: 'say', message: 'Fix the parser.' });
  await takeRequest(dir);
  const sha256 = (await heldSay(dir, id))!.sha256;
  const queuedAt = Number(id.slice(0, 15));
  const prompt = (text: string, say?: string, by = 'user'): string => `${JSON.stringify({ ts: new Date(queuedAt + 5).toISOString(), iteration: 2, prompt: `${text}\n\nThe factory's rules.`, by, ...(say !== undefined ? { say } : {}) })}\n`;
  const ran = `${JSON.stringify({ ts: new Date(queuedAt + 20).toISOString(), iteration: 2, message: { type: 'system', subtype: 'init' } })}\n`;
  // Its very text without its marker, its marker written in the text, another request's marker, its
  // marker on a factory prompt, a cut-off line: none, even with the session's message after them.
  await writeFile(join(dir, 'events.jsonl'), prompt('Fix the parser.') + prompt(`Fix the parser.\n\n${sayMarker(id, undefined)}`) + prompt('Fix the parser.', sayMarker('000000000000001-000000001-00000000', undefined))
    + prompt('Fix the parser.', sayMarker(id, undefined), 'factory') + `{"by":"user","prompt":"Fix the parser.","say":"${sayMarker(id, undefined)}\n` + ran);
  assert.equal(await sayDelivered(dir, id), false);
  // An earlier runner left it held and undelivered: this runner puts it back and applies it once,
  // under its own ID (the marker the prompt it hands on carries).
  const taken: Array<[RunnerRequest, string | undefined]> = [];
  const work = { idle: true, apply: async (request: RunnerRequest) => void taken.push([request, sayScope.getStore()]), resume: async () => undefined, recover: async () => undefined, stop: async () => undefined };
  await runJob(dir, work);
  assert.deepEqual(taken, [[{ kind: 'say', message: 'Fix the parser.' }, id]]);
  // This runner handed it on, undelivered: still held, never put back twice.
  assert.deepEqual(await heldSays(dir), [id]);
  // Its own marker, but the session never ran the turn (a cut right after the prompt record): not yet.
  await writeFile(join(dir, 'events.jsonl'), prompt('Fix the parser.', sayMarker(id, 'command:say:A')), { flag: 'a' });
  assert.equal(await sayDelivered(dir, id), false);
  await writeFile(join(dir, 'events.jsonl'), ran, { flag: 'a' });
  // Sent by continuation A: its evidence for A (and for the request), never for another continuation or changed bytes.
  assert.deepEqual([await sayDelivered(dir, id), await sayDelivered(dir, id, { sha256, continuation: 'command:say:A' }), await sayDelivered(dir, id, { sha256, continuation: 'command:say:B' }),
    await sayDelivered(dir, id, { sha256: '0'.repeat(64), continuation: 'command:say:A' })], [true, true, false, false]);
  // Delivered: the next runner retires it (its bytes kept as the proof) and takes nothing.
  await runJob(dir, work);
  assert.deepEqual([taken.length, await heldSays(dir), await sayDelivered(dir, id, { sha256, continuation: 'command:say:A' })], [1, [], true]);
});

test('a journal-bound Say is delivered only by an answer of its marked prompt\'s own attempt: an assistant message without error or a successful result; never an initialization, a tool result, an error, another or a follow-up attempt\'s message, changed or missing bytes; or by that attempt\'s own record of a park after a message of the provider; legacy evidence stands on logs without attempt', async () => {
  const env = await newEnv('runner-say-journal');
  const dir = join(env.state, 'jobs', 'app', 'J-1');
  await mkdir(dir, { recursive: true });
  const id = await enqueue(dir, { kind: 'say', message: 'Fix the parser.' });
  await takeRequest(dir);
  const sha256 = (await heldSay(dir, id))!.sha256;
  const key = 'command:say:20261212T100000000Z-0000000a';
  const bound = { sha256, continuation: key, journal: true };
  const line = (value: Record<string, unknown>): string => `${JSON.stringify({ ts: now(), iteration: 2, ...value })}\n`;
  const prompt = (attempt?: string): string => line({ prompt: 'Fix the parser.', by: 'user', say: sayMarker(id, key), ...(attempt !== undefined ? { attempt } : {}) });
  const message = (value: Record<string, unknown>, attempt?: string): string => line({ message: value, ...(attempt !== undefined ? { attempt } : {}) });
  const A = '20261212T100001000Z-0000000a';
  const B = '20261212T100002000Z-0000000b';
  const expect = async (events: string, journal: boolean, legacy: boolean, why: string): Promise<void> => {
    await writeFile(join(dir, 'events.jsonl'), events);
    assert.deepEqual([await sayDelivered(dir, id, bound), await sayDelivered(dir, id, { sha256, continuation: key })], [journal, legacy], why);
  };
  await expect(prompt(A) + message({ type: 'system', subtype: 'init' }, A), false, true, 'an initialization answers nothing');
  await expect(prompt(A) + message({ type: 'user', message: { content: [{ type: 'tool_result' }] } }, A), false, true, 'a tool result answers nothing');
  await expect(prompt(A) + message({ type: 'assistant', error: 'rate_limit', message: { content: [] } }, A), false, true, 'an assistant error answers nothing');
  await expect(prompt(A) + message({ type: 'result', subtype: 'error_during_execution', is_error: true }, A), false, true, 'a failed result answers nothing');
  await expect(prompt(A) + message({ type: 'result', subtype: 'success', is_error: true }, A), false, true, 'a success flagged as an error answers nothing');
  await expect(prompt(A) + message({ type: 'assistant', message: { content: [] } }, B), false, true, 'another attempt\'s answer (a follow-up turn) is not its own');
  await expect(prompt(A) + message({ type: 'assistant', message: { content: [] } }), false, true, 'an answer without attempt is no attempt\'s');
  await expect(prompt() + message({ type: 'assistant', message: { content: [] } }), false, true, 'legacy evidence: a log without attempt stands only for an unbound Say');
  await expect(message({ type: 'assistant', message: { content: [] } }, A) + prompt(A), false, false, 'an answer before the prompt answers nothing');
  await expect(prompt(A) + message({ type: 'assistant', message: { content: [] } }, A), true, true, 'its own attempt\'s assistant message');
  await expect(prompt(A) + message({ type: 'result', subtype: 'success', is_error: false }, A), true, true, 'its own attempt\'s successful result');
  // A redelivery: the same marker on a fresh attempt; the interrupted attempt proved nothing, the new one does.
  await expect(prompt(A) + message({ type: 'system', subtype: 'init' }, A) + prompt(B) + message({ type: 'assistant', message: { content: [] } }, B), true, true, 'the redelivered attempt answered');
  // A turn that parked before it answered: its own record says so, and a message of the provider came after the prompt.
  const recorded = async (attempt: string, limited: boolean): Promise<string> => {
    const turn = { attempt, startedAt: now(), continued: 0, stalls: 0, end: { kind: 'failed', code: 'turn_failed', message: 'It ended.' }, result: undefined, model: undefined, costUsd: null } as const;
    const { path } = await recordImplementerResult(dir, turnResult(turn, { iteration: 2, kind: 'implementation', endedAt: now(), model: undefined, ...(limited ? { limit: { resets_at: now() } } : {}) }, { freeText: (text) => text }));
    return join(dir, path);
  };
  const init = { type: 'system', subtype: 'init' };
  const refused = { type: 'result', subtype: 'error_during_execution', is_error: true };
  const notStarted = { ...refused, startup_failure_reason: 'sandbox_required_unavailable' };
  const other = await recorded(B, true);
  await expect(prompt(A) + message(init, A) + message(refused, A), false, true, 'another attempt\'s park is not its own');
  await expect(prompt(A) + message(init, A) + message(refused, B), false, true, 'nor with that attempt\'s message');
  const own = join(dir, `implementer.result-${A}.json`);
  await copyFile(other, own);
  await expect(prompt(A) + message(refused, A), false, true, 'its own file with another attempt\'s record');
  await writeFile(own, '{"schema_version":1,"implementer":{"disposition":"parked"');
  await expect(prompt(A) + message(refused, A), false, true, 'a record cut off');
  await writeFile(own, JSON.stringify({ attempt: A, implementer: { disposition: 'parked' } }));
  await expect(prompt(A) + message(refused, A), false, true, 'a record that is none');
  await rm(own);
  await recorded(A, false);
  await expect(prompt(A) + message(init, A) + message(refused, A), false, true, 'its own record of a turn that stopped');
  await rm(own);
  await recorded(A, true);
  await expect(prompt(A) + message(refused, A), true, true, 'its own park after the provider refused the request');
  await expect(prompt(A) + message(init, A), true, true, 'its own park after the provider\'s first message');
  await expect(prompt(A) + message(notStarted, A), false, true, 'its own park with only the report that the agent could not start');
  await expect(prompt(A), false, false, 'its own park with no message');
  await expect(prompt(A) + message(refused, B) + message(refused), false, true, 'its own park with other turns\' messages alone');
  await expect(message(refused, A) + prompt(A), false, false, 'its own park with a message before the prompt alone');
  // Bytes no longer those bound, or gone: nothing, even with its answer.
  await writeFile(join(dir, 'events.jsonl'), prompt(A) + message({ type: 'assistant', message: { content: [] } }, A));
  assert.equal(await sayDelivered(dir, id, { ...bound, sha256: '0'.repeat(64) }), false);
  await rm(join(dir, 'queue', `.say-${id}.json`));
  assert.equal(await sayDelivered(dir, id, bound), false);
});

test('the runner retires a held Say by its journal binding (RunnerWork.sayBinding): undelivered by the journal\'s evidence it goes back on the queue; a binding check that fails keeps it held; delivered it is retired', async () => {
  const env = await newEnv('runner-say-binding');
  const dir = join(env.state, 'jobs', 'app', 'J-2');
  await mkdir(dir, { recursive: true });
  const id = await enqueue(dir, { kind: 'say', message: 'Fix it.' });
  await takeRequest(dir);
  const sha256 = (await heldSay(dir, id))!.sha256;
  const key = 'command:say:20261212T100000000Z-0000000b';
  const A = '20261212T100001000Z-0000000a';
  // Legacy evidence alone (a message without attempt after the marked prompt): enough for an unbound Say, not for a bound one.
  await writeFile(join(dir, 'events.jsonl'), `${JSON.stringify({ ts: now(), iteration: 2, prompt: 'Fix it.', by: 'user', say: sayMarker(id, key), attempt: A })}\n${JSON.stringify({ ts: now(), iteration: 2, message: { type: 'assistant', message: { content: [] } } })}\n`);
  let binding: () => Promise<{ sha256: string; continuation: string } | undefined> = async () => { throw new FactoryError('workflow_recovery_invalid', 'Workflow recovery data is missing or invalid.'); };
  const work = { idle: true, apply: async () => undefined, resume: async () => undefined, recover: async () => undefined, stop: async () => undefined, sayBinding: () => binding() };
  const original = console.error;
  console.error = () => undefined;
  try {
    await runJob(dir, work);
  } finally {
    console.error = original;
  }
  assert.deepEqual(await heldSays(dir), [id], 'a failed binding check keeps it held');
  binding = async () => ({ sha256, continuation: key });
  const taken: RunnerRequest[] = [];
  await runJob(dir, { ...work, apply: async (request: RunnerRequest) => void taken.push(request) });
  assert.deepEqual(taken, [{ kind: 'say', message: 'Fix it.' }], 'undelivered by its journal\'s evidence, it went back on the queue and was applied once');
  await writeFile(join(dir, 'events.jsonl'), `${JSON.stringify({ ts: now(), iteration: 2, message: { type: 'assistant', message: { content: [] } }, attempt: A })}\n`, { flag: 'a' });
  await runJob(dir, { ...work, apply: async (request: RunnerRequest) => void taken.push(request) });
  assert.deepEqual([taken.length, await heldSays(dir), (await readdir(join(dir, 'queue'))).includes(`.said-${id}.json`)], [1, [], true]);
});

test('a refused Say is retired only when no journal binds it: a binding check that fails, or an unfinished journal that binds it, keeps its request held; an unbound one is retired with its reply', async () => {
  const env = await newEnv('runner-say-refused');
  const dir = join(env.state, 'jobs', 'app', 'J-3');
  await mkdir(dir, { recursive: true });
  const key = 'command:say:20261212T100000000Z-0000000c';
  let binding: (id: string) => Promise<{ sha256: string; continuation: string } | undefined> = async () => { throw new FactoryError('workflow_recovery_invalid', 'Workflow recovery data is missing or invalid.'); };
  const work = {
    idle: true,
    apply: async (): Promise<unknown> => { throw new FactoryError('invalid_state', 'not now'); },
    resume: async () => undefined,
    recover: async () => undefined,
    stop: async () => undefined,
    sayBinding: (id: string) => binding(id),
  };
  const original = console.error;
  console.error = () => undefined;
  try {
    // Its binding check fails (the checkpoint is invalid): refused, yet held.
    const invalid = await enqueue(dir, { kind: 'say', message: 'Fix it.' });
    await runJob(dir, work);
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'replies', `${invalid}.json`), 'utf8')), { ok: false, error: { code: 'invalid_state', message: 'not now' } });
    assert.deepEqual(await heldSays(dir), [invalid], 'a failed binding check keeps it held');
    // Its unfinished journal binds it (a requeued Say taken and refused again): held.
    binding = async (id) => (id === invalid ? { sha256: (await heldSay(dir, id))!.sha256, continuation: key } : undefined);
    await runJob(dir, work);
    assert.deepEqual(await heldSays(dir), [invalid], 'a journal that binds it keeps it held');
    // No journal binds it: an explicit refusal delivered nothing, retired.
    const unbound = await enqueue(dir, { kind: 'say', message: 'Look again.' });
    await runJob(dir, work);
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'replies', `${unbound}.json`), 'utf8')), { ok: false, error: { code: 'invalid_state', message: 'not now' } });
    assert.deepEqual(await heldSays(dir), [invalid], 'the unbound refused Say is retired; the bound one stays held');
  } finally {
    console.error = original;
  }
});

test('a recovery that throws is logged and the loop goes on: the queued request is answered and the lock released', async (t) => {
  const dir = join(temp, 'recover-throws');
  await mkdir(dir, { recursive: true });
  const logged: unknown[] = [];
  t.mock.method(console, 'error', (error: unknown) => void logged.push(error));
  const id = await enqueue(dir, { kind: 'say', message: 'still answered' });
  const work = {
    idle: true,
    recover: async (): Promise<void> => {
      throw new FactoryError('checkpoint_conflict', 'The checkpoint has changed.');
    },
    apply: async (request: RunnerRequest): Promise<unknown> => ({ applied: request.kind }),
    resume: async (): Promise<void> => undefined,
    stop: async (): Promise<void> => undefined,
  };
  await runJob(dir, work, { pollMs: 10 });
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'replies', `${id}.json`), 'utf8')), { ok: true, result: { applied: 'say' } });
  assert.ok(logged.some((error) => error instanceof FactoryError && error.code === 'checkpoint_conflict'));
  assert.equal(await exists(join(dir, 'runner.pid')), false);
});

test('a request no runner takes fails after three launches instead of launching again and again; a reset job takes no request', async () => {
  const state = join(temp, 'launch-state');
  const jobs = new JobStore(state);
  await mkdir(jobs.dir('app', 'L-1'), { recursive: true });
  let launches = 0;
  // A runner that ends at once without taking anything (a broken installation).
  const runners = new Runners(jobs, () => {
    launches += 1;
    return spawn(process.execPath, ['-e', '']);
  });
  const id = await runners.queue('app', 'L-1', { kind: 'say', message: 'x' });
  await assert.rejects(runners.reply('app', 'L-1', id), { code: 'runner_failed', message: /ended 3 times without taking the request/ });
  assert.equal(launches, 3);
  assert.equal(await hasRequests(jobs.dir('app', 'L-1')), false);
  await assert.rejects(enqueue(jobs.dir('app', 'GONE-1'), { kind: 'review' }), { code: 'job_not_found' });
  assert.equal(await exists(jobs.dir('app', 'GONE-1')), false);
});

// A job folder with a frozen two-step workflow.
async function workflowJob(name: string): Promise<string> {
  const dir = join(temp, name);
  const template = {
    schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { think: { executor: 'claude', handler: 'think' } } },
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'a', executor: 'claude', action: 'think' }, { id: 'b', executor: 'claude', action: 'think' }] },
  };
  const workflow = buildWorkflow('mini', JSON.stringify(template)).workflow;
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
  await writeWorkflowSnapshot(dir, Buffer.from(JSON.stringify({ digest: workflowSnapshotDigest(payload), payload })));
  return dir;
}

const isCode = (code: string) => (error: unknown): boolean => error instanceof FactoryError && error.code === code;

// A workflow job at decision_requested with one infrastructure request (its evidence given), its
// runner lock held by the test.
async function followedJob(name: string, evidence: Array<{ path: string; sha256: string }> = []) {
  const jobs = new JobStore(join(temp, name));
  const created = '2026-12-12T09:00:00.000Z';
  const job = {
    workspace: 'app', ticket: 'C-1', branch: 'C-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null,
    prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, state: 'needs_human', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
    created_at: created, updated_at: created, mr: null, engine: 'workflow', error: { code: 'decision_requested', message: 'Waiting.' },
  } as unknown as Job;
  await jobs.write(job);
  const dir = jobs.dir('app', 'C-1');
  const template = {
    schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { think: { executor: 'claude', handler: 'think' } } },
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'a', executor: 'claude', action: 'think' }] },
  };
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow: buildWorkflow('mini', JSON.stringify(template)).workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
  const digest = workflowSnapshotDigest(payload);
  await writeWorkflowSnapshot(dir, Buffer.from(JSON.stringify({ digest, payload })));
  const held = await tryLock(lockPath(dir));
  assert.ok('held' in held);
  const store = new WorkflowCheckpointStore(dir, job, new Redactor({ cwd: dir, env: {}, secrets: [] }));
  await store.initialize({ stepId: 'a', attempt: null, iterations: 0, edgeUses: {} }, { facts: {}, results: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, now: 0, edgeCapSettings: {} });
  const fields = { workspace: 'app', ticket: 'C-1', created_at: created, snapshot_digest: digest, origin: { step_id: 'a', attempt: null, iterations: 0 }, cause: { kind: 'infrastructure' as const, code: 'tests_unavailable' as const } };
  const request = {
    schema_version: 1 as const, id: requestId(fields), ...fields, category: 'infrastructure_error' as const, binding: 'infra', mode: 'propose' as const,
    offers: [{ action: 'retry', handler: 'retry', payload: { type: 'null' as const } }], evidence, requested_at: created, stop_code: 'tests_unavailable',
  };
  await store.stageDecisionRequest(request);
  return { jobs, job, dir, created, digest, held: held.held, store, request };
}

// A followed job whose request's evidence (proof, at path in its folder) the arbiter proposed Retry
// for, its urgent batch frozen: pending.
async function pendingBatch(name: string, path: string) {
  const proof = Buffer.from('{"proof":1}\n');
  const current = await followedJob(name, [{ path, sha256: createHash('sha256').update(proof).digest('hex') }]);
  await mkdir(join(current.dir, path, '..'), { recursive: true });
  await writeFile(join(current.dir, path), proof);
  const { created, request, store } = current;
  const candidate = { decision: 'resolve' as const, action: 'retry', payload: null, reason: 'Retry it.', assessments: [] };
  await store.amend((next) => {
    next.arbitrations = { [request.id]: { schema_version: 1, request_id: request.id, attempts: [{
      n: 1, version: ARBITER_RULES_VERSION, receipt: { created_at: created, request_id: request.id, snapshot_digest: current.digest, head: null, vendor: 'codex' }, model: null, effort: null,
      started_at: created, ended_at: created, outcome: 'proposed', candidate, reason: candidate.reason, usage: { codex_tokens: 10 }, resolution: null,
    }] } };
    return true;
  });
  const members = [{ request_id: request.id, head: null, action: 'retry', payload: null, reason: 'Retry it.', evidence: request.evidence, attempt: 1, vendor: 'codex' as const }];
  const batchFields = { workspace: 'app', ticket: 'C-1', created_at: created, snapshot_digest: current.digest, kind: 'urgent' as const, manual: false, members };
  const id = batchId(batchFields);
  await store.stageDecisionBatch({ schema_version: 1, id, ...batchFields, frozen_at: created, receipt: null });
  const disposition = async () => (await readWorkflowConfirmation(current.jobs, current.job))?.batches.map((batch) => batch.disposition);
  assert.deepEqual(await disposition(), ['pending']);
  return { ...current, id, disposition };
}

test('followJobs: what evidenceIntact refuses is seen without a checkpoint write: a second hard link to the evidence file, or a folder on its path put back as a symbolic link to it (the file itself unchanged); each turns the batch stale with one onCheckpoint', async () => {
  const pauseFor = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  const layouts: Array<[string, (dir: string) => Promise<void>]> = [
    ['hard link', (dir) => link(join(dir, 'proof', 'evidence.json'), join(dir, 'second-link.json'))],
    ['folder link', async (dir) => {
      await rename(join(dir, 'proof'), join(dir, 'real-proof'));
      await symlink('real-proof', join(dir, 'proof'));
    }],
  ];
  for (const [name, change] of layouts) {
    const current = await pendingBatch(`follow-${name.replace(' ', '-')}`, 'proof/evidence.json');
    const checkpoints: string[] = [];
    const followed = followJobs(current.jobs, () => undefined, 100, { watch: false, onCheckpoint: (workspace, ticket) => checkpoints.push(`${workspace}/${ticket}`) });
    try {
      await pauseFor(300);
      assert.deepEqual(checkpoints, [], name);
      const bytes = await readFile(join(current.dir, CHECKPOINT_FILE));
      await change(current.dir);
      await pauseFor(400);
      assert.deepEqual([checkpoints, await current.disposition(), (await readFile(join(current.dir, CHECKPOINT_FILE))).equals(bytes)], [['app/C-1'], ['stale'], true], name);
    } finally {
      followed.close();
      await current.held.release();
    }
  }
});

test('followJobs: a view that fails to read from the first look on is news once it reads (job.json the same): one onCheckpoint', { skip: process.getuid?.() === 0 ? 'root reads anything' : false }, async () => {
  const current = await pendingBatch('follow-first-failed', 'evidence.json');
  await chmod(join(current.dir, CHECKPOINT_FILE), 0o000);
  const checkpoints: string[] = [];
  const pauseFor = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  const followed = followJobs(current.jobs, () => undefined, 100, { watch: false, onCheckpoint: (workspace, ticket) => checkpoints.push(`${workspace}/${ticket}`) });
  try {
    await pauseFor(400);
    assert.deepEqual(checkpoints, [], 'a failed read is no view change');
    await chmod(join(current.dir, CHECKPOINT_FILE), 0o600);
    await pauseFor(400);
    assert.deepEqual([checkpoints, await current.disposition()], [['app/C-1'], ['pending']]);
  } finally {
    followed.close();
    await current.held.release();
  }
});

test('followJobs: an evidence file changed alone (no checkpoint write) turns a pending batch stale, seen at the next look; a view that fails to read calls nothing and is read again until it reads', { skip: process.getuid?.() === 0 ? 'root reads anything' : false }, async () => {
  const current = await pendingBatch('follow-evidence', 'evidence.json');
  const { dir, created, id, disposition } = current;
  const checkpoints: string[] = [];
  const pauseFor = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  const followed = followJobs(current.jobs, () => undefined, 100, { watch: false, onCheckpoint: (workspace, ticket) => checkpoints.push(`${workspace}/${ticket}`) });
  try {
    await pauseFor(400);
    assert.deepEqual(checkpoints, []);
    // The evidence rewritten, the checkpoint untouched: the batch shows stale, one onCheckpoint.
    await writeFile(join(dir, 'evidence.json'), '{"proof":2}\n');
    await pauseFor(400);
    assert.deepEqual([checkpoints, await disposition()], [['app/C-1'], ['stale']]);
    // The checkpoint replaced at once by an unreadable one holding the batch answered No (made on a copy of the job's folder).
    const scratch = join(temp, 'follow-evidence-scratch');
    await cp(dir, scratch, { recursive: true, filter: (path) => basename(path) !== basename(lockPath(dir)) });
    const scratchHeld = await tryLock(lockPath(scratch));
    assert.ok('held' in scratchHeld);
    await new WorkflowCheckpointStore(scratch, current.job, new Redactor({ cwd: scratch, env: {}, secrets: [] })).answerDecisionBatch(id, 'no', created);
    await scratchHeld.held.release();
    await writeFile(join(dir, 'unreadable.tmp'), await readFile(join(scratch, CHECKPOINT_FILE)), { mode: 0o000 });
    await rename(join(dir, 'unreadable.tmp'), join(dir, CHECKPOINT_FILE));
    await pauseFor(400);
    assert.deepEqual(checkpoints, ['app/C-1'], 'a failed read is no view change');
    // Readable again (its inode, time and size the same): read again, the answer seen once.
    await chmod(join(dir, CHECKPOINT_FILE), 0o600);
    await pauseFor(400);
    assert.deepEqual([checkpoints, await disposition()], [['app/C-1', 'app/C-1'], ['no']]);
  } finally {
    followed.close();
    await current.held.release();
  }
});

// The job store a follower reads, whose looks can be held at their start (its jobs.list): hold()
// resolves once the next look waits there, when no look is midway (they run one at a time); release()
// lets it go on. Changes made while it waits are all seen by that one look.
function heldLooks(jobs: JobStore): { jobs: JobStore; hold(): Promise<void>; release(): void } {
  let gate: Promise<void> | undefined;
  let open = (): void => undefined;
  let waiting = (): void => undefined;
  const list = async (): ReturnType<JobStore['list']> => {
    if (gate !== undefined) {
      waiting();
      await gate;
    }
    return jobs.list();
  };
  const store = new Proxy(jobs, {
    get: (target, property) => {
      if (property === 'list') {
        return list;
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {
    jobs: store,
    hold: () => {
      gate = new Promise((resolve) => (open = resolve));
      return new Promise((resolve) => (waiting = resolve));
    },
    release: () => {
      gate = undefined;
      open();
    },
  };
}

test('followJobs: a checkpoint-only change of a job\'s confirmation view calls onCheckpoint once; an unchanged view (another checkpoint write) none; a job.json change in the same look goes to the listener alone', async () => {
  const { jobs, job, created, digest, held, store, request } = await followedJob('follow-checkpoint');
  const seen: string[] = [];
  const checkpoints: string[] = [];
  const pauseFor = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  const looks = heldLooks(jobs);
  const followed = followJobs(looks.jobs, (changed) => seen.push(`${changed.ticket} ${changed.state}`), 100, { watch: false, onCheckpoint: (workspace, ticket) => checkpoints.push(`${workspace}/${ticket}`) });
  try {
    await pauseFor(400);
    assert.deepEqual([seen, checkpoints], [[], []]);
    // Another checkpoint write that leaves the view as it was (a session recorded): nothing.
    await store.amend((next) => (next.context.facts = { probe: true }, true));
    await pauseFor(400);
    assert.deepEqual([seen, checkpoints], [[], []]);
    // A batch frozen, job.json untouched: one onCheckpoint, no listener call.
    const members = [{ request_id: request.id, head: null, action: 'retry', payload: null, reason: 'Retry it.', evidence: [], attempt: 1, vendor: 'codex' as const }];
    const batchFields = { workspace: 'app', ticket: 'C-1', created_at: created, snapshot_digest: digest, kind: 'urgent' as const, manual: false, members };
    await store.stageDecisionBatch({ schema_version: 1, id: batchId(batchFields), ...batchFields, frozen_at: created, receipt: null });
    await pauseFor(400);
    assert.deepEqual([seen, checkpoints], [[], ['app/C-1']]);
    // job.json and the view changed in one look (the batch answered No): the listener alone (it refreshes the job anyway).
    // The follower's next look held at its start while both are written, so no look falls between the two writes.
    await looks.hold();
    await store.answerDecisionBatch(batchId(batchFields), 'no', created);
    await jobs.write({ ...job, updated_at: '2026-12-12T09:01:00.000Z' });
    looks.release();
    await pauseFor(400);
    assert.deepEqual([seen, checkpoints], [['C-1 needs_human'], ['app/C-1']]);
  } finally {
    followed.close();
    await held.release();
  }
});

test('followJobs: a correction recorded on a finished job (its applied dispute corrected after the abort) adds a manual follow-up: one onCheckpoint, no listener call', async () => {
  const { jobs, job, created, digest, held, store } = await followedJob('follow-finished');
  await jobs.write({ ...job, state: 'aborted', error: undefined } as unknown as Job);
  // An applied reviewer dispute: answered, consumed and carried out before the job finished.
  const fields = { workspace: 'app', ticket: 'C-1', created_at: created, snapshot_digest: digest, origin: { step_id: 'a', attempt: null, iterations: 1 }, cause: { kind: 'dispute' as const, code: 'escalated' as const, ledger_ids: ['R1'] } };
  const dispute = {
    schema_version: 1 as const, id: requestId(fields), ...fields, category: 'reviewer_dispute' as const, binding: 'disputes', mode: 'human' as const,
    offers: [{ action: 'rerun', handler: 'rerun_review', payload: { type: 'null' as const } }], evidence: [], requested_at: created, stop_code: 'escalated',
  };
  await store.stageDecisionRequest(dispute);
  const { resolution: applied } = await store.resolveDecisionRequest({ requestId: dispute.id, priorHead: null, action: 'rerun', payload: null, actor: 'user', at: created, reason: 'Rerun.' });
  await store.consumeDecisionResolution(dispute.id, applied.id);
  await store.markDecisionContinued(dispute.id);
  const seen: string[] = [];
  const checkpoints: string[] = [];
  const pauseFor = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  const followed = followJobs(jobs, (changed) => seen.push(`${changed.ticket} ${changed.state}`), 100, { watch: false, onCheckpoint: (workspace, ticket) => checkpoints.push(`${workspace}/${ticket}`) });
  try {
    await pauseFor(400);
    assert.deepEqual([seen, checkpoints], [[], []]);
    const { resolution: correction } = await store.resolveDecisionRequest({ requestId: dispute.id, priorHead: applied.id, action: 'rerun', payload: null, actor: 'user', at: created, reason: 'It was wrong.' });
    await pauseFor(400);
    const finished = (await jobs.read('app', 'C-1'))!;
    assert.deepEqual([seen, checkpoints, (await readWorkflowConfirmation(jobs, finished))?.manual_follow_up], [[], ['app/C-1'], [correction.id]]);
  } finally {
    followed.close();
    await held.release();
  }
});

test('the checkpoint is the runner\'s: two allocations of one position in one resume commit one; a second runner, no lock and a live foreign owner change no byte', async () => {
  const dir = await workflowJob('checkpoint-race');
  const scrub = new Redactor({ cwd: dir, env: {}, secrets: [] });
  const job = { workspace: 'app', ticket: 'C-1', created_at: '2026-12-12T09:00:00.000Z' };
  const [one, two] = [new WorkflowCheckpointStore(dir, job, scrub), new WorkflowCheckpointStore(dir, job, scrub)];
  const path = join(dir, CHECKPOINT_FILE);
  const position = { stepId: 'a', attempt: null, iterations: 0, edgeUses: {} };
  let settled: PromiseSettledResult<unknown>[] = [];
  let winner = '';
  let second: unknown;
  const work = {
    idle: true,
    apply: async (): Promise<unknown> => ({}),
    recover: async (): Promise<void> => undefined,
    async resume(): Promise<void> {
      await one.initialize(position, { facts: {}, results: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, now: 0, edgeCapSettings: {} });
      settled = await Promise.allSettled([one.beginAttempt(position, '2026-12-12T10:00:00.000Z', ['claude']), two.beginAttempt(position, '2026-12-12T10:00:00.000Z', ['claude'])]);
      winner = await readFile(path, 'utf8');
      second = await runJob(dir, work).then(() => 'ran', (error: unknown) => (error as FactoryError).code);
    },
    async stop(): Promise<void> {},
  };
  await runJob(dir, work, { pollMs: 10 });
  const won = settled.filter((item): item is PromiseFulfilledResult<unknown> => item.status === 'fulfilled');
  const lost = settled.filter((item): item is PromiseRejectedResult => item.status === 'rejected');
  assert.equal(won.length, 1);
  assert.equal(lost.length, 1);
  assert.ok(isCode('checkpoint_conflict')(lost[0]!.reason));
  assert.equal(lost[0]!.reason.message, 'The checkpoint has changed.');
  const committed = JSON.parse(winner) as WorkflowCheckpointV1;
  const attempt = committed.position.attempt!;
  assert.equal(Object.keys(committed.attempts).length, 1);
  assert.deepEqual(committed, won[0]!.value);
  assert.equal(second, 'runner_running');
  assert.equal(await readFile(path, 'utf8'), winner);

  // No runner holds the lock now, then a live process that is not this one does.
  const lockRequired = (error: unknown): boolean => isCode('checkpoint_lock_required')(error) && (error as Error).message === 'The runner lock is required.';
  await assert.rejects(one.interruptAttempt(attempt, {}), lockRequired);
  const foreign = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
  try {
    await writeFile(lockPath(dir), `${foreign.pid}\n`);
    assert.equal(await liveOwner(lockPath(dir)), foreign.pid);
    await assert.rejects(one.interruptAttempt(attempt, {}), lockRequired);
    await assert.rejects(two.recordSession(attempt, { provider: 'claude', sourceStepId: 'a', reference: 's' }), lockRequired);
  } finally {
    foreign.kill('SIGKILL');
  }
  assert.equal(await readFile(path, 'utf8'), winner);
});

test('the classic routing: Start makes no checkpoint; sf run picks up the review of a killed runner with malformed checkpoint bytes left as they are', async () => {
  const env = await newEnv('runner-classic-checkpoint', { SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'auto', SF_CODEX: fakeCodex, SF_CLAUDE_REVIEW: 'ticket' });
  const repo = await newRepo(env, 'runner-classic-checkpoint-repo', false);
  await putTask(env, repo, 'K-1', 'Classic');
  const mr = [
    'feat(K-1): Classic', '',
    '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
    '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
  ].join('\n');
  await script(env, [{ write: { 'a.txt': '1\n' } }, { write: { '.software-factory/K-1.mr.md': mr }, text: 'prepared' }]);
  await codexScript(env, [{ delayMs: 30_000 }, { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } }]);
  const jobs = new JobStore(env.state);
  const dir = jobs.dir('app', 'K-1');
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'K-1' });
    await until('the gate to run', async () => exists(join(env.home, 'fake-codex.log')));
  } finally {
    await stop(served);
  }
  assert.equal(await exists(join(dir, SNAPSHOT_FILE)), true);
  assert.equal(await exists(join(dir, CHECKPOINT_FILE)), false);
  const runner = Number((await readFile(lockPath(dir), 'utf8')).trim().split(' ')[0]);
  process.kill(runner, 'SIGKILL');
  await until('the runner to end', async () => !alive(runner));
  assert.equal((await jobs.read('app', 'K-1'))!.state, 'awaiting_review');
  const malformed = Buffer.from('{"schema_version": 1, "not": "a checkpoint"');
  await writeFile(join(dir, CHECKPOINT_FILE), malformed, { mode: 0o600 });
  const run = await runCli(env, ['run', 'app', 'K-1']);
  assert.equal(run.code, 0, run.stderr);
  assert.equal((await jobs.read('app', 'K-1'))!.state, 'ready_for_human_review');
  assert.equal((await codexLog(env)).length, 2);
  assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), malformed);
});

// The same selector in sf serve and in every sf run it starts: the test hook SF_TEST_ENGINE.
const WORKFLOW = { SF_TEST_ENGINE: 'workflow' };
const checkpointIn = async (dir: string): Promise<WorkflowCheckpointV1> => JSON.parse(await readFile(join(dir, CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
const stepsOf = (checkpoint: WorkflowCheckpointV1): string[] => Object.values(checkpoint.attempts).map((attempt) => `${attempt.stepId}/${attempt.disposition}`);

test('the workflow engine over IPC: implement, the review round (the gate its planned reviewer), Clean, MR preparation\'s children in order (the tests, the MR text), the quality floor, the commit with its attempt: ready, never pinned', async () => {
  const env = await newEnv('runner-workflow-loop', { ...WORKFLOW, SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'auto', SF_CODEX: fakeCodex, SF_CLAUDE_REVIEW: 'ticket' });
  const repo = await newRepo(env, 'runner-workflow-loop-repo', false);
  // A test command with output: its log is the evidence the quality floor cites.
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed' } } }, env.config);
  await putTask(env, repo, 'W-1', 'Workflow');
  const mr = [
    'feat(W-1): Workflow', '',
    '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
    '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
  ].join('\n');
  await script(env, [{ write: { 'a.txt': '1\n' } }, { write: { '.software-factory/W-1.mr.md': mr }, text: 'prepared' }]);
  await codexScript(env, [{ output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } }]);
  const jobs = new JobStore(env.state);
  const dir = jobs.dir('app', 'W-1');
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'W-1' });
    await until('the job to wait for the user', async () => ['ready_for_human_review', 'needs_human'].includes((await jobs.read('app', 'W-1'))?.state ?? ''));
  } finally {
    await stop(served);
  }
  const ended = (await jobs.read('app', 'W-1'))!;
  assert.equal(ended.state, 'ready_for_human_review', `${JSON.stringify(ended.error)} ${stepsOf(await checkpointIn(dir)).join(' ')}`);
  const checkpoint = await checkpointIn(dir);
  assert.deepEqual(stepsOf(checkpoint), [
    'implement/completed', 'review_round/completed', 'codex_gate/completed', 'clean/completed', 'mr_prep/completed', 'tests/completed', 'mr_text/completed', 'evidence/completed', 'commit/completed',
  ]);
  assert.equal(checkpoint.decisions.applied[0], 'entry:start');
  assert.deepEqual(checkpoint.position.stepId, 'commit');
  assert.equal(checkpoint.superseded, undefined);
  assert.deepEqual(checkpoint.results.evidence?.status, 'pass');
  // The commit's delivery result carries the checkpoint's commit attempt.
  const commit = Object.entries(checkpoint.attempts).find(([, attempt]) => attempt.stepId === 'commit')![0];
  assert.equal(await exists(join(dir, `mr.result-${commit}.json`)), true);
  const job = (await jobs.read('app', 'W-1'))!;
  assert.deepEqual([job.workflow_superseded, job.error, job.workflow_decision?.startsWith('result:')], [undefined, undefined, true]);
  // The Implementer's turn and the gate's run settled their usage.
  assert.equal(checkpoint.usage.codex_tokens.complete, true);
  assert.equal((await codexLog(env)).length, 1);
  // Each step that publishes a unified result is bound to it by the dispatch, and it reads back verified.
  const bound = Object.values(checkpoint.attempts).filter((attempt) => attempt.resultRef !== undefined);
  assert.deepEqual(bound.map((attempt) => `${attempt.stepId}:${attempt.resultRef!.step}`).sort(), ['codex_gate:codex_gate', 'commit:commit', 'implement:implementer', 'mr_text:mr_text', 'tests:tests']);
  for (const attempt of bound) {
    const read = await readBoundResult(dir, attempt.resultRef!);
    assert.equal(read?.attempt, attempt.adapterAttempt, attempt.stepId);
  }
  // Nothing was pushed before the user's approval: no push result, no merge request.
  assert.equal((await readdir(dir)).some((name) => name.startsWith('job.result-')), false);
  assert.equal(job.mr, null);
});

test('the workflow engine over IPC: a test command failing three times takes tests_fix twice, then stops at its cap with tests_failed and the test step\'s message; an Accept is authorized over the bound failure', async () => {
  const env = await newEnv('runner-workflow-tests-cap', { ...WORKFLOW, SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'auto', SF_CODEX: fakeCodex, SF_CLAUDE_REVIEW: 'ticket' });
  const repo = await newRepo(env, 'runner-workflow-tests-cap-repo', false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo two tests failed; exit 1' } } }, env.config);
  await putTask(env, repo, 'T-1', 'Tests cap');
  await script(env, [{ write: { 'a.txt': '1\n' } }, { write: { 'a.txt': '2\n' }, text: 'fix 1' }, { write: { 'a.txt': '3\n' }, text: 'fix 2' }]);
  const clean = { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } };
  await codexScript(env, [clean, clean, clean]);
  const jobs = new JobStore(env.state);
  const dir = jobs.dir('app', 'T-1');
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await until('the stop at the cap', async () => (await jobs.read('app', 'T-1'))?.state === 'needs_human');
  } finally {
    await stop(served);
  }
  const job = (await jobs.read('app', 'T-1'))!;
  assert.equal(job.error?.code, 'tests_failed', JSON.stringify(job.error));
  assert.match(job.error!.message, /still fail after 2 Tests Fix rounds/);
  const checkpoint = await checkpointIn(dir);
  // tests_fix is the classic template's third transition (index 2): used twice.
  assert.equal(checkpoint.counters.edgeUses[2], 2);
  // The MR text, a step after mr_prep, never began: neither the screenshots nor the MR text have a result.
  assert.deepEqual([checkpoint.results.dashboard_screenshots, checkpoint.results.mr_text], [undefined, undefined]);
  const workflow = (await readVerifiedSnapshot(dir))!.payload.workflow;
  const ports = { store: { jobs }, locks: { gitLocked: <T>(_workspace: string, work: () => Promise<T>): Promise<T> => work() } };
  const accept = await authorizedAccept(ports, job, checkpoint, workflow);
  const tests = Object.values(checkpoint.attempts).findLast((attempt) => attempt.stepId === 'tests')!;
  assert.deepEqual([accept.code, accept.targetAttempt], ['tests_failed', tests.adapterAttempt]);
  // Not the stop's check (an e2e stop over the tests' failure), or not the delivered tree (the
  // worktree changed since the run): refused.
  const refusal = { code: 'invalid_state', message: /^An Accept counts only over a proved failure/u };
  await assert.rejects(authorizedAccept(ports, { ...job, error: { code: 'e2e_failed', message: 'm' } }, checkpoint, workflow), refusal);
  // The tests child bound to a failing e2e result of the same iteration and tree: refused.
  const proved = (await readBoundResult(dir, tests.resultRef!))!;
  const failed = { status: 'fail' as const, reason: 'failed', classicReason: null, reusedFrom: null };
  const e2ePath = await writeResult(commandClassic(dir, 'e2e', job.iteration), new Date().toISOString(), (attempt) => commandResult('e2e', job.iteration, failed, { evidence: [], omissions: [] }, { startedAt: new Date().toISOString(), endedAt: new Date().toISOString() }, undefined, attempt, 'command_proof' in proved ? proved.command_proof : undefined));
  const e2eId = basename(e2ePath).replace(/^e2e-\d+\.result-|\.json$/g, '');
  const e2eRef = { attempt: e2eId, path: basename(e2ePath), step: 'e2e' as const, iteration: job.iteration, sha256: createHash('sha256').update(await readFile(e2ePath)).digest('hex') };
  assert.equal((await readBoundResult(dir, e2eRef))?.status, 'fail');
  const testsChild = Object.entries(checkpoint.attempts).findLast(([, attempt]) => attempt.stepId === 'tests')![0];
  const crossBound = { ...checkpoint, attempts: { ...checkpoint.attempts, [testsChild]: { ...checkpoint.attempts[testsChild]!, resultRef: e2eRef, adapterAttempt: e2eId } } };
  await assert.rejects(authorizedAccept(ports, job, crossBound, workflow), refusal);
  // The converse: an e2e child of the same preparation bound to the failing tests result, at an
  // e2e_failed stop: refused.
  const group = checkpoint.position.attempt!;
  const prep = checkpoint.joins![group]!;
  const e2eChild = `${testsChild.slice(0, -8)}0000e2e0`;
  const testsCompletion = prep.completions.find((done) => done.result.attempt === testsChild)!;
  const crossE2e = {
    ...checkpoint,
    attempts: { ...checkpoint.attempts, [e2eChild]: { ...checkpoint.attempts[testsChild]!, stepId: 'e2e' } },
    joins: { ...checkpoint.joins, [group]: { ...prep, childAttempts: { ...prep.childAttempts, e2e: e2eChild }, completions: [...prep.completions, { ...testsCompletion, result: { ...testsCompletion.result, stepId: 'e2e', attempt: e2eChild } }] } },
  };
  await assert.rejects(authorizedAccept(ports, { ...job, error: { code: 'e2e_failed', message: 'm' } }, crossE2e, workflow), refusal);
  await writeFile(join(job.worktree!, 'a.txt'), 'changed since the run\n');
  await assert.rejects(authorizedAccept(ports, job, checkpoint, workflow), refusal);
});

test('the workflow engine over IPC: a workspace without a test command stops at MR preparation (the required tests check is unavailable, never met): tests_unavailable, its stop row without Accept', async () => {
  const env = await newEnv('runner-workflow-no-tests', { ...WORKFLOW, SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'auto', SF_CODEX: fakeCodex, SF_CLAUDE_REVIEW: 'ticket' });
  const repo = await newRepo(env, 'runner-workflow-no-tests-repo', false);
  await putTask(env, repo, 'N-1', 'No tests');
  await script(env, [{ write: { 'a.txt': '1\n' } }]);
  await codexScript(env, [{ output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } }]);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'N-1' });
    await until('the stop', async () => (await jobs.read('app', 'N-1'))?.state === 'needs_human');
    // The stop's row and actions (src/stops.ts) for the job the run left: the tests stop's actions,
    // Accept hidden on the workflow engine with its reason.
    const stopped = (await jobs.read('app', 'N-1'))!;
    const shown = jobActions(stopped, { ledger: [], review: undefined, gate: undefined, mrHost: null, engine: 'workflow' }, new Date());
    assert.equal(stopFields(stopped, new Date()).stop_code, 'tests_unavailable');
    assert.deepEqual(shown.actions.map((action) => action.action), ['retry', 'say', 'abort']);
    assert.match(shown.availability.accept, /^on the workflow engine an Accept counts only over a failed run/);
  } finally {
    await stop(served);
  }
  const job = (await jobs.read('app', 'N-1'))!;
  assert.equal(job.error?.code, 'tests_unavailable');
  assert.match(job.error!.message, /^The workspace has no test command/);
  const checkpoint = await checkpointIn(jobs.dir('app', 'N-1'));
  assert.deepEqual(stepsOf(checkpoint).slice(3), ['clean/completed', 'mr_prep/completed', 'tests/completed']);
  assert.equal(checkpoint.results.tests?.status, 'needs_human');
  // The MR text, a step after mr_prep, never began: no result, never a pass.
  assert.equal(checkpoint.results.mr_text, undefined);
});

test('the workflow engine over IPC: a round asking for a Fix goes back to the fix step under review_fix (counters charged once), the Fix turn\'s end starts the next round, a clean one hands over to classic', async () => {
  const env = await newEnv('runner-workflow-fix', { ...WORKFLOW, SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'auto', SF_CODEX: fakeCodex, SF_CLAUDE_REVIEW: 'ticket' });
  const repo = await newRepo(env, 'runner-workflow-fix-repo', false);
  await putTask(env, repo, 'F-1', 'Fix');
  await script(env, [{ write: { 'a.txt': '1\n' } }, { write: { 'a.txt': '2\n' }, text: 'fixed' }, { delayMs: 30_000 }]);
  const item = { path: 'a.txt', problem: 'Wrong value.', expected: 'The right one.', severity: 'major' };
  await codexScript(env, [
    { output: { verdict: 'fix', summary: 'Not quite.', items: [item], accepted_sensitive: [] } },
    { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } },
  ]);
  const jobs = new JobStore(env.state);
  const dir = jobs.dir('app', 'F-1');
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'F-1' });
    await until('the stop at MR preparation after the second round', async () => (await jobs.read('app', 'F-1'))?.state === 'needs_human');
  } finally {
    await stop(served);
  }
  const checkpoint = await checkpointIn(dir);
  assert.deepEqual(stepsOf(checkpoint).slice(0, 6), ['implement/completed', 'review_round/completed', 'codex_gate/completed', 'fix/completed', 'review_round/completed', 'codex_gate/completed']);
  // review_fix (the first transition, index 0) used once; one backward traversal charged.
  assert.deepEqual([checkpoint.counters.iterations, checkpoint.counters.edgeUses], [1, { 0: 1 }]);
  // The first round's finding is the gate's own item, attributed to the gate.
  assert.deepEqual(Object.values(checkpoint.joins!)[0]!.completions[0]!.result.findings.map((finding) => [finding.severity, finding.path, finding.source]), [['major', 'a.txt', 'codex']]);
  assert.equal((await jobs.read('app', 'F-1'))!.error?.code, 'tests_unavailable');
  assert.equal((await codexLog(env)).length, 2);
});

test('the workflow engine over IPC: a workspace workflow\'s own settings reach the launches: the gate runs the codex_gate step\'s effort, the Fix round starts the fresh session its step asks for (the job\'s fix rounds resume)', async () => {
  const env = await newEnv('runner-workflow-overrides', { ...WORKFLOW, SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'auto', SF_CODEX: fakeCodex, SF_CLAUDE_REVIEW: 'ticket' });
  const repo = await newRepo(env, 'runner-workflow-overrides-repo', false);
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  await writeFile(join(env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\nsteps:\n  codex_gate:\n    effort: low\n  fix:\n    session: fresh\n');
  await putTask(env, repo, 'O-1', 'Overrides');
  await script(env, [{ write: { 'a.txt': '1\n' } }, { write: { 'a.txt': '2\n' }, text: 'fixed' }]);
  const item = { path: 'a.txt', problem: 'Wrong value.', expected: 'The right one.', severity: 'major' };
  await codexScript(env, [
    { output: { verdict: 'fix', summary: 'Not quite.', items: [item], accepted_sensitive: [] } },
    { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } },
  ]);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'O-1' });
    await until('the stop at MR preparation after the second round', async () => (await jobs.read('app', 'O-1'))?.state === 'needs_human');
  } finally {
    await stop(served);
  }
  assert.equal((await jobs.read('app', 'O-1'))!.fix_session ?? 'resume', 'resume');
  // SF_CODEX_EFFORT is unset: without the step's effort the gate passes none.
  const runs = await codexLog(env);
  assert.equal(runs.length, 2);
  for (const run of runs) {
    assert.ok(run.argv.includes('model_reasoning_effort=low'), run.argv.join(' '));
  }
  // The Fix turn runs in a new session, not the first turn's.
  const turns = await fakeLog(env);
  assert.equal(turns.length, 2);
  assert.notEqual(turns[1]!.sessionId, turns[0]!.sessionId);
});

test('the workflow engine over IPC: a Fix round stopped at the round limit through the gate keeps the round\'s ledger and its decision row with the round\'s result files', async () => {
  const env = await newEnv('runner-workflow-limit', { ...WORKFLOW, SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'auto', SF_CODEX: fakeCodex, SF_CLAUDE_REVIEW: 'ticket', SF_MAX_ITERATIONS: '1' });
  const repo = await newRepo(env, 'runner-workflow-limit-repo', false);
  await putTask(env, repo, 'L-1', 'Limit');
  await script(env, [{ write: { 'a.txt': '1\n' } }, { write: { 'a.txt': '2\n' }, text: 'fixed' }]);
  const item = { path: 'a.txt', problem: 'Wrong value.', expected: 'The right one.', severity: 'major' };
  const fix = { output: { verdict: 'fix', summary: 'Not quite.', items: [item], accepted_sensitive: [] } };
  await codexScript(env, [fix, fix]);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-1' });
    await until('the stop at the limit', async () => (await jobs.read('app', 'L-1'))?.state === 'needs_human');
  } finally {
    await stop(served);
  }
  const job = (await jobs.read('app', 'L-1'))!;
  assert.equal(job.error?.code, 'iteration_limit');
  assert.ok((await jobs.readLedger('app', 'L-1')).length > 0);
  const rows = (await readFile(join(jobs.dir('app', 'L-1'), DECISIONS_FILE), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { to: string; results?: unknown[] });
  const stopRow = rows.findLast((row) => row.to === 'needs_human');
  assert.ok(stopRow !== undefined && (stopRow.results ?? []).length > 0, JSON.stringify(stopRow));
  assert.equal(job.workflow_decision?.startsWith('join:'), true);
  // The classic round asked for a Fix; the workflow stopped it at review_fix's cap (used once).
  const checkpoint = await checkpointIn(jobs.dir('app', 'L-1'));
  const last = checkpoint.decisions.last!.decision;
  assert.deepEqual([last.kind, last.kind === 'needs_human' ? last.reason.code : undefined, checkpoint.counters.edgeUses[0]], ['needs_human', 'edge_cap', 1]);
  assert.equal(job.error!.message, 'The reviews sent this job 1 Fix round, the most it gets.\nThe findings of the last round stay open. Go on gives it another round, a message gives that round a direction, and Accept takes the iteration as it is.');
});

test('the workflow engine over IPC: a classic round stop (the gate failed) is the join\'s result: every planned reviewer settles needs_human, the stop keeps its classic code, review_fix untouched', async () => {
  const env = await newEnv('runner-workflow-round-stop', { ...WORKFLOW, SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'auto', SF_CODEX: fakeCodex, SF_CLAUDE_REVIEW: 'ticket' });
  const repo = await newRepo(env, 'runner-workflow-round-stop-repo', false);
  await putTask(env, repo, 'G-1', 'Gate stop');
  await script(env, [{ write: { 'a.txt': '1\n' } }]);
  await codexScript(env, [{ exitCode: 1 }, { exitCode: 1 }, { exitCode: 1 }]);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'G-1' });
    await until('the stop', async () => (await jobs.read('app', 'G-1'))?.state === 'needs_human');
  } finally {
    await stop(served);
  }
  const job = (await jobs.read('app', 'G-1'))!;
  assert.equal(job.error?.code, 'gate_failed', JSON.stringify(job.error));
  const checkpoint = await checkpointIn(jobs.dir('app', 'G-1'));
  const last = checkpoint.decisions.last!.decision;
  assert.deepEqual([last.kind, last.kind === 'needs_human' ? last.reason.code : undefined, checkpoint.counters.edgeUses[0]], ['needs_human', 'result_needs_human', undefined]);
  assert.equal(checkpoint.results.codex_gate?.status, 'needs_human');
});

test('a workflow job whose runner died during MR preparation\'s tests: sf serve does not pin it or stop it; its runner replaces the interrupted children and runs the preparation again to ready', async () => {
  const env = await newEnv('runner-workflow-replay-tests', { ...WORKFLOW, SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'auto', SF_CODEX: fakeCodex, SF_CLAUDE_REVIEW: 'ticket' });
  const repo = await newRepo(env, 'runner-workflow-replay-tests-repo', false);
  // The first run hangs (the runner is killed during it); the second passes.
  const marker = join(env.home, 'tests-ran');
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: `test -f '${marker}' && echo all tests passed || { touch '${marker}'; sleep 60; }` } } }, env.config);
  await putTask(env, repo, 'P-1', 'Replay preparation');
  const mr = [
    'feat(P-1): Replay preparation', '',
    '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
    '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
  ].join('\n');
  await script(env, [{ write: { 'a.txt': '1\n' } }, { write: { '.software-factory/P-1.mr.md': mr }, text: 'prepared' }]);
  await codexScript(env, [{ output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } }]);
  const jobs = new JobStore(env.state);
  const dir = jobs.dir('app', 'P-1');
  let served = await serve(env);
  await call(served, 'start', { workspace: 'app', ticket: 'P-1' });
  await until('the tests to run', async () => exists(marker));
  const pid = Number((await readFile(lockOf(env.state, 'P-1'), 'utf8')).trim().split(' ')[0]);
  await stop(served, 'SIGKILL');
  process.kill(-pid, 'SIGKILL');
  await until('the runner to die', async () => !alive(pid));
  assert.equal((await jobs.read('app', 'P-1'))!.state, 'preparing_mr');
  served = await serve(env);
  try {
    await until('the replayed preparation to be ready', async () => ['ready_for_human_review', 'needs_human'].includes((await jobs.read('app', 'P-1'))?.state ?? ''));
  } finally {
    await stop(served);
  }
  const job = (await jobs.read('app', 'P-1'))!;
  assert.deepEqual([job.state, job.error, job.workflow_superseded], ['ready_for_human_review', undefined, undefined]);
  const checkpoint = await checkpointIn(dir);
  const tests = Object.values(checkpoint.attempts).filter((attempt) => attempt.stepId === 'tests').map((attempt) => attempt.disposition);
  assert.deepEqual(tests, ['interrupted', 'completed']);
  assert.equal(checkpoint.superseded, undefined);
});

test('the workflow engine over IPC: a Quick fix on a ready workflow job enters its turn on the workflow, never pinned', async () => {
  const env = await newEnv('runner-workflow-quickfix', { ...WORKFLOW, SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'auto', SF_CODEX: fakeCodex, SF_CLAUDE_REVIEW: 'ticket' });
  const repo = await newRepo(env, 'runner-workflow-quickfix-repo', false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed' } } }, env.config);
  await putTask(env, repo, 'Q-1', 'Quick fix');
  const mr = [
    'feat(Q-1): Quick fix', '',
    '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
    '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
  ].join('\n');
  await script(env, [{ write: { 'a.txt': '1\n' } }, { write: { '.software-factory/Q-1.mr.md': mr }, text: 'prepared' }, { delayMs: 30_000 }]);
  await codexScript(env, [{ output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } }]);
  const jobs = new JobStore(env.state);
  const dir = jobs.dir('app', 'Q-1');
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'Q-1' });
    await until('the job to be ready', async () => (await jobs.read('app', 'Q-1'))?.state === 'ready_for_human_review');
    assert.equal((await checkpointIn(dir)).superseded, undefined);
    const asked = await runCli(env, ['quickfix', 'app', 'Q-1', 'Rename', 'it']);
    assert.equal(asked.code, 0, asked.stdout + asked.stderr);
    const job = (await jobs.read('app', 'Q-1'))!;
    const checkpoint = await checkpointIn(dir);
    assert.deepEqual([job.state, job.workflow_superseded, checkpoint.superseded, checkpoint.position.stepId], ['working', undefined, undefined, 'fix']);
  } finally {
    await stop(served);
  }
});

test('the workflow engine over IPC: Retry at tests_unavailable without a test command runs Clean again on the workflow, never pinned: the same stop again, and once a command is added the tests run and the job is ready; a bound infrastructure_error asks no decision', async () => {
  const env = await newEnv('runner-workflow-retry', { ...WORKFLOW, SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'auto', SF_CODEX: fakeCodex, SF_CLAUDE_REVIEW: 'ticket' });
  const repo = await newRepo(env, 'runner-workflow-retry-repo', false);
  await putTask(env, repo, 'B-1', 'Retry');
  const mr = [
    'feat(B-1): Retry', '',
    '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
    '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
  ].join('\n');
  await script(env, [{ write: { 'a.txt': '1\n' } }, { write: { '.software-factory/B-1.mr.md': mr }, text: 'prepared' }]);
  await codexScript(env, [{ output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } }]);
  const jobs = new JobStore(env.state);
  const dir = jobs.dir('app', 'B-1');
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  await writeFile(join(env.config, 'workflows', 'app.yaml'), ['schema_version: 1', 'extends: classic', 'bindings:', '  decisions:',
    '    infra: { category_handler: infrastructure_error, mode: human, rule_version: v1, actions: { retry: retry, stop: stop } }', ''].join('\n'));
  const cleanAttempts = async (): Promise<number> => Object.values((await checkpointIn(dir)).attempts).filter((attempt) => attempt.stepId === 'clean').length;
  const served = await serve(env);
  let counters: WorkflowCheckpointV1['counters'];
  let snapshot: string;
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'B-1' });
    await until('the stop at MR preparation', async () => (await jobs.read('app', 'B-1'))?.state === 'needs_human');
    assert.equal((await jobs.read('app', 'B-1'))!.error?.code, 'tests_unavailable');
    assert.equal(await cleanAttempts(), 1);
    ({ counters } = await checkpointIn(dir));
    snapshot = await readFile(join(dir, SNAPSHOT_FILE), 'utf8');
    const early = await runCli(env, ['retry', 'app', 'B-1']);
    assert.equal(early.code, 0, early.stdout + early.stderr);
    await until('the same stop again', async () => (await cleanAttempts()) === 2 && (await jobs.read('app', 'B-1'))!.state === 'needs_human');
    const again = (await jobs.read('app', 'B-1'))!;
    assert.deepEqual([again.error?.code, again.workflow_superseded], ['tests_unavailable', undefined]);
    await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed' } } }, env.config);
    const retried = await runCli(env, ['retry', 'app', 'B-1']);
    assert.equal(retried.code, 0, retried.stdout + retried.stderr);
    await until('the preparation to be ready', async () => ['ready_for_human_review', 'needs_human'].includes((await jobs.read('app', 'B-1'))?.state ?? '') && (await jobs.read('app', 'B-1'))!.error?.code !== 'tests_unavailable');
  } finally {
    await stop(served);
  }
  const job = (await jobs.read('app', 'B-1'))!;
  const checkpoint = await checkpointIn(dir);
  assert.deepEqual([job.state, job.error, job.workflow_superseded, checkpoint.superseded], ['ready_for_human_review', undefined, undefined, undefined]);
  assert.deepEqual([checkpoint.counters, await readFile(join(dir, SNAPSHOT_FILE), 'utf8')], [counters, snapshot]);
  assert.deepEqual([checkpoint.decision_requests ?? {}, Object.keys(checkpoint.continuations ?? {}).filter((key) => key.startsWith('command:'))], [{}, []]);
  assert.equal((await jobs.readTests('app', 'B-1', 1))?.outcome, 'passed');
});

test('the workflow engine over IPC: Accept at tests_failed takes the stock edge accept_tests_failed (never pinned, nothing charged): the tests child rebound to the accepted failure, the MR text runs, the floor met, ready', async () => {
  const env = await newEnv('runner-workflow-accept', { ...WORKFLOW, SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'auto', SF_CODEX: fakeCodex, SF_CLAUDE_REVIEW: 'ticket' });
  const repo = await newRepo(env, 'runner-workflow-accept-repo', false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo two tests failed; exit 1' } } }, env.config);
  await putTask(env, repo, 'A-1', 'Accept');
  const mr = [
    'feat(A-1): Accept', '',
    '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
    '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
  ].join('\n');
  await script(env, [{ write: { 'a.txt': '1\n' } }, { write: { 'a.txt': '2\n' }, text: 'fix 1' }, { write: { 'a.txt': '3\n' }, text: 'fix 2' }, { write: { '.software-factory/A-1.mr.md': mr }, text: 'prepared' }]);
  const clean = { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } };
  await codexScript(env, [clean, clean, clean]);
  const jobs = new JobStore(env.state);
  const dir = jobs.dir('app', 'A-1');
  const served = await serve(env);
  let stopped: WorkflowCheckpointV1;
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'A-1' });
    await until('the stop at the cap', async () => (await jobs.read('app', 'A-1'))?.state === 'needs_human');
    assert.equal((await jobs.read('app', 'A-1'))!.error?.code, 'tests_failed');
    stopped = await checkpointIn(dir);
    const accepted = await runCli(env, ['accept', 'app', 'A-1']);
    assert.equal(accepted.code, 0, accepted.stdout + accepted.stderr);
    await until('ready', async () => ['ready_for_human_review', 'needs_human'].includes((await jobs.read('app', 'A-1'))?.state ?? '') && (await jobs.read('app', 'A-1'))!.error?.code !== 'tests_failed');
  } finally {
    await stop(served);
  }
  const job = (await jobs.read('app', 'A-1'))!;
  assert.deepEqual([job.state, job.error, job.workflow_superseded], ['ready_for_human_review', undefined, undefined]);
  const checkpoint = await checkpointIn(dir);
  const key = `command:accept:${stopped.position.attempt}`;
  const continuation = checkpoint.continuations?.[key];
  assert.ok(continuation?.route === 'workflow', JSON.stringify(checkpoint.continuations));
  assert.deepEqual([continuation.action, continuation.original_stop.code, typeof continuation.continued_at, continuation.decision.kind, continuation.decision.iterationDelta],
    ['accept', 'tests_failed', 'string', 'retry', 0]);
  assert.partialDeepStrictEqual(continuation.decision, { rule: { kind: 'edge', edgeId: 'accept_tests_failed' } });
  // Nothing charged: the counters are those of the stop.
  assert.deepEqual(checkpoint.counters, stopped.counters);
  // The new preparation's tests child is bound to the failed run the user accepted; the Accept is recorded on the stop's attempt.
  const destination = continuation.destination_attempt!;
  const failed = Object.values(stopped.attempts).findLast((attempt) => attempt.stepId === 'tests')!;
  const rebound = checkpoint.attempts[checkpoint.joins![destination]!.childAttempts.tests!]!;
  assert.deepEqual([rebound.adapterAttempt, rebound.resultRef?.sha256, rebound.disposition], [failed.adapterAttempt, failed.resultRef?.sha256, 'completed']);
  assert.deepEqual(checkpoint.attempts[stopped.position.attempt!]!.accept?.targetAttempt, failed.adapterAttempt);
  assert.equal(checkpoint.results.evidence?.status, 'pass');
  // The review join took the captured round: its gate child is bound to the attempt the capture cites.
  const iterationDir = join(dir, 'iterations', String(job.iteration).padStart(3, '0'));
  const capture = (await readdir(iterationDir)).filter((name) => name.startsWith('review-round-')).sort().at(-1)!;
  const round = JSON.parse(await readFile(join(iterationDir, capture), 'utf8')) as { children: { codex_gate: { result_attempt: { id: string } } } };
  assert.equal(Object.values(checkpoint.attempts).findLast((attempt) => attempt.stepId === 'codex_gate')?.adapterAttempt, round.children.codex_gate.result_attempt.id);
});

test('the workflow engine over IPC: Say at tests_failed takes say_tests_failed_fix (the newest Implementer attempt is a Fix): the held request bound once, its message delivered by the classic Say, uncharged, never pinned', async () => {
  const env = await newEnv('runner-workflow-say', { ...WORKFLOW, SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'auto', SF_CODEX: fakeCodex, SF_CLAUDE_REVIEW: 'ticket' });
  const repo = await newRepo(env, 'runner-workflow-say-repo', false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo two tests failed; exit 1' } } }, env.config);
  await putTask(env, repo, 'S-1', 'Say');
  await script(env, [{ write: { 'a.txt': '1\n' } }, { write: { 'a.txt': '2\n' }, text: 'fix 1' }, { write: { 'a.txt': '3\n' }, text: 'fix 2' }, { write: { 'a.txt': '4\n' }, text: 'told' }]);
  const clean = { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } };
  await codexScript(env, [clean, clean, clean, clean]);
  const jobs = new JobStore(env.state);
  const dir = jobs.dir('app', 'S-1');
  const served = await serve(env);
  let stopped: WorkflowCheckpointV1;
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'S-1' });
    await until('the stop at the cap', async () => (await jobs.read('app', 'S-1'))?.state === 'needs_human');
    stopped = await checkpointIn(dir);
    assert.equal(stopped.counters.edgeUses[2], 2);
    const said = await runCli(env, ['say', 'app', 'S-1', 'Make the tests pass.']);
    assert.equal(said.code, 0, said.stdout + said.stderr);
    assert.match(said.stdout, /state: working/);
    // The told turn runs (iteration 4), its round is clean and the tests fail again: tests_fix is at its
    // cap already, so the job stops there once more.
    await until('the next stop', async () => (await jobs.read('app', 'S-1'))?.iteration === 4 && (await jobs.read('app', 'S-1'))?.state === 'needs_human');
  } finally {
    await stop(served);
  }
  const job = (await jobs.read('app', 'S-1'))!;
  assert.equal(job.workflow_superseded, undefined);
  const checkpoint = await checkpointIn(dir);
  const key = `command:say:${stopped.position.attempt}`;
  const continuation = checkpoint.continuations?.[key];
  assert.ok(continuation?.route === 'workflow', JSON.stringify(checkpoint.continuations));
  assert.deepEqual([continuation.action, continuation.original_stop.code, typeof continuation.continued_at, continuation.decision.kind, continuation.decision.iterationDelta],
    ['say', 'tests_failed', 'string', 'back', 0]);
  assert.partialDeepStrictEqual(continuation.decision, { to: 'fix', rule: { kind: 'edge', edgeId: 'say_tests_failed_fix' } });
  assert.match(continuation.input?.request_id ?? '', /^\d{15}-/);
  assert.match(continuation.input?.sha256 ?? '', /^[0-9a-f]{64}$/);
  // The Say charged no counter: the edges' uses are the stop's (tests_fix stopped at its cap again).
  assert.deepEqual(checkpoint.counters, stopped.counters);
  assert.equal(job.error?.code, 'tests_failed');
  assert.equal(checkpoint.attempts[continuation.destination_attempt!]?.stepId, 'fix');
  // The message was delivered once (the user's turn event), and no held request is left.
  const events = (await readFile(join(dir, 'events.jsonl'), 'utf8')).split('\n').filter((line) => line.includes('Make the tests pass.'));
  assert.ok(events.length >= 1);
  assert.deepEqual((await readdir(join(dir, 'queue')).catch(() => [])).filter((name) => name.startsWith('.say-')), []);
});

test('the workflow engine over IPC: Pause mid-turn stops the runner before anything is published (the cut-off turn never completes its attempt); Resume validates, the turn goes on and its end goes through the gate', async () => {
  const env = await newEnv('runner-workflow-pause', WORKFLOW);
  const repo = await newRepo(env, 'runner-workflow-pause-repo', false);
  await putTask(env, repo, 'Z-1', 'Pause');
  await script(env, [{ delayMs: 15_000, write: { 'late.txt': 'never\n' } }, { write: { 'b.txt': 'b\n' }, text: 'resumed' }]);
  const jobs = new JobStore(env.state);
  const dir = jobs.dir('app', 'Z-1');
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'Z-1' });
    await turnsStarted(env, 1);
    assert.equal((await runCli(env, ['pause', 'app', 'Z-1'])).code, 0);
    const paused = await checkpointIn(dir);
    // Nothing of the cut-off turn was published or completed.
    assert.deepEqual([(await jobs.read('app', 'Z-1'))!.state, stepsOf(paused)], ['paused', ['implement/active']]);
    assert.equal((await runCli(env, ['resume', 'app', 'Z-1'])).code, 0);
    await until('the resumed turn to publish', async () => (await jobs.read('app', 'Z-1'))?.state === 'awaiting_review');
  } finally {
    await stop(served);
  }
  assert.match((await jobs.readIteration('app', 'Z-1', 1)).report, /^resumed\n/);
  const checkpoint = await checkpointIn(dir);
  assert.deepEqual(stepsOf(checkpoint).slice(0, 1), ['implement/completed']);
  assert.equal(checkpoint.position.stepId, 'review_round');
});

test('the workflow engine over IPC: Restart retires the run (its checkpoint archived with it) and the new run starts its own checkpoint', async () => {
  const env = await newEnv('runner-workflow-restart', WORKFLOW);
  const repo = await newRepo(env, 'runner-workflow-restart-repo', false);
  await putTask(env, repo, 'Y-1', 'Restart');
  await script(env, [{ write: { 'a.txt': '1\n' } }, { write: { 'a.txt': '2\n' } }]);
  const jobs = new JobStore(env.state);
  const dir = jobs.dir('app', 'Y-1');
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'Y-1' });
    await until('the first run to wait', async () => (await jobs.read('app', 'Y-1'))?.state === 'awaiting_review');
    await until('its runner to end', async () => !(await exists(lockOf(env.state, 'Y-1'))));
    const first = await checkpointIn(dir);
    assert.equal((await runCli(env, ['abort', 'app', 'Y-1'])).code, 0);
    const restarted = await runCli(env, ['restart', 'app', 'Y-1']);
    assert.equal(restarted.code, 0, restarted.stdout + restarted.stderr);
    await until('the new run to wait', async () => (await jobs.read('app', 'Y-1'))?.state === 'awaiting_review');
    const second = await checkpointIn(dir);
    assert.notEqual(second.created_at, first.created_at);
    assert.equal(second.created_at, (await jobs.read('app', 'Y-1'))!.created_at);
    assert.deepEqual(stepsOf(second).slice(0, 1), ['implement/completed']);
    const archived = (await readdir(join(env.state, 'jobs', 'app'))).filter((name) => name.startsWith('Y-1.'));
    assert.equal(archived.length, 1);
    assert.equal(await exists(join(env.state, 'jobs', 'app', archived[0]!, CHECKPOINT_FILE)), true);
  } finally {
    await stop(served);
  }
});

test('a workflow job whose runner died mid-turn: the restarted sf serve hands it to a runner, which replaces the attempt (no failure) and sends the turn again (its session not available: fresh, with the turn\'s prompt); no serve_restarted', async () => {
  const env = await newEnv('runner-workflow-replay', WORKFLOW);
  const repo = await newRepo(env, 'runner-workflow-replay-repo', false);
  await putTask(env, repo, 'R-1', 'Replay');
  await script(env, [{ delayMs: 15_000, write: { 'late.txt': 'never\n' } }, { write: { 'b.txt': 'b\n' }, text: 'replayed' }]);
  const jobs = new JobStore(env.state);
  const dir = jobs.dir('app', 'R-1');
  let served = await serve(env);
  await call(served, 'start', { workspace: 'app', ticket: 'R-1' });
  await turnsStarted(env, 1);
  const pid = Number((await readFile(lockOf(env.state, 'R-1'), 'utf8')).trim().split(' ')[0]);
  await stop(served, 'SIGKILL');
  process.kill(-pid, 'SIGKILL');
  await until('the runner to die', async () => !alive(pid));
  served = await serve(env);
  try {
    await until('the replayed turn to publish', async () => (await jobs.read('app', 'R-1'))?.state === 'awaiting_review');
  } finally {
    await stop(served);
  }
  const job = (await jobs.read('app', 'R-1'))!;
  assert.equal(job.error, undefined);
  assert.match((await jobs.readIteration('app', 'R-1', 1)).report, /^replayed\n/);
  // The cut-off first turn left no session the job can resume (no session_id, none recorded): as
  // classic Go on does, a fresh session gets the turn's prompt (the job's first), not a bare
  // "Continue where you stopped.", and resumes nothing.
  const runs = await fakeLog(env);
  assert.match(runs.at(-1)!.prompt, /^\/implement \.software-factory\/R-1\.md/);
  assert.ok(!runs.at(-1)!.argv.some((arg) => arg.startsWith('--resume')), runs.at(-1)!.argv.join(' '));
  const checkpoint = await checkpointIn(dir);
  assert.deepEqual(stepsOf(checkpoint).slice(0, 2), ['implement/interrupted', 'implement/completed']);
  assert.deepEqual([checkpoint.counters.iterations, checkpoint.position.stepId], [0, 'review_round']);
});

test('production\'s selector (no test engine hook): a canary claim frozen in job.json (engine workflow) whose runner died mid-turn is recovered by the restarted sf serve on the workflow engine; an ordinary claim, and a job without engine, recover on classic (serve_restarted, no checkpoint)', async () => {
  const env = await newEnv('runner-frozen-claim');
  const repo = await newRepo(env, 'runner-frozen-claim-repo', false);
  await putTask(env, repo, 'R-1', 'Canary');
  await putTask(env, repo, 'R-2', 'Ordinary');
  await script(env, [{ delayMs: 15_000, write: { 'late.txt': 'never\n' } }, { write: { 'b.txt': 'b\n' }, text: 'replayed' }]);
  const jobs = new JobStore(env.state);
  let served = await serve(env);
  const started = await runCli(env, ['start', 'app', 'R-1', '--workflow-canary']);
  assert.equal(started.code, 0, started.stderr);
  await turnsStarted(env, 1);
  const claimed = (await jobs.read('app', 'R-1'))!;
  assert.deepEqual([claimed.engine, claimed.canary_revision], ['workflow', 0]);
  const pid = Number((await readFile(lockOf(env.state, 'R-1'), 'utf8')).trim().split(' ')[0]);
  await stop(served, 'SIGKILL');
  process.kill(-pid, 'SIGKILL');
  await until('the runner to die', async () => !alive(pid));
  served = await serve(env);
  try {
    await until('the replayed turn to publish', async () => (await jobs.read('app', 'R-1'))?.state === 'awaiting_review');
  } finally {
    await stop(served);
  }
  const job = (await jobs.read('app', 'R-1'))!;
  assert.deepEqual([job.error, job.engine, job.workflow_superseded], [undefined, 'workflow', undefined]);
  assert.match((await jobs.readIteration('app', 'R-1', 1)).report, /^replayed\n/);
  const checkpoint = await checkpointIn(jobs.dir('app', 'R-1'));
  assert.deepEqual(stepsOf(checkpoint).slice(0, 2), ['implement/interrupted', 'implement/completed']);

  // An ordinary claim (engine classic) and the same job without engine (a claim made before the
  // field existed): its runner dead mid-turn, the restarted sf serve stops it the classic way.
  let branch: string | undefined;
  for (const legacy of [false, true]) {
    await script(env, [{ delayMs: 15_000 }]);
    served = await serve(env);
    if (branch !== undefined) {
      const reset = await runCli(env, ['reset', 'app', 'R-2']);
      assert.equal(reset.code, 0, reset.stderr);
      git(repo, 'branch', '-D', branch);
    }
    const ordinary = await runCli(env, ['start', 'app', 'R-2']);
    assert.equal(ordinary.code, 0, ordinary.stderr);
    await until('the ordinary turn to start', async () => (await jobs.read('app', 'R-2'))?.state === 'working' && (await readFile(lockOf(env.state, 'R-2'), 'utf8').catch(() => '')) !== '');
    const classic = (await jobs.read('app', 'R-2'))!;
    assert.equal(classic.engine, 'classic');
    branch = classic.branch;
    if (legacy) {
      const { engine: _engine, ...without } = classic;
      await writeFile(join(jobs.dir('app', 'R-2'), 'job.json'), `${JSON.stringify(without, null, 2)}\n`);
    }
    const runner = Number((await readFile(lockOf(env.state, 'R-2'), 'utf8')).trim().split(' ')[0]);
    await stop(served, 'SIGKILL');
    process.kill(-runner, 'SIGKILL');
    await until('the runner to die', async () => !alive(runner));
    served = await serve(env);
    try {
      await until('the classic recovery', async () => (await jobs.read('app', 'R-2'))?.state === 'needs_human');
    } finally {
      await stop(served);
    }
    const recovered = (await jobs.read('app', 'R-2'))!;
    assert.deepEqual([recovered.error?.code, recovered.engine], ['serve_restarted', legacy ? undefined : 'classic'], `legacy ${legacy}`);
    await assert.rejects(stat(join(jobs.dir('app', 'R-2'), CHECKPOINT_FILE)));
  }
});

test('the workflow engine over IPC, the hand-over: a refused one (the checkout has changes) leaves the job ready and the run on the workflow, and the Hand-over action retries it; one cut off midway is repaired by the restarted sf serve, its attempt marked interrupted', async () => {
  const env = await newEnv('runner-workflow-handover', { ...WORKFLOW, SF_HANDOFF: 'checkout', SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'auto', SF_CODEX: fakeCodex, SF_CLAUDE_REVIEW: 'ticket' });
  const repo = await newRepo(env, 'runner-workflow-handover-repo', true);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed', handoff: 'checkout' } } }, env.config);
  await script(env, [{ write: { 'a.txt': '1\n' } }, mrTurn('K-1'), { write: { 'b.txt': '1\n' } }, mrTurn('K-2')]);
  const clean = { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } };
  await codexScript(env, [clean, clean]);
  const jobs = new JobStore(env.state);
  let served = await serve(env);
  try {
    // K-1: the user's checkout has an edit, so the hand-over is refused.
    await writeFile(join(repo, 'README.md'), 'the user\'s edit\n');
    await putTask(env, repo, 'K-1', 'Refused');
    await call(served, 'start', { workspace: 'app', ticket: 'K-1' });
    await until('K-1 to wait for the user', async () => ['ready_for_human_review', 'needs_human', 'handed_over'].includes((await jobs.read('app', 'K-1'))?.state ?? ''));
    const refused = (await jobs.read('app', 'K-1'))!;
    assert.deepEqual([refused.state, refused.handoff_skipped?.code, refused.workflow_superseded], ['ready_for_human_review', 'checkout_dirty', undefined]);
    const ended = await checkpointIn(jobs.dir('app', 'K-1'));
    assert.deepEqual([ended.superseded, stepsOf(ended).slice(-2)], [undefined, ['commit/completed', 'handover/completed']]);
    assert.equal(ended.results.handover?.status, 'needs_human');
    // The edit goes; the Hand-over action hands it over.
    git(repo, 'checkout', '--', 'README.md');
    const handed = await runCli(env, ['handover', 'app', 'K-1']);
    assert.equal(handed.code, 0, handed.stdout + handed.stderr);
    await until('K-1 in the checkout', async () => (await jobs.read('app', 'K-1'))?.state === 'handed_over');
    assert.equal((await jobs.read('app', 'K-1'))!.workflow_superseded, undefined);
    assert.equal((await runCli(env, ['takeback', 'app', 'K-1'])).code, 0);
    // K-2: handed over by the workflow.
    await putTask(env, repo, 'K-2', 'Cut off');
    await call(served, 'start', { workspace: 'app', ticket: 'K-2' });
    await until('K-2 in the checkout', async () => ['handed_over', 'needs_human', 'ready_for_human_review'].includes((await jobs.read('app', 'K-2'))?.state ?? ''));
    const k2 = (await jobs.read('app', 'K-2'))!;
    assert.deepEqual([k2.state, k2.workflow_superseded], ['handed_over', undefined]);
    assert.equal((await checkpointIn(jobs.dir('app', 'K-2'))).results.handover?.status, 'pass');
  } finally {
    await stop(served);
  }
  // As if sf serve stopped during the hand-over: the record with its step, the state it started in.
  const cut = (await jobs.read('app', 'K-2'))!;
  await jobs.write({ ...cut, state: 'preparing_mr', worktree: worktreeOf(env, 'K-2'), handover: { ...cut.handover!, step: 'handing_over' } });
  served = await serve(env);
  try {
    await until('the repair', async () => ['ready_for_human_review', 'needs_human'].includes((await jobs.read('app', 'K-2'))?.state ?? ''));
  } finally {
    await stop(served);
  }
  const repaired = (await jobs.read('app', 'K-2'))!;
  assert.deepEqual([repaired.state, repaired.handoff_skipped?.code, repaired.handover, repaired.workflow_superseded], ['ready_for_human_review', 'handover_interrupted', undefined, undefined]);
  assert.equal((await checkpointIn(jobs.dir('app', 'K-2'))).superseded, undefined);
});

test('the workflow engine over IPC, the push: the full-OID and as-is guards refuse before anything is sent; a failed push stops (mr_push_failed) and Retry pushes; the combined create publishes in order (the push result, pushed with the MR, then its event); never pinned', async () => {
  const fake = await startFakeForge('github', 'acme/app');
  const env = await newEnv('runner-workflow-push', { ...WORKFLOW, SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'auto', SF_CODEX: fakeCodex, SF_CLAUDE_REVIEW: 'ticket' });
  await mkdir(env.config, { recursive: true });
  await writeFile(join(env.config, 'auth.env'), `SF_GITHUB_TOKEN=ghp_${'x'.repeat(36)}\nSF_GITHUB_API=${fake.url}\n`);
  const repo = await newRepo(env, 'runner-workflow-push-repo', true);
  const origin = join(temp, 'runner-workflow-push-repo-origin.git');
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed' } } }, env.config);
  await putTask(env, repo, 'D-1', 'Deliver');
  await script(env, [{ write: { 'a.txt': '1\n' } }, mrTurn('D-1'), { write: { 'b.txt': '1\n' } }, mrTurn('D-2')]);
  const clean = { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } };
  await codexScript(env, [clean, clean]);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'D-1' });
    await until('the job to be ready', async () => ['ready_for_human_review', 'needs_human'].includes((await jobs.read('app', 'D-1'))?.state ?? ''));
    const ready = (await jobs.read('app', 'D-1'))!;
    assert.deepEqual([ready.state, ready.workflow_superseded], ['ready_for_human_review', undefined]);
    git(repo, 'remote', 'set-url', 'origin', 'https://github.com/acme/app.git');
    git(repo, 'remote', 'set-url', '--push', 'origin', origin);
    const remoteBranch = (): string => execFileSync('git', ['--git-dir', origin, 'branch', '--list', ready.branch], { encoding: 'utf8' });
    // A recorded commit that is no full object id (41 digits: job.json takes 40 to 64): refused, nothing sent.
    await jobs.write({ ...ready, prepared_commit: `${ready.prepared_commit!}a` });
    const short = await runCli(env, ['approve', 'app', 'D-1']);
    assert.equal(short.code, 1, short.stdout + short.stderr);
    assert.match(short.stderr, /The recorded commit is not a full object id\./);
    await jobs.write(ready);
    // The branch edited by hand: Approve refuses and names --as-is; nothing sent.
    const prepared = ready.prepared_commit!;
    const edited = git(repo, 'commit-tree', `${prepared}^{tree}`, '-p', prepared, '-m', 'feat(D-1): Edited by hand').trim();
    git(repo, 'update-ref', `refs/heads/${ready.branch}`, edited);
    const changed = await runCli(env, ['approve', 'app', 'D-1']);
    assert.equal(changed.code, 1);
    assert.match(changed.stderr, /it was edited by hand\. Approve with --as-is to push it as it is\./);
    git(repo, 'update-ref', `refs/heads/${ready.branch}`, prepared);
    assert.deepEqual([remoteBranch(), fake.requests.length], ['', 0]);
    // The origin refuses the push: mr_push_failed, the worktree kept.
    const hook = join(origin, 'hooks', 'pre-receive');
    await writeFile(hook, '#!/bin/sh\nexit 1\n');
    await chmod(hook, 0o755);
    assert.equal((await runCli(env, ['approve', 'app', 'D-1'])).code, 1);
    const failed = (await jobs.read('app', 'D-1'))!;
    assert.deepEqual([failed.state, failed.error?.code, failed.worktree !== null], ['needs_human', 'mr_push_failed', true]);
    // Retry, the origin open again: pushed.
    await rm(hook);
    const retried = await runCli(env, ['retry', 'app', 'D-1']);
    assert.equal(retried.code, 0, retried.stdout + retried.stderr);
    assert.equal((await jobs.read('app', 'D-1'))!.state, 'pushed');
    // D-2: the combined create from ready (the push, then the pull request).
    // (Its start fetches: the bare repository again, the GitHub URL for the merge request.)
    git(repo, 'remote', 'set-url', 'origin', origin);
    await putTask(env, repo, 'D-2', 'Combined');
    await call(served, 'start', { workspace: 'app', ticket: 'D-2' });
    await until('D-2 to be ready', async () => ['ready_for_human_review', 'needs_human'].includes((await jobs.read('app', 'D-2'))?.state ?? ''));
    git(repo, 'remote', 'set-url', 'origin', 'https://github.com/acme/app.git');
    const created = await runCli(env, ['mr', 'create', 'app', 'D-2']);
    assert.equal(created.code, 0, created.stdout + created.stderr);
  } finally {
    await stop(served);
    await fake.close();
  }
  const rows = async (ticket: string): Promise<string[]> => {
    const at = jobs.dir('app', ticket);
    const read = await Promise.all((await readdir(at)).filter((name) => /^(mr|job)\.result-.+\.json$/.test(name)).map(async (name) => JSON.parse(await readFile(join(at, name), 'utf8')) as { step: string; status: string; attempt: string }));
    return read.sort((a, b) => (a.attempt < b.attempt ? -1 : 1)).map((result) => `${result.step}/${result.status}`);
  };
  assert.deepEqual(await rows('D-1'), ['mr_text/pass', 'commit/pass', 'push/fail', 'push/pass']);
  assert.deepEqual(await rows('D-2'), ['mr_text/pass', 'commit/pass', 'push/pass']);
  const combined = (await jobs.read('app', 'D-2'))!;
  assert.deepEqual([combined.state, combined.mr], ['pushed', { host: 'github', number: 1, url: 'https://github.com/acme/app/pull/1', state: 'open' }]);
  // The order the user sees: pushed (the merge request in the same write), then its event.
  const events = (await readFile(jobs.eventsPath('app', 'D-2'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { type?: string; action?: string; state?: { to: string } });
  const toPushed = events.findIndex((event) => event.state?.to === 'pushed');
  const opened = events.findIndex((event) => event.type === 'merge_request' && event.action === 'created');
  assert.ok(toPushed >= 0 && opened > toPushed, `${toPushed} ${opened}`);
  // Neither run was pinned: the push is no step of the flow.
  for (const ticket of ['D-1', 'D-2']) {
    assert.equal((await jobs.read('app', ticket))!.workflow_superseded, undefined);
    assert.equal((await checkpointIn(jobs.dir('app', ticket))).superseded, undefined);
  }
});

test('a workflow job whose runner died during the commit: the restarted sf serve marks its attempt interrupted and stops it (mr_serve_restarted); Retry commits again on the workflow, with the MR text there is', async () => {
  const env = await newEnv('runner-workflow-commit-cut', { ...WORKFLOW, SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'auto', SF_CODEX: fakeCodex, SF_CLAUDE_REVIEW: 'ticket' });
  const repo = await newRepo(env, 'runner-workflow-commit-cut-repo', false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed' } } }, env.config);
  await putTask(env, repo, 'C-1', 'Commit cut');
  await script(env, [{ write: { 'a.txt': '1\n' } }, mrTurn('C-1')]);
  await codexScript(env, [{ output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } }]);
  const jobs = new JobStore(env.state);
  const dir = jobs.dir('app', 'C-1');
  let served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'C-1' });
    await until('the job to be ready', async () => ['ready_for_human_review', 'needs_human'].includes((await jobs.read('app', 'C-1'))?.state ?? ''));
    await until('its runner to end', async () => !(await exists(lockOf(env.state, 'C-1'))));
  } finally {
    await stop(served);
  }
  // As if the runner died in the commit: its attempt active with no result bound, the job preparing.
  const ready = await checkpointIn(dir);
  const commit = ready.position.attempt!;
  assert.equal(ready.attempts[commit]?.stepId, 'commit');
  const { adapterAttempt: _adapter, resultRef: _ref, ...open } = ready.attempts[commit]!;
  const { commit: _result, ...results } = ready.results;
  const cut = { ...ready, attempts: { ...ready.attempts, [commit]: { ...open, disposition: 'active' } }, results, decisions: { ...ready.decisions, applied: ready.decisions.applied.filter((id) => !id.endsWith(commit)) } };
  await writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify(cut), { mode: 0o600 });
  await jobs.write({ ...(await jobs.read('app', 'C-1'))!, state: 'preparing_mr', prepared_commit: null });
  served = await serve(env);
  try {
    await until('the classic recovery', async () => (await jobs.read('app', 'C-1'))?.state === 'needs_human');
    const stopped = (await jobs.read('app', 'C-1'))!;
    assert.deepEqual([stopped.error?.code, stopped.workflow_superseded], ['mr_serve_restarted', undefined]);
    const marked = await checkpointIn(dir);
    assert.deepEqual([marked.superseded, marked.attempts[commit]!.disposition], [undefined, 'interrupted']);
    // An ordinary interrupted commit: no conflict record, so not the conflict's recovery stop.
    assert.equal(await exists(join(dir, 'commit-conflict.json')), false);
    const retried = await runCli(env, ['retry', 'app', 'C-1']);
    assert.equal(retried.code, 0, retried.stdout + retried.stderr);
    await until('the commit again', async () => ['ready_for_human_review', 'needs_human'].includes((await jobs.read('app', 'C-1'))?.state ?? ''));
  } finally {
    await stop(served);
  }
  const again = (await jobs.read('app', 'C-1'))!;
  assert.deepEqual([again.state, again.error, again.workflow_superseded], ['ready_for_human_review', undefined, undefined]);
  const done = await checkpointIn(dir);
  assert.deepEqual([done.superseded, done.position.stepId, done.results.commit?.status, stepsOf(done).filter((step) => step.startsWith('commit/'))], [undefined, 'commit', 'pass', ['commit/interrupted', 'commit/completed']]);
});

test('the workflow engine over IPC, usage-limit resets: under the wait rule the reset reaches the job\'s runner, which marks it seen and holds (manual); a duplicate and a stale reset are skipped by the runner; Resume goes on through the gate', async () => {
  const env = await newEnv('runner-workflow-resets', WORKFLOW);
  const repo = await newRepo(env, 'runner-workflow-resets-repo', false);
  await putTask(env, repo, 'U-1', 'Resets');
  await script(env, [{ subtype: 'error_during_execution', errors: ["You've hit your limit · try again in 2s"] }, { write: { 'a.txt': 'a\n' }, text: 'went on' }]);
  const jobs = new JobStore(env.state);
  const dir = jobs.dir('app', 'U-1');
  let served = await serve(env);
  let parked: import('../src/jobs.js').Job;
  try {
    assert.equal((await runCli(env, ['queue', 'on-limit', 'wait'])).code, 0);
    await call(served, 'start', { workspace: 'app', ticket: 'U-1' });
    await until('the park', async () => (await jobs.read('app', 'U-1'))?.state === 'waiting_limit');
    // The reset passes: the runner marks it seen; the job waits for the user.
    await until('the reset to be seen', async () => (await jobs.read('app', 'U-1'))?.limit?.reset_seen === true);
    parked = (await jobs.read('app', 'U-1'))!;
    assert.equal(parked.state, 'waiting_limit');
    assert.equal(typeof parked.limit!.notified_at, 'string');
    assert.deepEqual(stepsOf(await checkpointIn(dir)), ['implement/active']);
  } finally {
    await stop(served);
  }
  // The same reset again, and one for an older park: the runner (sf run) answers both skipped.
  const duplicate = await enqueue(dir, { kind: 'limit_reset', parkedAt: parked.paused!.at, resume: true });
  const stale = await enqueue(dir, { kind: 'limit_reset', parkedAt: '2026-01-01T00:00:00.000Z', resume: true });
  const ran = await runCli(env, ['run', 'app', 'U-1']);
  assert.equal(ran.code, 0, ran.stdout + ran.stderr);
  for (const id of [duplicate, stale]) {
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'replies', `${id}.json`), 'utf8')), { ok: true, result: 'skipped' });
  }
  assert.deepEqual((await jobs.read('app', 'U-1'))!, parked);
  // Resume by hand: validated, the turn goes on and its end goes through the gate.
  served = await serve(env);
  try {
    assert.equal((await runCli(env, ['resume', 'app', 'U-1'])).code, 0);
    await until('the resumed turn to publish', async () => (await jobs.read('app', 'U-1'))?.state === 'awaiting_review');
  } finally {
    await stop(served);
  }
  const checkpoint = await checkpointIn(dir);
  assert.deepEqual([stepsOf(checkpoint)[0], checkpoint.position.stepId], ['implement/completed', 'review_round']);
});

// A workflow job of env whose runner and sf serve were killed mid-turn (its first turn waits 15 s);
// the second turn writes b.txt and reports "replayed".
async function killedMidTurn(env: Env, ticket: string): Promise<void> {
  const repo = await newRepo(env, `runner-killed-${ticket}-repo`, false);
  await putTask(env, repo, ticket, 'Killed');
  await script(env, [{ delayMs: 15_000, write: { 'late.txt': 'never\n' } }, { write: { 'b.txt': 'b\n' }, text: 'replayed' }]);
  const served = await serve(env);
  await call(served, 'start', { workspace: 'app', ticket });
  await turnsStarted(env, 1);
  const pid = Number((await readFile(lockOf(env.state, ticket), 'utf8')).trim().split(' ')[0]);
  await stop(served, 'SIGKILL');
  process.kill(-pid, 'SIGKILL');
  await until('the runner to die', async () => !alive(pid));
}

test('a legacy job (made before the workflow engine: no snapshot, no checkpoint) under the workflow selector: sf serve\'s pickup leaves it to the classic recovery (serve_restarted) and makes no checkpoint', async () => {
  const env = await newEnv('runner-workflow-legacy', WORKFLOW);
  await killedMidTurn(env, 'G-1');
  const jobs = new JobStore(env.state);
  const dir = jobs.dir('app', 'G-1');
  await rm(join(dir, SNAPSHOT_FILE));
  await rm(join(dir, CHECKPOINT_FILE));
  const served = await serve(env);
  try {
    await until('the classic recovery', async () => (await jobs.read('app', 'G-1'))?.state === 'needs_human');
  } finally {
    await stop(served);
  }
  const job = (await jobs.read('app', 'G-1'))!;
  assert.deepEqual([job.error?.code, job.workflow_superseded], ['serve_restarted', undefined]);
  assert.equal(await exists(join(dir, CHECKPOINT_FILE)), false);
  // No turn was sent again: the cut-off turn is the only one the fake ever started (none ended).
  assert.equal(await exists(join(env.home, 'fake-claude.log')), false);
});

test('a workflow job cut off mid-turn, picked up by an sf serve that starts under an update (startRunners false): left working with no runner and no stop; the catch-up once the marker goes hands it to a runner, which sends the turn again', async () => {
  const env = await newEnv('runner-workflow-deferred', { ...WORKFLOW, SF_TEST_MARKER_POLL_MS: '200' });
  await killedMidTurn(env, 'H-1');
  const jobs = new JobStore(env.state);
  await writeMarker(env.state, { phase: 'draining', pid: process.pid, pid_start: startTime(process.pid) ?? null, start_commit: 'b'.repeat(40), paused: [], at: now() });
  const served = await serve(env);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const held = (await jobs.read('app', 'H-1'))!;
    assert.deepEqual([held.state, held.error, held.workflow_superseded], ['working', undefined, undefined]);
    // The killed runner's lock file stays; no runner owns it.
    assert.equal(await liveOwner(lockOf(env.state, 'H-1')), undefined);
    await rm(markerPath(env.state));
    await until('the replayed turn to publish', async () => (await jobs.read('app', 'H-1'))?.state === 'awaiting_review');
  } finally {
    await stop(served);
  }
  assert.match((await jobs.readIteration('app', 'H-1', 1)).report, /^replayed\n/);
  assert.deepEqual(stepsOf(await checkpointIn(jobs.dir('app', 'H-1'))).slice(0, 2), ['implement/interrupted', 'implement/completed']);
});

test('invalid recovery data over IPC: the runner\'s pickup stops the workflow job (workflow_recovery_invalid) and Send is refused with that error', async () => {
  const env = await newEnv('runner-workflow-invalid', WORKFLOW);
  const repo = await newRepo(env, 'runner-workflow-invalid-repo', false);
  await putTask(env, repo, 'V-1', 'Invalid');
  await script(env, [{ write: { 'a.txt': '1\n' } }]);
  const jobs = new JobStore(env.state);
  const dir = jobs.dir('app', 'V-1');
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'V-1' });
    await until('the iteration to be published', async () => (await jobs.read('app', 'V-1'))?.state === 'awaiting_review');
    await until('the runner to end', async () => !(await exists(lockOf(env.state, 'V-1'))));
    await writeFile(join(dir, CHECKPOINT_FILE), '{"schema_version": 1}', { mode: 0o600 });
    const said = await runCli(env, ['say', 'app', 'V-1', 'go', 'on']);
    assert.equal(said.code, 1, said.stdout + said.stderr);
    assert.match(said.stderr, /Workflow recovery data is missing or invalid\./);
    const job = (await jobs.read('app', 'V-1'))!;
    assert.deepEqual([job.state, job.error?.code], ['needs_human', 'workflow_recovery_invalid']);
  } finally {
    await stop(served);
  }
});

// The job's frozen workflow, as the real classic template froze it at the claim: the conflict's fact after escalated
// and both stock conflict Say routes exactly as STOCK_EDGES has them.
async function assertConflictRoutesFrozen(dir: string): Promise<void> {
  const { workflow } = (await readVerifiedSnapshot(dir))!.payload;
  assert.deepEqual(workflow.facts?.slice(workflow.facts.indexOf('escalated'), workflow.facts.indexOf('escalated') + 2), ['escalated', 'mr_conflict']);
  assert.deepEqual((workflow.transitions ?? []).filter((edge) => edge.id.startsWith('say_mr_conflict_')), STOCK_EDGES.filter((edge) => edge.id.startsWith('say_mr_conflict_')));
}

// The job's frozen workflow with an infrastructure decision binding (the user's hold for an infrastructure stop), its
// checkpoint moved onto the new digest; while the first turn waits, so no runner writes meanwhile.
async function freezeInfrastructureBinding(dir: string): Promise<void> {
  const snapshot = (await readVerifiedSnapshot(dir))!;
  const { workflow } = snapshot.payload;
  const decisions = { ...workflow.bindings.decisions, infra: { category_handler: 'infrastructure_error', mode: 'human', rule_version: 'v1', actions: { retry: 'retry', stop: 'stop' } } };
  const payload = { ...snapshot.payload, workflow: { ...workflow, bindings: { ...workflow.bindings, decisions } } } as WorkflowSnapshotV1;
  const digest = workflowSnapshotDigest(payload);
  await writeWorkflowSnapshot(dir, Buffer.from(JSON.stringify({ digest, payload })));
  const checkpoint = JSON.parse(await readFile(join(dir, CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
  await writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify({ ...checkpoint, snapshot_digest: digest }), { mode: 0o600 });
  assert.deepEqual(Object.keys((await readVerifiedSnapshot(dir))!.payload.workflow.bindings.decisions ?? {}).includes('infra'), true);
}

// A workflow job (W-<n>) whose first turn changes README.md while its target on origin changes it too: its Clean meets
// a rebase conflict at Commit. turns: the script after the first turn, in the order the Implementer's turns take them
// (an MR text turn before each Commit).
// options: infrastructureBinding, one frozen into the snapshot; workflowClaim, the workspace switched to the workflow
// engine first, so the claim is a workflow claim (job.json's engine) whose agent turns run through guarded launches;
// claude, another Claude Code than the fake.
async function conflictAtCommit(name: string, ticket: string, turns: unknown[], verdicts: unknown[], options: { infrastructureBinding?: boolean; workflowClaim?: boolean; claude?: string } = {}) {
  const env = await newEnv(name, { ...WORKFLOW, SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'auto', SF_CODEX: fakeCodex, SF_CLAUDE_REVIEW: 'ticket', ...(options.claude !== undefined ? { SF_CLAUDE: options.claude } : {}) });
  const repo = await newRepo(env, `${name}-repo`, true);
  const origin = join(temp, `${name}-repo-origin.git`);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed' } } }, env.config);
  await putTask(env, repo, ticket, 'Change README');
  if (options.workflowClaim === true) {
    const engines = join(env.state, 'workspace-engines');
    await mkdir(engines, { recursive: true, mode: 0o700 });
    const history = [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }];
    await writeFile(join(engines, 'app.json'), JSON.stringify({ schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1, history }), { mode: 0o600 });
  }
  await script(env, [{ write: { 'README.md': 'hello world\n' }, startFile: 'started-1', waitFile: 'go-1', text: 'iteration 1' }, ...turns]);
  await codexScript(env, verdicts);
  const jobs = new JobStore(env.state);
  const dir = jobs.dir('app', ticket);
  const served = await serve(env);
  await call(served, 'start', { workspace: 'app', ticket });
  await until('the first turn to start', async () => exists(join(env.home, 'started-1')));
  await until('the checkpoint', async () => exists(join(dir, CHECKPOINT_FILE)));
  await assertConflictRoutesFrozen(dir);
  if (options.infrastructureBinding === true) await freezeInfrastructureBinding(dir);
  const upstream = join(temp, `${name}-upstream`);
  execFileSync('git', ['clone', '-q', origin, upstream]);
  await writeFile(join(upstream, 'README.md'), 'hello upstream\n');
  git(upstream, 'commit', '-q', '-am', 'upstream');
  git(upstream, 'push', '-q', 'origin', 'main');
  await writeFile(join(env.home, 'go-1'), '');
  return { env, served, jobs, dir };
}

const CLEAN_GATE = { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } };

// The conflict's scenarios, four at a time: each has its own environment, repository and sf serve and mostly waits for
// them, and one after another they would take this file past the run's limit for a file (src/run-tests.ts).
describe('a rebase conflict at a workflow run\'s Commit', { concurrency: 4 }, () => {
test('the workflow engine over IPC, a rebase conflict at Commit resolved live: while the turn runs the record, the bound detection, the active Commit and its stamp; then one charge, one new iteration against the frozen target, the plain decision back to review read back, one fresh review, counters and the Say owner unchanged, fresh checks on the resolved tree and ready', async () => {
  const resolve = { write: { 'README.md': 'hello world and upstream\n' }, startFile: 'started-3', waitFile: 'go-3', text: '# Report: W-1, conflict resolution\n\n## Done\nREADME.md: kept both changes.', costTotal: 0.05 };
  const { env, served, jobs, dir } = await conflictAtCommit('runner-conflict-live', 'W-1', [mrTurn('W-1'), resolve, { ...mrTurn('W-1'), costTotal: 0.06 }], [CLEAN_GATE, CLEAN_GATE]);
  try {
    await until('the conflict turn to start', async () => exists(join(env.home, 'started-3')));
    // While it runs: the record, Commit active at the cursor with its bound detection, Claude expected and the turn stamped.
    const record = JSON.parse(await readFile(join(dir, 'commit-conflict.json'), 'utf8')) as Record<string, unknown>;
    const running = await checkpointIn(dir);
    const commit = running.position.attempt!;
    const attempt = running.attempts[commit]!;
    assert.deepEqual([running.position.stepId, attempt.disposition, attempt.adapterAttempt, attempt.usageKeys, attempt.turn_stamp?.role, attempt.turn_stamp?.iteration], ['commit', 'active', commit, ['claude'], 'rebase', 2]);
    assert.deepEqual([record.commit_attempt, record.source_iteration, record.files, (await jobs.read('app', 'W-1'))!.state], [commit, 1, ['README.md'], 'preparing_mr']);
    const target = record.target_oid as string;
    const before = { counters: running.counters, owner: Object.entries(running.attempts).filter(([, each]) => each.stepId === 'implement' && each.resultRef !== undefined).map(([id]) => id) };
    await writeFile(join(env.home, 'go-3'), '');
    await until('the job to be ready', async () => ['ready_for_human_review', 'needs_human'].includes((await jobs.read('app', 'W-1'))?.state ?? ''));
    const ready = (await jobs.read('app', 'W-1'))!;
    assert.deepEqual([ready.state, ready.error, ready.iteration, ready.workflow_superseded], ['ready_for_human_review', undefined, 2, undefined]);
    // The new iteration against the frozen target; no record left.
    assert.equal((await jobs.readMeta('app', 'W-1', 2)).base_commit, target);
    assert.equal(await exists(join(dir, 'commit-conflict.json')), false);
    const done = await checkpointIn(dir);
    const id = `commit-conflict-review:${commit}`;
    // Applied once, right after Commit's, before the fresh round's own decisions.
    assert.equal(done.decisions.applied.filter((each) => each === id).length, 1);
    assert.equal(done.decisions.applied.some((each) => each === `result:${commit}`), false);
    // Commit charged once with the turn's measured cost, completed with its bound detection result.
    const settled = done.attempts[commit]!;
    assert.deepEqual([settled.disposition, settled.settled_sessions, settled.adapterAttempt], ['completed', [settled.turn_stamp!.turn], commit]);
    assert.equal(done.continuations?.[id], undefined);
    // The charge is the stamped turn's measured reading (its own Implementer record). The session's running total is
    // 0.0123 after the first turn and the first MR text turn, 0.05 after the conflict turn and 0.06 after the last MR
    // text turn, and nothing else costs USD here: exactly 0.06 in all, so a second charge of the 0.0377 shows.
    assert.deepEqual(await attemptSessions(jobs, ready, 'commit', settled, true, identityOf(done, commit)), [{ id: settled.turn_stamp!.turn, readings: { claude: 0.0377 } }]);
    const usd = (checkpoint: WorkflowCheckpointV1): [number, boolean] => [Math.round(checkpoint.usage.claude_usd.total * 1e6) / 1e6, checkpoint.usage.claude_usd.complete];
    assert.deepEqual([usd(running), usd(done)], [[0.0123, true], [0.06, true]]);
    // One fresh review round after the decision (each reviewer once), the counters (the workflow iteration, review_fix's
    // uses among them) and the Say owner unchanged.
    const rounds = Object.values(done.attempts).filter((each) => each.stepId === 'review_round');
    assert.equal(rounds.filter((each) => Date.parse(each.startedAt) > Date.parse(settled.startedAt)).length, 1);
    assert.deepEqual(done.counters, before.counters);
    const reviewFix = (await readVerifiedSnapshot(dir))!.payload.workflow.transitions!.findIndex((edge) => edge.id === 'review_fix');
    assert.equal(done.counters.edgeUses[reviewFix], before.counters.edgeUses[reviewFix]);
    assert.deepEqual(Object.entries(done.attempts).filter(([, each]) => each.stepId === 'implement' && each.resultRef !== undefined).map(([attemptKey]) => attemptKey), before.owner);
    assert.equal(Object.values(done.attempts).some((each) => each.stepId === 'fix'), false);
    // The resolved tree's checks ran fresh: iteration 2's tests record, of the workspace's command, for a tree that is not
    // the reviewed iteration's (so iteration 1's proof, of the older tree, could not stand for it).
    const fresh = await jobs.readTests('app', 'W-1', 2, 'tests');
    assert.deepEqual([fresh?.command, fresh?.outcome], ['echo all tests passed', 'passed']);
    const [reviewedTree, resolvedTree] = [(await jobs.readMeta('app', 'W-1', 1)).commit_tree, (await jobs.readMeta('app', 'W-1', 2)).commit_tree];
    assert.ok(reviewedTree !== undefined && resolvedTree !== undefined && reviewedTree !== resolvedTree, `${reviewedTree} ${resolvedTree}`);
  } finally {
    await stop(served);
  }
});

test('the workflow engine over IPC, a conflict turn at Commit that leaves its markers: the rebase aborted, mr_conflict on the same attempt with no Retry; Say routes to the Implementer step that owns the change (implement, then after a Fix round fix), its message delivered once, through review to ready', async () => {
  const GATE_FIX = { output: { verdict: 'fix', summary: 'One thing.', items: [{ severity: 'major', path: 'README.md', problem: 'Say more.', expected: 'More words.' }], accepted_sensitive: [] } };
  for (const owner of ['implement', 'fix'] as const) {
    const ticket = owner === 'implement' ? 'W-2' : 'W-3';
    const say = `Take upstream's README line as it is (${owner}).`;
    const fixRound = owner === 'fix' ? [{ write: { 'notes.txt': 'more words\n' }, text: `# Report: ${ticket}, iteration 2\n\n## Done\nNotes.\n\n## Fix 1 items\n| R1 | fixed | notes.txt |` }] : [];
    const turns = [...fixRound, mrTurn(ticket), { text: 'Could not resolve.' }, { write: { 'README.md': 'hello upstream\n', 'b.txt': 'b\n' }, text: 'Done as told.' }, mrTurn(ticket)];
    const { env, served, jobs, dir } = await conflictAtCommit(`runner-conflict-say-${owner}`, ticket, turns, owner === 'fix' ? [GATE_FIX, CLEAN_GATE, CLEAN_GATE] : [CLEAN_GATE, CLEAN_GATE]);
    try {
      await until('the conflict stop, its record removed', async () => (await jobs.read('app', ticket))?.state === 'needs_human' && !(await exists(join(dir, 'commit-conflict.json'))));
      const stopped = (await jobs.read('app', ticket))!;
      assert.equal(stopped.error?.code, 'mr_conflict', JSON.stringify(stopped.error));
      const atStop = await checkpointIn(dir);
      const commit = atStop.position.attempt!;
      assert.deepEqual([atStop.position.stepId, atStop.attempts[commit]!.disposition, atStop.results.commit?.status, await exists(join(dir, 'commit-conflict.json')), stopped.mr_conflict_turn], ['commit', 'completed', 'needs_human', false, false],
        JSON.stringify({ stopped, superseded: atStop.superseded, last: atStop.decisions.last?.id }));
      assert.equal(jobActions(stopped, { ledger: [], review: undefined, gate: undefined, mrHost: null, engine: 'workflow' }, new Date()).actions.some((action) => action.action === 'retry'), false);
      const retried = await runCli(env, ['retry', 'app', ticket]);
      assert.equal(retried.code, 1, retried.stdout + retried.stderr);
      const said = await runCli(env, ['say', 'app', ticket, say]);
      assert.equal(said.code, 0, said.stdout + said.stderr);
      await until('the job to be ready', async () => ['ready_for_human_review', 'needs_human'].includes((await jobs.read('app', ticket))?.state ?? '') && (await jobs.read('app', ticket))!.error?.code !== 'mr_conflict');
      const ready = (await jobs.read('app', ticket))!;
      assert.deepEqual([ready.state, ready.error, ready.workflow_superseded], ['ready_for_human_review', undefined, undefined], owner);
      const done = await checkpointIn(dir);
      const continuation = done.continuations?.[`command:say:${commit}`];
      assert.deepEqual([continuation?.route, continuation?.route === 'workflow' && continuation.decision.kind !== 'needs_human' && continuation.decision.kind !== 'wait' ? continuation.decision.to : undefined], ['workflow', owner], owner);
      const rule = continuation?.route === 'workflow' && continuation.decision.kind !== 'needs_human' && continuation.decision.kind !== 'wait' ? continuation.decision.rule : undefined;
      assert.deepEqual(rule?.kind === 'edge' ? rule.edgeId : undefined, `say_mr_conflict_${owner}`);
      // The message reached the Implementer once.
      const prompts = (await readFile(jobs.eventsPath('app', ticket), 'utf8')).split('\n').filter((line) => line.includes('"prompt"') && line.includes(say.slice(0, 30)));
      assert.equal(prompts.length, 1, owner);
    } finally {
      await stop(served);
    }
  }
});

test('the workflow engine over IPC, a conflict turn at Commit that fails or reaches its turn limit: it runs once (no continuation, no other turn), the rebase aborted, mr_conflict on the same Commit attempt, the record gone and Retry refused', async () => {
  for (const [kind, ticket, failing] of [['failed', 'W-5', { subtype: 'error_during_execution', text: 'Gave up.' }], ['turn limit', 'W-6', { maxTurns: true, text: 'Out of turns.' }]] as const) {
    // A turn after the failing one, which only a continuation or a resend would take.
    const never = { write: { 'README.md': 'never\n' }, text: 'never' };
    const { env, served, jobs, dir } = await conflictAtCommit(`runner-conflict-${ticket}`, ticket, [mrTurn(ticket), failing, never], [CLEAN_GATE]);
    try {
      await until('the conflict stop, its record removed', async () => (await jobs.read('app', ticket))?.state === 'needs_human' && !(await exists(join(dir, 'commit-conflict.json'))));
      const stopped = (await jobs.read('app', ticket))!;
      assert.equal(stopped.error?.code, 'mr_conflict', `${kind}: ${JSON.stringify(stopped.error)}`);
      assert.equal(stopped.mr_conflict_turn, false, kind);
      const checkpoint = await checkpointIn(dir);
      const commit = checkpoint.position.attempt!;
      const attempt = checkpoint.attempts[commit]!;
      // The same attempt completed with its bound detection result; its stamped turn settled once.
      assert.deepEqual([checkpoint.position.stepId, attempt.disposition, attempt.adapterAttempt, checkpoint.results.commit?.status, attempt.settled_sessions], ['commit', 'completed', commit, 'needs_human', [attempt.turn_stamp!.turn]], kind);
      assert.equal(Object.values(checkpoint.attempts).filter((each) => each.stepId === 'commit').length, 1, kind);
      // The rebase aborted, the reviewed branch as it was.
      assert.equal(execFileSync('git', ['status'], { cwd: stopped.worktree!, encoding: 'utf8' }).includes('rebase in progress'), false, kind);
      // The first turn, the MR text turn and the conflict turn: nothing taken after it.
      assert.equal(Number((await readFile(join(env.home, 'fake-claude.count'), 'utf8')).trim()), 3, kind);
      const retried = await runCli(env, ['retry', 'app', ticket]);
      assert.equal(retried.code, 1, `${kind}: ${retried.stdout}${retried.stderr}`);
      assert.deepEqual([(await jobs.read('app', ticket))!.error?.code, (await checkpointIn(dir)).attempts[commit]!.disposition], ['mr_conflict', 'completed'], kind);
    } finally {
      await stop(served);
    }
  }
});

test('a workflow job whose runner died during its conflict turn after Git continued the rebase: the runner\'s own pickup, then sf serve\'s, stop it at workflow_recovery_invalid naming the pre-rebase commit; the record and the continued worktree stay as found, no turn or review starts', async () => {
  const wait = { write: { 'README.md': 'never written\n' }, startFile: 'started-3', waitFile: 'never-3', text: 'never' };
  let { env, served, jobs, dir } = await conflictAtCommit('runner-conflict-continued', 'W-7', [mrTurn('W-7'), wait], [CLEAN_GATE]);
  try {
    await until('the conflict turn to start', async () => exists(join(env.home, 'started-3')));
    await stop(served);
    const runner = Number((await readFile(lockPath(dir), 'utf8')).trim().split(' ')[0]);
    process.kill(runner, 'SIGKILL');
    await until('the runner to end', async () => !alive(runner));
    // The rebase continued in the worktree (as the turn would have), before anything picks the job up.
    const worktree = (await jobs.read('app', 'W-7'))!.worktree!;
    await writeFile(join(worktree, 'README.md'), 'hello world and upstream\n');
    execFileSync('git', ['add', 'README.md'], { cwd: worktree });
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'core.editor=true', 'rebase', '--continue'], { cwd: worktree, stdio: 'ignore' });
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktree, encoding: 'utf8' }).trim();
    const record = await readFile(join(dir, 'commit-conflict.json'), 'utf8');
    const oid = (JSON.parse(record) as { pre_rebase_oid: string }).pre_rebase_oid;
    const count = await readFile(join(env.home, 'fake-claude.count'), 'utf8');
    const reviews = await readFile(join(env.home, 'fake-review.count'), 'utf8').catch(() => '');
    const found = async (): Promise<void> => {
      const stopped = (await jobs.read('app', 'W-7'))!;
      assert.deepEqual([stopped.state, stopped.error?.code, stopped.iteration], ['needs_human', 'workflow_recovery_invalid', 1]);
      assert.ok(stopped.error!.message.includes(oid) && stopped.error!.message.endsWith('Restart or Abort the job.'), stopped.error!.message);
      assert.equal(await readFile(join(dir, 'commit-conflict.json'), 'utf8'), record);
      assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktree, encoding: 'utf8' }).trim(), head);
      assert.deepEqual([await readFile(join(env.home, 'fake-claude.count'), 'utf8'), await readFile(join(env.home, 'fake-review.count'), 'utf8').catch(() => '')], [count, reviews]);
      assert.equal((await checkpointIn(dir)).attempts[(JSON.parse(record) as { commit_attempt: string }).commit_attempt]!.stepId, 'commit');
    };
    // The runner's pickup (no sf serve running).
    const run = await runCli(env, ['run', 'app', 'W-7']);
    assert.equal(run.code, 0, run.stdout + run.stderr);
    await found();
    const settled = (await checkpointIn(dir)).usage;
    // Then sf serve's pickup: the stop in place, nothing settled again.
    served = await serve(env);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await found();
    assert.deepEqual((await checkpointIn(dir)).usage, settled);
  } finally {
    await stop(served);
  }
});

test('a workflow job whose runner died during its conflict turn at Commit: the restarted sf serve stops it at workflow_recovery_invalid naming the pre-rebase commit, the record and the rebase left as found, no new turn or review; Go on, Say and Retry refused while the record stays', async () => {
  const wait = { write: { 'README.md': 'never written\n' }, startFile: 'started-3', waitFile: 'never-3', text: 'never' };
  let { env, served, jobs, dir } = await conflictAtCommit('runner-conflict-cut', 'W-4', [mrTurn('W-4'), wait], [CLEAN_GATE]);
  try {
    await until('the conflict turn to start', async () => exists(join(env.home, 'started-3')));
    await stop(served);
    const runner = Number((await readFile(lockPath(dir), 'utf8')).trim().split(' ')[0]);
    process.kill(runner, 'SIGKILL');
    await until('the runner to end', async () => !alive(runner));
    const record = await readFile(join(dir, 'commit-conflict.json'), 'utf8');
    const worktree = (await jobs.read('app', 'W-4'))!.worktree!;
    const turns = (await readFile(join(env.home, 'fake-claude.log'), 'utf8').catch(() => '')).length;
    served = await serve(env);
    await until('the recovery stop', async () => (await jobs.read('app', 'W-4'))?.error?.code === 'workflow_recovery_invalid');
    const stopped = (await jobs.read('app', 'W-4'))!;
    const oid = (JSON.parse(record) as { pre_rebase_oid: string }).pre_rebase_oid;
    assert.ok(stopped.error!.message.includes(oid) && stopped.error!.message.endsWith('Restart or Abort the job.'), stopped.error!.message);
    assert.equal(await readFile(join(dir, 'commit-conflict.json'), 'utf8'), record);
    assert.equal(execFileSync('git', ['status'], { cwd: worktree, encoding: 'utf8' }).includes('rebase in progress'), true);
    for (const args of [['say', 'app', 'W-4', 'Go on.'], ['say', 'app', 'W-4', 'Use theirs.'], ['retry', 'app', 'W-4']]) {
      const refused = await runCli(env, args);
      assert.equal(refused.code, 1, args.join(' '));
      assert.match(refused.stderr, /Conflict resolution is stopped\. Restart or Abort the job\./, args.join(' '));
    }
    assert.equal((await readFile(join(env.home, 'fake-claude.log'), 'utf8').catch(() => '')).length, turns);
    assert.equal((await jobs.read('app', 'W-4'))!.state, 'needs_human');
  } finally {
    await stop(served);
  }
});

// Every agent scratch .claude.json of the job given a second link (held by the test), so the next guarded launch that
// prepares that scratch refuses before its provider starts (src/agent-scratch.ts: scratch_unsafe).
async function unsafeScratch(dir: string, name: string): Promise<number> {
  const root = join(dir, 'agent-scratch');
  let linked = 0;
  for (const key of await readdir(root).catch(() => [] as string[])) {
    const global = join(root, key, 'config', '.claude.json');
    if (await exists(global)) {
      await link(global, join(temp, `${name}-${key}.claude.json`));
      linked += 1;
    }
  }
  return linked;
}

// The fake Claude Code with the assistant message the real CLI sends before the result of a failed login (error
// authentication_failed, src/execution/agent-runs.ts's claudeAuthFailed), which the fake's loginExpired leaves out.
// measured false: it exits then, with no result, so the turn's usage is never reported.
async function signInFailingClaude(name: string, measured: boolean): Promise<string> {
  const path = join(temp, `${name}.mjs`);
  await writeFile(path, `#!/usr/bin/env node
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
  if (String(chunk).includes('"api_error_status":401')) {
    const { session_id, result } = JSON.parse(String(chunk));
    write(JSON.stringify({ type: 'assistant', session_id, uuid: crypto.randomUUID(), parent_tool_use_id: null, error: 'authentication_failed', message: { role: 'assistant', content: [{ type: 'text', text: result }] } }) + '\\n', () => ${measured ? 'undefined' : 'process.exit(1)'});
    if (${!measured}) return true;
  }
  return write(chunk, ...rest);
};
await import(${JSON.stringify(pathToFileURL(FAKE).href)});
`, { mode: 0o755 });
  return path;
}

test('the holds of a conflict turn at Commit, through real guarded launches of a workflow claim with an infrastructure decision binding frozen (its scratch refused before the provider starts; its sign-in failed): the rebase aborted, the same attempt completed, the record gone, the native stop with Restart and Abort alone and no decision request; the refusal of the rebase role at the Commit handler proves zero after the cleanup, the failed sign-in is charged as measured, once, or as unknown without a reading; Go on, Say and Retry refused with the exact words at sf serve\'s admission and when queued in the runner, nothing pinned or begun', async () => {
  const refusal = /Conflict resolution is stopped\. Restart or Abort the job\./;
  await Promise.all((['sandbox', 'sign_in', 'sign_in_unmeasured'] as const).map(async (kind) => {
    const ticket = { sandbox: 'W-8', sign_in: 'W-9', sign_in_unmeasured: 'W-13' }[kind];
    const mr = { ...mrTurn(ticket), startFile: 'started-mr', waitFile: 'go-mr' };
    const conflictTurn = kind === 'sandbox' ? { text: 'never launched' } : { loginExpired: {}, costTotal: 0.2 };
    const claude = kind === 'sandbox' ? {} : { claude: await signInFailingClaude(`${kind}-failing-claude`, kind === 'sign_in') };
    const { env, served, jobs, dir } = await conflictAtCommit(`runner-hold-${ticket}`, ticket, [mr, conflictTurn], [CLEAN_GATE], { infrastructureBinding: true, workflowClaim: true, ...claude });
    assert.equal((await jobs.read('app', ticket))!.engine, 'workflow');
    try {
      await until('the MR text turn to start', async () => exists(join(env.home, 'started-mr')));
      if (kind === 'sandbox') assert.ok((await unsafeScratch(dir, `runner-conflict-hold-${ticket}`)) > 0, 'a guarded launch made the job\'s agent scratch');
      await writeFile(join(env.home, 'go-mr'), '');
      await until('the hold', async () => (await jobs.read('app', ticket))?.state === 'needs_human');
      await until('the runner to end', async () => !(await exists(lockOf(env.state, ticket))));
      const stopped = (await jobs.read('app', ticket))!;
      const checkpoint = await checkpointIn(dir);
      const commit = checkpoint.position.attempt!;
      const attempt = checkpoint.attempts[commit]!;
      if (kind === 'sandbox') {
        assert.equal(stopped.error?.code, 'sandbox_unavailable', JSON.stringify(stopped.error));
        assert.ok(stopped.error!.message.startsWith('The workflow agent sandbox could not start') && stopped.error!.message.endsWith('. Restart or Abort the job.'), stopped.error!.message);
        // Bound to the stamped turn of this attempt, in the rebase role at the Commit handler: zero, still after the record's cleanup.
        assert.deepEqual([attempt.turn_refusal?.turn, attempt.turn_refusal?.attempt], [attempt.turn_stamp?.turn, commit]);
        const evidence = JSON.parse(await readFile(join(dir, attempt.turn_refusal!.path), 'utf8')) as { role: string; executor: { handler: string; vendor: string }; reason: string };
        assert.deepEqual([evidence.role, evidence.executor.handler, evidence.executor.vendor, evidence.reason], ['rebase', 'commit', 'claude', 'scratch_unsafe']);
        assert.equal(await refusalProvesZero(dir, stopped, attempt, identityOf(checkpoint, commit)), true);
      } else {
        assert.deepEqual([stopped.error, attempt.turn_refusal], [{ code: 'workflow_auth_refresh_required', message: 'Sign in to the agent on this machine before restarting. Restart or Abort the job.' }, undefined]);
      }
      // The session's running total: 0.0123 before the conflict turn, 0.2 after the failed sign-in that reported its result. Each turn charged once.
      const [reading, total] = { sandbox: [0, 0.0123], sign_in: [0.1877, 0.2], sign_in_unmeasured: [null, 0.0123] }[kind];
      assert.deepEqual(await attemptSessions(jobs, stopped, 'commit', attempt, true, identityOf(checkpoint, commit)), [{ id: attempt.turn_stamp!.turn, readings: { claude: reading } }], kind);
      assert.deepEqual([Math.round(checkpoint.usage.claude_usd.total * 1e6) / 1e6, checkpoint.usage.claude_usd.complete], [total, reading !== null], kind);
      // Rolled back and settled at Commit: the same attempt completed with its bound detection, its turn charged once, the record gone.
      assert.deepEqual([checkpoint.position.stepId, attempt.disposition, attempt.adapterAttempt, checkpoint.results.commit?.status, attempt.settled_sessions], ['commit', 'completed', commit, 'needs_human', [attempt.turn_stamp!.turn]], kind);
      assert.deepEqual([stopped.mr_conflict_turn, stopped.workflow_superseded, stopped.workflow_decision, await exists(join(dir, 'commit-conflict.json'))], [false, undefined, `result:${commit}`, false], kind);
      assert.equal(execFileSync('git', ['status'], { cwd: stopped.worktree!, encoding: 'utf8' }).includes('rebase in progress'), false, kind);
      assert.deepEqual(Object.keys(checkpoint.decision_requests ?? {}), [], kind);
      assert.deepEqual(jobActions(stopped, { ledger: [], review: undefined, gate: undefined, mrHost: null, engine: 'workflow' }, new Date()).actions.map((action) => action.action), ['restart', 'abort'], kind);
      const bytes = await readFile(join(dir, CHECKPOINT_FILE), 'utf8');
      for (const args of [['say', 'app', ticket, 'Go on.'], ['say', 'app', ticket, 'Use theirs.'], ['retry', 'app', ticket]]) {
        const refused = await runCli(env, args);
        assert.equal(refused.code, 1, `${args.join(' ')}: ${refused.stdout}${refused.stderr}`);
        assert.match(refused.stderr, refusal, args.join(' '));
      }
      // Queued before the hold (as sf serve queued them): the runner refuses each as it takes it.
      const ids = [await enqueue(dir, { kind: 'say', message: 'Go on.' }), await enqueue(dir, { kind: 'say', message: 'Use theirs.' }), await enqueue(dir, { kind: 'retry' })];
      const run = await runCli(env, ['run', 'app', ticket]);
      assert.equal(run.code, 0, run.stderr);
      for (const id of ids) {
        const reply = JSON.parse(await readFile(join(dir, 'replies', `${id}.json`), 'utf8')) as { ok: boolean; error?: { code: string; message: string } };
        assert.deepEqual([reply.ok, reply.error?.code], [false, 'invalid_state'], id);
        assert.match(reply.error!.message, refusal);
      }
      const after = (await jobs.read('app', ticket))!;
      assert.deepEqual([after.state, after.error, after.workflow_superseded], ['needs_human', stopped.error, undefined], kind);
      assert.equal(await readFile(join(dir, CHECKPOINT_FILE), 'utf8'), bytes, kind);
    } finally {
      await stop(served);
    }
  }));
});

test('a resolved conflict whose fresh review cannot start: MR preparation\'s ordinary stop (mr_failed) at the new iteration with the hand-off\'s decision kept, no conflict stop, no record and no Retry; Go on has the iteration reviewed and the job gets ready', async () => {
  const resolve = { write: { 'README.md': 'hello world and upstream\n' }, startFile: 'started-3', waitFile: 'go-3', text: 'Resolved.' };
  const { env, served, jobs, dir } = await conflictAtCommit('runner-conflict-review-start', 'W-12', [mrTurn('W-12'), resolve, { write: { 'b.txt': 'b\n' }, text: 'Went on.' }, mrTurn('W-12')], [CLEAN_GATE, CLEAN_GATE]);
  try {
    await until('the conflict turn to start', async () => exists(join(env.home, 'started-3')));
    // The review's start reads the new iteration's gate.json: a folder there makes that read fail.
    const gate = join(jobs.iterationDir('app', 'W-12', 2), 'gate.json');
    await mkdir(gate, { recursive: true });
    await writeFile(join(env.home, 'go-3'), '');
    await until('the stop', async () => (await jobs.read('app', 'W-12'))?.state === 'needs_human');
    await until('the runner to end', async () => !(await exists(lockOf(env.state, 'W-12'))));
    const stopped = (await jobs.read('app', 'W-12'))!;
    const checkpoint = await checkpointIn(dir);
    const id = checkpoint.decisions.last!.id;
    assert.match(id, /^commit-conflict-review:/);
    assert.deepEqual([stopped.error?.code, stopped.iteration, stopped.workflow_decision, stopped.workflow_superseded], ['mr_failed', 2, id, undefined]);
    assert.match(stopped.error!.message, /^MR preparation failed inside the factory: /);
    assert.equal(await exists(join(dir, 'commit-conflict.json')), false);
    await rm(gate, { recursive: true });
    // The resolution was never reviewed: no Retry of MR preparation past its review.
    const retried = await runCli(env, ['retry', 'app', 'W-12']);
    assert.equal(retried.code, 1, retried.stdout + retried.stderr);
    const said = await runCli(env, ['say', 'app', 'W-12', 'Go on.']);
    assert.equal(said.code, 0, said.stdout + said.stderr);
    await until('the job to be ready', async () => ['ready_for_human_review', 'needs_human'].includes((await jobs.read('app', 'W-12'))?.state ?? '') && (await jobs.read('app', 'W-12'))!.iteration === 3);
    const ready = (await jobs.read('app', 'W-12'))!;
    assert.deepEqual([ready.state, ready.error], ['ready_for_human_review', undefined]);
    assert.ok((await jobs.readGate('app', 'W-12', 3)) !== undefined);
  } finally {
    await stop(served);
  }
});

test('a workflow conflict turn at Commit that continues or aborts the rebase itself: MR preparation still ends it at Commit, the recovery stop naming the pre-rebase commit, the record and the worktree as the turn left them, nothing published', async () => {
  for (const [ticket, run] of [['W-10', [['git', 'rebase', '--abort']]], ['W-11', [['git', 'add', 'README.md'], ['git', '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'core.editor=true', 'rebase', '--continue']]]] as const) {
    const turn = { write: { 'README.md': 'hello world and upstream\n' }, run, text: 'Done with Git myself.' };
    const { env, served, jobs, dir } = await conflictAtCommit(`runner-conflict-git-${ticket}`, ticket, [mrTurn(ticket), turn], [CLEAN_GATE]);
    try {
      await until('the recovery stop', async () => (await jobs.read('app', ticket))?.state === 'needs_human');
      const stopped = (await jobs.read('app', ticket))!;
      const record = JSON.parse(await readFile(join(dir, 'commit-conflict.json'), 'utf8')) as { pre_rebase_oid: string; commit_attempt: string };
      assert.equal(stopped.error?.code, 'workflow_recovery_invalid', JSON.stringify(stopped.error));
      assert.ok(stopped.error!.message.includes(record.pre_rebase_oid) && stopped.error!.message.endsWith('Restart or Abort the job.'), stopped.error!.message);
      assert.deepEqual([stopped.iteration, execFileSync('git', ['status'], { cwd: stopped.worktree!, encoding: 'utf8' }).includes('rebase in progress')], [1, false], ticket);
      const checkpoint = await checkpointIn(dir);
      assert.deepEqual([checkpoint.position.attempt, checkpoint.attempts[record.commit_attempt]!.disposition, checkpoint.attempts[record.commit_attempt]!.settled_sessions?.length], [record.commit_attempt, 'active', 1], ticket);
      const retried = await runCli(env, ['retry', 'app', ticket]);
      assert.equal(retried.code, 1, retried.stdout + retried.stderr);
    } finally {
      await stop(served);
    }
  }
});
});

// ---------- The dashboard screenshots of a dashboard change in the factory's own workspace ----------

const WEB_TSCONFIG = JSON.stringify({ compilerOptions: { target: 'es2023', strict: true, types: [], lib: ['es2023', 'dom'], rootDir: 'web' }, include: ['web'] });
const SHOT_MR = (ticket: string): string => [
  `feat(${ticket}): Draw the board`, '',
  '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
  '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
].join('\n');
// A dashboard change (factory/web/board.ts, with the tsconfig the capture compiles), then its MR text
// turn with what it is given (a startFile, a waitFile).
const shotTurns = (ticket: string, mrTurnExtra: Record<string, unknown> = {}): unknown[] => [
  { write: { 'factory/tsconfig.web.json': WEB_TSCONFIG, 'factory/web/board.ts': '"use strict";\nconst board: number = 1;\nvoid board;\n' } },
  { write: { [`.software-factory/${ticket}.mr.md`]: SHOT_MR(ticket) }, text: 'prepared', ...mrTurnExtra },
];
const BOARD = ['#board [light]', '#board [dark]'];

// The factory's own workspace with a test command, a fake Chrome of mode and the given settings; its
// repository holds the capture's fixture package on main, before any job checks it out.
async function shotEnv(name: string, mode: FakeChromeMode, settings: Record<string, string>, testCommand = (_env: Env) => 'echo all tests passed'): Promise<{ env: Env; repo: string; jobs: JobStore; chrome: Awaited<ReturnType<typeof writeFakeChrome>> }> {
  const chrome = await writeFakeChrome(join(temp, name), mode);
  const env = await newEnv(name, { ...settings, SF_DASHBOARD_CHROME: chrome.path });
  const repo = await newRepo(env, `${name}-repo`, false);
  await seedFixturePackage(repo);
  git(repo, 'add', 'factory');
  git(repo, 'commit', '-q', '-m', 'the fixture package');
  await saveRegistry({ workspaces: { [FACTORY_WORKSPACE]: { read_checkout: repo, work_checkout: repo, test_command: testCommand(env) } } }, env.config);
  return { env, repo, jobs: new JobStore(env.state), chrome };
}
const shotEvents = async (jobs: JobStore, ticket: string): Promise<Array<Record<string, any>>> =>
  (await readFile(jobs.eventsPath(FACTORY_WORKSPACE, ticket), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, any>);
const screenshotCallsIn = async (log: string): Promise<number> => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter((line) => line === 'Page.captureScreenshot').length;
const waiting = async (jobs: JobStore, ticket: string): Promise<boolean> => ['ready_for_human_review', 'needs_human'].includes((await jobs.read(FACTORY_WORKSPACE, ticket))?.state ?? '');

test('the workflow engine over IPC, a dashboard change: the checks first (mr_prep), then the dashboard screenshots bound to the very attempt they published, then the MR text, the quality floor and the commit', async () => {
  const { env, repo, jobs } = await shotEnv('runner-shots-workflow', 'ok', { ...WORKFLOW, SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'auto', SF_CODEX: fakeCodex, SF_CLAUDE_REVIEW: 'ticket' });
  await writeTask({ name: FACTORY_WORKSPACE, readCheckout: repo, workCheckout: repo }, 'W-2', task('W-2', 'Draw the board'), jobs);
  await script(env, shotTurns('W-2'));
  await codexScript(env, [{ output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } }]);
  const dir = jobs.dir(FACTORY_WORKSPACE, 'W-2');
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: FACTORY_WORKSPACE, ticket: 'W-2' });
    await until('the job to wait for the user', () => waiting(jobs, 'W-2'));
  } finally {
    await stop(served);
  }
  const ended = (await jobs.read(FACTORY_WORKSPACE, 'W-2'))!;
  const checkpoint = await checkpointIn(dir);
  assert.equal(ended.state, 'ready_for_human_review', `${JSON.stringify(ended.error)} ${stepsOf(checkpoint).join(' ')}`);
  assert.deepEqual(stepsOf(checkpoint), [
    'implement/completed', 'review_round/completed', 'codex_gate/completed', 'clean/completed', 'mr_prep/completed', 'tests/completed', 'dashboard_screenshots/completed', 'mr_text/completed',
    'evidence/completed', 'commit/completed',
  ]);
  const capture = await verifiedScreenshots(jobs, ended);
  assert.ok(capture !== undefined);
  // The labels the capture took, published with its result.
  assert.deepEqual(capture.result.dashboard_expected_labels, BOARD);
  const step = Object.values(checkpoint.attempts).find((attempt) => attempt.stepId === 'dashboard_screenshots')!;
  assert.deepEqual([step.adapterAttempt, step.resultRef?.step, step.resultRef?.path], [capture.result.attempt, 'dashboard_screenshots', `dashboard-screenshots-1.result-${capture.result.attempt}.json`]);
  assert.equal((await readBoundResult(dir, step.resultRef!))?.attempt, capture.result.attempt);
  assert.equal(checkpoint.results.dashboard_screenshots?.status, 'pass');
  // The tests' end, then the capture's, then the MR text turn's prompt.
  const events = await shotEvents(jobs, 'W-2');
  const index = (find: (event: Record<string, any>) => boolean): number => events.findIndex(find);
  const [tested, shot, mrPrompt] = [index((event) => event.type === 'tests'), index((event) => event.type === 'dashboard_screenshots'), index((event) => typeof event.prompt === 'string' && event.prompt.includes('merge request'))];
  assert.ok(tested >= 0 && shot > tested && mrPrompt > shot, `${tested} ${shot} ${mrPrompt}`);
  assert.equal(ended.workflow_superseded, undefined);
});

test('a workflow job whose runner died during the dashboard capture: its runner goes on from the capture\'s attempt (no failure charged) and, with nothing published within it, captures afresh to ready', async () => {
  const { env, repo, jobs, chrome } = await shotEnv('runner-shots-replay', 'hang', { ...WORKFLOW, SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'auto', SF_CODEX: fakeCodex, SF_CLAUDE_REVIEW: 'ticket' });
  await writeTask({ name: FACTORY_WORKSPACE, readCheckout: repo, workCheckout: repo }, 'W-3', task('W-3', 'Draw the board'), jobs);
  await script(env, shotTurns('W-3'));
  await codexScript(env, [{ output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } }]);
  const dir = jobs.dir(FACTORY_WORKSPACE, 'W-3');
  let served = await serve(env);
  await call(served, 'start', { workspace: FACTORY_WORKSPACE, ticket: 'W-3' });
  await until('the capture to wait on its first screenshot', async () => (await readFile(chrome.log, 'utf8').catch(() => '')).includes('Page.captureScreenshot'));
  const pid = Number((await readFile(join(dir, 'runner.pid'), 'utf8')).trim().split(' ')[0]);
  await stop(served, 'SIGKILL');
  process.kill(-pid, 'SIGKILL');
  await until('the runner to die', async () => !alive(pid));
  assert.equal((await jobs.read(FACTORY_WORKSPACE, 'W-3'))!.state, 'preparing_mr');
  assert.equal(await verifiedScreenshots(jobs, (await jobs.read(FACTORY_WORKSPACE, 'W-3'))!), undefined);
  await chrome.setMode('ok');
  served = await serve(env);
  try {
    await until('the replayed capture to be ready', () => waiting(jobs, 'W-3'));
  } finally {
    await stop(served);
  }
  const job = (await jobs.read(FACTORY_WORKSPACE, 'W-3'))!;
  assert.deepEqual([job.state, job.error, job.workflow_superseded], ['ready_for_human_review', undefined, undefined]);
  const checkpoint = await checkpointIn(dir);
  // One attempt of the capture, completed with the fresh capture's result; no failure, no counter.
  const capture = await verifiedScreenshots(jobs, job);
  const attempts = Object.values(checkpoint.attempts).filter((attempt) => attempt.stepId === 'dashboard_screenshots');
  assert.deepEqual(attempts.map((attempt) => [attempt.disposition, attempt.adapterAttempt]), [['completed', capture?.result.attempt]]);
  assert.equal(checkpoint.results.dashboard_screenshots?.status, 'pass');
  assert.deepEqual(checkpoint.counters.edgeUses, {});
  assert.equal(await screenshotCallsIn(chrome.log), 3);
});

test('a workflow job whose runner died during its preparation\'s checks, with a complete capture of the iteration published before that preparation: the replay captures afresh (the older one never bound, no workflow_result_mismatch) to ready', async () => {
  // The first test run hangs (the runner is killed during it); the second passes.
  const marker = (env: Env): string => join(env.home, 'tests-ran');
  const { env, repo, jobs, chrome } = await shotEnv('runner-shots-stale', 'ok', { ...WORKFLOW, SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'auto', SF_CODEX: fakeCodex, SF_CLAUDE_REVIEW: 'ticket' },
    (each) => `test -f '${marker(each)}' && echo all tests passed || { touch '${marker(each)}'; sleep 60; }`);
  await writeTask({ name: FACTORY_WORKSPACE, readCheckout: repo, workCheckout: repo }, 'W-4', task('W-4', 'Draw the board'), jobs);
  await script(env, shotTurns('W-4'));
  await codexScript(env, [{ output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } }]);
  const dir = jobs.dir(FACTORY_WORKSPACE, 'W-4');
  let served = await serve(env);
  await call(served, 'start', { workspace: FACTORY_WORKSPACE, ticket: 'W-4' });
  await until('the tests to run', async () => exists(marker(env)));
  // An earlier preparation's capture of the same iteration, complete and readable.
  const running = (await jobs.read(FACTORY_WORKSPACE, 'W-4'))!;
  const older = await saveDashboardScreenshots(dir, running.iteration, '2026-01-01T00:00:00.000Z', BOARD, BOARD.map((label) => ({ label, png: ONE_PIXEL_PNG })));
  const pid = Number((await readFile(join(dir, 'runner.pid'), 'utf8')).trim().split(' ')[0]);
  await stop(served, 'SIGKILL');
  process.kill(-pid, 'SIGKILL');
  await until('the runner to die', async () => !alive(pid));
  served = await serve(env);
  try {
    await until('the replayed preparation to be ready', () => waiting(jobs, 'W-4'));
  } finally {
    await stop(served);
  }
  const job = (await jobs.read(FACTORY_WORKSPACE, 'W-4'))!;
  assert.deepEqual([job.state, job.error, job.workflow_superseded], ['ready_for_human_review', undefined, undefined]);
  const capture = await verifiedScreenshots(jobs, job);
  assert.ok(capture !== undefined && capture.result.attempt !== older.attempt);
  const checkpoint = await checkpointIn(dir);
  const attempts = Object.values(checkpoint.attempts).filter((attempt) => attempt.stepId === 'dashboard_screenshots');
  assert.deepEqual(attempts.map((attempt) => [attempt.disposition, attempt.adapterAttempt]), [['completed', capture.result.attempt]]);
  assert.equal(await screenshotCallsIn(chrome.log), 2);
});

test('a workflow frozen before the dashboard screenshots (the MR text a child of mr_prep): the capture\'s gate lets the classic continuation run and changes no byte; on the current template the same gate stops a cursor that is not at the capture', async () => {
  const root = join(temp, 'runner-shots-legacy');
  await mkdir(root, { recursive: true });
  const jobs = new JobStore(root);
  const classic = buildWorkflow('classic', await readFile(new URL('../../workflows/classic.yaml', import.meta.url), 'utf8')).workflow;
  // The template as it was: mr_prep's children the tests, the e2e specs and the MR text; no capture.
  type Node = { id: string; children?: Node[] };
  const legacy = structuredClone(classic) as unknown as { flow: { children: Node[] }; bindings: { actions: Record<string, unknown> }; facts: string[] };
  const delivery = legacy.flow.children.find((node) => node.id === 'delivery')!;
  const mrText = delivery.children!.find((node) => node.id === 'mr_text')!;
  delivery.children = delivery.children!.filter((node) => node.id !== 'dashboard_screenshots' && node.id !== 'mr_text');
  delivery.children.find((node) => node.id === 'mr_prep')!.children!.push(mrText);
  delete legacy.bindings.actions.dashboard_screenshots;
  legacy.facts = legacy.facts.filter((fact) => fact !== 'dashboard_screenshots_required');
  const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
  const transitions: string[] = [];
  const ports = {
    store: {
      jobs, job: async (workspace: string, ticket: string) => (await jobs.read(workspace, ticket))!,
      transition: async (current: Job, to: Job['state'], action: string, error?: { code: string; message: string }) => {
        transitions.push(`${current.ticket} ${to} ${action} ${error?.code}`);
        const next = { ...current, state: to, ...(error !== undefined ? { error } : {}) } as Job;
        await jobs.write(next);
        return next;
      },
    },
    locks: { locked: <T>(work: () => Promise<T>) => work(), gitLocked: <T>(_workspace: string, work: () => Promise<T>) => work() },
    settings: { config: { stateDir: root } as Config, engine: (() => 'workflow') as EngineSelector, resolve: async () => ({ name: FACTORY_WORKSPACE }) as Workspace },
  } as unknown as WorkflowPorts;
  const frozenAt = async (ticket: string, workflow: unknown, childIds: string[]): Promise<{ job: Job; bytes: () => Promise<Buffer>; release: () => Promise<void> }> => {
    const dir = jobs.dir(FACTORY_WORKSPACE, ticket);
    const payload = { schema_version: 1, template_id: 'classic', workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: { tests: null, e2e: null } } as unknown as WorkflowSnapshotV1;
    await writeWorkflowSnapshot(dir, Buffer.from(JSON.stringify({ digest: workflowSnapshotDigest(payload), payload })));
    const at = '2026-12-13T10:00:00.000Z';
    const job = {
      workspace: FACTORY_WORKSPACE, ticket, branch: `${ticket}-x`, base: 'main', base_commit: null, target_commit: null, worktree: '/work/sf', prepared_commit: null, mr_attempts: 1, mr_conflict_turn: false,
      state: 'preparing_mr', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, created_at: at, updated_at: at, mr: null,
    } as unknown as Job;
    await jobs.write(job);
    await mkdir(jobs.iterationDir(FACTORY_WORKSPACE, ticket, 1), { recursive: true });
    await writeFile(join(jobs.iterationDir(FACTORY_WORKSPACE, ticket, 1), 'meta.json'), JSON.stringify({ iteration: 1, changed_files: [{ path: 'factory/web/board.ts', added: 1, removed: 0 }] }));
    const held = await tryLock(lockPath(dir));
    assert.ok('held' in held);
    const store = new WorkflowCheckpointStore(dir, job, new Redactor({ cwd: dir, env: {}, secrets: [] }));
    const position = { stepId: 'mr_prep', attempt: null, iterations: 0, edgeUses: {} };
    await store.initialize(position, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
    const group = (await store.beginAttempt(position, at, [])).position.attempt!;
    await store.beginJoin({ groupId: 'mr_prep', groupAttempt: group, childIds }, at, () => []);
    return { job, bytes: () => readFile(join(dir, CHECKPOINT_FILE)), release: () => held.held.release() };
  };
  const old = await frozenAt('L-1', legacy, ['tests', 'mr_text']);
  try {
    const before = await old.bytes();
    const answer = await new WorkflowSteps(ports).gate(old.job, 'dashboard_screenshots', { status: 'pass', attempt: '20261213T100100000Z-0a1b2c3d' }, { expect: ['mr_text'] });
    assert.deepEqual([answer.go, answer.job.state, answer.job.error], [true, 'preparing_mr', undefined]);
    assert.deepEqual(await old.bytes(), before);
    assert.deepEqual(transitions, []);
  } finally {
    await old.release();
  }
  const current = await frozenAt('L-2', classic, ['tests']);
  try {
    const answer = await new WorkflowSteps(ports).gate(current.job, 'dashboard_screenshots', { status: 'pass', attempt: '20261213T100100000Z-0a1b2c3d' }, { expect: ['mr_text'] });
    assert.equal(answer.go, false);
    assert.deepEqual(transitions, ['L-2 needs_human recover workflow_recovery_invalid']);
  } finally {
    await current.release();
  }
});

for (const broken of ['unreadable', 'missing', 'partial'] as const) test(`the commit is refused without a complete, readable capture: screenshots ${broken} while the MR text turn runs stop the job (dashboard_screenshots_missing) before its commit, with Retry offered`, async () => {
  const { env, repo, jobs } = await shotEnv(`runner-shots-precommit-${broken}`, 'ok', { SF_REVIEW: 'on', SF_GATE: 'off', SF_SIMPLIFY: 'off' });
  await writeTask({ name: FACTORY_WORKSPACE, readCheckout: repo, workCheckout: repo }, 'C-9', task('C-9', 'Draw the board'), jobs);
  await script(env, shotTurns('C-9', { startFile: 'mr-started', waitFile: 'mr-go' }));
  await reviewScript(env, [{ output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: FACTORY_WORKSPACE, ticket: 'C-9' });
    await until('the MR text turn to start', () => exists(join(env.home, 'mr-started')));
    const running = (await jobs.read(FACTORY_WORKSPACE, 'C-9'))!;
    const capture = await verifiedScreenshots(jobs, running);
    assert.ok(capture !== undefined);
    const dir = jobs.dir(FACTORY_WORKSPACE, 'C-9');
    if (broken === 'unreadable') {
      // One screenshot replaced by bytes that are no PNG.
      await writeFile(join(dir, capture.result.evidence[1]!.path), 'not a png');
    } else if (broken === 'missing') {
      await rm(join(dir, capture.result.evidence[1]!.path));
    } else {
      // The result's recorded labels name a page its evidence lacks.
      const file = join(dir, `dashboard-screenshots-${running.iteration}.result-${capture.result.attempt}.json`);
      const value = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
      await writeFile(file, JSON.stringify({ ...value, dashboard_expected_labels: [...BOARD, '#goals [light]', '#goals [dark]'] }));
    }
    assert.equal(await verifiedScreenshots(jobs, running), undefined);
    await writeFile(join(env.home, 'mr-go'), '');
    await until('the job to stop', () => waiting(jobs, 'C-9'));
    const stopped = (await jobs.read(FACTORY_WORKSPACE, 'C-9'))!;
    assert.deepEqual([stopped.state, stopped.error?.code, stopped.prepared_commit], ['needs_human', 'dashboard_screenshots_missing', null]);
    assert.match(stopped.error!.message, /no complete, readable set of them is published\. Retry captures them again/);
    assert.equal(git(repo, 'branch', '--list', stopped.branch).trim() === '' || git(repo, 'rev-parse', stopped.branch).trim() === git(repo, 'rev-parse', 'main').trim(), true);
    assert.deepEqual(jobActions(stopped, { ledger: [], review: undefined, gate: undefined, mrHost: null }, new Date()).actions.map((action) => action.action).includes('retry'), true);
  } finally {
    await stop(served);
  }
});

// SF-398: the advisory marker's protocol (src/runner-advisory.ts). A runner kept alive only by advisory work (a pending
// screenshot judgement) counts as settled for delivery (approve, MR creation, the automatic landing: Runners.settled) and
// is left running; a request queued, being applied, or answered and not collected never is.

// Until check holds (at most 10 s).
async function soon(check: () => Promise<boolean>, what: string): Promise<void> {
  for (const deadline = Date.now() + 10_000; !(await check());) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// The advisory marker of the job folder dir: its pid and nonce; undefined without one.
async function markerOf(dir: string): Promise<{ pid: string; nonce: string } | undefined> {
  const [pid, nonce] = (await readFile(join(dir, 'runner-advisory'), 'utf8').catch(() => '')).trim().split(' ');
  return pid !== undefined && pid !== '' && nonce !== undefined ? { pid, nonce } : undefined;
}

// A real runner loop (runJob) in a child process: work that never goes idle, advisory or busy, until SIGUSR2 ends it; its
// stop() and its settle leave marks in the job's folder.
const ADVISORY_CHILD = [
  'const [runnerUrl, dir, mode] = process.argv.slice(1);',
  'const { runJob } = await import(runnerUrl);',
  'const { writeFileSync } = await import("node:fs");',
  'let done = false;',
  'process.on("SIGUSR2", () => (done = true));',
  'await runJob(dir, { apply: async () => undefined, resume: async () => undefined, recover: async () => undefined, get idle() { return done; }, get advisory() { return mode === "advisory" && !done; },',
  '  stop: async () => writeFileSync(`${dir}/stopped`, "") }, { pollMs: 10, settle: async () => writeFileSync(`${dir}/settled`, "") });',
].join('\n');

test('settlement: a runner that runs nothing but advisory work marks itself (pid and nonce) and counts as settled at once, left running; a busy runner still holds the job', async () => {
  const jobs = new JobStore(join(temp, 'advisory-state'));
  const runnerUrl = new URL('../src/runner.js', import.meta.url).href;
  for (const mode of ['advisory', 'busy'] as const) {
    const ticket = mode === 'advisory' ? 'A-1' : 'A-2';
    const dir = jobs.dir('app', ticket);
    await mkdir(dir, { recursive: true });
    const runners = new Runners(jobs, () => spawn(process.execPath, ['--input-type=module', '-e', ADVISORY_CHILD, runnerUrl, dir, mode], { detached: true, stdio: 'ignore' }));
    assert.equal(await runners.ensure('app', ticket), true);
    try {
      await soon(async () => (await runners.owner('app', ticket)) !== undefined, 'the runner\'s lock');
      const owner = String(await runners.owner('app', ticket));
      if (mode === 'advisory') {
        await soon(async () => (await markerOf(dir))?.pid === owner, 'the advisory marker');
        const started = Date.now();
        assert.equal(await runners.settled('app', ticket), true);
        assert.ok(Date.now() - started < 2_000, 'settled without waiting for the runner');
        // Neither stopped nor waited for: it goes on with its advice.
        assert.deepEqual([await exists(join(dir, 'stopped')), (await markerOf(dir))?.pid, String(await runners.owner('app', ticket))], [false, owner, owner]);
      } else {
        // Busy work: no marker, and the job is not settled while it runs (runner_active for a delivery).
        assert.equal(await runners.settled('app', ticket, 500), false);
        assert.equal(await markerOf(dir), undefined);
      }
    } finally { // stopped by sf serve as abort stops it; a failed check leaves no runner behind
      await runners.stop('app', ticket);
    }
    assert.deepEqual([await exists(join(dir, 'stopped')), await markerOf(dir), await runners.owner('app', ticket)], [true, undefined, undefined]);
  }
});

// A runner (this process) whose work is a pending screenshot judgement until done(), each request's apply pending until released;
// its job folder dir, the requests applied and the loop's own promise.
async function advisoryRunner(name: string, onStop: () => Promise<void> = async () => undefined) {
  const jobs = new JobStore(join(temp, name));
  const dir = jobs.dir('app', 'B-1');
  await mkdir(dir, { recursive: true });
  const applied: Array<{ kind: string; release: (value: unknown) => void }> = [];
  let finished = false;
  let settles = 0;
  // The work's stop(): the pending judgement cancelled and drained (its cleanup takes a moment).
  let drained = false;
  const loop = runJob(dir, {
    apply: (request) => new Promise((release) => void applied.push({ kind: request.kind, release })), resume: async () => undefined, recover: async () => undefined,
    stop: async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      await onStop();
      drained = true;
    },
    get idle() { return finished; }, get advisory() { return !finished; },
  }, { pollMs: 10, settle: async () => void (settles += 1) });
  await soon(async () => (await markerOf(dir))?.pid === String(process.pid), 'the advisory marker');
  return {
    jobs, dir, applied, loop, settles: () => settles, drained: () => drained, done: () => void (finished = true), runners: new Runners(jobs, () => assert.fail('the runner runs in this process')),
  };
}

test('settlement interleaved with the runner\'s requests: queued, being applied, or answered and not collected is never advisory; collected, or Start\'s initial turn (no reply left behind), is; the marker set again with a fresh nonce only after the reply', async () => {
  const run = await advisoryRunner('advisory-requests');
  const settledNow = (): Promise<boolean> => run.runners.settled('app', 'B-1', 200);
  assert.equal(await settledNow(), true);
  const before = (await markerOf(run.dir))!.nonce;
  // Queued: not settled. Taken: the marker cleared before the request left the queue.
  const id = await enqueue(run.dir, { kind: 'review' });
  assert.equal(await settledNow(), false);
  await soon(async () => run.applied.length === 1, 'the request applied');
  assert.deepEqual([await hasRequests(run.dir), await markerOf(run.dir)], [false, undefined]);
  assert.equal(await settledNow(), false);
  // Answered: the reply waits in replies/ for sf serve, the marker set again only after it, with a new nonce.
  run.applied[0]!.release({ reviewed: true });
  await soon(async () => (await markerOf(run.dir)) !== undefined, 'the marker set again');
  assert.equal(await exists(join(run.dir, 'replies', `${id}.json`)), true);
  assert.notEqual((await markerOf(run.dir))!.nonce, before);
  assert.equal(await settledNow(), false);
  assert.deepEqual(await run.runners.reply('app', 'B-1', id), { reviewed: true });
  assert.equal(await settledNow(), true);
  // Start's initial turn: applied, no reply left behind (nobody waits for it); the advice alone again: settled.
  await enqueue(run.dir, { kind: 'turn', prompt: 'Implement B-1.' });
  await soon(async () => run.applied.length === 2, 'the initial turn applied');
  run.applied[1]!.release({});
  await soon(async () => (await markerOf(run.dir)) !== undefined, 'the marker set again');
  assert.deepEqual(await readdir(join(run.dir, 'replies')), []);
  assert.equal(await settledNow(), true);
  run.done();
  await run.loop;
  assert.deepEqual([await markerOf(run.dir), run.settles() > 0], [undefined, true]);
});

test('settlement in one check: a request taken, answered and the marker set again between the check\'s two marker reads is never advisory (the nonce changed)', async () => {
  const run = await advisoryRunner('advisory-one-check');
  let id = '';
  const pause = async (after: 'marker' | 'queue' | 'replies'): Promise<void> => {
    if (after === 'marker') {
      // Right after the first read: a request queued and taken (the marker cleared before it left the queue).
      id = await enqueue(run.dir, { kind: 'review' });
      await soon(async () => run.applied.length === 1, 'the request applied');
    }
    if (after === 'replies') {
      // After the queue and replies/ were read empty: the reply published and the marker set again.
      run.applied[0]!.release({ reviewed: true });
      await soon(async () => (await markerOf(run.dir)) !== undefined && (await exists(join(run.dir, 'replies', `${id}.json`))), 'the reply and the marker');
    }
  };
  const owner = (await run.runners.owner('app', 'B-1'))!;
  assert.equal(await advisoryOnly(advisoryPaths(run.dir), owner, pause), false);
  // A marker read only once (at the end) would have taken it for advice: there is one, of the live owner.
  assert.equal((await markerOf(run.dir))?.pid, String(owner));
  assert.deepEqual(await run.runners.reply('app', 'B-1', id), { reviewed: true });
  assert.equal(await advisoryOnly(advisoryPaths(run.dir), owner), true);
  run.done();
  await run.loop;
});

test('settlement and a marker that cannot be removed: before a take the runner takes nothing, stops and drains its pending judgement, and ends with an error, no settle and no release', async () => {
  const run = await advisoryRunner('advisory-stuck-take');
  // The marker replaced by a folder that rm cannot remove (a removal that fails, MARKER_TRIES times).
  await rm(join(run.dir, 'runner-advisory'));
  await mkdir(join(run.dir, 'runner-advisory', 'held'), { recursive: true });
  await enqueue(run.dir, { kind: 'review' });
  let drainedAtError: boolean | undefined;
  await assert.rejects(run.loop.catch((error: unknown) => {
    drainedAtError = run.drained();
    throw error;
  }), { code: MARKER_STUCK });
  // Its work stopped and drained before the error; not taken, nothing applied, no settle, the lock kept (its pid's to void).
  assert.equal(drainedAtError, true);
  assert.deepEqual([await hasRequests(run.dir), run.applied.length, run.settles(), await exists(lockPath(run.dir))], [true, 0, 0, true]);
});

test('settlement and a marker whose removal fails before a take, then recovers: the fatal end stands, its judgement stopped and drained before the error; with clearance proved at the end, settle and release go on', async () => {
  const marker = (dir: string): string => join(dir, 'runner-advisory');
  let dir = '';
  // The work's stop() (the shutdown the fatal end decides) clears the obstruction: the last clearance then succeeds.
  const run = await advisoryRunner('advisory-stuck-recovers', async () => rm(marker(dir), { recursive: true, force: true }));
  dir = run.dir;
  await rm(marker(dir));
  await mkdir(join(marker(dir), 'held'), { recursive: true });
  await enqueue(dir, { kind: 'review' });
  let drainedAtError: boolean | undefined;
  await assert.rejects(run.loop.catch((error: unknown) => {
    drainedAtError = run.drained();
    throw error;
  }), { code: MARKER_STUCK });
  // Stopped and drained before the error although the last clearance succeeded; nothing taken; settled and released then.
  assert.equal(drainedAtError, true);
  assert.deepEqual([await hasRequests(dir), run.applied.length, run.settles(), await exists(marker(dir)), await exists(lockPath(dir))], [true, 0, 1, false, false]);
});

test('a runner whose queue cannot be read (any exceptional end, its marker cleared): its pending judgement stopped and drained before the error, which stays its own; settle and release then', async () => {
  const run = await advisoryRunner('advisory-queue-fails');
  // queue/ replaced by a file: reading the queue fails (ENOTDIR) at the next poll.
  await rm(join(run.dir, 'queue'), { recursive: true, force: true });
  await writeFile(join(run.dir, 'queue'), '');
  let drainedAtError: boolean | undefined;
  await assert.rejects(run.loop.catch((error: unknown) => {
    drainedAtError = run.drained();
    throw error;
  }), { code: 'ENOTDIR' });
  assert.equal(drainedAtError, true);
  // The marker cleared, so settle and release went on.
  assert.deepEqual([run.applied.length, await markerOf(run.dir), run.settles(), await exists(lockPath(run.dir))], [0, undefined, 1, false]);
});

test('a runner whose job folder is archived and claimed again (a new run of the ticket) takes none of its requests: it ends (runner_replaced), its work stopped and drained, the new folder\'s queue, marker and lock untouched', async () => {
  const run = await advisoryRunner('advisory-replaced');
  // The folder archived (moved aside) and claimed again: a new folder at the same path, the new run's initial turn queued there.
  await rename(run.dir, `${run.dir}.archived`);
  await mkdir(run.dir, { recursive: true });
  await enqueue(run.dir, { kind: 'turn', prompt: 'Implement B-1.' });
  let drainedAtError: boolean | undefined;
  await assert.rejects(run.loop.catch((error: unknown) => {
    drainedAtError = run.drained();
    throw error;
  }), { code: RUNNER_REPLACED });
  assert.equal(drainedAtError, true);
  // Not taken; no marker and no lock of the old runner in the new folder; the old folder keeps its own marker.
  assert.deepEqual([await hasRequests(run.dir), run.applied.length, await exists(join(run.dir, 'runner-advisory')), await exists(lockPath(run.dir))], [true, 0, false, false]);
  assert.equal((await markerOf(`${run.dir}.archived`))?.pid, String(process.pid));
});

test('settlement and a readable marker whose removal fails (its folder read-only): the marker is revoked first, so settled() is false while the runner ends with an error; its nonce and content stay as they were', async () => {
  const run = await advisoryRunner('advisory-revoked');
  const before = await markerOf(run.dir);
  const owner = (await run.runners.owner('app', 'B-1'))!;
  assert.equal(await advisoryOnly(advisoryPaths(run.dir), owner), true);
  // The job's folder read-only: the marker can be revoked (its own time) but not removed.
  await chmod(run.dir, 0o555);
  try {
    run.done();
    await assert.rejects(run.loop, { code: MARKER_STUCK });
    // The marker still there, its content intact (the same nonce of the live owner), and not advisory: not settled.
    assert.deepEqual(await markerOf(run.dir), before);
    assert.equal(await advisoryOnly(advisoryPaths(run.dir), owner), false);
    assert.equal(await run.runners.settled('app', 'B-1', 200), false);
    assert.equal(run.settles(), 0);
  } finally {
    await chmod(run.dir, 0o755);
  }
});

test('settlement and a held Say: an undelivered held Say of an otherwise advisory runner, replies/ empty, is work: not settled', async () => {
  const run = await advisoryRunner('advisory-held-say');
  assert.equal(await run.runners.settled('app', 'B-1', 200), true);
  await mkdir(join(run.dir, 'queue'), { recursive: true });
  await writeFile(join(run.dir, 'queue', '.say-held.json'), JSON.stringify({ kind: 'say', message: 'Go on.' }));
  assert.deepEqual(await readdir(join(run.dir, 'replies')).catch(() => []), []);
  assert.equal(await run.runners.settled('app', 'B-1', 200), false);
  // Retired (or requeued and taken): advice alone again.
  await rm(join(run.dir, 'queue', '.say-held.json'));
  assert.equal(await run.runners.settled('app', 'B-1', 200), true);
  run.done();
  await run.loop;
});

test('settlement and a marker write that fails: the runner clears the uncertain marker and writes a fresh one once it can, settled at once while its judgement still pends', async () => {
  const run = await advisoryRunner('advisory-write-fails');
  // A request taken (the marker cleared); while it is applied, the marker's name is taken by a folder its write cannot replace.
  const id = await enqueue(run.dir, { kind: 'review' });
  await soon(async () => run.applied.length === 1, 'the request applied');
  await mkdir(join(run.dir, 'runner-advisory', 'held'), { recursive: true });
  run.applied[0]!.release({ reviewed: true });
  assert.deepEqual(await run.runners.reply('app', 'B-1', id), { reviewed: true });
  // The write failed: no marker, not settled.
  assert.equal(await run.runners.settled('app', 'B-1', 200), false);
  // The folder gone: the next poll clears the uncertain marker and writes a fresh one; settled, the judgement still pending.
  await rm(join(run.dir, 'runner-advisory'), { recursive: true });
  await soon(async () => (await markerOf(run.dir))?.pid === String(process.pid), 'the marker written again');
  assert.equal(await run.runners.settled('app', 'B-1', 200), true);
  run.done();
  await run.loop;
});

test('settlement and a marker that cannot be removed at the loop\'s end: no settle and no release, the runner ends with an error; settled() is not true until it has exited', async () => {
  const jobs = new JobStore(join(temp, 'advisory-stuck-end'));
  const dir = jobs.dir('app', 'B-2');
  await mkdir(dir, { recursive: true });
  let child: ChildProcess | undefined;
  const runners = new Runners(jobs, () => (child = spawn(process.execPath, ['--input-type=module', '-e', ADVISORY_CHILD, new URL('../src/runner.js', import.meta.url).href, dir, 'advisory'], { stdio: 'ignore' })));
  await runners.ensure('app', 'B-2');
  const exited = new Promise<number | null>((resolve) => child!.once('exit', (code) => resolve(code)));
  try {
    await soon(async () => (await markerOf(dir)) !== undefined, 'the advisory marker');
    assert.equal(await runners.settled('app', 'B-2', 200), true);
    // The marker made unremovable: not advisory any more (its marker unreadable), and not settled while the runner lives.
    await rm(join(dir, 'runner-advisory'));
    await mkdir(join(dir, 'runner-advisory', 'held'), { recursive: true });
    assert.equal(await runners.settled('app', 'B-2', 200), false);
    // Its advice ends: the loop's end cannot clear the marker; settled() turns true only once the runner exited.
    child!.kill('SIGUSR2');
    assert.equal(await runners.settled('app', 'B-2'), true);
    assert.notEqual(child!.exitCode, null);
    assert.notEqual(await exited, 0);
    // No settle and no release: the lock left to the dead pid, which voids it.
    assert.deepEqual([await exists(join(dir, 'settled')), await exists(lockPath(dir)), await runners.owner('app', 'B-2')], [false, true, undefined]);
  } finally {
    child?.kill('SIGKILL');
  }
});
