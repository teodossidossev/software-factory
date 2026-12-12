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
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { FactoryError } from '../src/errors.js';
import { ACTIVE_RECEIPT, type ImplementerResult, parseImplementerResult } from '../src/implementer-results.js';
import { JobStore } from '../src/jobs.js';
import { liveOwner, tryLock, withLock } from '../src/pid-lock.js';
import { Redactor } from '../src/redact.js';
import { enqueue, hasRequests, lockPath, runJob, type RunnerRequest, Runners, takeRequest } from '../src/runner.js';
import { buildWorkflow } from '../src/workflow.js';
import { WorkflowCheckpointStore } from '../src/workflow-checkpoint.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import {
  call, codexLog, codexScript, fakeCodex, fakeLog, newEnv, newRepo, putTask, runCli, script, serve, stop, temp, turnsStarted, waitFor, jobPrompt,
} from './support/harness.js';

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
  const deadline = Date.now() + 20_000;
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
  const work = {
    idle: true,
    async apply(request: RunnerRequest): Promise<unknown> {
      applied.push(request);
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
  assert.deepEqual(applied, [{ kind: 'say', message: 'hello' }, { kind: 'say', message: 'refused' }, { kind: 'review' }]);
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'replies', `${first}.json`), 'utf8')), { ok: true, result: { applied: 1 } });
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'replies', `${refused}.json`), 'utf8')), { ok: false, error: { code: 'invalid_state', message: 'not now' } });
  assert.equal(await hasRequests(dir), false);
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
