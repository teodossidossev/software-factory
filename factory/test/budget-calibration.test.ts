// The budget calibration (src/budget-calibration.ts): calibrateBudgets over synthetic facts (the
// cohorts of four, five and six measured runs, odd and even medians with both multipliers,
// fractional tokens, a supported zero median; the window's inclusive bounds, older and future
// landings, a first mark before creation, duplicate marks, workspace and point isolation, frozen
// points, the archive preferred, a Restart; measured, partial and unusable runs, provider gaps,
// unreadable, skipped and malformed logs, undated and unpointed runs and the scan's omissions);
// then through the Goals page's records (src/goals-records.ts, src/goals.ts) over temporary state
// directories with a fixed now; then `sf budget` with sf serve off.
import assert from 'node:assert/strict';
import { mkdir, readFile, symlink, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { BUDGET_WINDOW_MS, type BudgetCalibration, type BudgetCalibrationRow, calibrateBudgets, type RunSupplement } from '../src/budget-calibration.js';
import { arbiterSupplement, readBudgetCalibration, scanBudgetRecords } from '../src/budget-calibration-records.js';
import { ClaimBudgets, publishCalibrationNote } from '../src/execution/workflow-budget.js';
import { Goals } from '../src/goals.js';
import { type Attempt, GoalsRecords, type JobFacts } from '../src/goals-records.js';
import { buildWorkflow } from '../src/workflow.js';
import { budgetEventId, calibrationOff, effectiveCaps, type FrozenBudgetFuse, freezeBudgetFuse } from '../src/workflow-budget.js';
import { parseSnapshot, workflowSnapshotDigest, type WorkflowSnapshotV1 } from '../src/workflow-snapshot.js';
import { type EventRecord, type GateTokens, type Job, JobStore, type TaskPoints } from '../src/jobs.js';
import type { ResultStep, ReviewResult } from '../src/review-results.js';
import { writeResult } from '../src/review-result-store.js';
import { STATS_MAX_EVENTS_BYTES } from '../src/stats.js';
import { newEnv, runCli } from './support/harness.js';

const NOW = new Date('2026-12-12T12:00:00.000Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START_MS = NOW.getTime() - 90 * DAY;
// A time before NOW.
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();
const NOTES = { truncated: 0, unreadable: 0, events_skipped: 0 };

let serial = 0;
// A finished run of app, created ten days ago, landed one day ago, three points, no attempts.
function run(extra: Partial<JobFacts> = {}): JobFacts {
  serial += 1;
  return {
    workspace: 'app', dir: `R-${serial}`, archived: false, ticket: `R-${serial}`, created_at: ago(10 * DAY), points: 3, mr_merged: false, mr: null, events: 'read',
    landings: [{ ts: ago(DAY), how: 'merge_request', merged_at: null, mr: null }], landing_undated: false, ready: [], results: [], prompts: [], user_actions: true, actions_gap: false,
    says: [], question_stops: [], linked_says: [], settles: [], quick_fixes: [], acted: [], accept_events: [], accept_files: [], attempts: [], ledger_settlements: [], say_decisions: [], malformed: 0, unreadable: 0, findings: null,
    ...extra,
  };
}
const landed = (...times: string[]): JobFacts['landings'] => times.map((ts) => ({ ts, how: 'merged_on_target', merged_at: null, mr: null }));
// A Claude attempt (the Implementer's meta.json) and a Codex attempt (the gate), started two days ago.
const claude = (usd: number | null, started: string | null = ago(2 * DAY)): Attempt => ({ step: 'implementer', source: 'classic', iteration: 1, started_at: started, usd });
const codex = (input: number, output: number, started: string | null = ago(2 * DAY), cached = 0): Attempt => ({ step: 'codex_gate', source: 'sidecar', iteration: 1, started_at: started, codex: { input, cached_input: cached, output } });
// A run measured for both providers: usd and input tokens.
const measured = (usd: number, tokens: number, extra: Partial<JobFacts> = {}): JobFacts => run({ attempts: [claude(usd), codex(tokens, 0)], ...extra });

const rowOf = (report: BudgetCalibration, points: TaskPoints, provider: 'claude' | 'codex'): BudgetCalibrationRow => report.rows.find((row) => row.points === points && row.provider === provider)!;
// A row's counts and figures, without its points, provider and unit.
const figures = (row: BudgetCalibrationRow): unknown[] => [row.observed, row.measured, row.partial, row.without_usable_measurements, row.measured_share, row.median, row.proposed_warning, row.proposed_stop, row.reason];
const calibrate = (facts: JobFacts[], notes = NOTES): BudgetCalibration => calibrateBudgets('app', facts, NOW, notes);

test('calibrateBudgets: no runs gives twelve empty rows in point order, Claude USD then Codex tokens, the inclusive 90-day window and empty coverage', () => {
  const report = calibrate([]);
  assert.deepEqual([report.workspace, report.window_start, report.window_end, report.minimum_samples], ['app', '2026-09-13T12:00:00.000Z', '2026-12-12T12:00:00.000Z', 5]);
  assert.equal(Date.parse(report.window_end) - Date.parse(report.window_start), BUDGET_WINDOW_MS);
  assert.deepEqual(report.rows.map((row) => [row.points, row.provider, row.unit]), [1, 2, 3, 5, 8, 13].flatMap((points) => [[points, 'claude', 'usd'], [points, 'codex', 'tokens']]));
  for (const row of report.rows) {
    assert.deepEqual(figures(row), [0, 0, 0, 0, null, null, null, null, 'insufficient_samples']);
  }
  assert.deepEqual(report.coverage, { unpointed_runs: 0, undated_landings: 0, truncated: 0, unreadable: 0, events_skipped: 0, scan_incomplete: false });
});

test('calibrateBudgets: four measured runs are too few; five give the odd median, six the even one (the middle pair averaged); warning 2×, stop 3× for Claude alone; fractional tokens kept', () => {
  const four = [1, 2, 3, 4].map((usd) => measured(usd, usd * 10, { points: 1 }));
  const five = [5, 1, 3, 2, 4].map((usd, index) => measured(usd, [10.5, 20.25, 30.125, 40, 50][index]!, { points: 2 }));
  const six = [1, 2, 3, 4, 5, 6.5].map((usd, index) => measured(usd, [1.5, 2, 3.25, 4.5, 5, 6][index]!, { points: 3 }));
  const report = calibrate([...four, ...five, ...six]);
  assert.deepEqual(figures(rowOf(report, 1, 'claude')), [4, 4, 0, 0, 1, null, null, null, 'insufficient_samples']);
  assert.deepEqual(figures(rowOf(report, 1, 'codex')), [4, 4, 0, 0, 1, null, null, null, 'insufficient_samples']);
  assert.deepEqual(figures(rowOf(report, 2, 'claude')), [5, 5, 0, 0, 1, 3, 6, 9, null]);
  assert.deepEqual(figures(rowOf(report, 2, 'codex')), [5, 5, 0, 0, 1, 30.125, 60.25, null, null]);
  assert.deepEqual(figures(rowOf(report, 3, 'claude')), [6, 6, 0, 0, 1, 3.5, 7, 10.5, null]);
  assert.deepEqual(figures(rowOf(report, 3, 'codex')), [6, 6, 0, 0, 1, (3.25 + 4.5) / 2, 7.75, null, null]);
  // A run's total sums its attempts: two Claude attempts and the input plus output of the gate.
  const summed = [0, 1, 2, 3, 4].map(() => run({ points: 5, attempts: [claude(0.25), claude(0.5), codex(100, 20, ago(2 * DAY), 60)] }));
  assert.deepEqual(figures(rowOf(calibrate(summed), 5, 'claude')).slice(5), [0.75, 1.5, 2.25, null]);
  assert.deepEqual(figures(rowOf(calibrate(summed), 5, 'codex')).slice(5), [120, 240, null, null]);
});

test('calibrateBudgets: a supported zero median stays visible without thresholds (unusable_median); a zero USD counts only beside its own known tokens', () => {
  // A last review's zero cost beside its sidecar's tokens is measured; a Codex attempt of cached
  // input only measures zero.
  const zeroClaude: Attempt = { step: 'last_review', source: 'sidecar', iteration: 1, started_at: ago(2 * DAY), usd: 0, claude: { input: 10, cached_input: 0, output: 5 } };
  const zeros = [0, 1, 2, 3, 4].map(() => run({ points: 8, attempts: [zeroClaude, codex(0, 0, ago(2 * DAY), 7)] }));
  const report = calibrate(zeros);
  assert.deepEqual(figures(rowOf(report, 8, 'claude')), [5, 5, 0, 0, 1, 0, null, null, 'unusable_median']);
  assert.deepEqual(figures(rowOf(report, 8, 'codex')), [5, 5, 0, 0, 1, 0, null, null, 'unusable_median']);
  // A zero USD without tokens (meta.json) and an all-zero Codex attempt are unknown.
  const unknown = calibrate([run({ points: 8, attempts: [claude(0), codex(0, 0)] })]);
  assert.deepEqual(figures(rowOf(unknown, 8, 'claude')).slice(0, 4), [1, 0, 0, 1]);
  assert.deepEqual(figures(rowOf(unknown, 8, 'codex')).slice(0, 4), [1, 0, 0, 1]);
});

test('calibrateBudgets: both window ends count; an older, a future or a pre-creation first landing does not, nor does a later mark of such a run; duplicate marks count once', () => {
  const start = new Date(START_MS).toISOString();
  const runs = [
    run({ landings: landed(start), created_at: ago(95 * DAY), attempts: [claude(1, ago(92 * DAY)), codex(1, 0, ago(92 * DAY))] }),
    measured(2, 2, { landings: landed(NOW.toISOString()) }),
    // A millisecond before the start, a millisecond after now, long ago.
    measured(3, 3, { landings: landed(new Date(START_MS - 1).toISOString()), created_at: ago(95 * DAY) }),
    measured(4, 4, { landings: landed(new Date(NOW.getTime() + 1).toISOString()) }),
    measured(5, 5, { landings: landed(ago(400 * DAY)), created_at: ago(500 * DAY) }),
    // The first mark is before the run was created: left out, though its second mark is in the window.
    measured(6, 6, { created_at: ago(5 * DAY), landings: landed(ago(6 * DAY), ago(DAY)) }),
    // The first mark is older than the window: its later mark in the window does not count.
    measured(7, 7, { created_at: ago(200 * DAY), landings: landed(ago(100 * DAY), ago(DAY)) }),
    // Two marks in the window: one run.
    measured(8, 8, { landings: landed(ago(2 * HOUR), ago(3 * HOUR)) }),
  ];
  const report = calibrate(runs);
  assert.deepEqual(figures(rowOf(report, 3, 'claude')).slice(0, 4), [3, 3, 0, 0]);
  assert.deepEqual(report.coverage.undated_landings, 0);
  // The run that landed exactly at the start, the one at now and the duplicate marks: 1 + 2 + 8.
  const sums = calibrate([...runs, measured(9, 9), measured(10, 10)]);
  assert.deepEqual(figures(rowOf(sums, 3, 'claude')).slice(5, 6), [8]);
  assert.deepEqual(figures(rowOf(sums, 3, 'claude')).slice(0, 2), [5, 5]);
});

test('calibrateBudgets: the workspace and each point value are their own cohorts; frozen points; the archived copy of a run over the current one; a Restart that lands is a run of its own', () => {
  const created = ago(5 * DAY);
  const runs = [
    ...[1, 2, 3, 4, 5].map((usd) => measured(usd, usd, { points: 5 })),
    // Another workspace's runs and other sizes stay out of the 5-point cohort.
    ...[100, 100, 100].map((usd) => measured(usd, usd, { points: 5, workspace: 'web' })),
    measured(50, 50, { points: 13 }),
    // The same run twice (ticket and created_at): the archived copy's usage counts, once.
    run({ ticket: 'D-1', dir: 'D-1', created_at: created, points: 2, attempts: [claude(99)] }),
    run({ ticket: 'D-1', dir: 'D-1.20261210T000000Z', archived: true, created_at: created, points: 2, attempts: [claude(7)] }),
    // A Restart of the ticket (created later) that landed too, and one that did not.
    run({ ticket: 'D-1', dir: 'D-1.20261211T000000Z', archived: true, created_at: ago(3 * DAY), points: 2, attempts: [claude(11)] }),
    run({ ticket: 'D-1', dir: 'D-1.20261212T000000Z', archived: true, created_at: ago(2 * DAY), points: 2, attempts: [claude(500)], landings: [] }),
  ];
  const report = calibrate(runs);
  assert.deepEqual(figures(rowOf(report, 5, 'claude')), [5, 5, 0, 0, 1, 3, 6, 9, null]);
  assert.deepEqual(figures(rowOf(report, 13, 'claude')).slice(0, 2), [1, 1]);
  assert.deepEqual(figures(rowOf(report, 2, 'claude')).slice(0, 4), [2, 2, 0, 0]);
  // The duplicate in the other order keeps the archive too.
  const reversed = calibrate([...runs].reverse());
  assert.deepEqual(rowOf(reversed, 2, 'claude'), rowOf(report, 2, 'claude'));
  const fiveOf = (median: number): JobFacts[] => [0, 1, 2, 3, 4].map(() => run({ ticket: 'D-2', created_at: ago(4 * DAY), points: 1, attempts: [claude(median)] }));
  // Five facts of one run (same ticket and creation): one observed run.
  assert.deepEqual(figures(rowOf(calibrate(fiveOf(2)), 1, 'claude')).slice(0, 2), [1, 1]);
  // Only web's runs count for web.
  const web = calibrateBudgets('web', runs, NOW, NOTES);
  assert.deepEqual(figures(rowOf(web, 5, 'claude')).slice(0, 2), [3, 3]);
  assert.deepEqual(web.rows.filter((row) => row.points !== 5).map((row) => row.observed), Array.from({ length: 10 }, () => 0));
});

test('calibrateBudgets: measured, partial and without usable measurements per provider; undated, retried and post-landing attempts; Task checks left out; logs not read or with a malformed line gap both', () => {
  const landing = ago(DAY);
  const runs = [
    // Measured Claude, Codex unused: without usable measurements for Codex.
    run({ attempts: [claude(1)] }),
    // A Claude retry with unknown cost: partial for Claude only.
    run({ attempts: [claude(1), claude(null), codex(10, 5)] }),
    // An undated Claude attempt keeps its usage unknown, even with a cost: partial.
    run({ attempts: [claude(1), { ...claude(2), started_at: null }, codex(10, 5)] }),
    // An undated gate attempt gaps Codex only.
    run({ attempts: [claude(1), codex(10, 5), codex(1, 1, null)] }),
    // Attempts after the landing are not the run's: their unknowns do not gap it.
    run({ attempts: [claude(1), claude(null, ago(HOUR)), codex(10, 5), codex(0, 0, ago(HOUR))] }),
    // A Task check attempt (the ticket's) does not count, its unknown usage neither.
    run({ attempts: [claude(1), codex(10, 5), { step: 'task_check', source: 'classic', iteration: null, started_at: ago(2 * DAY), usd: null, codex: null }] }),
    // Nothing known for either provider.
    run({ attempts: [claude(null), codex(0, 0)] }),
    // A log with a malformed line, one skipped and one unreadable: both providers partial.
    run({ attempts: [claude(1), codex(10, 5)], malformed: 1 }),
    run({ attempts: [claude(1), codex(10, 5)], events: 'skipped' }),
    run({ attempts: [claude(1), codex(10, 5)], events: 'unreadable' }),
    // An attempt at the landing's millisecond counts.
    run({ attempts: [claude(1, landing), codex(10, 5, landing)] }),
  ];
  const report = calibrate(runs);
  assert.deepEqual(figures(rowOf(report, 3, 'claude')).slice(0, 5), [11, 5, 5, 1, 5 / 11]);
  assert.deepEqual(figures(rowOf(report, 3, 'codex')).slice(0, 5), [11, 5, 4, 2, 5 / 11]);
  // The measured ones: the post-landing run, the Task check run, the run with the landing-time
  // attempts and the two runs measured for one provider (each 1 USD or 15 tokens).
  assert.deepEqual(figures(rowOf(report, 3, 'claude')).slice(5), [1, 2, 3, null]);
  assert.deepEqual(figures(rowOf(report, 3, 'codex')).slice(5), [15, 30, null, null]);
});

test('calibrateBudgets: undated landings count per run whatever the window or points; unpointed runs in the window count apart; any scan omission marks the scan incomplete and the thresholds stay', () => {
  const runs = [
    ...[1, 2, 3, 4, 5].map((usd) => measured(usd, usd)),
    // Two runs of one ticket merged without a dated mark: job.json's merged merge request, an undated mark.
    run({ ticket: 'U-1', created_at: ago(400 * DAY), landings: [], mr_merged: true }),
    run({ ticket: 'U-1', created_at: ago(300 * DAY), landings: [], landing_undated: true, points: null }),
    // No mark and nothing merged: neither.
    run({ landings: [] }),
    // Unpointed: one in the window, one before it, one landed before its creation.
    run({ points: null }),
    run({ points: null, created_at: ago(200 * DAY), landings: landed(ago(100 * DAY)) }),
    run({ points: null, created_at: ago(DAY), landings: landed(ago(2 * DAY)) }),
  ];
  const report = calibrate(runs, { truncated: 2, unreadable: 0, events_skipped: 0 });
  assert.deepEqual(report.coverage, { unpointed_runs: 1, undated_landings: 2, truncated: 2, unreadable: 0, events_skipped: 0, scan_incomplete: true });
  assert.deepEqual(figures(rowOf(report, 3, 'claude')), [5, 5, 0, 0, 1, 3, 6, 9, null]);
  assert.equal(calibrate([], { truncated: 0, unreadable: 1, events_skipped: 0 }).coverage.scan_incomplete, true);
  assert.equal(calibrate([], { truncated: 0, unreadable: 0, events_skipped: 3 }).coverage.scan_incomplete, true);
});

// --- Through the Goals page's records.

const NO_TOKENS: GateTokens = { input: 0, cached_input: 0, output: 0 };

function job(workspace: string, ticket: string, extra: Partial<Job> = {}): Job {
  return {
    workspace, ticket, branch: `${ticket}-x`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null, prepared_commit: null,
    mr_attempts: 0, mr_conflict_turn: false, state: 'pushed', iteration: 0, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
    created_at: ago(10 * DAY), updated_at: ago(DAY), mr: null, ...extra,
  } as Job;
}

// A job directory of its own name with one iteration per Implementer cost (its meta.json started at created_at).
async function makeJob(jobs: JobStore, workspace: string, name: string, record: Job, costs: Array<number | null> = []): Promise<void> {
  const dir = join(jobs.root, workspace, name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'job.json'), JSON.stringify({ ...record, iteration: costs.length }));
  for (const [index, cost] of costs.entries()) {
    await jobs.writeIteration(workspace, name, {
      report: 'Report.', patch: Buffer.from(''),
      meta: { iteration: index + 1, started_at: record.created_at, ended_at: record.created_at, denials: [], changed_files: [], patch_truncated: false, submodule_changed: [], cost_usd: cost, cost_usd_total: null, duration_ms: null },
    });
  }
}

const land = (jobs: JobStore, workspace: string, name: string, ts: string): Promise<void> =>
  jobs.appendEvent(workspace, name, { ts, iteration: 1, type: 'merged_on_target', commit: null, target: 'main' } as EventRecord);

// An attempt sidecar beside classic, started at startedAt.
function sidecar(classic: string, step: ResultStep, startedAt: string, metrics: { cost?: number | null; tokens?: GateTokens | null }): Promise<string> {
  const base = { seconds: null, model: null, model_version: null, effort: null };
  return writeResult(classic, startedAt, (attempt): ReviewResult => ({
    schema_version: 1, step, attempt, iteration: 1, status: 'pass', reason: null, classic_reason: null, reused_from: null, findings: [], omissions: [], evidence: [],
    metrics: { ...base, cost_usd: metrics.cost ?? null, tokens: metrics.tokens ?? null, role: 'only' },
  }));
}

// The gate's classic record, started at startedAt, with its tokens.
const gate = (jobs: JobStore, workspace: string, name: string, startedAt: string, tokens: GateTokens): Promise<void> =>
  jobs.writeGate(workspace, name, 1, { reviewer: 'codex', verdict: 'clean', summary: 'S.', items: [], accepted_sensitive: [], tokens, started_at: startedAt, ended_at: startedAt });

test('Goals: the calibration of the chosen workspace from its records: classic copies of unique and ambiguous attempts, zero USD with and without tokens, retries, the last review, undated and post-landing attempts, Task checks left out, provider gaps; null for every workspace', async () => {
  const env = await newEnv('budget-records');
  const jobs = new JobStore(env.state);
  const S = ago(5 * DAY);
  // Five 3-point runs, each a $1 Implementer iteration and a gate of 100 + 20 tokens.
  for (const index of [1, 2, 3, 4, 5]) {
    const name = `M-${index}`;
    await makeJob(jobs, 'app', name, job('app', name, { points: 3, created_at: ago(6 * DAY) }), [1]);
    await gate(jobs, 'app', name, S, { input: 100, cached_input: 50, output: 20 });
    await land(jobs, 'app', name, ago(DAY));
  }
  // M-1: the gate's attempt has its sidecar too (the classic record copies it, unique): counted once.
  await sidecar(join(jobs.iterationDir('app', 'M-1', 1), 'gate.json'), 'codex_gate', S, { tokens: { input: 100, cached_input: 50, output: 20 } });
  // M-2: two review attempts (a retry), both counted; a last review whose zero cost is measured beside its tokens.
  const m2 = jobs.iterationDir('app', 'M-2', 1);
  await sidecar(join(m2, 'review.json'), 'claude_review', ago(5 * DAY), { cost: 0.25 });
  await sidecar(join(m2, 'review.json'), 'claude_review', ago(4 * DAY), { cost: 0.75 });
  await sidecar(join(m2, 'last-review.json'), 'last_review', ago(3 * DAY), { cost: 0, tokens: { input: 10, cached_input: 0, output: 5 } });
  // M-3: an attempt after the landing (its cost unknown) is not the run's.
  await sidecar(join(jobs.iterationDir('app', 'M-3', 1), 'review.json'), 'claude_review', ago(HOUR), { cost: null });
  // M-4: the ticket's Task check, with unknown cost, is not a run's.
  const checks = join(env.state, 'checks', 'app', 'M-4');
  await mkdir(checks, { recursive: true });
  await writeFile(join(checks, `${'a'.repeat(16)}.json`), JSON.stringify({ status: 'checked', started_at: ago(7 * DAY), cost_usd: 40 }));
  await writeFile(join(checks, `${'b'.repeat(16)}.json`), '{ nope');

  // Partial runs, 5 points: a simplification sidecar of $0 without tokens (Claude unknown); a gate
  // retry without tokens (Codex unknown); a last review classic record without a start (undated,
  // unknown); two gate sidecars of one millisecond and the classic record of that millisecond
  // (ambiguous: it adds nothing, both sidecars count).
  await makeJob(jobs, 'app', 'P-1', job('app', 'P-1', { points: 5, created_at: ago(6 * DAY) }), [2]);
  await sidecar(join(jobs.iterationDir('app', 'P-1', 1), 'simplify.json'), 'simplify', S, { cost: 0 });
  await gate(jobs, 'app', 'P-1', S, { input: 10, cached_input: 0, output: 1 });
  await land(jobs, 'app', 'P-1', ago(DAY));
  await makeJob(jobs, 'app', 'P-2', job('app', 'P-2', { points: 5, created_at: ago(6 * DAY) }), [2]);
  await sidecar(join(jobs.iterationDir('app', 'P-2', 1), 'gate.json'), 'codex_gate', ago(5 * DAY + HOUR), { tokens: NO_TOKENS });
  await gate(jobs, 'app', 'P-2', S, { input: 10, cached_input: 0, output: 1 });
  await land(jobs, 'app', 'P-2', ago(DAY));
  await makeJob(jobs, 'app', 'P-3', job('app', 'P-3', { points: 5, created_at: ago(6 * DAY) }), [2]);
  await writeFile(join(jobs.iterationDir('app', 'P-3', 1), 'last-review.json'), JSON.stringify({ reviewer: 'claude', summary: 'S.', comments: [], skill: null, cost_usd: 0.3 }));
  await land(jobs, 'app', 'P-3', ago(DAY));
  await makeJob(jobs, 'app', 'P-4', job('app', 'P-4', { points: 5, created_at: ago(6 * DAY) }), [2]);
  const p4 = jobs.iterationDir('app', 'P-4', 1);
  await sidecar(join(p4, 'gate.json'), 'codex_gate', S, { tokens: { input: 7, cached_input: 0, output: 3 } });
  await sidecar(join(p4, 'gate.json'), 'codex_gate', S, { tokens: { input: 70, cached_input: 0, output: 30 } });
  await gate(jobs, 'app', 'P-4', S, { input: 1000, cached_input: 0, output: 1000 });
  await land(jobs, 'app', 'P-4', ago(DAY));
  // A working job that landed is not a run; another workspace's run is not app's.
  await makeJob(jobs, 'app', 'W-1', job('app', 'W-1', { points: 5, state: 'working', created_at: ago(6 * DAY) }), [1]);
  await land(jobs, 'app', 'W-1', ago(DAY));
  await makeJob(jobs, 'web', 'X-1', job('web', 'X-1', { points: 3, created_at: ago(6 * DAY) }), [50]);
  await land(jobs, 'web', 'X-1', ago(DAY));

  const goals = new Goals(env.state, jobs, { now: () => NOW });
  const app = await goals.compute({ workspace: 'app' });
  const report = app.budget_calibration!;
  assert.equal(report.workspace, 'app');
  // Claude: $1 each, and M-2's two reviews and its zero last review: 1, 1, 1, 1, 2.
  assert.deepEqual(figures(rowOf(report, 3, 'claude')), [5, 5, 0, 0, 1, 1, 2, 3, null]);
  // Codex: one attempt of 120 tokens each (M-1's classic copy not counted twice).
  assert.deepEqual(figures(rowOf(report, 3, 'codex')), [5, 5, 0, 0, 1, 120, 240, null, null]);
  // 5 points: P-1 partial for Claude; P-2 partial for Codex; P-3 partial for Claude, Codex unused;
  // P-4 measured for both (110 Codex tokens, the classic copy left out).
  assert.deepEqual(figures(rowOf(report, 5, 'claude')).slice(0, 5), [4, 2, 2, 0, 0.5]);
  assert.deepEqual(figures(rowOf(report, 5, 'codex')).slice(0, 5), [4, 2, 1, 1, 0.5]);
  assert.deepEqual(report.coverage, { unpointed_runs: 0, undated_landings: 0, truncated: 0, unreadable: 0, events_skipped: 0, scan_incomplete: false });
  // P-4 alone: its two sidecars (10 and 100 tokens), the ambiguous classic record left out.
  const p4Dir = (await jobs.listAll()).find((dir) => dir.name === 'P-4') as Parameters<typeof goals.records.job>[0];
  const p4Facts = await goals.records.job(p4Dir);
  const copies = [0, 1, 2, 3, 4].map((index) => ({ ...p4Facts, ticket: `P-4-${index}` }));
  assert.deepEqual(figures(rowOf(calibrateBudgets('app', copies, NOW, NOTES), 5, 'codex')).slice(5), [110, 220, null, null]);
  // The unreadable Task check record is never read for the calibration, but the page's Goals notes count it.
  assert.equal(app.notes.unreadable, 1);
  assert.equal((await goals.compute({ workspace: null })).budget_calibration, null);
});

test('Goals: undated runs of one ticket, unpointed runs, the archived copy preferred, a malformed log line, unreadable and skipped logs; the scan limit marks the calibration incomplete', async () => {
  const env = await newEnv('budget-coverage');
  const jobs = new JobStore(env.state);
  const merged = { host: 'github', number: 4, url: 'https://x/4', state: 'merged' } as Job['mr'];
  // Two runs of U-1 merged without a landing mark: the current one and an archived earlier one.
  await makeJob(jobs, 'app', 'U-1', job('app', 'U-1', { mr: merged, created_at: ago(300 * DAY) }), [1]);
  await makeJob(jobs, 'app', 'U-1.20260101T000000Z', job('app', 'U-1', { mr: merged, created_at: ago(400 * DAY) }), [1]);
  // An unpointed run that landed in the window.
  await makeJob(jobs, 'app', 'N-1', job('app', 'N-1', { created_at: ago(6 * DAY) }), [1]);
  await land(jobs, 'app', 'N-1', ago(DAY));
  // The same run current and archived (same created_at): once, the archive's usage.
  const created = ago(6 * DAY);
  await makeJob(jobs, 'app', 'A-1', job('app', 'A-1', { points: 2, created_at: created }), [9]);
  await land(jobs, 'app', 'A-1', ago(DAY));
  await makeJob(jobs, 'app', 'A-1.20261210T000000Z', job('app', 'A-1', { points: 2, created_at: created }), [4]);
  await land(jobs, 'app', 'A-1.20261210T000000Z', ago(DAY));
  // A landed run whose log has a malformed line: partial for Claude.
  await makeJob(jobs, 'app', 'B-1', job('app', 'B-1', { points: 1, created_at: ago(6 * DAY) }), [1]);
  await land(jobs, 'app', 'B-1', ago(DAY));
  await writeFile(jobs.eventsPath('app', 'B-1'), '{ torn\n', { flag: 'a' });
  // A merged run whose log is too large to read (skipped), and one whose log is a symbolic link
  // (unreadable): no dated mark, so undated.
  await makeJob(jobs, 'app', 'S-1', job('app', 'S-1', { mr: merged, points: 1, created_at: ago(6 * DAY) }), [1]);
  await truncate(jobs.eventsPath('app', 'S-1'), STATS_MAX_EVENTS_BYTES + 1).catch(async () => {
    await writeFile(jobs.eventsPath('app', 'S-1'), '');
    await truncate(jobs.eventsPath('app', 'S-1'), STATS_MAX_EVENTS_BYTES + 1);
  });
  await makeJob(jobs, 'app', 'L-1', job('app', 'L-1', { mr: merged, points: 1, created_at: ago(6 * DAY) }), [1]);
  await writeFile(join(env.state, 'elsewhere.jsonl'), '');
  await symlink(join(env.state, 'elsewhere.jsonl'), jobs.eventsPath('app', 'L-1'));

  const report = (await new Goals(env.state, jobs, { now: () => NOW }).compute({ workspace: 'app' })).budget_calibration!;
  // U-1 twice, S-1 and L-1.
  assert.deepEqual(report.coverage, { unpointed_runs: 1, undated_landings: 4, truncated: 0, unreadable: 2, events_skipped: 1, scan_incomplete: true });
  assert.deepEqual(figures(rowOf(report, 2, 'claude')).slice(0, 2), [1, 1]);
  assert.deepEqual(figures(rowOf(report, 1, 'claude')).slice(0, 4), [1, 0, 1, 0]);
  assert.deepEqual(figures(rowOf(report, 1, 'codex')).slice(0, 4), [1, 0, 0, 1]);

  // The newest two job directories only: the rest left out, the scan incomplete.
  const limited = (await new Goals(env.state, jobs, { now: () => NOW, maxJobs: 2 }).compute({ workspace: 'app' })).budget_calibration!;
  assert.deepEqual([limited.coverage.truncated, limited.coverage.scan_incomplete], [6, true]);
});

// --- sf budget, with sf serve off.

test('sf budget: in the help; a missing or extra workspace and an unknown option exit 2, an invalid name 1; a workspace without records gives empty cohorts; JSON is the report alone', async () => {
  const env = await newEnv('budget-cli-empty');
  const help = await runCli(env, ['help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /\n {2}sf metrics [^\n]*\n {2}sf budget <workspace> \[--json\] {2,}\S/);
  assert.match(help.stdout, /\n {2}sf budget [^\n]*Claude cost warns at 2× and stops at 3×, Codex usage only warns, at 2×/);
  for (const args of [['budget'], ['budget', 'app', 'web'], ['budget', 'app', '--bogus'], ['budget', '--json']]) {
    const result = await runCli(env, args);
    assert.equal(result.code, 2, args.join(' '));
    assert.match(result.stderr, /^sf: .*\n\nUsage:/, args.join(' '));
  }
  const invalid = await runCli(env, ['budget', 'no such']);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /^sf: workspace name must be /);

  const text = await runCli(env, ['budget', 'app']);
  assert.equal(text.code, 0, text.stderr);
  const lines = text.stdout.trimEnd().split('\n');
  assert.equal(lines[0], 'Workspace: app');
  assert.match(lines[1]!, /^Landing window \(UTC\): \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z to \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(lines[2], 'Minimum measured runs: 5');
  assert.deepEqual(lines.slice(3, 5), ['Codex usage only warns, at 2× the median; Claude cost warns at 2× and stops at 3×.', '']);
  assert.equal(lines[5], 'Points | Provider | Unit | Observed | Measured | Measured share | Partial | Without usable measurements | Median | Warning | Stop | Reason');
  assert.deepEqual(lines.slice(6, 8), ['1 | claude | usd | 0 | 0 | — | 0 | 0 | — | — | — | insufficient_samples', '1 | codex | tokens | 0 | 0 | — | 0 | 0 | — | — | — | insufficient_samples']);
  assert.equal(lines.slice(6, 18).length, 12);
  assert.deepEqual(lines.slice(19), ['Coverage:', 'Unpointed runs: 0', 'Undated landings: 0', 'Truncated: 0', 'Unreadable: 0', 'Events skipped: 0', 'Scan incomplete: no']);

  const json = await runCli(env, ['budget', 'app', '--json']);
  assert.equal(json.code, 0, json.stderr);
  const report = JSON.parse(json.stdout) as BudgetCalibration;
  assert.deepEqual(Object.keys(report), ['workspace', 'window_start', 'window_end', 'minimum_samples', 'rows', 'coverage']);
  assert.deepEqual([report.workspace, report.rows.length, report.rows.every((row) => row.observed === 0 && row.reason === 'insufficient_samples')], ['app', 12, true]);
});

test('sf budget: the text table with plain numbers, fractions kept, nulls as — and the reason codes; usable cohorts of both providers warn, Claude\'s alone stops; JSON agrees with the Goals page for the same records', async () => {
  const env = await newEnv('budget-cli-rows');
  const jobs = new JobStore(env.state);
  const now = Date.now();
  const before = (ms: number): string => new Date(now - ms).toISOString();
  // Five 2-point runs of $0.5, $1.25, $2, $3 and $4.5 that landed a day ago; their gates' tokens unknown but one.
  for (const [index, cost] of [0.5, 1.25, 2, 3, 4.5].entries()) {
    const name = `C-${index}`;
    await makeJob(jobs, 'app', name, job('app', name, { points: 2, created_at: before(6 * DAY) }), [cost]);
    await land(jobs, 'app', name, before(DAY));
  }
  await gate(jobs, 'app', 'C-0', before(5 * DAY), { input: 10.5, cached_input: 0, output: 2 });
  // Five 3-point runs measured for both providers: $1 to $5, and 110 to 510 tokens (input plus output).
  for (const n of [1, 2, 3, 4, 5]) {
    const name = `D-${n}`;
    await makeJob(jobs, 'app', name, job('app', name, { points: 3, created_at: before(6 * DAY) }), [n]);
    await gate(jobs, 'app', name, before(5 * DAY), { input: n * 100, cached_input: 0, output: 10 });
    await land(jobs, 'app', name, before(DAY));
  }
  // An unpointed run.
  await makeJob(jobs, 'app', 'N-1', job('app', 'N-1', { created_at: before(6 * DAY) }), [1]);
  await land(jobs, 'app', 'N-1', before(DAY));

  const text = await runCli(env, ['budget', 'app']);
  assert.equal(text.code, 0, text.stderr);
  const lines = text.stdout.trimEnd().split('\n');
  assert.equal(lines[3], 'Codex usage only warns, at 2× the median; Claude cost warns at 2× and stops at 3×.');
  assert.deepEqual(lines.slice(10, 12), ['3 | claude | usd | 5 | 5 | 1 | 0 | 0 | 3 | 6 | 9 | —', '3 | codex | tokens | 5 | 5 | 1 | 0 | 0 | 310 | 620 | — | —']);
  assert.deepEqual(lines.slice(8, 10), ['2 | claude | usd | 5 | 5 | 1 | 0 | 0 | 2 | 4 | 6 | —', '2 | codex | tokens | 5 | 1 | 0.2 | 0 | 4 | — | — | — | insufficient_samples']);
  assert.ok(lines.includes('Unpointed runs: 1'));

  const json = await runCli(env, ['budget', 'app', '--json']);
  const cli = JSON.parse(json.stdout) as BudgetCalibration;
  const page = (await new Goals(env.state, jobs, { now: () => new Date(Date.parse(cli.window_end)) }).compute({ workspace: 'app' })).budget_calibration!;
  assert.deepEqual(cli, page);
  assert.equal(rowOf(cli, 2, 'codex').median, null);
  assert.deepEqual([figures(rowOf(cli, 3, 'claude')).slice(5), figures(rowOf(cli, 3, 'codex')).slice(5)], [[3, 6, 9, null], [310, 620, null, null]]);
});

// --- The runs' workflow checkpoints (src/budget-calibration-records.ts) and a claim's fuse.

test('calibrateBudgets with checkpoint supplements: the arbiter\'s attempts through the landing add once, a later one does not; an unknown one gaps its provider, a checkpoint gap both', () => {
  const runs = [1, 2, 3, 4, 5].map(() => measured(1, 100));
  const attempt = (provider: 'claude' | 'codex', usage: number | null, started = ago(2 * DAY)) => ({ provider, started_at: started, usage });
  const none = { claude: false, codex: false };
  // Run 1: an arbiter attempt of 0.5 USD before its landing (a day ago) and one after it; run 2: 20 Codex tokens.
  const supplemented = calibrateBudgets('app', runs, NOW, NOTES, new Map<JobFacts, RunSupplement>([
    [runs[0]!, { attempts: [attempt('claude', 0.5), attempt('claude', 9, ago(DAY / 2))], gaps: none }],
    [runs[1]!, { attempts: [attempt('codex', 20)], gaps: none }],
  ]));
  assert.deepEqual(figures(rowOf(supplemented, 3, 'claude')), [5, 5, 0, 0, 1, 1, 2, 3, null]);
  assert.deepEqual(figures(rowOf(supplemented, 3, 'codex')), [5, 5, 0, 0, 1, 100, 200, null, null]);
  // An unknown arbiter usage gaps Claude on run 1; an unreadable checkpoint gaps both on run 2.
  const gapped = calibrateBudgets('app', runs, NOW, NOTES, new Map<JobFacts, RunSupplement>([
    [runs[0]!, { attempts: [attempt('claude', null)], gaps: none }],
    [runs[1]!, { attempts: [], gaps: { claude: true, codex: true } }],
  ]));
  assert.deepEqual(figures(rowOf(gapped, 3, 'claude')), [5, 3, 2, 0, 0.6, null, null, null, 'insufficient_samples']);
  assert.deepEqual(figures(rowOf(gapped, 3, 'codex')), [5, 4, 1, 0, 0.8, null, null, null, 'insufficient_samples']);
});

test('arbiterSupplement: each recorded attempt once with its vendor and start, as the checkpoint charged it: a launch proven not to have run its recorded zero, a refused session its measured usage or a gap, a measured stale reply counts, an interrupted or running one is unknown; no checkpoint adds nothing', () => {
  const S = ago(3 * DAY);
  const entry = (n: number, vendor: 'claude' | 'codex', outcome: string, usage: unknown) => ({ n, receipt: { vendor }, started_at: S, outcome, usage });
  const complete = { claude_usd: { total: 0.2, complete: true }, codex_tokens: { total: 30, complete: true } };
  const checkpoint = {
    usage: complete,
    arbitrations: {
      // An oversize input refused at no cost; a refused session (its acknowledgement failed) that measured 12 tokens; one that reported none.
      ['a'.repeat(64)]: { schema_version: 1, request_id: 'a'.repeat(64), attempts: [entry(1, 'claude', 'resolved', { claude_usd: 0.2 }), entry(2, 'codex', 'refused', { codex_tokens: 0 }), entry(3, 'codex', 'refused', { codex_tokens: 12 }), entry(4, 'codex', 'refused', null)] },
      ['b'.repeat(64)]: { schema_version: 1, request_id: 'b'.repeat(64), attempts: [entry(1, 'codex', 'stale', { codex_tokens: 30 }), entry(2, 'claude', 'interrupted', null), entry(3, 'claude', 'running', null)] },
    },
  } as unknown as Parameters<typeof arbiterSupplement>[0];
  assert.deepEqual(arbiterSupplement(checkpoint), {
    attempts: [
      { provider: 'claude', started_at: S, usage: 0.2 }, { provider: 'codex', started_at: S, usage: 0 }, { provider: 'codex', started_at: S, usage: 12 }, { provider: 'codex', started_at: S, usage: null },
      { provider: 'codex', started_at: S, usage: 30 }, { provider: 'claude', started_at: S, usage: null }, { provider: 'claude', started_at: S, usage: null },
    ],
    gaps: { claude: false, codex: false },
  });
  assert.deepEqual(arbiterSupplement(undefined), { attempts: [], gaps: { claude: false, codex: false } });
  // A total the checkpoint keeps incomplete gaps its provider, beside known journal usage: the run is partial.
  const unmeasured = arbiterSupplement({ usage: { ...complete, codex_tokens: { total: 30, complete: false } } } as Parameters<typeof arbiterSupplement>[0]);
  assert.deepEqual(unmeasured, { attempts: [], gaps: { claude: false, codex: true } });
  const runs = [1, 2, 3, 4, 5].map(() => measured(1, 100));
  const report = calibrateBudgets('app', runs, NOW, NOTES, new Map([[runs[0]!, unmeasured]]));
  assert.deepEqual([rowOf(report, 3, 'codex').measured, rowOf(report, 3, 'codex').partial, rowOf(report, 3, 'claude').measured], [4, 1, 5]);
});

test('readBudgetCalibration: the selected run\'s checkpoint only (the archive preferred); one that cannot be read gaps both providers and counts one unreadable in the calibration alone; Goals and a claim share it at a fixed clock', async () => {
  const env = await newEnv('budget-checkpoints');
  const jobs = new JobStore(env.state);
  const created = ago(6 * DAY);
  for (const index of [1, 2, 3, 4, 5, 6]) {
    const name = `K-${index}`;
    await makeJob(jobs, 'app', name, job('app', name, { points: 3, created_at: created }), [1]);
    await land(jobs, 'app', name, ago(DAY));
  }
  // K-1: a checkpoint that cannot be verified (no snapshot beside it); K-2's current copy has one too,
  // but its archived copy (the same run) is the one selected.
  await writeFile(join(jobs.root, 'app', 'K-1', 'workflow.checkpoint.json'), '{"schema_version":1}');
  await makeJob(jobs, 'app', 'K-2.20261210T000000Z', job('app', 'K-2', { points: 3, created_at: created }), [1]);
  await land(jobs, 'app', 'K-2.20261210T000000Z', ago(DAY));
  await writeFile(join(jobs.root, 'app', 'K-2', 'workflow.checkpoint.json'), 'not json');
  // K-7, the newest, completed without a delivery, in its current and in an archived copy.
  for (const name of ['K-7', 'K-7.20261210T000000Z']) {
    await makeJob(jobs, 'app', name, job('app', 'K-7', { points: 3, state: 'completed', created_at: ago(5 * DAY) }), [1]);
  }
  const goals = new Goals(env.state, jobs, { now: () => NOW });
  const payload = await goals.compute({ workspace: 'app' });
  const report = payload.budget_calibration!;
  assert.deepEqual(figures(rowOf(report, 3, 'claude')), [6, 5, 1, 0, 5 / 6, 1, 2, 3, null]);
  assert.deepEqual([report.coverage.unreadable, report.coverage.scan_incomplete, payload.notes.unreadable], [1, true, 0]);
  // The same calibration from the shared scan, as a claim reads it (its own records), at the same clock.
  const scan = await scanBudgetRecords(jobs, new GoalsRecords(jobs), 'app', 500);
  assert.deepEqual(await readBudgetCalibration(jobs, scan, 'app', NOW), report);
  assert.deepEqual(scan.runs.map((each) => each.dir.name).sort(), ['K-1', 'K-2', 'K-2.20261210T000000Z', 'K-3', 'K-4', 'K-5', 'K-6']);
  // A limit of just the other runs: K-7 takes no place in it.
  const limited = await scanBudgetRecords(jobs, new GoalsRecords(jobs), 'app', 7);
  assert.deepEqual([limited.runs.map((each) => each.dir.name).sort(), limited.notes.truncated], [scan.runs.map((each) => each.dir.name).sort(), 0]);
  // A claim of 3 points freezes the report's row; of 8 points the cohort is sparse.
  const fuse = freezeBudgetFuse(report, 3)!;
  assert.deepEqual([fuse.providers.claude, fuse.coverage, fuse.window_end], [{ median: 1, warning: 2, stop: 3, reason: null, measured: 5 }, report.coverage, NOW.toISOString()]);
  assert.equal(freezeBudgetFuse(report, 8)!.providers.claude.reason, 'insufficient_samples');
  assert.equal(freezeBudgetFuse({ ...report, rows: report.rows.filter((row) => row.points !== 5) }, 5), undefined);
});

// A claim's snapshot bytes for a mini workflow, the switch on or off.
function claimBytes(calibrated: boolean): Buffer {
  const template = {
    schema_version: 1, id: 'mini', bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { think: { executor: 'claude', handler: 'think' } } },
    limits: { iterations: null, cost_usd: 4, codex_tokens: null, calibrated_budget: calibrated }, flow: { id: 'root', kind: 'sequential', children: [{ id: 'a', executor: 'claude', action: 'think' }] },
  };
  const workflow = buildWorkflow('mini', JSON.stringify(template)).workflow;
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
  return Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`);
}

test('ClaimBudgets: a claim over five measured runs of each provider freezes both medians and 2× warnings, Claude\'s 3× stop and no Codex stop, and its snapshot parses', async () => {
  const env = await newEnv('budget-claim-both');
  const jobs = new JobStore(env.state);
  for (const n of [1, 2, 3, 4, 5]) {
    const name = `B-${n}`;
    await makeJob(jobs, 'app', name, job('app', name, { points: 3, created_at: ago(6 * DAY) }), [n]);
    await gate(jobs, 'app', name, ago(5 * DAY), { input: n * 100, cached_input: 0, output: 10 });
    await land(jobs, 'app', name, ago(DAY));
  }
  const bytes = await new ClaimBudgets(jobs).prepare(claimBytes(true), 'app', 3, NOW.toISOString());
  const { workflow, budget_fuse: fuse } = parseSnapshot(bytes, 'workflow').payload;
  assert.deepEqual(fuse!.providers, {
    claude: { median: 3, warning: 6, stop: 9, reason: null, measured: 5 },
    codex: { median: 310, warning: 620, stop: null, reason: null, measured: 5 },
  });
  // The claim's workflow has a Claude cap of 4 USD and none for Codex.
  assert.deepEqual(effectiveCaps(workflow.limits, fuse), { caps: { claude_usd: { cap: 4, source: 'absolute' }, codex_tokens: null }, warnings: { claude_usd: 6, codex_tokens: 620 } });
});

test('ClaimBudgets: an opted-in claim freezes its cohort at its created_at, an unpointed one missing_points; a failed scan calibration_failed with one note, appended once; an opted-out claim keeps its bytes and adds no note', async () => {
  const env = await newEnv('budget-claims');
  const jobs = new JobStore(env.state);
  for (const index of [1, 2, 3, 4, 5]) {
    await makeJob(jobs, 'app', `J-${index}`, job('app', `J-${index}`, { points: 3, created_at: ago(6 * DAY) }), [2]);
    await land(jobs, 'app', `J-${index}`, ago(DAY));
  }
  const budgets = new ClaimBudgets(jobs);
  const at = NOW.toISOString();
  const fuseOf = (bytes: Buffer): FrozenBudgetFuse | undefined => parseSnapshot(bytes, 'workflow').payload.budget_fuse;
  const pointed = fuseOf(await budgets.prepare(claimBytes(true), 'app', 3, at))!;
  assert.deepEqual([pointed.providers.claude, pointed.window_end, pointed.window_start], [{ median: 2, warning: 4, stop: 6, reason: null, measured: 5 }, at, new Date(NOW.getTime() - BUDGET_WINDOW_MS).toISOString()]);
  assert.deepEqual(effectiveCaps(parseSnapshot(claimBytes(true)).payload.workflow.limits, pointed).caps.claude_usd, { cap: 4, source: 'absolute' });
  const unpointed = fuseOf(await budgets.prepare(claimBytes(true), 'app', undefined, at))!;
  assert.deepEqual([unpointed.coverage, unpointed.providers.claude, calibrationOff(unpointed)], [null, { median: null, warning: null, stop: null, reason: 'missing_points', measured: 0 }, false]);
  // Opted out: the bytes as prepared.
  assert.deepEqual(await budgets.prepare(claimBytes(false), 'app', 3, at), claimBytes(false));
  // A scan that fails: calibration_failed, the claim goes on.
  const failing = new ClaimBudgets(Object.assign(Object.create(jobs) as JobStore, { listAll: async () => { throw new Error('scan failed'); } }));
  const failed = fuseOf(await failing.prepare(claimBytes(true), 'app', 3, at))!;
  assert.deepEqual([failed.providers.codex.reason, failed.coverage, calibrationOff(failed)], ['calibration_failed', null, true]);
  // Its note once, whatever the replays; none for the others.
  const run = { workspace: 'app', ticket: 'J-9', created_at: at };
  await mkdir(jobs.dir('app', 'J-9'), { recursive: true });
  await publishCalibrationNote(jobs, run, unpointed);
  await publishCalibrationNote(jobs, run, failed);
  await publishCalibrationNote(jobs, run, failed);
  const lines = (await readFile(jobs.eventsPath('app', 'J-9'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(lines, [{ ts: at, iteration: 0, type: 'budget_calibration_off', event_id: budgetEventId('app', 'J-9', at, 'budget_calibration_off'), reason: 'calibration_failed' }]);
});
