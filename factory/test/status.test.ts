// sf status: what a job's ended Claude sessions have cost (src/job-cost.ts, with the list kept for
// the board and Stats) and the elapsed wall-clock time, as functions (src/status.ts), on the board
// and through the sf CLI without sf serve.
import assert from 'node:assert/strict';
import { mkdir, rename, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { answerLines, COMMANDS } from '../src/commands.js';
import { type CostEntry, costSum, type JobCost, jobCosts, keptJobCosts } from '../src/job-cost.js';
import { type IterationMeta, type Job, JobStore } from '../src/jobs.js';
import { jobNotification, limitResetNotification, NOTIFIED_STATES } from '../src/notify.js';
import { elapsedSeconds, formatCost, formatElapsed, formatSince, handoverLines, limitLine, statusRows } from '../src/status.js';
import { fakeActions, fetchRaw } from './support/dashboard-client.js';
import { withDashboard } from './support/dashboard-state.js';
import { newEnv, runCli, temp } from './support/harness.js';

// SINCE prints the local time of the sf process (SF-049); the zone is set, not the machine's.
process.env.TZ = 'Europe/Sofia';

const CREATED = '2026-11-01T10:00:00.000Z';
const base: Job = {
  workspace: 'app', ticket: 'T-1', branch: 'T-1-demo', base: 'main', continues: null, builds_on: null, builds_on_commit: null,base_commit: null, target_commit: null, worktree: null, prepared_commit: null,
  mr_attempts: 0, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state: 'awaiting_review', iteration: 0, session_id: null, mr: null, created_at: CREATED, updated_at: CREATED,
};

function meta(iteration: number, cost: number | null, total: number | null = cost): IterationMeta {
  return {
    iteration, started_at: CREATED, ended_at: CREATED, denials: [], changed_files: [], patch_truncated: false, submodule_changed: [],
    cost_usd: cost, cost_usd_total: total, duration_ms: 1000,
  };
}

test('SINCE: the stored time in local time; a missing or unparsable one is empty, not printed as stored', () => {
  assert.equal(formatSince('2026-11-04T10:14:25.668Z'), '2026-11-04 12:14:25');
  assert.equal(formatSince('not a time'), '');
  assert.equal(formatSince(''), '');
  assert.equal(formatSince(undefined), '');
});

async function publish(jobs: JobStore, ticket: string, ...metas: IterationMeta[]): Promise<void> {
  for (const entry of metas) {
    await jobs.writeIteration('app', ticket, { report: `# Report: ${ticket}, iteration ${entry.iteration}\n`, patch: Buffer.from(''), meta: entry });
  }
}

test('elapsed time: from created_at to now for live jobs, to updated_at for terminal ones; floor, clamp and HH:MM:SS', () => {
  const now = new Date('2026-11-02T11:02:03.900Z');
  // Nonterminal: created_at to now, including waiting, floored to whole seconds (25 h, 2 min, 3.9 s).
  assert.equal(elapsedSeconds({ ...base, updated_at: '2026-11-02T11:00:00.000Z' }, now), 25 * 3600 + 2 * 60 + 3);
  for (const state of ['starting', 'working', 'needs_human', 'ready_for_human_review', 'preparing_mr'] as const) {
    assert.equal(elapsedSeconds({ ...base, state }, now), 25 * 3600 + 2 * 60 + 3, state);
  }
  // Terminal: created_at to updated_at, whatever now is.
  for (const state of ['pushed', 'aborted', 'failed'] as const) {
    assert.equal(elapsedSeconds({ ...base, state, updated_at: '2026-11-01T10:00:59.999Z' }, now), 59, state);
  }
  // Zero and negative clock skew.
  assert.equal(elapsedSeconds(base, new Date(CREATED)), 0);
  assert.equal(elapsedSeconds(base, new Date('2026-11-01T09:59:00.000Z')), 0);
  assert.equal(elapsedSeconds({ ...base, state: 'failed', updated_at: '2026-11-01T09:00:00.000Z' }, now), 0);

  assert.equal(formatElapsed(0), '00:00:00');
  assert.equal(formatElapsed(59), '00:00:59');
  assert.equal(formatElapsed(3600), '01:00:00');
  assert.equal(formatElapsed(25 * 3600 + 2 * 60 + 3), '25:02:03');
  assert.equal(formatElapsed(100 * 3600), '100:00:00');
});

test('cost formatting: four decimals, a real zero, nothing ended yet, a part not known, none known', () => {
  assert.equal(formatCost({ usd: 0.0123 + 0.0377, complete: true }), '0.0500');
  assert.equal(formatCost({ usd: 0, complete: true }), '0.0000');
  assert.equal(formatCost({ usd: null, complete: true }), '0.0000');
  assert.equal(formatCost({ usd: 1.23456, complete: true }), '1.2346');
  assert.equal(formatCost({ usd: 0.9283, complete: false }), '>=0.9283');
  assert.equal(formatCost({ usd: null, complete: false }), 'unknown');
});

const sumOf = async (jobs: JobStore, ticket: string, iteration: number): Promise<JobCost> => costSum(await jobCosts(jobs, 'app', ticket, { ...base, iteration }));

test('job cost, the rounds: the sum of cost_usd of the published iterations, never cost_usd_total nor unpublished directories; one that is not known leaves the known part, and a damaged file its own job alone', async () => {
  const state = join(temp, 'status-cost');
  await mkdir(state, { recursive: true });
  const jobs = new JobStore(state);

  await jobs.write({ ...base, ticket: 'C-1', iteration: 2 });
  // Cumulative totals deliberately differ from the sum; iteration 3 exists but is not published.
  await publish(jobs, 'C-1', meta(1, 0.0123, 9), meta(2, 0.0377, 99), meta(3, 5, 999));
  assert.deepEqual(await sumOf(jobs, 'C-1', 2), { usd: 0.0123 + 0.0377, complete: true });
  assert.deepEqual(await sumOf(jobs, 'C-1', 3), { usd: 0.0123 + 0.0377 + 5, complete: true });

  await jobs.write({ ...base, ticket: 'C-2', iteration: 1 });
  await publish(jobs, 'C-2', meta(1, 0, 7));
  assert.deepEqual(await sumOf(jobs, 'C-2', 1), { usd: 0, complete: true });
  assert.deepEqual(await sumOf(jobs, 'C-2', 0), { usd: null, complete: true });

  // Not known: a null cost, a missing metadata file, a missing cost, a negative one, one that is no number.
  await jobs.write({ ...base, ticket: 'C-3', iteration: 2 });
  await publish(jobs, 'C-3', meta(1, 0.5), meta(2, null, 1.5));
  assert.deepEqual(await sumOf(jobs, 'C-3', 2), { usd: 0.5, complete: false });
  await jobs.write({ ...base, ticket: 'C-4', iteration: 2 });
  await publish(jobs, 'C-4', meta(1, 0.5));
  assert.deepEqual(await sumOf(jobs, 'C-4', 2), { usd: 0.5, complete: false });
  await jobs.write({ ...base, ticket: 'C-5', iteration: 1 });
  for (const cost of [undefined, -1, 'x']) {
    await publish(jobs, 'C-5', { ...meta(1, 1), cost_usd: cost as number });
    assert.deepEqual(await sumOf(jobs, 'C-5', 1), { usd: null, complete: false }, String(cost));
  }

  // Malformed metadata: its own job's cost is not known, the others' rows stand.
  await jobs.write({ ...base, ticket: 'C-6', iteration: 1 });
  await mkdir(jobs.iterationDir('app', 'C-6', 1), { recursive: true });
  await writeFile(join(jobs.iterationDir('app', 'C-6', 1), 'meta.json'), '{not json');

  const rows = await statusRows(jobs, await jobs.list(), new Date('2026-11-01T10:00:05.000Z'));
  assert.deepEqual(rows.map((row) => [row.job.ticket, row.cost, row.elapsed]), [
    ['C-1', '0.0500', '00:00:05'], ['C-2', '0.0000', '00:00:05'], ['C-3', '>=0.5000', '00:00:05'], ['C-4', '>=0.5000', '00:00:05'], ['C-5', 'unknown', '00:00:05'], ['C-6', 'unknown', '00:00:05'],
  ]);
});

// ---------- The sources beside the rounds, each file written by hand ----------

const at = (time: string): string => `2026-11-01T${time}.000Z`;
const idOf = (iso: string): string => `${iso.replace(/[-:.]/g, '')}-0a1b2c3d`;
const putJson = (dir: string, name: string, value: unknown): Promise<void> => writeFile(join(dir, name), JSON.stringify(value));

// An attempt's result as src/review-result-store.ts keeps it, started at the time, 60 seconds long.
function attemptResult(step: string, iteration: number, started: string, cost: number | null, extra: Record<string, unknown> = {}, seconds: number | null = 60): Record<string, unknown> {
  return {
    schema_version: 1, step, attempt: idOf(started), iteration, status: 'pass', reason: null, classic_reason: null, reused_from: null, findings: [], omissions: [], evidence: [],
    metrics: { seconds, cost_usd: cost, tokens: null, model: null, model_version: null, effort: null, role: 'only' }, ...extra,
  };
}

// The result of a step of an iteration beside the classic file of its stem.
const putReviewResult = (jobs: JobStore, ticket: string, iteration: number, stem: string, step: string, started: string, cost: number | null, extra: Record<string, unknown> = {}, seconds: number | null = 60): Promise<void> =>
  putJson(jobs.iterationDir('app', ticket, iteration), `${stem}.result-${idOf(started)}.json`, attemptResult(step, iteration, started, cost, extra, seconds));

// The record of an Implementer turn (src/implementer-results.ts).
function putTurn(jobs: JobStore, ticket: string, kind: 'implementation' | 'mr_text' | 'rebase', started: string, cost: number | null, seconds: number | null = 60): Promise<void> {
  const implementer = { kind, outcome: 'done', disposition: 'completed', provider_limit: null, source_result: null, stopped_at: null };
  return putJson(jobs.dir('app', ticket), `implementer.result-${idOf(started)}.json`, attemptResult('implementer', 1, started, cost, { implementer }, seconds));
}

const explained = (ended: string | null, cost: number | null) => ({ stop: { at: CREATED, code: 'escalated' }, model: 'm', language: 'en', started_at: CREATED, ended_at: ended, cost_usd: cost, output: null, error: null });
const lastReviewed = (ended: string, cost: number | null) => ({ reviewer: 'last_review', summary: 'L.', comments: [], dropped: 0, skill: null, cost_usd: cost, model: null, started_at: ended, ended_at: ended });
const reviewed = (ended: string, cost: number | null) => ({ reviewer: 'claude', verdict: 'clean', summary: 'R.', items: [], accepted_sensitive: [], cost_usd: cost, started_at: ended, ended_at: ended });
const simplified = (ended: string, cost: number | null) => ({ reviewer: 'simplify', summary: 'S.', suggestions: [], dropped: [], cost_usd: cost, model: null, started_at: ended, ended_at: ended });

// A job with every kind of session: each known cost is another power of two, so the sum tells what
// is in it, and what must not be is above 1000.
async function everySession(jobs: JobStore, ticket: string): Promise<Job> {
  const job: Job = { ...base, ticket, iteration: 2, mr_attempts: 1, state: 'needs_human' };
  await jobs.write(job);
  await publish(jobs, ticket, { ...meta(1, 1), ended_at: at('11:00:00') }, { ...meta(2, 2), ended_at: at('12:00:00') });
  // The turns of the two rounds are in the rounds' costs.
  await putTurn(jobs, ticket, 'implementation', at('10:10:00'), 1001);
  await putTurn(jobs, ticket, 'mr_text', at('11:30:00'), 1002);
  // Iteration 1: a failed Claude review, its repeat, and the gate; the classic record of the repeat is not a second session.
  await putReviewResult(jobs, ticket, 1, 'review', 'claude_review', at('11:01:00'), 4, { status: 'fail' });
  await putReviewResult(jobs, ticket, 1, 'review', 'claude_review', at('11:05:00'), 8);
  await putReviewResult(jobs, ticket, 1, 'gate', 'codex_gate', at('11:01:00'), 1003);
  await putJson(jobs.iterationDir('app', ticket, 1), 'review.json', reviewed(at('11:06:00'), 1004));
  // Iteration 2: the simplification, two sessions of the last review, an own step, the design review.
  await putReviewResult(jobs, ticket, 2, 'simplify', 'simplify', at('12:01:00'), 16);
  await putReviewResult(jobs, ticket, 2, 'last-review', 'last_review', at('12:05:00'), 32);
  await putReviewResult(jobs, ticket, 2, 'last-review', 'last_review', at('12:10:00'), 64);
  await putReviewResult(jobs, ticket, 2, 'skill', 'skill', at('12:15:00'), 128, { step_id: 'my-step' });
  await putReviewResult(jobs, ticket, 2, 'design-review', 'design_review', at('12:20:00'), 256);
  // After the last round: the MR text, a rebase conflict, and a question, which is no session.
  await putTurn(jobs, ticket, 'mr_text', at('12:30:00'), 0.5);
  await putTurn(jobs, ticket, 'rebase', at('12:40:00'), 0.25);
  const question = { kind: 'question', outcome: 'question', disposition: 'stopped', provider_limit: null, source_result: null, stopped_at: at('12:45:00') };
  await putJson(jobs.dir('app', ticket), `implementer.result-${idOf(at('12:45:00'))}.json`, attemptResult('implementer', 2, at('12:45:00'), null, { status: 'needs_human', implementer: question }, null));
  await putJson(jobs.dir('app', ticket), 'explanation.json', explained(at('12:50:00'), 0.125));
  const arbitration = (vendor: string, outcome: string, ended: string | null, usage: unknown) => ({ n: 1, receipt: { vendor }, started_at: at('12:55:00'), ended_at: ended, outcome, usage });
  await putJson(jobs.dir('app', ticket), 'workflow.checkpoint.json', { arbitrations: {
    a: { attempts: [arbitration('claude', 'declined', at('12:56:00'), { claude_usd: 512 }), arbitration('codex', 'resolved', at('12:57:00'), { codex_tokens: 1005 })] },
    b: { attempts: [arbitration('claude', 'running', null, null)] },
  } });
  return job;
}

const EVERY_SESSION: CostEntry[] = [
  { role: 'implementer', at: at('11:00:00'), usd: 1, round: 1 },
  { role: 'claude_review', at: at('11:02:00'), usd: 4, round: 1 },
  { role: 'claude_review', at: at('11:06:00'), usd: 8, round: 1 },
  { role: 'implementer', at: at('12:00:00'), usd: 2, round: 2 },
  { role: 'simplify', at: at('12:02:00'), usd: 16, round: 2 },
  { role: 'last_review', at: at('12:06:00'), usd: 32, round: 2 },
  { role: 'last_review', at: at('12:11:00'), usd: 64, round: 2 },
  { role: 'last_review', at: at('12:16:00'), usd: 128, round: 2 },
  { role: 'last_review', at: at('12:21:00'), usd: 256, round: 2 },
  { role: 'implementer', at: at('12:31:00'), usd: 0.5, round: null },
  { role: 'implementer', at: at('12:41:00'), usd: 0.25, round: null },
  { role: 'explanation', at: at('12:50:00'), usd: 0.125, round: null },
  { role: 'last_review', at: at('12:56:00'), usd: 512, round: null },
];
const byEnd = (entries: readonly CostEntry[]): CostEntry[] => [...entries].sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''));

