// Calibrate workspace budgets from complete measurements at each frozen point value.
// Calibration only proposes thresholds. Opted-in jobs freeze their thresholds at claim time.
// See ADR 0006, Budgets per point and Budget fuse.
import { type JobFacts, usdOf } from './goals-records.js';
import { attemptsThrough, tokensOf } from './goals-usage.js';
import { TASK_POINTS, type TaskPoints } from './jobs.js';
import { median } from './stats-arms.js';
import { BUDGET_MIN_SAMPLES } from './workflow-budget.js';

export const BUDGET_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;
export { BUDGET_MIN_SAMPLES };
const WARNING_FACTOR = 2;
const STOP_FACTOR: Readonly<Record<BudgetProvider, number | null>> = { claude: 3, codex: null };

export type BudgetProvider = 'claude' | 'codex';

export interface BudgetScanNotes {
  truncated: number;
  unreadable: number;
  events_skipped: number;
}

export interface BudgetCalibrationRow {
  points: TaskPoints;
  provider: BudgetProvider;
  unit: 'usd' | 'tokens';
  observed: number;
  measured: number;
  partial: number;
  without_usable_measurements: number;
  // Null when no runs were observed.
  measured_share: number | null;
  median: number | null;
  proposed_warning: number | null;
  proposed_stop: number | null; // Codex only warns, so its stop threshold is always null.
  reason: 'insufficient_samples' | 'unusable_median' | null;
}

export interface BudgetCalibration {
  workspace: string;
  // Both UTC ISO window bounds are inclusive.
  window_start: string;
  window_end: string;
  minimum_samples: number;
  rows: BudgetCalibrationRow[];
  coverage: BudgetScanNotes & {
    unpointed_runs: number;
    undated_landings: number;
    scan_incomplete: boolean;
  };
}

const PROVIDERS: ReadonlyArray<{ provider: BudgetProvider; unit: BudgetCalibrationRow['unit'] }> = [
  { provider: 'claude', unit: 'usd' },
  { provider: 'codex', unit: 'tokens' },
];

type RunUsage = { kind: 'measured'; total: number } | { kind: 'partial' } | { kind: 'without' };

const timeMs = (ts: string): number => Date.parse(ts);

function usageOf(values: ReadonlyArray<number | null>, gapped: boolean): RunUsage {
  const known = values.filter((value): value is number => value !== null);
  if (known.length === 0) {
    return { kind: 'without' };
  }
  return gapped || known.length < values.length ? { kind: 'partial' } : { kind: 'measured', total: known.reduce((total, value) => total + value, 0) };
}

// Attempt usage is USD for Claude and tokens for Codex. Null means unknown.
export interface RunSupplement {
  attempts: ReadonlyArray<{ provider: BudgetProvider; started_at: string; usage: number | null }>;
  gaps: Readonly<Record<BudgetProvider, boolean>>;
}

// An unreadable or skipped log or a malformed line leaves gaps for both providers.
function runUsage(facts: JobFacts, landing: string, supplement: RunSupplement | undefined): Record<BudgetProvider, RunUsage> {
  const attempts = attemptsThrough(facts.attempts.filter((attempt) => attempt.step !== 'task_check'), landing);
  const gapped = facts.events !== 'read' || facts.malformed > 0;
  const extra = (provider: BudgetProvider): Array<number | null> => (supplement?.attempts ?? []).filter((attempt) => attempt.provider === provider && timeMs(attempt.started_at) <= timeMs(landing)).map((attempt) => attempt.usage);
  return {
    claude: usageOf([...attempts.filter((attempt) => 'usd' in attempt).map(usdOf), ...extra('claude')], gapped || supplement?.gaps.claude === true),
    codex: usageOf([...attempts.filter((attempt) => 'codex' in attempt).map((attempt) => tokensOf(attempt.codex)), ...extra('codex')], gapped || supplement?.gaps.codex === true),
  };
}

export function runsOf(workspace: string, facts: readonly JobFacts[]): JobFacts[] {
  const runs = new Map<string, JobFacts>();
  for (const one of facts) {
    if (one.workspace !== workspace) {
      continue;
    }
    const created = timeMs(one.created_at);
    const key = JSON.stringify([one.ticket, Number.isFinite(created) ? created : one.created_at]);
    const kept = runs.get(key);
    if (kept === undefined || (one.archived && !kept.archived)) {
      runs.set(key, one);
    }
  }
  return [...runs.values()];
}

function rowOf(points: TaskPoints, provider: BudgetProvider, unit: BudgetCalibrationRow['unit'], usages: readonly RunUsage[]): BudgetCalibrationRow {
  const totals = usages.flatMap((usage) => (usage.kind === 'measured' ? [usage.total] : []));
  const observed = usages.length;
  const supported = totals.length >= BUDGET_MIN_SAMPLES;
  const mid = supported ? median(totals) : null;
  const reason = mid === null ? 'insufficient_samples' : mid === 0 ? 'unusable_median' : null;
  const stopFactor = STOP_FACTOR[provider];
  return {
    points, provider, unit, observed, measured: totals.length, partial: usages.filter((usage) => usage.kind === 'partial').length,
    without_usable_measurements: usages.filter((usage) => usage.kind === 'without').length, measured_share: observed === 0 ? null : totals.length / observed,
    median: mid, proposed_warning: reason === null ? mid! * WARNING_FACTOR : null, proposed_stop: reason === null && stopFactor !== null ? mid! * stopFactor : null, reason,
  };
}

// Pass records from archived or terminal runs. A landing mark before creation rules out the run,
// even if it has a later mark. Count undated landings regardless of the window.
export function calibrateBudgets(workspace: string, facts: readonly JobFacts[], now: Date, notes: Readonly<BudgetScanNotes>, supplements: ReadonlyMap<JobFacts, RunSupplement> = new Map()): BudgetCalibration {
  const end = now.getTime();
  const start = end - BUDGET_WINDOW_MS;
  const cohorts = new Map<TaskPoints, Array<Record<BudgetProvider, RunUsage>>>();
  let unpointed = 0;
  let undated = 0;
  for (const run of runsOf(workspace, facts)) {
    const landing = run.landings.reduce<string | undefined>((found, mark) => (found === undefined || timeMs(mark.ts) < timeMs(found) ? mark.ts : found), undefined);
    if (landing === undefined) {
      undated += run.mr_merged || run.landing_undated ? 1 : 0;
      continue;
    }
    const at = timeMs(landing);
    if (at < timeMs(run.created_at) || at < start || at > end) {
      continue;
    }
    if (run.points === null) {
      unpointed += 1;
      continue;
    }
    cohorts.set(run.points, [...(cohorts.get(run.points) ?? []), runUsage(run, landing, supplements.get(run))]);
  }
  const rows = TASK_POINTS.flatMap((points) => PROVIDERS.map(({ provider, unit }) => rowOf(points, provider, unit, (cohorts.get(points) ?? []).map((usage) => usage[provider]))));
  const { truncated, unreadable, events_skipped } = notes;
  return {
    workspace, window_start: new Date(start).toISOString(), window_end: new Date(end).toISOString(), minimum_samples: BUDGET_MIN_SAMPLES, rows,
    coverage: { unpointed_runs: unpointed, undated_landings: undated, truncated, unreadable, events_skipped, scan_incomplete: truncated > 0 || unreadable > 0 || events_skipped > 0 },
  };
}
