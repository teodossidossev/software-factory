// A review round whose Codex gate its token budget holds, on the workflow engine, with the real sf
// serve, runner and CLI, the fake Claude and the fake Codex: the held gate never ran, so its child of
// the round completes without a result and the job stops with gate_budget, the stop the user accepts
// or answers. With both reviewers the Claude review runs alone (clean, a Fix again, its usage limit,
// a decision bound to the cap); with the gate alone the round ends before it starts. A failed gate.json
// of the held round's iteration does not count either, though a run its attempt made stays charged; a round that was not held and whose gate left no
// record still counts it as failed. The jobs run four at a time.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { roundReviewers } from '../src/execution/workflow-dispatch-hooks.js';
import { changedLines } from '../src/gate-level.js';
import { type Job, JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { budgetMessage, gateBudget } from '../src/round.js';
import { lockPath } from '../src/runner.js';
import { writeTask } from '../src/task-file.js';
import { type AttemptRecord, CHECKPOINT_FILE, type JoinRecord, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import type { DecisionCause } from '../src/workflow-decision-records.js';
import { CLAUDE_CLEAN, exists, GATE_CLEAN, GATE_FIX, gateEnv, iterationDir, mrText } from './support/gate.js';
import { call, codexLog, codexScript, type Env, newEnv, newRepo, reviewLog, reviewScript, runCli, script, serve, type Served, stop, task, temp } from './support/harness.js';

const TIMEOUT = { timeout: 240_000 };
const T = 'B-1';
const BUDGET = 1000;
// 1,500 tokens: over the budget with one run. USED_UP: exactly the budget, the most a gate alone may
// use and still have its Fix applied (a run over it is not applied: roundOutcome). SMALL: 600, within a new one.
const OVER = { input_tokens: 1400, cached_input_tokens: 0, output_tokens: 100 };
const USED_UP = { input_tokens: 900, cached_input_tokens: 0, output_tokens: 100 };
const SMALL = { input_tokens: 500, cached_input_tokens: 0, output_tokens: 100 };

const FIRST = { write: { 'a.txt': '1\n' } };
const FIXED = { write: { 'a.txt': '2\n' }, text: '| R1 | fixed | Done. |' };
const FIXED_AGAIN = { write: { 'b.txt': '1\n' }, text: '| R2 | fixed | Done. |' };
const PREPARED = { write: { [`.software-factory/${T}.mr.md`]: mrText(`feat(${T}): Hold the gate`) }, text: 'prepared' };
const claudeFix = (path: string): unknown => ({ output: { verdict: 'fix', summary: `${path} is wrong.`, items: [{ path, problem: `${path} is wrong.`, expected: 'Right.', severity: 'major' }], accepted_sensitive: [] } });
const CLEAN = { output: CLAUDE_CLEAN };
const LIMITED = { subtype: 'error_during_execution', errors: ["You've hit your limit · try again in 2 hours"] };

// The workspace switched to the workflow engine, as sf workflow engine writes it (src/workspace-engine.ts).
const SWITCHED = {
  schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1,
  history: [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }],
};
const CAPS_BOUND = [
  'schema_version: 1', 'extends: classic', 'bindings:', '  decisions:',
  '    caps: { category_handler: cap_reached, mode: human, rule_version: v1, actions: { stop: stop, accept: accept } }', '',
].join('\n');

interface World { env: Env; jobs: JobStore; served: Served }
interface Options { turns: unknown[]; reviews?: unknown[]; codex: unknown[]; budget?: number; overlay?: string }

// A job of the real flow, started, in a run on the workflow engine; without reviews the gate is its only reviewer.
async function started(name: string, options: Options, work: (w: World) => Promise<void>): Promise<void> {
  const env = await newEnv(`held-${name}`, gateEnv({ SF_GATE_MAX_TOKENS: String(options.budget ?? BUDGET) }));
  await mkdir(join(env.state, 'workspace-engines'), { recursive: true, mode: 0o700 });
  await writeFile(join(env.state, 'workspace-engines', 'app.json'), JSON.stringify(SWITCHED), { mode: 0o600 });
  const repo = await newRepo(env, `held-${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed' } } }, env.config);
  if (options.overlay !== undefined) {
    await mkdir(join(env.config, 'workflows'), { recursive: true, mode: 0o700 });
    await writeFile(join(env.config, 'workflows', 'app.yaml'), options.overlay);
  }
  const jobs = new JobStore(env.state);
  const text = task(T, 'Hold the gate');
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, T, options.reviews === undefined ? text.replace('base: main\n', 'base: main\nreview: codex\n') : text, jobs);
  await script(env, options.turns);
  await reviewScript(env, options.reviews ?? []);
  await codexScript(env, options.codex);
  const w: World = { env, jobs, served: await serve(env) };
  try {
    await call(w.served, 'start', { workspace: 'app', ticket: T });
    await work(w);
  } finally {
    await stop(w.served); // the one a case started again
  }
}

// Waits (polling) until the job is in the state at the iteration; fails after 60 s with the job as it is.
async function reached(w: World, state: Job['state'], iteration: number): Promise<Job> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const job = await w.jobs.read('app', T);
    if (job?.state === state && job.iteration === iteration) {
      return job;
    }
    assert.ok(Date.now() < deadline, `timed out waiting for ${state}: ${JSON.stringify({ state: job?.state, iteration: job?.iteration, error: job?.error })}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// Waits (polling) until the job's runner has ended: it writes the last rows of the job's logs after the job's state.
async function ended(w: World): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (await exists(lockPath(w.jobs.dir('app', T)))) {
    assert.ok(Date.now() < deadline, 'timed out waiting for the runner to end');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const checkpointOf = async (w: World): Promise<WorkflowCheckpointV1> => JSON.parse(await readFile(join(w.jobs.dir('app', T), CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
const attemptsOf = (checkpoint: WorkflowCheckpointV1, stepId: string): AttemptRecord[] => Object.values(checkpoint.attempts).filter((attempt) => attempt.stepId === stepId);
const reviewsRun = async (w: World): Promise<number> => (await exists(join(w.env.home, 'fake-review.log')) ? (await reviewLog(w.env)).length : 0);

async function sf(w: World, ...args: string[]): Promise<string> {
  const done = await runCli(w.env, args);
  assert.equal(done.code, 0, done.stdout + done.stderr);
  return done.stdout;
}

// The run is still the workflow's: it was never moved to the classic engine.
async function onWorkflow(w: World): Promise<void> {
  const job = (await w.jobs.read('app', T))!;
  assert.deepEqual([job.engine, job.workflow_superseded, (await checkpointOf(w)).superseded], ['workflow', undefined, undefined]);
}

// The job stopped on the gate's budget at the iteration, with the budget's message; the gate ran once,
// and the last round's held gate is completed with no result.
async function heldStop(w: World, iteration: number, tokens = 1500): Promise<WorkflowCheckpointV1> {
  const job = await reached(w, 'needs_human', iteration);
  await ended(w);
  const lines = changedLines((await w.jobs.readMeta('app', T, iteration)).files!);
  assert.deepEqual(job.error, { code: 'gate_budget', message: budgetMessage(tokens, gateBudget(BUDGET, lines), lines) });
  assert.equal((await codexLog(w.env)).length, 1);
  const checkpoint = await checkpointOf(w);
  const gate = attemptsOf(checkpoint, 'codex_gate').at(-1)!;
  assert.deepEqual([gate.disposition, gate.resultRef], ['completed', undefined]);
  assert.deepEqual(Object.values(checkpoint.attempts).filter((attempt) => attempt.disposition === 'active'), []);
  await onWorkflow(w);
  return checkpoint;
}

// The user's Accept of the stop: the MR prepared on the workflow, with no reviewer run again.
async function accepted(w: World, iteration: number): Promise<void> {
  const ran = await reviewsRun(w);
  await sf(w, 'accept', 'app', T);
  await reached(w, 'ready_for_human_review', iteration);
  assert.deepEqual([(await codexLog(w.env)).length, await reviewsRun(w)], [1, ran]);
  await onWorkflow(w);
}

describe('a gate its token budget holds, on the workflow engine', { concurrency: 4 }, () => {
  test('both reviewers: the held round\'s clean Claude review stops the job with gate_budget; the gate\'s usage stays that of its one run; Accept prepares the MR', TIMEOUT, () => started('clean', {
    turns: [FIRST, FIXED, PREPARED], reviews: [claudeFix('a.txt'), CLEAN], codex: [{ output: GATE_CLEAN, usage: OVER }],
  }, async (w) => {
    const checkpoint = await heldStop(w, 2);
    assert.equal(await exists(join(iterationDir(w.env, T, 2), 'gate.json')), false);
    assert.equal(await reviewsRun(w), 2);
    // The held gate is a proven zero: the total is the first run's, and complete.
    assert.deepEqual(checkpoint.usage.codex_tokens, { total: 1500, complete: true });
    await accepted(w, 2);
  }));

  test('both reviewers: the held round\'s Fix runs, the next round is held again, and its clean Claude review stops the job with gate_budget', TIMEOUT, () => started('fix', {
    turns: [FIRST, FIXED, FIXED_AGAIN], reviews: [claudeFix('a.txt'), claudeFix('b.txt'), CLEAN], codex: [{ output: GATE_CLEAN, usage: OVER }],
  }, async (w) => {
    const checkpoint = await heldStop(w, 3);
    assert.equal(await reviewsRun(w), 3);
    assert.deepEqual(attemptsOf(checkpoint, 'codex_gate').map((attempt) => [attempt.disposition, attempt.resultRef !== undefined]), [['completed', true], ['completed', false], ['completed', false]]);
    assert.deepEqual(checkpoint.usage.codex_tokens, { total: 1500, complete: true });
    assert.deepEqual((await w.jobs.readLedger('app', T)).map((entry) => [entry.id, entry.status]), [['R1', 'fixed'], ['R2', 'fixed']]);
  }));

  test('both reviewers: the held round\'s Claude review meets its usage limit; after Resume it runs, and the job stops with gate_budget; Accept prepares the MR', TIMEOUT, () => started('limit', {
    turns: [FIRST, FIXED, PREPARED], reviews: [claudeFix('a.txt'), LIMITED, CLEAN], codex: [{ output: GATE_CLEAN, usage: OVER }],
  }, async (w) => {
    const parked = await reached(w, 'waiting_limit', 2);
    assert.deepEqual([parked.paused?.step, parked.limit?.provider], ['review', 'claude']);
    await onWorkflow(w);
    await sf(w, 'resume', 'app', T);
    await heldStop(w, 2);
    assert.equal(await reviewsRun(w), 3);
    await accepted(w, 2);
  }));

  test('both reviewers: a gate that failed over its budget beside a Claude review at its usage limit is held after Resume: its failed gate.json does not count, and the job stops with gate_budget', TIMEOUT, () => started('failed', {
    turns: [FIRST, PREPARED], reviews: [LIMITED, CLEAN], codex: [{ invalid: true, usage: OVER }],
  }, async (w) => {
    await reached(w, 'waiting_limit', 1);
    const failed = await w.jobs.readGate('app', T, 1);
    assert.ok(failed !== undefined && 'error' in failed, JSON.stringify(failed));
    await sf(w, 'resume', 'app', T);
    await heldStop(w, 1);
    await accepted(w, 1);
  }));

  test('both reviewers: the runner is killed after its gate failed over the budget and before the Claude review ended; picked up, the gate is held, the job stops with gate_budget, and the failed run stays charged', TIMEOUT, () => started('killed', {
    turns: [FIRST, PREPARED], reviews: [{ ...CLEAN, startFile: 'review.start', waitFile: 'never' }, CLEAN], codex: [{ invalid: true, usage: OVER }],
  }, async (w) => {
    for (const deadline = Date.now() + 60_000; (await w.jobs.readGate('app', T, 1)) === undefined || !(await exists(join(w.env.home, 'review.start')));) {
      assert.ok(Date.now() < deadline, 'the gate ends while the Claude review runs');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const runner = Number((await readFile(join(w.jobs.dir('app', T), 'runner.pid'), 'utf8')).trim().split(' ')[0]);
    await stop(w.served);
    process.kill(-runner, 'SIGKILL');
    w.served = await serve(w.env);
    const checkpoint = await heldStop(w, 1);
    // The gate's one attempt: the pickup kept it.
    assert.equal(attemptsOf(checkpoint, 'codex_gate').length, 1);
    assert.deepEqual(checkpoint.usage.codex_tokens, { total: 1500, complete: true });
    await accepted(w, 1);
  }));

  test('both reviewers, the caps bound to a decision: the held round\'s clean Claude review leaves the job at decision_requested, a cap_reached request of gate_budget; its accept prepares the MR', TIMEOUT, () => started('decision', {
    turns: [FIRST, FIXED, PREPARED], reviews: [claudeFix('a.txt'), CLEAN], budget: 5_000_000, overlay: CAPS_BOUND,
    codex: [{ output: GATE_CLEAN, usage: { input_tokens: 5_000_400, cached_input_tokens: 0, output_tokens: 100 } }],
  }, async (w) => {
    assert.equal((await reached(w, 'needs_human', 2)).error?.code, 'decision_requested');
    const requests = Object.values((await checkpointOf(w)).decision_requests ?? {}).map((entry) => entry.request);
    assert.equal(requests.length, 1);
    const [request] = requests;
    const cause = request!.cause as Extract<DecisionCause, { kind: 'cap' }>;
    assert.deepEqual([request!.category, request!.stop_code, request!.offers.map((offer) => offer.action).sort()], ['cap_reached', 'gate_budget', ['accept', 'stop']]);
    assert.deepEqual([cause.kind, cause.code, cause.limit, cause.used, cause.waived_ids], ['cap', 'gate_budget', 5_000_000, 5_000_500, []]);
    assert.equal((await codexLog(w.env)).length, 1);
    await onWorkflow(w);
    await sf(w, 'decision', 'resolve', 'app', T, request!.id, 'none', 'accept', 'none', 'As agreed.');
    await reached(w, 'ready_for_human_review', 2);
    assert.deepEqual([(await codexLog(w.env)).length, await reviewsRun(w)], [1, 2]);
    await onWorkflow(w);
  }));

  test('the gate alone: the round its budget holds stops the job with gate_budget before it starts and leaves no attempt active; Accept prepares the MR', TIMEOUT, () => started('alone-accept', {
    turns: [FIRST, FIXED, PREPARED], codex: [{ output: GATE_FIX, usage: USED_UP }],
  }, async (w) => {
    const checkpoint = await heldStop(w, 2, BUDGET);
    assert.equal(await exists(join(iterationDir(w.env, T, 2), 'gate.json')), false);
    assert.deepEqual(attemptsOf(checkpoint, 'codex_gate').map((attempt) => [attempt.disposition, attempt.resultRef !== undefined]), [['completed', true], ['completed', false]]);
    assert.deepEqual(checkpoint.usage.codex_tokens, { total: BUDGET, complete: true });
    // The stop's decision row names the held round's capture.
    const rows = (await readFile(join(w.jobs.dir('app', T), 'decisions.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { action: string; results?: Array<{ path: string }> });
    const [capture, ...others] = rows.filter((row) => row.action === 'verdict').at(-1)!.results!.map((ref) => ref.path);
    assert.match(capture!, /^iterations\/002\/review-round-[^/]+\.json$/);
    assert.deepEqual(others, []);
    await accepted(w, 2);
  }));

  test('the gate alone: Say starts a new budget; its turn runs, the gate runs once more within it, and the MR is prepared', TIMEOUT, () => started('alone-say', {
    turns: [FIRST, FIXED, { write: { 'b.txt': '1\n' }, text: 'Went on.' }, PREPARED], codex: [{ output: GATE_FIX, usage: USED_UP }, { output: GATE_CLEAN, usage: SMALL }],
  }, async (w) => {
    await heldStop(w, 2, BUDGET);
    await sf(w, 'say', 'app', T, 'Go', 'on.');
    const ready = await reached(w, 'ready_for_human_review', 3);
    assert.deepEqual([(await codexLog(w.env)).length, await reviewsRun(w), ready.gate_tokens, ready.gate_budget_from], [2, 0, 1600, 1000]);
    await onWorkflow(w);
  }));
});

test('only a held gate counts as one that never ran: not held, a gate without a record still owes its result, and a failed one keeps its usage', async () => {
  const jobs = new JobStore(join(temp, 'held-reviewers'));
  const job = { workspace: 'app', ticket: T, iteration: 1, created_at: '2026-12-12T10:00:00.000Z' } as Job;
  const checkpoint = { attempts: { gate: { stepId: 'codex_gate', disposition: 'active', startedAt: '2026-12-12T10:02:00.000Z', usageKeys: ['codex'] } } } as unknown as WorkflowCheckpointV1;
  const round = { plan: { childIds: ['codex_gate'] }, childAttempts: { codex_gate: 'gate' } } as unknown as JoinRecord;
  const gateOf = async (held: { gateHeld?: true }): Promise<unknown> => (await roundReviewers(jobs, job, checkpoint, round, { status: 'needs_human', ...held })).get('codex_gate');
  await mkdir(jobs.iterationDir('app', T, 1), { recursive: true });
  const neverRan = { outcome: { status: 'needs_human', unpublished: true }, usage: { codex: 0 } };
  assert.deepEqual([await gateOf({}), await gateOf({ gateHeld: true })], [{ outcome: { status: 'needs_human' }, usage: {} }, neverRan]);
  const at = '2026-12-12T10:01:00.000Z';
  await jobs.writeGate('app', T, 1, { error: 'Codex broke.', tokens: { input: 1400, cached_input: 0, output: 100 }, started_at: at, ended_at: at } as never);
  assert.deepEqual([await gateOf({}), await gateOf({ gateHeld: true })], [{ outcome: { status: 'needs_human' }, usage: { codex: 1500 } }, neverRan]);
});