async function costStore(name: string): Promise<JobStore> {
  const state = join(temp, name);
  await mkdir(state, { recursive: true });
  return new JobStore(state);
}

test('job cost, every session: the rounds, failed and repeated reviews, the last review, the simplification, an own step, the design review, the MR text, a rebase conflict, the explanation and the arbiter on Claude, each once; not the gate, a question, Codex or a running attempt; the same once archived', async () => {
  const jobs = await costStore('cost-every');
  const job = await everySession(jobs, 'E-1');
  const entries = await jobCosts(jobs, 'app', 'E-1', job);
  assert.deepEqual(byEnd(entries), EVERY_SESSION);
  assert.deepEqual(costSum(entries), { usd: 1023.875, complete: true });
  assert.deepEqual((await statusRows(jobs, [job], new Date())).map((row) => row.cost), ['1023.8750']);

  const archived = await jobs.archive('app', 'E-1');
  assert.deepEqual(await jobCosts(jobs, 'app', archived, job), entries);
  assert.deepEqual(await keptJobCosts(jobs, 'app', archived, job), entries);
});

test('job cost, the Implementer\'s later turns: from the millisecond the last round ended, or the newest one before it that has an end; before the first round all; an explanation being written adds nothing', async () => {
  const jobs = await costStore('cost-bound');
  await jobs.write({ ...base, ticket: 'B-1', iteration: 2 });
  await publish(jobs, 'B-1', { ...meta(1, 1), ended_at: at('11:00:00') }, { ...meta(2, 2), ended_at: '2026-11-01T12:00:00.123Z' });
  await putTurn(jobs, 'B-1', 'mr_text', '2026-11-01T12:00:00.122Z', 1000);
  await putTurn(jobs, 'B-1', 'mr_text', '2026-11-01T12:00:00.123Z', 4);
  await putTurn(jobs, 'B-1', 'implementation', at('11:30:00'), 8);
  await putJson(jobs.dir('app', 'B-1'), 'explanation.json', explained(null, null));
  const costs = async (iteration: number): Promise<JobCost> => costSum(await jobCosts(jobs, 'app', 'B-1', { iteration, mr_attempts: 0 }));
  assert.deepEqual(await costs(2), { usd: 1 + 2 + 4, complete: true });
  assert.deepEqual(await costs(0), { usd: 1000 + 4 + 8, complete: true });
  // The last round without an end: the bound is the round's before it, its own cost counts without a time.
  await publish(jobs, 'B-1', { ...meta(2, 2), ended_at: undefined as unknown as string });
  assert.deepEqual(await costs(2), { usd: 1 + 2 + 1000 + 4 + 8, complete: true });
  assert.deepEqual((await jobCosts(jobs, 'app', 'B-1', { iteration: 2, mr_attempts: 0 })).filter((entry) => entry.at === null), [{ role: 'implementer', at: null, usd: 2, round: 2 }]);
});

