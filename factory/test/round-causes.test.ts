// What opened each round of a job, what it cost and how long each stop waited (src/round-causes.ts), from a
// job directory whose event log, costs and Task copy are written by hand.
import assert from 'node:assert/strict';
import { mkdir, rename, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { decisionMessage } from '../src/execution/workflow-decisions.js';
import { fixText, pointerLine } from '../src/fix-history.js';
import { costSum, jobCosts, keptJobCosts } from '../src/job-cost.js';
import { type IterationMeta, type Job, JobStore } from '../src/jobs.js';
import { factoryPrompt } from '../src/prompts.js';
import { type RoundCauses, roundCauses } from '../src/round-causes.js';
import { temp } from './support/harness.js';

const DAY = '2026-11-01';
const at = (time: string): string => `${DAY}T${time}:00.000Z`;
const base: Job = {
  workspace: 'app', ticket: 'T-1', branch: 'T-1-demo', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null, prepared_commit: null,
  mr_attempts: 0, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state: 'awaiting_review', iteration: 0, session_id: null, mr: null, created_at: at('09:00'), updated_at: at('09:00'),
};
const meta = (iteration: number, cost: number | null): IterationMeta => ({
  iteration, started_at: at('09:00'), ended_at: at('09:30'), denials: [], changed_files: [], patch_truncated: false, submodule_changed: [], cost_usd: cost, cost_usd_total: cost, duration_ms: 1000,
});

// ---------- The lines of a log ----------

type Line = Record<string, unknown> | string;
const TASK = '.software-factory/T-1.md';
// The prompt that begins the round. Without a sender it is a record from before the sender was kept.
const prompt = (round: number, first: string, by?: 'user' | 'factory'): Line => ({ ts: at('09:00'), iteration: round, prompt: factoryPrompt(first, 'T-1', round), ...(by === undefined ? {} : { by }) });
const implement = prompt(1, `/implement ${TASK}`, 'factory');
const fix = (round: number, by?: 'factory'): Line => prompt(round, `/implement ${TASK} Fix ${round - 1}`, by);
const message = (round: number, text = 'Make it blue.'): Line => prompt(round, text, 'user');
// The words of a quick fix with the note behind them, as an earlier release sent them.
const QUICK_FIX_PROMPT = `Make it blue.

This is a quick fix of the change the user has for review: make only the change asked above.
It goes to MR preparation without a review round only while the change since the hand-over has at most 20 added plus deleted lines in at most 3 files, no binary file or submodule, no sensitive path (dependency manifests, lock files, build and CI configuration), no path the Task's may_touch names, no security-relevant path (auth, token, secret, session, sandbox and such words), no agents' instructions file (CLAUDE.md, AGENTS.md) and no path outside the Task's scope; otherwise the factory sends it through the full review loop.
Run the fast checks of the files you touched (lint, type check, unit tests), not the whole test suite.
Report those checks in ## Checks, each with its result.`;
const state = (time: string, from: string, to: string, error?: { code: string; message?: unknown }): Line => ({ ts: at(time), iteration: 1, state: { from, to, ...(error === undefined ? {} : { error }) } });
const stop = (time: string, code: string, text?: unknown): Line => state(time, 'working', 'needs_human', { code, ...(text === undefined ? {} : { message: text }) });
const goOn = (time: string): Line => state(time, 'needs_human', 'working');
const requested = (code: string, id = 'r1'): Line => ({ ts: at('09:00'), iteration: 1, type: 'decision_requested', request_id: id, category: 'review_dispute', head: null, stop_code: code });
const logOf = (lines: readonly Line[]): string => lines.map((line) => `${typeof line === 'string' ? line : JSON.stringify(line)}\n`).join('');

interface Counted {
  jobs: JobStore;
  job: Job;
  count(log: readonly Line[], name?: string): Promise<RoundCauses | undefined>;
}

// A job with the number of published rounds, each of one dollar unless costs says otherwise.
async function counted(name: string, iteration: number, costs: ReadonlyArray<number | null> = []): Promise<Counted> {
  const root = join(temp, `round-causes-${name}`);
  await mkdir(root, { recursive: true });
  const jobs = new JobStore(root);
  const job = { ...base, iteration };
  await jobs.write(job);
  for (let number = 1; number <= iteration; number += 1) {
    await jobs.writeIteration('app', 'T-1', { report: `# Report: T-1, iteration ${number}\n`, patch: Buffer.from(''), meta: meta(number, costs[number - 1] ?? (costs.length === 0 ? 1 : null)) });
  }
  return { jobs, job, count: (log, directory = 'T-1') => roundCauses(jobs, 'app', directory, job, logOf(log)) };
}

const causesOf = (result: RoundCauses | undefined): Array<string | null> => result!.rounds.map(({ cause, note }) => (note === null ? cause : `${cause} ${note}`));
const saveFix = (jobs: JobStore, n: number, title: string | null): Promise<void> => jobs.writeFix('app', 'T-1', { kind: 'iteration', n }, fixText(n, title, 'Correct it.'));
const waits = (result: RoundCauses | undefined): Array<[string, string, string | null]> => result!.stops.map((one) => [one.code, one.at.slice(11, 16), one.until === null ? null : one.until.slice(11, 16)]);
const waited = (result: RoundCauses | undefined): number => result!.stops.reduce((sum, one) => sum + (one.until === null ? 0 : Date.parse(one.until) - Date.parse(one.at)), 0) / 60_000;

// ---------- The causes ----------

test('round causes: ten rounds, each by the title of its Fix or by the state that its message left', async () => {
  const { jobs, count } = await counted('ten', 10);
  for (const [n, title] of [[1, null], [2, 'Tests'], [3, 'Conflict'], [4, 'Guard'], [5, 'Checks']] as const) {
    await saveFix(jobs, n, title);
  }
  const result = await count([
    implement, fix(2, 'factory'), fix(3, 'factory'), fix(4, 'factory'), fix(5, 'factory'), fix(6, 'factory'),
    state('10:00', 'awaiting_review', 'ready_for_human_review'), state('10:05', 'ready_for_human_review', 'working'), message(7),
    stop('11:00', 'review_churn'), goOn('11:05'), message(8),
    stop('12:00', 'review_failed'), goOn('12:05'), message(9),
    stop('13:00', 'tests_failed'), goOn('13:05'), message(10),
  ]);
  assert.deepEqual(causesOf(result), ['first', 'review', 'tests', 'other conflict', 'other guard', 'other checks', 'message', 'review answer', 'review answer', 'tests answer']);
  assert.deepEqual(result!.rounds.map(({ number }) => number), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test('round causes: a message answers a stop of the gate, the ledger or a limit as review findings, and no other stop, nor one that it did not leave', async () => {
  const answers: Array<[code: string, cause: string]> = [
    ['escalated', 'review answer'], ['gate_rounds', 'review answer'], ['iteration_limit', 'review answer'], ['e2e_failed', 'tests answer'],
    ['implementer_question', 'message'], ['simplify_offered', 'message'], ['session_failed', 'message'],
  ];
  const { count } = await counted('answers', 2);
  for (const [code, cause] of answers) {
    assert.deepEqual(causesOf(await count([implement, stop('10:00', code), goOn('10:05'), message(2)])), ['first', cause], code);
  }
  // The last change of state before the prompt is a later one, or stays in the stop.
  assert.deepEqual(causesOf(await count([implement, stop('10:00', 'escalated'), goOn('10:05'), state('10:06', 'working', 'awaiting_review'), message(2)])), ['first', 'message']);
  assert.deepEqual(causesOf(await count([implement, stop('10:00', 'escalated'), message(2)])), ['first', 'message']);
});

test('round causes, old records: without a sender a message, a Fix of the Task copy, a pointer alone and a text that is nowhere', async () => {
  const { jobs, count } = await counted('old', 5);
  // Fix 1 is a message's round. Fix 2 stands in full, Fix 3 is a pointer whose file is gone, Fix 4 is nowhere.
  await jobs.writeTaskCopy('app', 'T-1', Buffer.from(`# T-1\n\n${fixText(2, 'Guard', 'Do not touch it.')}\n${pointerLine(3, 'Tests', 'iterations/003/fix.md', 'T-1.20261101T080000Z')}\n`));
  const result = await count([implement, prompt(2, 'Make it blue.'), fix(3), fix(4), fix(5)]);
  assert.deepEqual(causesOf(result), ['first', 'message', 'other guard', 'tests', 'review']);
});

test('round causes: the Fixes that the Task keeps of an earlier run say nothing about a round that a message began', async () => {
  const { jobs, count } = await counted('earlier', 2);
  await jobs.writeTaskCopy('app', 'T-1', Buffer.from(`# T-1\n\n${fixText(1, 'Tests', 'They fail.')}`));
  assert.deepEqual(causesOf(await count([implement, message(2)])), ['first', 'message']);
});

test('round causes: a round without a prompt is not known, but the first one is always the first implementation', async () => {
  const { jobs, count } = await counted('missing', 4);
  await saveFix(jobs, 1, 'Tests');
  assert.deepEqual(causesOf(await count([fix(2, 'factory'), message(4)])), ['first', 'tests', 'unknown', 'message']);
  // Lines that are no record are passed over.
  assert.deepEqual(causesOf(await count(['{"prompt": "cut', '"prompt"', '["prompt"]', 'null', '', fix(2, 'factory'), message(4)])), ['first', 'tests', 'unknown', 'message']);
  assert.deepEqual(causesOf(await count([])), ['first', 'unknown', 'unknown', 'unknown']);
});

test('round causes: a quick fix, an E2E Fix, the conflict prompt and another prompt of the factory', async () => {
  const { jobs, count } = await counted('kinds', 5);
  await saveFix(jobs, 2, 'E2E');
  const result = await count([
    implement, state('10:00', 'awaiting_review', 'ready_for_human_review'), state('10:05', 'ready_for_human_review', 'working'), message(2, QUICK_FIX_PROMPT),
    fix(3, 'factory'),
    prompt(4, "The factory's rebase of T-1-demo onto main stopped with conflicts.", 'factory'),
    prompt(5, 'Continue where you stopped.', 'factory'),
  ]);
  assert.deepEqual(causesOf(result), ['first', 'message', 'tests', 'other conflict', 'other']);
});

test('round causes: the prompt of the merge request text, and what goes on with it, begin no round; the prompt of a round that is not published adds none', async () => {
  const { count } = await counted('mr-text', 2);
  const mrText = prompt(2, 'MR preparation for T-1. Write the text.', 'factory');
  assert.deepEqual(causesOf(await count([implement, mrText, message(2), message(3)])), ['first', 'message']);
  assert.deepEqual(causesOf(await count([implement, mrText, prompt(2, 'Continue where you stopped.', 'factory'), message(2)])), ['first', 'message']);
  // Once the job works again, such a prompt is no part of that turn.
  const failed = [state('10:00', 'preparing_mr', 'needs_human', { code: 'session_failed' }), goOn('10:05')];
  assert.deepEqual(causesOf(await count([implement, mrText, ...failed, prompt(2, 'Continue where you stopped.', 'factory')])), ['first', 'other']);
  assert.deepEqual(causesOf(await count([implement, mrText])), ['first', 'unknown']);
  // The first prompt of a round decides, whatever is said during it.
  assert.deepEqual(causesOf(await count([implement, message(2), fix(2, 'factory')])), ['first', 'message']);
});

test('round causes: a saved Fix that is no regular file counts as one without a title, and the count goes on', async () => {
  const { jobs, count } = await counted('unreadable', 3);
  await saveFix(jobs, 2, 'Tests');
  await writeFile(join(temp, 'elsewhere.md'), fixText(1, 'Tests', 'Outside of the job.'));
  await symlink(join(temp, 'elsewhere.md'), join(jobs.dir('app', 'T-1'), 'iterations', '001', 'fix.md'));
  assert.deepEqual(causesOf(await count([implement, fix(2, 'factory'), fix(3, 'factory')])), ['first', 'review', 'tests']);
});

// ---------- The costs ----------

const idOf = (iso: string): string => `${iso.replace(/[-:.]/g, '')}-0a1b2c3d`;
// A result as src/review-result-store.ts keeps it, started at the time, 60 seconds long.
async function putResult(dir: string, stem: string, step: string, iteration: number, time: string, cost: number | null, extra: Record<string, unknown> = {}): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${stem}.result-${idOf(at(time))}.json`), JSON.stringify({
    schema_version: 1, step, attempt: idOf(at(time)), iteration, status: 'pass', reason: null, classic_reason: null, reused_from: null, findings: [], omissions: [], evidence: [],
    metrics: { seconds: 60, cost_usd: cost, tokens: null, model: null, model_version: null, effort: null, role: 'only' }, ...extra,
  }));
}
const putMrText = (jobs: JobStore, time: string, cost: number): Promise<void> =>
  putResult(jobs.dir('app', 'T-1'), 'implementer', 'implementer', 1, time, cost, { implementer: { kind: 'mr_text', outcome: 'done', disposition: 'completed', provider_limit: null, source_result: null, stopped_at: null } });
const cents = (usd: number | null): number | null => (usd === null ? null : Math.round(usd * 100));

test('round causes, the costs: each entry stands in one line, together they are the cost of the job, and a cost that is not known leaves "at least"', async () => {
  const { jobs, job, count } = await counted('costs', 2, [2, 3]);
  await putResult(jobs.iterationDir('app', 'T-1', 0), 'skill', 'skill', 0, '08:00', 0.2, { step_id: 'read' });
  await putResult(jobs.iterationDir('app', 'T-1', 1), 'review', 'claude_review', 1, '09:31', 0.5);
  await putMrText(jobs, '10:00', 0.4);
  const lines = async (): Promise<Array<[number | null, boolean]>> => {
    const result = await count([implement]);
    return [result!.before!, ...result!.rounds, result!.outside!].map(({ usd, complete }) => [cents(usd), complete]);
  };
  assert.deepEqual(await lines(), [[20, true], [250, true], [300, true], [40, true]]);
  const whole = costSum(await jobCosts(jobs, 'app', 'T-1', job));
  assert.deepEqual([cents(whole.usd), whole.complete], [610, true]);
  await putResult(jobs.iterationDir('app', 'T-1', 2), 'review', 'claude_review', 2, '09:32', null, { status: 'fail' });
  assert.deepEqual(await lines(), [[20, true], [250, true], [300, false], [40, true]]);
});

test('round causes, the costs: a line without an entry is left out, a round never; the kept entries of a stopped job have their round', async () => {
  const { jobs, job, count } = await counted('no-lines', 2, [2, null]);
  await jobs.write({ ...job, state: 'needs_human' });
  const result = await count([implement]);
  assert.deepEqual([result!.before, result!.outside], [null, null]);
  assert.deepEqual(result!.rounds.map(({ usd, complete }) => [usd, complete]), [[2, true], [null, false]]);
  assert.deepEqual((await keptJobCosts(jobs, 'app', 'T-1', job)).map(({ round }) => round), [1, 2]);
  assert.deepEqual(await count([implement]), result);
});

// ---------- The stops ----------

const DAY_OF_STOPS: Line[] = [
  stop('10:00', 'review_churn', 'Again.'), goOn('12:30'), stop('13:00', 'usage_limit'), goOn('14:00'),
  state('15:00', 'running_step', 'needs_human', { code: 'workflow_question' }), goOn('16:00'), stop('16:10', 'simplify_offered'), goOn('16:20'), stop('17:00', 'session_failed', 'It ended.'),
];

test('round causes, the stops: those because of a problem, each with its code, its message and its times; not a usage limit, a workflow\'s question or an offer to simplify', async () => {
  const { count } = await counted('stops', 1);
  const result = await count([implement, ...DAY_OF_STOPS]);
  assert.deepEqual(result!.stops, [
    { code: 'review_churn', message: 'Again.', at: at('10:00'), until: at('12:30') },
    { code: 'session_failed', message: 'It ended.', at: at('17:00'), until: null },
  ]);
  assert.deepEqual(waits(await count([stop('10:00', 'workflow_edge_question'), goOn('10:10')])), []);
  // An older code has the name of today, and one that is not known is another stop.
  assert.deepEqual(waits(await count([stop('10:00', 'turn_failed'), stop('10:10', 'not_a_code')])), [['session_failed', '10:00', '10:10'], ['other', '10:10', null]]);
});

test('round causes, the stops: a second stop ends the first one', async () => {
  const { count } = await counted('two', 1);
  const result = await count([stop('10:00', 'escalated'), state('10:10', 'needs_human', 'needs_human', { code: 'review_failed' }), goOn('10:30')]);
  assert.deepEqual(waits(result), [['escalated', '10:00', '10:10'], ['review_failed', '10:10', '10:30']]);
  assert.equal(waited(result), 30);
});

test('round causes, a decision request: the hold is the stop that the last request since the change of state before it names, else one of its own', async () => {
  const { count } = await counted('requests', 2);
  const held = (time: string): Line => stop(time, 'decision_requested', 'Waiting for a decision: go on or stop.');
  // A request that names an offer to simplify is no stop.
  assert.deepEqual((await count([implement, requested('simplify_offered'), held('10:00'), goOn('10:30')]))!.stops, []);
  // One that names a dispute is that stop, and the message that ends it answers it.
  const disputed = await count([implement, requested('escalated'), held('10:00'), goOn('10:30'), message(2)]);
  assert.deepEqual(disputed!.stops, [{ code: 'escalated', message: 'Waiting for a decision: go on or stop.', at: at('10:00'), until: at('10:30') }]);
  assert.deepEqual(causesOf(disputed), ['first', 'review answer']);
  // The last request of the same time holds.
  assert.deepEqual(waits(await count([requested('simplify_offered'), requested('escalated', 'r2'), held('10:00')])), [['escalated', '10:00', null]]);
  // Without a request, also after an earlier one of the round, it is a stop of its own and no answer to a review.
  assert.deepEqual(waits(await count([held('10:00')])), [['decision_requested', '10:00', null]]);
  const second = await count([implement, requested('simplify_offered'), held('10:00'), goOn('10:30'), held('11:00'), goOn('11:30'), message(2)]);
  assert.deepEqual(waits(second), [['decision_requested', '11:00', '11:30']]);
  assert.deepEqual(causesOf(second), ['first', 'message']);
  // The words before the decision tell the sandbox of a command from that of the Implementer.
  const cause = { kind: 'infrastructure', code: 'command_sandbox_unavailable', phase: 'prelaunch', reason: 'bubblewrap failed' } as unknown as NonNullable<Parameters<typeof decisionMessage>[1]>['cause'];
  for (const [words, code] of [[decisionMessage(base, { stop_code: 'sandbox_unavailable', cause }), 'workflow_sandbox_unavailable'], [decisionMessage(base, { stop_code: 'sandbox_unavailable' }), 'sandbox_unavailable']] as const) {
    assert.deepEqual(waits(await count([requested('sandbox_unavailable'), stop('10:00', 'decision_requested', words)])), [[code, '10:00', null]], words);
  }
  // A request says nothing about a stop with a code of its own.
  assert.deepEqual(waits(await count([requested('simplify_offered'), stop('10:00', 'escalated')])), [['escalated', '10:00', null]]);
});

test('round causes, the stops: a change of state without a readable time is passed over, and a time that would be negative is zero', async () => {
  const { count } = await counted('times', 1);
  const timeless = (from: string, to: string): Line => ({ ts: 'soon', iteration: 1, state: { from, to, ...(to === 'needs_human' ? { error: { code: 'escalated' } } : {}) } });
  assert.deepEqual(waits(await count([timeless('working', 'needs_human'), stop('10:00', 'review_failed'), timeless('needs_human', 'working'), goOn('10:30')])), [['review_failed', '10:00', '10:30']]);
  assert.deepEqual(waits(await count([stop('10:00', 'escalated'), goOn('09:00')])), [['escalated', '10:00', '10:00']]);
  // A message that is no text is no message.
  assert.equal((await count([stop('10:00', 'escalated', { a: 1 })]))!.stops[0]!.message, null);
});

test('round causes, an archived job: its rounds and costs stay, and the open stop ends when it was archived', async () => {
  const { jobs, job, count } = await counted('archived', 1);
  const log: Line[] = [implement, stop('10:00', 'review_churn'), goOn('12:30'), stop('17:00', 'session_failed')];
  const live = await count(log);
  assert.deepEqual([waits(live), waited(live)], [[['review_churn', '10:00', '12:30'], ['session_failed', '17:00', null]], 150]);
  // The store names the directory after the time of the test, so the hour of 19:00 is written by hand below.
  const name = await jobs.archive('app', 'T-1');
  assert.match(name, /^T-1\.\d{8}T\d{6}Z$/u);
  const now = await roundCauses(jobs, 'app', name, job, logOf(log));
  assert.equal(now!.stops[1]!.until, name.replace(/^T-1\.(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/u, '$1-$2-$3T$4:$5:$6.000Z'));

  await rename(jobs.dir('app', name), jobs.dir('app', 'T-1.20261101T190000Z'));
  const archived = await count(log, 'T-1.20261101T190000Z');
  assert.deepEqual([archived!.rounds, archived!.before, archived!.outside], [live!.rounds, live!.before, live!.outside]);
  assert.deepEqual([waits(archived), waited(archived)], [[['review_churn', '10:00', '12:30'], ['session_failed', '17:00', '19:00']], 270]);
});

// ---------- Jobs without a round ----------

test('round causes, without a round: a stop alone, with the cost of the own steps where there is one; nothing without a stop', async () => {
  const { jobs, count } = await counted('no-round', 0);
  assert.equal(await count([implement]), undefined);
  assert.deepEqual(await count([implement, stop('10:00', 'session_failed')]), { rounds: [], before: null, outside: null, stops: [{ code: 'session_failed', message: null, at: at('10:00'), until: null }] });
  await putResult(jobs.iterationDir('app', 'T-1', 0), 'skill', 'skill', 0, '08:00', 0.2, { step_id: 'read' });
  const own = state('10:00', 'running_step', 'needs_human', { code: 'own_step_failed', message: 'The step read failed.' });
  assert.deepEqual(await count([own, state('10:12', 'needs_human', 'running_step')]), {
    rounds: [], before: { usd: 0.2, complete: true }, outside: null, stops: [{ code: 'own_step_failed', message: 'The step read failed.', at: at('10:00'), until: at('10:12') }],
  });
  assert.equal(await count([state('10:00', 'starting', 'running_step'), state('10:12', 'running_step', 'completed')]), undefined);
});
