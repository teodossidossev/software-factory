// A review round whose Codex gate its token budget holds, on the workflow engine, with the real sf
// serve, runner and CLI, the fake Claude and the fake Codex: the held gate never ran, so its child of
// the round completes without a result and the job stops with gate_budget, the stop the user accepts
// or answers. With both reviewers the Claude review runs alone (clean, a Fix again, its usage limit,
// a decision bound to the cap); with the gate alone the round ends before it starts. A failed gate.json
// of the held round's iteration does not count either, though a run its attempt made stays charged; a round that was not held and whose gate left no
// record still counts it as failed. Then the limits of the reviews from the workspace's own file, each
// against settings that say otherwise: the budget and its block size, the gate's rounds, and the job's
// rounds without progress, which are all that the cap of the reviews' route counts. The jobs run four at a time.
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { iterationLimitMessage } from '../src/execution/turns.js';
import { roundReviewers } from '../src/execution/workflow-dispatch-hooks.js';
import { changedLines } from '../src/gate-level.js';
import { type Job, JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { budgetMessage, gateBudget, type ReviewLimits } from '../src/round.js';
import { lockPath } from '../src/runner.js';
import { writeTask } from '../src/task-file.js';
import { type AttemptRecord, CHECKPOINT_FILE, type JoinRecord, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import type { DecisionCause, WorkflowDecisionRequestV1 } from '../src/workflow-decision-records.js';
import type { ReviewRoundInputV1, RoundPolicyV1 } from '../src/workflow-review-input.js';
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
// A review that asks for a Fix of each finding, and the Fix of the ones listed (its n-th change of a.txt).
const findings = (...names: string[]): unknown => ({ output: { verdict: 'fix', summary: 'Not yet.', items: names.map((name) => ({ path: 'a.txt', problem: `${name} is wrong.`, expected: 'Right.', severity: 'major' })), accepted_sensitive: [] } });
const fixOf = (n: number, ...ids: string[]): unknown => ({ write: { 'a.txt': `${n}\n` }, text: ids.map((id) => `| ${id} | fixed | Done. |`).join('\n') });
const CLEAN = { output: CLAUDE_CLEAN };
const LIMITED = { subtype: 'error_during_execution', errors: ["You've hit your limit · try again in 2 hours"] };

// The workspace switched to the workflow engine, as sf workflow engine writes it (src/workspace-engine.ts).
const SWITCHED = {
  schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1,
  history: [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }],
};
// The workspace's file: with limits of its own (a line of YAML), and with the caps bound to a decision.
const settingsFile = (limits?: string, bound = false): string => [
  'schema_version: 1', 'extends: classic', ...(limits === undefined ? [] : [`limits: {${limits}}`]), ...(!bound ? [] : ['bindings:', '  decisions:',
    '    caps: { category_handler: cap_reached, mode: human, rule_version: v1, actions: { stop: stop, accept: accept } }']), '',
].join('\n');
type Budget = ReviewLimits['gate_token_budget'];
const budgetOf = (tokens: number, lines: number): Budget => ({ value: { tokens_per_block: tokens, changed_lines_per_block: lines }, frozen: true });

interface World { env: Env; jobs: JobStore; served: Served }
interface Options { turns: unknown[]; reviews?: unknown[]; codex: unknown[]; extra?: Record<string, string>; overlay?: string; important?: true }

// A job of the real flow, started, in a run on the workflow engine; without reviews the gate is its only reviewer.
async function started(name: string, options: Options, work: (w: World) => Promise<void>): Promise<void> {
  const env = await newEnv(`held-${name}`, gateEnv({ SF_GATE_MAX_TOKENS: String(BUDGET), ...options.extra }));
  await mkdir(join(env.state, 'workspace-engines'), { recursive: true, mode: 0o700 });
  await writeFile(join(env.state, 'workspace-engines', 'app.json'), JSON.stringify(SWITCHED), { mode: 0o600 });
  const repo = await newRepo(env, `held-${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed' } } }, env.config);
  if (options.overlay !== undefined) {
    await mkdir(join(env.config, 'workflows'), { recursive: true, mode: 0o700 });
    await writeFile(join(env.config, 'workflows', 'app.yaml'), options.overlay);
  }
  const jobs = new JobStore(env.state);
  const text = task(T, 'Hold the gate').replace('base: main\n', options.important === true ? 'base: main\nimportant: true\n' : 'base: main\n');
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

const linesOf = async (w: World, iteration: number): Promise<number> => changedLines((await w.jobs.readMeta('app', T, iteration)).files!);
const totalOf = ({ value }: Budget, lines: number): number => gateBudget(value.tokens_per_block, lines, value.changed_lines_per_block);

// The limits the last round's capture of the iteration records, and what the round came to.
async function capturedRound(w: World, iteration: number): Promise<{ path: string; policy: RoundPolicyV1; code: string | null }> {
  const name = (await readdir(iterationDir(w.env, T, iteration))).filter((each) => each.startsWith('review-round-')).sort().at(-1)!;
  const { policy, classic } = JSON.parse(await readFile(join(iterationDir(w.env, T, iteration), name), 'utf8')) as ReviewRoundInputV1;
  return { path: `iterations/${String(iteration).padStart(3, '0')}/${name}`, policy, code: classic.code };
}

// The decision request a cap's stop left, alone, and its cause.
async function capRequest(w: World, iteration: number): Promise<{ request: WorkflowDecisionRequestV1; cause: Extract<DecisionCause, { kind: 'cap' }> }> {
  assert.equal((await reached(w, 'needs_human', iteration)).error?.code, 'decision_requested');
  const requests = Object.values((await checkpointOf(w)).decision_requests ?? {}).map((entry) => entry.request);
  assert.equal(requests.length, 1);
  const cause = requests[0]!.cause;
  assert.ok(cause.kind === 'cap');
  assert.deepEqual([requests[0]!.category, requests[0]!.offers.map((offer) => offer.action).sort()], ['cap_reached', ['accept', 'stop']]);
  return { request: requests[0]!, cause };
}

// The job stopped on the gate's budget at the iteration, with the budget's message in the words of the
// claim, which froze it (the environment's unless given); the gate ran once, and the last round's held
// gate is completed with no result.
async function heldStop(w: World, iteration: number, tokens = 1500, budget = budgetOf(BUDGET, 2000)): Promise<WorkflowCheckpointV1> {
  const job = await reached(w, 'needs_human', iteration);
  await ended(w);
  const lines = await linesOf(w, iteration);
  assert.deepEqual(job.error, { code: 'gate_budget', message: budgetMessage(tokens, totalOf(budget, lines), lines, budget) });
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
    turns: [FIRST, FIXED, PREPARED], reviews: [claudeFix('a.txt'), CLEAN], overlay: settingsFile(undefined, true), codex: [{ output: GATE_CLEAN, usage: OVER }],
  }, async (w) => {
    const { request, cause } = await capRequest(w, 2);
    // The environment's budget, which stopped the job, not the template's.
    assert.deepEqual([request.stop_code, cause.code, cause.limit, cause.used, cause.waived_ids], ['gate_budget', 'gate_budget', BUDGET, 1500, []]);
    assert.equal((await codexLog(w.env)).length, 1);
    await onWorkflow(w);
    await sf(w, 'decision', 'resolve', 'app', T, request.id, 'none', 'accept', 'none', 'As agreed.');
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

// Three changed lines, two blocks of two: a budget of 1,400, over 1,300 and under the 1,500 tokens of OVER.
const THREE = { write: { 'a.txt': '1\n2\n3\n' } };
const FILE_BUDGET = 'gate_token_budget: {tokens_per_block: 700, changed_lines_per_block: 2}';
const NEVER = { SF_GATE_MAX_TOKENS: '9000000' };
const gateFix = (path: string): unknown => ({ output: { ...GATE_FIX, items: [{ ...GATE_FIX.items[0]!, path, problem: `${path} is wrong.` }] } });

describe('the limits of the workspace\'s file, whatever the settings say, on the workflow engine', { concurrency: 3 }, () => {
  test('the file\'s budget reached: the gate is held at the block size of the file, in the words of the workflow, and the capture records the file\'s number; Accept prepares the MR', TIMEOUT, () => started('file-reached', {
    turns: [FIRST, { ...THREE, text: '| R1 | fixed | Done. |' }, PREPARED], reviews: [claudeFix('a.txt'), CLEAN], codex: [{ output: GATE_CLEAN, usage: OVER }], extra: NEVER, overlay: settingsFile(FILE_BUDGET),
  }, async (w) => {
    await heldStop(w, 2, 1500, budgetOf(700, 2));
    assert.equal((await w.jobs.read('app', T))!.error!.message, 'The gate\'s tokens counted for this job (1500) reached its budget of 1400 tokens under the workflow\'s gate_token_budget (700 tokens for every started 2 changed lines). The change has 3 lines. The user decides how to go on.');
    const { policy, code } = await capturedRound(w, 2);
    assert.deepEqual([code, policy.gate_max_tokens, policy.changed_lines, policy.gate_tokens, policy.gate_max_rounds, policy.max_iterations], ['gate_budget', 700, 3, 1500, 5, 5]);
    await accepted(w, 2);
  }));

  test('the file\'s budget gone over by the gate\'s run: its clean verdict is not applied, in the words of the workflow', TIMEOUT, () => started('file-over', {
    turns: [THREE, PREPARED], reviews: [CLEAN], codex: [{ output: GATE_CLEAN, usage: OVER }], extra: NEVER, overlay: settingsFile(FILE_BUDGET),
  }, async (w) => {
    const job = await reached(w, 'needs_human', 1);
    assert.deepEqual(job.error, {
      code: 'gate_budget',
      message: 'The gate\'s tokens counted for this job (1500) went over its budget of 1400 tokens under the workflow\'s gate_token_budget (700 tokens for every started 2 changed lines). The change has 3 lines. The gate\'s verdict (clean) was not applied.',
    });
    const { policy, code } = await capturedRound(w, 1);
    assert.deepEqual([code, policy.gate_max_tokens, policy.changed_lines], ['gate_budget', 700, 3]);
    await onWorkflow(w);
    await accepted(w, 1);
  }));

  test('the file\'s budget over a smaller setting: the gate runs in both rounds and the MR is prepared', TIMEOUT, () => started('file-higher', {
    turns: [FIRST, FIXED, PREPARED], reviews: [claudeFix('a.txt'), CLEAN], codex: [{ output: GATE_CLEAN, usage: OVER }, { output: GATE_CLEAN, usage: OVER }],
    overlay: settingsFile('gate_token_budget: {tokens_per_block: 3000, changed_lines_per_block: 2}'),
  }, async (w) => {
    await reached(w, 'ready_for_human_review', 2);
    assert.equal((await codexLog(w.env)).length, 2);
    await onWorkflow(w);
  }));

  test('stalled_gate_rounds: 1 in the file: the gate\'s second fix without progress stops the job with gate_rounds, a request whose limit and count are 1; its accept prepares the MR', TIMEOUT, () => started('file-rounds', {
    turns: [FIRST, FIXED, PREPARED], reviews: [CLEAN, CLEAN], codex: [{ ...(gateFix('a.txt') as object), usage: SMALL }, { ...(gateFix('b.txt') as object), usage: SMALL }], extra: NEVER, overlay: settingsFile('stalled_gate_rounds: 1', true),
  }, async (w) => {
    const { request, cause } = await capRequest(w, 2);
    assert.deepEqual(cause, { kind: 'cap', code: 'gate_rounds', limit: 1, used: 1, waived_ids: cause.waived_ids });
    assert.equal(cause.waived_ids.length, 1);
    assert.equal(request.stop_message, 'The gate\'s fix rounds without progress since its first fix reached 1, the workflow\'s limit of 1 stalled gate rounds (stalled_gate_rounds). The fix was not applied. '
      + 'Open blocker or major findings: 1 (1 raised by the last review, 0 of them reopened; 0 carried from earlier rounds). Claude: Claude found it right. Codex: The greeting is wrong.');
    const { path, policy, code } = await capturedRound(w, 2);
    assert.deepEqual([code, policy.gate_max_rounds, policy.gate_stalled, policy.gate_fixes, policy.frozen_limits], ['gate_rounds', 1, 0, 1, ['stalled_review_rounds', 'stalled_gate_rounds', 'gate_token_budget']]);
    assert.ok(request.evidence.some((each) => each.path === path), 'the round that stopped is among the evidence');
    await onWorkflow(w);
    await sf(w, 'decision', 'resolve', 'app', T, request.id, 'none', 'accept', 'none', 'As agreed.');
    await reached(w, 'ready_for_human_review', 2);
    assert.deepEqual([(await codexLog(w.env)).length, await reviewsRun(w)], [2, 2]);
    await onWorkflow(w);
  }));

  test('stalled_review_rounds: 2 in the file and SF_MAX_ITERATIONS=1: a second Fix runs, then the second round without progress stops the job at the reviews\' route, in the words of the workflow', TIMEOUT, () => started('file-cap', {
    turns: [FIRST, FIXED, FIXED_AGAIN], reviews: [claudeFix('a.txt'), claudeFix('b.txt'), claudeFix('c.txt')], codex: Array(3).fill({ output: GATE_CLEAN, usage: SMALL }), extra: { ...NEVER, SF_MAX_ITERATIONS: '1' }, overlay: settingsFile('stalled_review_rounds: 2'),
  }, async (w) => {
    const job = await reached(w, 'needs_human', 3);
    assert.deepEqual([job.error, job.fixes], [{ code: 'iteration_limit', message: iterationLimitMessage(2, 2, { open: 1, raised: 1, reopened: 0, progress: false, least: 1 }, 3, true) }, 2]);
    assert.equal((await checkpointOf(w)).context.edgeCapSettings.SF_MAX_ITERATIONS, 2);
    assert.equal((await capturedRound(w, 3)).policy.max_iterations, 2);
    await onWorkflow(w);
  }));

  const TWO_ROUNDS = { extra: NEVER, overlay: settingsFile('stalled_review_rounds: 2') };
  const gateClean = (rounds: number): unknown[] => Array(rounds).fill({ output: GATE_CLEAN, usage: SMALL });

  test('stalled_review_rounds: 2 in the file: four rounds that leave 4, 3, 2 and 1 findings open are four Fixes, and the clean fifth leads to the MR', TIMEOUT, () => started('file-progress', {
    turns: [FIRST, fixOf(2, 'R1', 'R2', 'R3', 'R4'), fixOf(3, 'R5', 'R6', 'R7'), fixOf(4, 'R8', 'R9'), fixOf(5, 'R10'), PREPARED],
    reviews: [findings('One', 'Two', 'Three', 'Four'), findings('Five', 'Six', 'Seven'), findings('Eight', 'Nine'), findings('Ten'), CLEAN], codex: gateClean(5), ...TWO_ROUNDS,
  }, async (w) => {
    const job = await reached(w, 'ready_for_human_review', 5);
    assert.deepEqual([job.fixes, job.stalled_fixes, job.least_open], [4, 0, 1]);
    // The route's counter: the last round's number (0, it made progress) and that round's own way back.
    assert.equal((await checkpointOf(w)).counters.edgeUses[0], 1);
    await onWorkflow(w);
  }));

  test('stalled_review_rounds: 2 in the file: of two rounds without progress with a better one between them, the second stops the job; after a message it takes two new ones', TIMEOUT, () => started('file-between', {
    turns: [FIRST, fixOf(2, 'R1', 'R2'), fixOf(3, 'R3', 'R4'), fixOf(4, 'R5'), fixOf(5, 'R6'), fixOf(6, 'R7')],
    reviews: [findings('One', 'Two'), findings('Three', 'Four'), findings('Five'), findings('Six'), findings('Seven'), findings('Eight')], codex: gateClean(6), ...TWO_ROUNDS,
  }, async (w) => {
    const limit = (iteration: number): Job['error'] => ({ code: 'iteration_limit', message: iterationLimitMessage(2, 2, { open: 1, raised: 1, reopened: 0, progress: false, least: 1 }, iteration, true) });
    const openAt = async (): Promise<string[]> => (await w.jobs.readLedger('app', T)).filter((entry) => entry.status === 'open').map((entry) => entry.id);
    const stopped = await reached(w, 'needs_human', 4);
    assert.deepEqual([stopped.error, stopped.stalled_fixes, stopped.least_open, stopped.fixes, await openAt()], [limit(4), 2, 1, 3, ['R6']]);
    await sf(w, 'say', 'app', T, 'Go', 'on.');
    const again = await reached(w, 'needs_human', 6);
    assert.deepEqual([again.error, again.stalled_fixes, again.least_open, await openAt()], [limit(6), 2, 1, ['R8']]);
    await onWorkflow(w);
  }));

  test('stalled_review_rounds: 2 in the file: an important job goes past the limit without a stop', TIMEOUT, () => started('file-important', {
    turns: [FIRST, fixOf(2, 'R1'), fixOf(3, 'R2'), fixOf(4, 'R3'), fixOf(5, 'R4'), PREPARED],
    reviews: [findings('One'), findings('Two'), findings('Three'), findings('Four'), CLEAN], codex: gateClean(5), important: true, ...TWO_ROUNDS,
  }, async (w) => {
    const job = await reached(w, 'ready_for_human_review', 5);
    assert.deepEqual([job.important, job.fixes, job.stalled_fixes, job.least_open], [true, 4, 3, 1]);
    await onWorkflow(w);
  }));

  // A message starts the count of those rounds again but not the fewest open findings, so the round after it can be the first at the limit.
  test('stalled_review_rounds: 1 in the file: the round after the user\'s message that made no progress stops the job in the words of the workflow', TIMEOUT, () => started('file-stalled', {
    turns: [FIRST, FIXED, PREPARED, { write: { 'b.txt': '1\n' }, text: 'Went on.' }], reviews: [claudeFix('a.txt'), CLEAN, claudeFix('b.txt')], codex: Array(3).fill({ output: GATE_CLEAN, usage: SMALL }), extra: NEVER, overlay: settingsFile('stalled_review_rounds: 1'),
  }, async (w) => {
    await reached(w, 'ready_for_human_review', 2);
    await sf(w, 'say', 'app', T, 'Add', 'b.txt.');
    const { error, stalled_fixes: stalled } = await reached(w, 'needs_human', 3);
    assert.deepEqual([error, stalled], [{ code: 'iteration_limit', message: iterationLimitMessage(1, 1, { open: 1, raised: 1, reopened: 0, progress: false, least: 1 }, 3, true) }, 1]);
    assert.ok(error!.message.startsWith('1 of the job\'s review rounds made no progress, reaching the workflow\'s limit of 1 stalled review rounds (stalled_review_rounds). Each left no fewer'));
    await onWorkflow(w);
  }));
});

// Preloaded into sf serve and its runners: the job cannot be read where a round takes the review's
// limits (roundBudget on the stack), and can be everywhere else, so the stop reads the run again.
const UNREADABLE: Record<string, string> = {
  NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(`
    import { JobStore } from ${JSON.stringify(new URL('../src/jobs.js', import.meta.url).href)};
    const read = JobStore.prototype.read;
    JobStore.prototype.read = async function (...args) {
      // Without the frames of this module, whose address holds its own text.
      const frames = new Error().stack.split('\\n').filter((line) => !line.includes('data:')).join('\\n');
      if (frames.includes('reviewLimits') && frames.includes('roundBudget')) throw new Error('unreadable for the limits');
      return read.apply(this, args);
    };`).replaceAll('\'', '%27')}`,
};
// The job stopped with the code in the settings' words, and nothing was requested.
async function settingsStop(w: World, iteration: number, code: string, words: string): Promise<void> {
  const { error } = await reached(w, 'needs_human', iteration);
  assert.equal(error?.code, code, JSON.stringify(error));
  assert.ok(error!.message.includes(words), error!.message);
  assert.deepEqual(Object.values((await checkpointOf(w)).decision_requests ?? {}), []);
  await onWorkflow(w);
}

describe('a run that cannot be read as its limits are taken and can be at the stop: the stop is the settings\', with no request for the number the claim froze', { concurrency: 3 }, () => {
  test('the gate\'s rounds: the round went by SF_GATE_MAX_ROUNDS=2, not by the frozen 1', TIMEOUT, () => started('unread-rounds', {
    turns: [FIRST, FIXED, FIXED_AGAIN], reviews: [CLEAN, CLEAN, CLEAN], codex: ['a.txt', 'b.txt', 'c.txt'].map((path) => ({ ...(gateFix(path) as object), usage: SMALL })),
    extra: { ...NEVER, SF_GATE_MAX_ROUNDS: '2', ...UNREADABLE }, overlay: settingsFile('stalled_gate_rounds: 1', true),
  }, async (w) => {
    await settingsStop(w, 3, 'gate_rounds', 'reached 2, the limit of SF_GATE_MAX_ROUNDS (2)');
    const { policy, code } = await capturedRound(w, 3);
    assert.deepEqual([code, policy.gate_max_rounds, policy.frozen_limits], ['gate_rounds', 2, undefined]);
  }));

  test('the gate\'s budget: the round went by the setting\'s 700 for 2,000 lines, not by the frozen 700 for 2', TIMEOUT, () => started('unread-budget', {
    turns: [THREE], reviews: [CLEAN], codex: [{ output: GATE_CLEAN, usage: OVER }], extra: { SF_GATE_MAX_TOKENS: '700', ...UNREADABLE }, overlay: settingsFile(FILE_BUDGET, true),
  }, async (w) => {
    await settingsStop(w, 1, 'gate_budget', 'went over its budget of 700: SF_GATE_MAX_TOKENS for every started 2000 changed lines');
    const { policy, code } = await capturedRound(w, 1);
    assert.deepEqual([code, policy.gate_max_tokens, policy.frozen_limits], ['gate_budget', 700, undefined]);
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