test('job cost, the classic records: each counts only where its step has no result file in that iteration, one that cannot be read included; a failed one adds nothing, a malformed one is not known', async () => {
  const jobs = await costStore('cost-classic');
  const job = { ...base, ticket: 'K-1', iteration: 3 };
  await jobs.write(job);
  await publish(jobs, 'K-1', meta(1, 0), meta(2, 0), meta(3, 0));
  const rest = async (): Promise<CostEntry[]> => (await jobCosts(jobs, 'app', 'K-1', job)).filter((entry) => entry.role !== 'implementer');
  // Iteration 1: classic records alone. Iteration 2: failed ones.
  const [first, second, third] = [1, 2, 3].map((number) => jobs.iterationDir('app', 'K-1', number)) as [string, string, string];
  await putJson(first, 'review.json', reviewed(at('10:01:00'), 1));
  await putJson(first, 'simplify.json', simplified(at('10:02:00'), 2));
  await putJson(first, 'last-review.json', lastReviewed(at('10:03:00'), 4));
  await putJson(second, 'review.json', { reviewer: 'claude', error: 'exit 1' });
  await putJson(second, 'simplify.json', { reviewer: 'simplify', error: 'exit 1', started_at: CREATED, ended_at: CREATED });
  await putJson(second, 'last-review.json', { reviewer: 'last_review', error: 'exit 1', timed_out: false, skill: null, started_at: CREATED, ended_at: CREATED });
  const classic: CostEntry[] = [
    { role: 'claude_review', at: at('10:01:00'), usd: 1, round: 1 }, { role: 'simplify', at: at('10:02:00'), usd: 2, round: 1 }, { role: 'last_review', at: at('10:03:00'), usd: 4, round: 1 },
  ];
  assert.deepEqual(await rest(), classic);
  // Iteration 3: a review result beside the classic record, and one of the simplification that cannot be read.
  await putReviewResult(jobs, 'K-1', 3, 'review', 'claude_review', at('10:10:00'), 8);
  await putJson(third, 'review.json', reviewed(at('10:11:00'), 1000));
  await writeFile(join(third, `simplify.result-${idOf(at('10:12:00'))}.json`), '{ cut');
  await putJson(third, 'simplify.json', simplified(at('10:13:00'), 1000));
  // No end, so malformed: its cost is not taken.
  await putJson(third, 'last-review.json', { reviewer: 'last_review', cost_usd: 1000 });
  assert.deepEqual(await rest(), [...classic, { role: 'claude_review', at: at('10:11:00'), usd: 8, round: 3 }, { role: 'simplify', at: null, usd: null, round: 3 }, { role: 'last_review', at: null, usd: null, round: 3 }]);
  // Records that are not JSON, or not an object.
  await writeFile(join(second, 'review.json'), '{ cut');
  await writeFile(join(second, 'simplify.json'), 'null');
  await writeFile(join(second, 'last-review.json'), '[]');
  assert.equal((await rest()).filter((entry) => entry.usd === null).length, 5);
});

