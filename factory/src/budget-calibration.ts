// The budget calibration of a workspace (ADR 0006, "Budgets per point"): for each frozen story-point
// value and provider, the measured usage of the runs that landed in the rolling landing window, its
// median and the proposed warning (2×) and stop (3×) thresholds. Read-only: computed from the facts
// the Goals page reads (src/goals-records.ts), never stored, never enforced.
//
// A run is one job directory, archived or finished (the caller passes only those), once per
// workspace, ticket and created_at (the archive preferred). Its landing is its own earliest landing
// mark (a merge_request event with mr_state merged, or a merged_on_target event); a run whose
// earliest mark predates its creation is left out, whatever its later marks; one with no dated mark
// but a merged merge request in job.json or an undated landing mark is counted in undated_landings,
// whatever the window. A run counts when its landing is in the window, both ends included; its size
// is its frozen points (job.json), a run without them counted in unpointed_runs.
//
// A run's usage of a provider comes from its attempts that started up to its landing (an attempt
// without a start keeps its usage unknown; the ticket's Task checks are not a run's): Claude's
// SDK API-equivalent USD (usdOf: a zero only beside the attempt's own known tokens), Codex's input
// plus output tokens (cached input is part of input). The run is measured for the provider with at
// least one known value and no gap, partial with known values and gaps, and without usable
// measurements with no known value (a provider it did not use too). An unknown value gaps the
// provider whose field it is; an event log that could not be read or was skipped, or one with a
// malformed line, gaps both.
import { type JobFacts, usdOf } from './goals-records.js';
import { attemptsThrough, tokensOf } from './goals-usage.js';
import { TASK_POINTS, type TaskPoints } from './jobs.js';
import { median } from './stats-arms.js';

// The rolling landing window: 90 × 24 hours up to now.
export const BUDGET_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;
// The measured runs a cohort needs for a median.
export const BUDGET_MIN_SAMPLES = 5;
const WARNING_FACTOR = 2;
const STOP_FACTOR = 3;

export type BudgetProvider = 'claude' | 'codex';

// The scan's omissions: the job directories beyond the scan limit, the files that could not be
// read, and the event logs too large to read.
export interface BudgetScanNotes {
  truncated: number;
  unreadable: number;
  events_skipped: number;
}

export interface BudgetCalibrationRow {
  points: TaskPoints;
  provider: BudgetProvider;
  unit: 'usd' | 'tokens';
  // The runs of this size in the window, and of those the measured, partial and unmeasured ones.
  observed: number;
  measured: number;
  partial: number;
  without_usable_measurements: number;
  // measured over observed; null with none observed.
  measured_share: number | null;
  // The median of the measured runs' totals and twice and three times it; null with fewer than
  // BUDGET_MIN_SAMPLES measured runs (insufficient_samples), and the thresholds null for a median
  // of zero (unusable_median).
  median: number | null;
  proposed_warning: number | null;
  proposed_stop: number | null;
  reason: 'insufficient_samples' | 'unusable_median' | null;
}

export interface BudgetCalibration {
  workspace: string;
  // UTC ISO times, both included.
  window_start: string;
  window_end: string;
  minimum_samples: number;
  // TASK_POINTS in order, Claude then Codex for each.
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

// A run's usage of one provider: the total of a measured run, else how it falls short.
type RunUsage = { kind: 'measured'; total: number } | { kind: 'partial' } | { kind: 'without' };

const timeMs = (ts: string): number => Date.parse(ts);

function usageOf(values: ReadonlyArray<number | null>, gapped: boolean): RunUsage {
  const known = values.filter((value): value is number => value !== null);
  if (known.length === 0) {
    return { kind: 'without' };
  }
  return gapped || known.length < values.length ? { kind: 'partial' } : { kind: 'measured', total: known.reduce((total, value) => total + value, 0) };
}

// A run's usage of each provider through its landing.
function runUsage(facts: JobFacts, landing: string): Record<BudgetProvider, RunUsage> {
  const attempts = attemptsThrough(facts.attempts.filter((attempt) => attempt.step !== 'task_check'), landing);
  const gapped = facts.events !== 'read' || facts.malformed > 0;
  return {
    claude: usageOf(attempts.filter((attempt) => 'usd' in attempt).map(usdOf), gapped),
    codex: usageOf(attempts.filter((attempt) => 'codex' in attempt).map((attempt) => tokensOf(attempt.codex)), gapped),
  };
}

// The runs of the workspace, once per ticket and creation time: an archived copy over a current one.
function runsOf(workspace: string, facts: readonly JobFacts[]): JobFacts[] {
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

// One row of a cohort's usages of a provider.
function rowOf(points: TaskPoints, provider: BudgetProvider, unit: BudgetCalibrationRow['unit'], usages: readonly RunUsage[]): BudgetCalibrationRow {
  const totals = usages.flatMap((usage) => (usage.kind === 'measured' ? [usage.total] : []));
  const observed = usages.length;
  const supported = totals.length >= BUDGET_MIN_SAMPLES;
  const mid = supported ? median(totals) : null;
  const reason = mid === null ? 'insufficient_samples' : mid === 0 ? 'unusable_median' : null;
  return {
    points, provider, unit, observed, measured: totals.length, partial: usages.filter((usage) => usage.kind === 'partial').length,
    without_usable_measurements: usages.filter((usage) => usage.kind === 'without').length, measured_share: observed === 0 ? null : totals.length / observed,
    median: mid, proposed_warning: reason === null ? mid! * WARNING_FACTOR : null, proposed_stop: reason === null ? mid! * STOP_FACTOR : null, reason,
  };
}

// The calibration of the workspace from the facts of the scanned runs (archived or finished jobs),
// at now, with the scan's omissions.
export function calibrateBudgets(workspace: string, facts: readonly JobFacts[], now: Date, notes: Readonly<BudgetScanNotes>): BudgetCalibration {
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
    cohorts.set(run.points, [...(cohorts.get(run.points) ?? []), runUsage(run, landing)]);
  }
  const rows = TASK_POINTS.flatMap((points) => PROVIDERS.map(({ provider, unit }) => rowOf(points, provider, unit, (cohorts.get(points) ?? []).map((usage) => usage[provider]))));
  const { truncated, unreadable, events_skipped } = notes;
  return {
    workspace, window_start: new Date(start).toISOString(), window_end: new Date(end).toISOString(), minimum_samples: BUDGET_MIN_SAMPLES, rows,
    coverage: { unpointed_runs: unpointed, undated_landings: undated, truncated, unreadable, events_skipped, scan_incomplete: truncated > 0 || unreadable > 0 || events_skipped > 0 },
  };
}
