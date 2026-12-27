// The runs that completed without a change, by local week, with their time and cost over all the weeks.
// They stand apart from the weekly delivery, which counts landed Tasks.
import type { JobCost } from './job-cost.js';
import { localTime } from './local-time.js';
import { median } from './stats-arms.js';

export interface CompletedRun {
  created_at: string;
  completed_at: string;
  cost: JobCost;
}

export interface CompletedRuns {
  // Local Mondays, newest first. A week without such a run counts zero.
  weeks: Array<{ week: string; count: number }>;
  // Null when no run has a usable start and end.
  median_elapsed_s: number | null;
  // The sum of the known amounts. Null when none was measured.
  cost_usd: number | null;
  // False when a run has an unknown amount or no amount at all.
  cost_complete: boolean;
}

// days: the consecutive local days of the period, from a Monday on. Undefined without a run in them.
export function completedRuns(runs: readonly CompletedRun[], days: readonly string[]): CompletedRuns | undefined {
  const weeks = days.filter((_, index) => index % 7 === 0).map((week) => ({ week, count: 0 }));
  const counted = runs.filter((run) => {
    const index = days.indexOf(localTime(run.completed_at)?.slice(0, 10) ?? '');
    if (index < 0) {
      return false;
    }
    weeks[Math.floor(index / 7)]!.count += 1;
    return true;
  });
  if (counted.length === 0) {
    return undefined;
  }
  const elapsed = counted.map((run) => (Date.parse(run.completed_at) - Date.parse(run.created_at)) / 1000).filter((seconds) => seconds >= 0);
  const known = counted.flatMap(({ cost }) => cost.usd ?? []);
  return {
    weeks: weeks.reverse(),
    median_elapsed_s: median(elapsed),
    cost_usd: known.length === 0 ? null : known.reduce((total, usd) => total + usd, 0),
    cost_complete: counted.every(({ cost }) => cost.usd !== null && cost.complete),
  };
}