test('job cost, what is not known: a damaged result, checkpoint or explanation, a missing meta.json, an interrupted turn and an MR text\'s turn from before the results leave the known part and an incomplete sum; a session that never began adds nothing', async () => {
  const jobs = await costStore('cost-unknown');
  const partial = { usd: 0.5, complete: false };
  // A job of one round of 0.5, changed by prepare.
  const costs = async (ticket: string, prepare: (dir: string) => Promise<unknown>, extra: Partial<Job> = {}): Promise<JobCost> => {
    const job = { ...base, ticket, iteration: 1, ...extra };
    await jobs.write(job);
    await publish(jobs, ticket, { ...meta(1, 0.5), ended_at: at('11:00:00') });
    await prepare(jobs.dir('app', ticket));
    return costSum(await jobCosts(jobs, 'app', ticket, job));
  };
  const later = idOf(at('11:30:00'));
  assert.deepEqual(await costs('U-0', async () => undefined), { usd: 0.5, complete: true });
  assert.deepEqual(await costs('U-1', (dir) => writeFile(join(dir, `implementer.result-${later}.json`), '{ cut')), partial);
  assert.deepEqual(await costs('U-2', (dir) => writeFile(join(dir, 'iterations', '001', `last-review.result-${later}.json`), '{ cut')), partial);
  assert.deepEqual(await costs('U-3', (dir) => writeFile(join(dir, 'explanation.json'), '{ cut')), partial);
  assert.deepEqual(await costs('U-4', (dir) => writeFile(join(dir, 'workflow.checkpoint.json'), '{"arbitrations":')), partial);
  // A file in the place of the checkpoint that cannot be read at all.
  assert.deepEqual(await costs('U-5', (dir) => mkdir(join(dir, 'workflow.checkpoint.json'))), partial);
  // The attempts before the malformed one stay known.
  assert.deepEqual(await costs('U-6', (dir) => putJson(dir, 'workflow.checkpoint.json', { arbitrations: { a: { attempts: [{ receipt: { vendor: 'claude' }, outcome: 'declined', ended_at: at('11:40:00'), usage: { claude_usd: 2 } }, null] } } })), { usd: 2.5, complete: false });
  assert.deepEqual(await costs('U-7', async () => undefined, { iteration: 2 }), partial);
  // A failed review and an interrupted turn, whose costs nothing recorded.
  assert.deepEqual(await costs('U-8', () => putReviewResult(jobs, 'U-8', 1, 'review', 'claude_review', at('11:10:00'), null, { status: 'fail' })), partial);
  assert.deepEqual(await costs('U-9', () => putTurn(jobs, 'U-9', 'mr_text', at('11:30:00'), null, null)), partial);
  assert.deepEqual(await costs('U-10', async () => undefined, { mr_attempts: 1 }), partial);
  // No time spent and no cost: neither session began.
  assert.deepEqual(await costs('U-11', async () => {
    await putReviewResult(jobs, 'U-11', 1, 'review', 'claude_review', at('11:10:00'), null, { status: 'fail' }, 0);
    await putTurn(jobs, 'U-11', 'mr_text', at('11:30:00'), null, 0);
  }, { mr_attempts: 1 }), { usd: 0.5, complete: true });
  // A checkpoint without arbitrations is not parsed.
  assert.deepEqual(await costs('U-12', (dir) => writeFile(join(dir, 'workflow.checkpoint.json'), '{"usage":')), { usd: 0.5, complete: true });
  // An iteration's folder that is not one of its own: its results are not known.
  assert.deepEqual(await costs('U-13', async (dir) => {
    await rename(join(dir, 'iterations', '001'), join(dir, 'elsewhere'));
    await symlink(join(dir, 'elsewhere'), join(dir, 'iterations', '001'));
  }), partial);
});

test('job cost, the arbiter: a malformed attempt or record is one entry, with the end and the cost it still has, and the attempts after it count', async () => {
  const jobs = await costStore('cost-arbiter');
  const job = { ...base, ticket: 'A-1', iteration: 0 };
  await jobs.write(job);
  const arbiter = async (arbitrations: unknown): Promise<CostEntry[]> => {
    await putJson(jobs.dir('app', 'A-1'), 'workflow.checkpoint.json', { arbitrations });
    return [...(await jobCosts(jobs, 'app', 'A-1', job))];
  };
  const attempt = (minute: string, fields: Record<string, unknown>) => ({ receipt: { vendor: 'claude' }, outcome: 'declined', ended_at: at(`12:${minute}:00`), ...fields });
  const entry = (minute: string | null, usd: number | null): CostEntry => ({ role: 'last_review', at: minute === null ? null : at(`12:${minute}:00`), usd, round: null });
  const [first, last] = [attempt('01', { usage: { claude_usd: 1 } }), attempt('09', { usage: { claude_usd: 2 } })];

  // Each malformed attempt between two valid ones: the end it has stays.
  for (const [malformed, expected] of [
    [null, entry(null, null)],
    ['cut', entry(null, null)],
    [{}, entry(null, null)],
    [attempt('05', {}), entry('05', null)],
    [attempt('05', { usage: 'cut' }), entry('05', null)],
    [attempt('05', { usage: { claude_usd: -1 } }), entry('05', null)],
    [attempt('05', { usage: { claude_usd: 4 }, ended_at: 'cut' }), entry(null, 4)],
    [attempt('05', { usage: null, receipt: null }), entry('05', null)],
  ] as Array<[unknown, CostEntry]>) {
    const entries = await arbiter({ a: { attempts: [first, malformed, last] } });
    assert.deepEqual(entries, [entry('01', 1), expected, entry('09', 2)], JSON.stringify(malformed));
    assert.deepEqual(costSum(entries), { usd: 3 + (expected.usd ?? 0), complete: expected.usd !== null });
  }
  // A Codex attempt without its usage, and one that runs, are still no entry.
  assert.deepEqual(await arbiter({ a: { attempts: [first, attempt('05', { receipt: { vendor: 'codex' } }), attempt('06', { outcome: 'running', ended_at: null }), last] } }), [entry('01', 1), entry('09', 2)]);
  // A malformed record between two valid ones, and arbitrations that are no map of records.
  for (const malformed of [null, {}, { attempts: null }, { attempts: {} }]) {
    assert.deepEqual(await arbiter({ a: { attempts: [first] }, b: malformed, c: { attempts: [last] } }), [entry('01', 1), entry(null, null), entry('09', 2)], JSON.stringify(malformed));
  }
  for (const malformed of [null, [], 'cut']) {
    assert.deepEqual(await arbiter(malformed), [entry(null, null)], JSON.stringify(malformed));
  }
});

test('job cost, the kept list: each new file is seen at the next question; without a change no file is read again; a folder changed within the last second is not kept, and one that is gone leaves the memory', async () => {
  const jobs = await costStore('cost-kept');
  const job = { ...base, ticket: 'M-1', iteration: 1 };
  await jobs.write(job);
  await publish(jobs, 'M-1', { ...meta(1, 1), ended_at: at('11:00:00') });
  const [folder, iteration] = [jobs.dir('app', 'M-1'), jobs.iterationDir('app', 'M-1', 1)];
  const kept = async (extra: Partial<Job> = {}): Promise<number | null> => costSum(await keptJobCosts(jobs, 'app', 'M-1', { ...job, ...extra })).usd;
  // The folders last changed so many seconds ago.
  const settled = async (seconds: number): Promise<void> => {
    const time = new Date(Date.now() - seconds * 1000);
    await Promise.all([folder, iteration].map((path) => utimes(path, time, time)));
  };
  // Written over in place, which no writer of the factory does: the folders' times stay, so only a new read shows it.
  const overwrite = (cost: number): Promise<void> => putJson(iteration, 'meta.json', { ...meta(1, cost), ended_at: at('11:00:00') });

  await settled(0);
  assert.equal(await kept(), 1);
  await overwrite(2);
  assert.equal(await kept(), 2, 'a folder that has just changed is read again');

  await settled(60);
  assert.equal(await kept(), 2);
  await overwrite(4);
  assert.equal(await kept(), 2, 'nothing is read again');
  assert.equal(await kept({ mr_attempts: 1 }), 4, 'the job itself changed');

  // Each question before a new file is answered from the memory; the file then shows at once.
  for (const [index, [name, put, sum]] of ([
    ['a turn of the Implementer', () => putTurn(jobs, 'M-1', 'mr_text', at('11:30:00'), 8), 12],
    ['a review result', () => putReviewResult(jobs, 'M-1', 1, 'review', 'claude_review', at('11:10:00'), 16), 28],
    ['an explanation', () => putJson(folder, 'explanation.json', explained(at('11:40:00'), 32)), 60],
  ] as Array<[string, () => Promise<void>, number]>).entries()) {
    await settled(50 - index);
    const before = await kept();
    await overwrite(1000);
    assert.equal(await kept(), before, `kept before ${name}`);
    await overwrite(4);
    await put();
    assert.equal(await kept(), sum, name);
  }

  // Archived, another job of the workspace asked for, and brought back with the times it had: read again.
  await settled(40);
  assert.equal(await kept(), 60);
  const name = await jobs.archive('app', 'M-1');
  await keptJobCosts(jobs, 'app', name, job);
  await rename(jobs.dir('app', name), folder);
  await overwrite(5);
  assert.equal(await kept(), 61);
});

test('the board and sf status show the same number, and a damaged file of an earlier iteration costs its own job\'s sum alone', async () => {
  await withDashboard('status-board-cost', fakeActions(), async (dashboard, { jobs }) => {
    await everySession(jobs, 'E-1');
    await jobs.write({ ...base, ticket: 'E-2', iteration: 2, state: 'pushed' });
    await publish(jobs, 'E-2', meta(1, 1), meta(2, 0.5));
    await writeFile(join(jobs.iterationDir('app', 'E-2', 1), 'meta.json'), '{ cut');
    await writeFile(join(jobs.iterationDir('app', 'E-2', 1), 'review.json'), '{ cut');
    const reply = await fetchRaw(new URL('api/jobs', dashboard.url));
    assert.equal(reply.status, 200);
    const board = new Map((JSON.parse(reply.body).jobs as Array<{ ticket: string; cost_usd: number | null }>).map((row) => [row.ticket, row.cost_usd]));
    assert.deepEqual([board.get('E-1'), board.get('E-2')], [1023.875, 0.5]);
    const status = new Map((await statusRows(jobs, await jobs.list(), new Date())).map((row) => [row.job.ticket, row.cost]));
    assert.deepEqual([status.get('E-1'), status.get('E-2')], ['1023.8750', '>=0.5000']);
  });
});

test('the board\'s cost is read from the files, not from what the same build read before: a review replaced in between shows at once', async () => {
  await withDashboard('status-board-build', fakeActions(), async (dashboard, { jobs }) => {
    // The finished job's row is built after the 16 before it, which read the duration history: its review with it.
    for (let number = 10; number < 26; number += 1) {
      await jobs.write({ ...base, ticket: `R-${number}`, state: 'working' });
    }
    await jobs.write({ ...base, ticket: 'Z-1', iteration: 1, state: 'pushed' });
    await publish(jobs, 'Z-1', meta(1, 1));
    const iteration = jobs.iterationDir('app', 'Z-1', 1);
    await putJson(iteration, 'review.json', reviewed(at('10:01:00'), 2));
    const old = new Date(Date.now() - 60_000);
    await Promise.all([jobs.dir('app', 'Z-1'), iteration].map((path) => utimes(path, old, old)));
    const read = jobs.readReview.bind(jobs);
    let replaced = false;
    jobs.readReview = async (workspace, ticket, number) => {
      const record = await read(workspace, ticket, number);
      if (ticket === 'Z-1' && !replaced) {
        replaced = true;
        await putJson(iteration, 'review.json', reviewed(at('10:02:00'), 4));
        // As if the build had gone on for more than a second since.
        await utimes(iteration, old, new Date(old.getTime() + 10_000));
      }
      return record;
    };
    const cost = async (): Promise<number | null | undefined> =>
      (JSON.parse((await fetchRaw(new URL('api/jobs', dashboard.url))).body).jobs as Array<{ ticket: string; cost_usd: number | null }>).find((row) => row.ticket === 'Z-1')?.cost_usd;
    assert.deepEqual([await cost(), replaced, await cost()], [5, true, 5]);
  });
});

test('sf status: EST_USD and ELAPSED columns for all jobs and for one job, archives excluded, no server', async () => {
  const env = await newEnv('status-cli');
  const jobs = new JobStore(env.state);
  assert.equal((await runCli(env, ['status'])).stdout, 'No jobs.\n');

  // Two published iterations with distinct costs and misleading cumulative totals, plus an unpublished third.
  await jobs.write({ ...base, ticket: 'S-1', branch: 'S-1-two', iteration: 2, updated_at: '2026-11-01T12:00:00.000Z' });
  await publish(jobs, 'S-1', meta(1, 0.0123, 1), meta(2, 0.0377, 2), meta(3, 4, 6));
  // A real zero.
  await jobs.write({ ...base, ticket: 'S-2', branch: 'S-2-zero', iteration: 1, state: 'needs_human', error: { code: 'turn_failed', message: 'It stopped.' } });
  await publish(jobs, 'S-2', meta(1, 0, 3));
  // No iterations: a job that has just started.
  await jobs.write({ ...base, ticket: 'S-3', branch: 'S-3-new', state: 'working' });
  // A null cost, and a missing metadata file; both terminal with a fixed elapsed time, one above a day.
  await jobs.write({ ...base, ticket: 'S-4', branch: 'S-4-null', iteration: 1, state: 'pushed', updated_at: '2026-11-02T11:02:03.000Z' });
  await publish(jobs, 'S-4', meta(1, null, 2));
  await jobs.write({ ...base, ticket: 'S-5', branch: 'S-5-gone', iteration: 1, state: 'aborted', updated_at: '2026-11-01T10:00:00.000Z' });
  await jobs.write({ ...base, ticket: 'S-6', branch: 'S-6-fail', iteration: 1, state: 'failed', updated_at: '2026-11-01T10:59:59.999Z' });
  await publish(jobs, 'S-6', meta(1, 1.5));
  // An archived earlier job of S-6 with its own cost: not listed, not counted.
  await jobs.write({ ...base, ticket: 'S-7', iteration: 1 });
  await publish(jobs, 'S-7', meta(1, 50));
  await jobs.archive('app', 'S-7');

  const all = await runCli(env, ['status']);
  assert.equal(all.code, 0, all.stderr);
  const lines = all.stdout.trimEnd().split('\n');
  assert.match(lines[0]!, /^WORKSPACE\s+TICKET\s+STATE\s+ITER\s+BRANCH\s+SINCE\s+EST_USD\s+ELAPSED\s+ERROR$/);
  // Columns are two or more spaces apart; SINCE, local time in Sofia (UTC+2), has one space of its own.
  const cells = lines.slice(1).map((line) => line.split(/ {2,}/));
  assert.deepEqual(cells.map((row) => row.slice(0, 6)), [
    ['app', 'S-1', 'awaiting_review', '2', 'S-1-two', '2026-11-01 14:00:00'],
    ['app', 'S-2', 'needs_human', '1', 'S-2-zero', '2026-11-01 12:00:00'],
    ['app', 'S-3', 'working', '0', 'S-3-new', '2026-11-01 12:00:00'],
    ['app', 'S-4', 'pushed', '1', 'S-4-null', '2026-11-02 13:02:03'],
    ['app', 'S-5', 'aborted', '1', 'S-5-gone', '2026-11-01 12:00:00'],
    ['app', 'S-6', 'failed', '1', 'S-6-fail', '2026-11-01 12:59:59'],
  ]);
  assert.deepEqual(cells.map((row) => row[6]), ['0.0500', '0.0000', '0.0000', 'unknown', 'unknown', '1.5000']);
  // Terminal jobs: created_at to updated_at. Live jobs: created_at to now, hours since 2026-11-01.
  assert.deepEqual(cells.slice(3).map((row) => row[7]), ['25:02:03', '00:00:00', '00:59:59']);
  for (const row of cells.slice(0, 3)) {
    assert.match(row[7]!, /^\d{2,}:\d{2}:\d{2}$/, row.join(' '));
    assert.ok(Number(row[7]!.split(':')[0]) >= 1, row.join(' '));
  }
  assert.deepEqual(cells.map((row) => row[8]), [undefined, 'turn_failed', undefined, undefined, undefined, undefined]);

  const one = await runCli(env, ['status', 'app', 'S-2']);
  assert.equal(one.code, 0, one.stderr);
  assert.match(one.stdout, /^WORKSPACE\s+TICKET\s+STATE\s+ITER\s+BRANCH\s+SINCE\s+EST_USD\s+ELAPSED\s+ERROR\napp\s+S-2\s+needs_human\s+1\s+S-2-zero\s+2026-11-01 12:00:00\s+0\.0000\s+\d{2,}:\d\d:\d\d\s+turn_failed\n\nturn_failed: It stopped\.\nsensitive: none\ndeleted: none\n$/);
  assert.equal((await runCli(env, ['status', 'app', 'S-7'])).code, 1);

  // Malformed metadata: the job's cost is not known, and the other jobs' rows stand.
  await writeFile(join(jobs.dir('app', 'S-6'), 'iterations', '001', 'meta.json'), '{');
  const broken = await runCli(env, ['status']);
  assert.equal(broken.code, 0, broken.stderr);
  assert.deepEqual(broken.stdout.trimEnd().split('\n').slice(1).map((line) => line.split(/ {2,}/)).map((row) => [row[1], row[6]]), [
    ['S-1', '0.0500'], ['S-2', '0.0000'], ['S-3', '0.0000'], ['S-4', 'unknown'], ['S-5', 'unknown'], ['S-6', 'unknown'],
  ]);
  // The one job's form still fails: it reads the same file for the paths it marks.
  assert.equal((await runCli(env, ['status', 'app', 'S-6'])).code, 1);
});

test('sf status explains a running step and a completed workflow without a server', async () => {
  const env = await newEnv('status-workflow');
  const jobs = new JobStore(env.state);
  await jobs.write({ ...base, ticket: 'S-1', branch: 'S-1-read', state: 'running_step' });
  await jobs.write({ ...base, ticket: 'S-2', branch: 'S-2-read', state: 'completed', completion_note: 'Check the worktree.\nIt has local changes.' });
  await jobs.write({ ...base, ticket: 'S-3', branch: 'S-3-read', state: 'completed' });
  const all = await runCli(env, ['status']);
  assert.equal(all.code, 0, all.stderr);
  const [table, notes] = all.stdout.split('\n\n');
  assert.deepEqual(table!.split('\n').map((line) => line.split(/ {2,}/).slice(1, 4)), [
    ['TICKET', 'STATE', 'ITER'], ['S-1', 'running_step', '0'], ['S-2', 'completed', '0'], ['S-3', 'completed', '0'],
  ]);
  assert.equal(notes!.trimEnd(), [
    'app/S-1: Running a workflow step.', 'app/S-2: Workflow completed.', 'app/S-2: Check the worktree.', 'app/S-2: It has local changes.', 'app/S-3: Workflow completed.',
  ].join('\n'));
  for (const [ticket, said] of [['S-1', 'Running a workflow step.'], ['S-2', 'Workflow completed.\nCheck the worktree.\nIt has local changes.'], ['S-3', 'Workflow completed.']] as const) {
    const one = await runCli(env, ['status', 'app', ticket]);
    assert.equal(one.code, 0, one.stderr);
    assert.equal(one.stdout.split('\n\n')[1]!.trimEnd(), said, ticket);
  }
});

test('the lines of sf reset: a completed workflow was archived, with its note among the fields, also when the checkout is gone; an ordinary job\'s as before', () => {
  const lines = (extra: Record<string, unknown>): string[] => answerLines(COMMANDS.reset, { archived: 'S-1.20261226T100000Z', branch: 'S-1-read', ...extra }, {}).lines;
  const fields = ['archived: S-1.20261226T100000Z', 'branch: S-1-read'];
  const done = { completed: true, completion_note: 'It has local changes.' };
  const said = ['completed: true', 'completion_note: It has local changes.', 'The completed workflow was archived.'];
  assert.deepEqual(lines(done), [...fields, ...said]);
  assert.deepEqual(lines({ checkout: 'unavailable', ...done }), [...fields, 'checkout: unavailable', ...said]);
  assert.deepEqual(lines({}), [...fields, 'The worktree is removed; the branch is untouched.']);
  assert.deepEqual(lines({ checkout: 'unavailable' }), [
    ...fields, 'checkout: unavailable', 'The workspace is not registered (or its checkout is gone): only the job record was archived; nothing in Git was touched.',
  ]);
});

test('sf help documents the EST_USD (an estimate) and ELAPSED columns and dashboard --open', async () => {
  const help = await runCli(await newEnv('status-help'), ['help']);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /^  sf status \[<workspace> <ticket>\] +Show one job or all jobs/m);
  assert.match(help.stdout, /^  sf dashboard \[--open\] \[--rotate\] +Print the dashboard URL/m);
  assert.match(help.stdout, /^  EST_USD: an estimate of the API-equivalent price, not a charge \(the session usually runs on your Claude plan\):$/m);
  assert.ok(help.stdout.includes(`
           what every ended Claude session of the job has cost, four decimals: the rounds, the MR text, the reviews, the last review, the simplification, your own steps, the arbiter and the stop's explanation.
           >= before the number: the cost of at least one session is not known; unknown: of none of them; 0.0000 before the first one ended. Not in it: the running session, the plan checks and the Codex gate.
  SINCE:`), help.stdout);
  assert.doesNotMatch(help.stdout, /COST_USD/);
  assert.match(help.stdout, /ELAPSED: wall-clock time since the job was created, waiting included; stops at the last state change once pushed, completed, aborted or failed/);
  assert.match(help.stdout, /dashboard --open: Linux with xdg-open; waits for the launcher at most 10 s; on a launcher failure exits 1 and leaves the printed URL to open by hand/);
});

test('sf status and the notification of a handed-over job (SF-073): in your checkout on the branch with the MR title and the file lines; a skipped hand-over carries its message', async () => {
  const commit = 'a'.repeat(40);
  const handed: Job = {
    ...base, state: 'handed_over', prepared_commit: commit,
    handover: { branch: 'T-1-demo', saved: commit, base: 'b'.repeat(40), previous: { branch: 'main' }, untracked: [], template: null, cleanup: null, at: CREATED, checked_at: null, step: null },
  };
  assert.deepEqual(handoverLines(handed, 'feat(T-1): Demo'), ['in your checkout on T-1-demo', 'MR title: feat(T-1): Demo']);
  assert.deepEqual(handoverLines(handed, undefined), ['in your checkout on T-1-demo']);
  const skipped: Job = { ...base, state: 'ready_for_human_review', handoff_skipped: { code: 'checkout_dirty', message: 'T-1: ready, but your checkout has changes; hand it over when you are ready' } };
  assert.deepEqual(handoverLines(skipped, 'feat(T-1): Demo'), ['not handed over to your checkout: T-1: ready, but your checkout has changes; hand it over when you are ready (checkout_dirty); sf handover hands it over']);
  assert.deepEqual(handoverLines({ ...base, state: 'ready_for_human_review' }, 'x'), []);

  assert.ok(NOTIFIED_STATES.includes('handed_over'));
  const note = jobNotification(handed, ['feat(T-1): Demo', '2 files']);
  assert.deepEqual([note.title, note.body, note.priority], ['T-1: in your checkout', 'in your checkout on T-1-demo\nfeat(T-1): Demo\n2 files', 'high']);
  const skippedNote = jobNotification(skipped, ['feat(T-1): Demo', '2 files']);
  assert.equal(skippedNote.body, 'branch: T-1-demo\nT-1: ready, but your checkout has changes; hand it over when you are ready\nfeat(T-1): Demo');
  // A change to files the user's IDE or tools run: the same lines, with its message.
  const sensitive: Job = { ...skipped, handoff_skipped: { code: 'handoff_sensitive', message: 'it changes files your IDE or tools may run: .vscode/tasks.json; read them, then hand it over' } };
  assert.deepEqual(handoverLines(sensitive, undefined), ['not handed over to your checkout: it changes files your IDE or tools may run: .vscode/tasks.json; read them, then hand it over (handoff_sensitive); sf handover hands it over']);
  assert.equal(jobNotification(sensitive, ['feat(T-1): Demo']).body, 'branch: T-1-demo\nit changes files your IDE or tools may run: .vscode/tasks.json; read them, then hand it over\nfeat(T-1): Demo');

  // sf status of one job prints the line, without sf serve.
  const env = await newEnv('status-handed');
  const jobs = new JobStore(env.state);
  await jobs.write({ ...handed, ticket: 'T-9' });
  await jobs.writeMrText('app', 'T-9', 'feat(T-9): Demo\n\n## What\nx\n');
  const one = await runCli(env, ['status', 'app', 'T-9']);
  assert.equal(one.code, 0, one.stderr);
  assert.match(one.stdout, /\nin your checkout on T-1-demo\nMR title: feat\(T-9\): Demo\n/);
  assert.match(one.stdout, /handed_over/);
});

test('sf status and the notifications of a job parked on a usage limit (SF-072): the provider and the reset in local time; the reset notification of the run queue', async () => {
  const parked: Job = {
    ...base, state: 'waiting_limit', iteration: 1, paused: { from: 'working', step: 'turn', at: CREATED },
    limit: { provider: 'claude', resets_at: '2026-11-05T01:00:00.000Z' },
  };
  // 03:00 in Sofia.
  assert.equal(limitLine(parked), 'waiting for the usage limit (Claude): resets at 2026-11-05 03:00:00');
  assert.equal(limitLine({ ...parked, limit: { provider: 'codex', resets_at: parked.limit!.resets_at, reset_seen: true, notified_at: CREATED } }), 'usage limit (Codex) reset: sf resume app T-1 goes on');
  assert.equal(limitLine(base), undefined);

  assert.ok(NOTIFIED_STATES.includes('waiting_limit'));
  const note = jobNotification(parked);
  assert.deepEqual([note.title, note.body, note.priority], ['T-1: waiting for limits', 'Usage limit (Claude): parked until 03:00\nbranch: T-1-demo', 'low']);
  assert.deepEqual(limitResetNotification(2, 0), { title: 'Usage limit reset', body: 'Usage limit reset: 2 jobs resumed', priority: 'low', tags: 'hourglass' });
  assert.equal(limitResetNotification(0, 1).body, 'Usage limit reset: 1 job waits for you');

  const env = await newEnv('status-parked');
  const jobs = new JobStore(env.state);
  await jobs.write({ ...parked, ticket: 'T-8' });
  const one = await runCli(env, ['status', 'app', 'T-8']);
  assert.equal(one.code, 0, one.stderr);
  assert.match(one.stdout, /waiting_limit/);
  assert.match(one.stdout, /\nwaiting for the usage limit \(Claude\): resets at \d{4}-\d\d-\d\d \d\d:\d\d:\d\d\n/);
  const all = await runCli(env, ['status']);
  assert.match(all.stdout, /\napp\/T-8: waiting for the usage limit \(Claude\): resets at /);
});
