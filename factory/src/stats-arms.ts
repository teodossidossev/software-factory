// Stats compares jobs started in the period by job.json settings.
// A missing setting puts a job in neither arm.
// Compare all eligible jobs before applying the display limit to the jobs list.
import type { CostEntry } from './job-cost.js';
import { type Job, type JobState, statesWith } from './jobs.js';
import type { TaskFixSession } from './task-file.js';

const DELIVERED_STATES = statesWith('delivered');

export interface ArmRow {
  arm: 'on' | 'off';
  jobs: number;
  delivered: number;
  aborted: number;
  cost_usd: number;
  cost_complete: boolean;
  usd_per_delivered: number | null;
  // Only delivered jobs count.
  median_iterations: number | null;
  // Only gate blockers and majors count.
  codex_findings: number;
  codex_findings_per_job: number | null;
}

// A fix round is any iteration after the first. Unknown costs count as zero in fix_round_usd.
export interface FixSessionArmRow extends Omit<ArmRow, 'arm'> {
  arm: TaskFixSession;
  mean_iterations: number | null;
  fix_round_usd: number | null;
  fix_round_complete: boolean;
}

// Implementer cost includes turns after the last iteration. The sum is a lower bound
// when implementer_complete is false.
export interface FindingsChecklistArmRow extends Omit<ArmRow, 'arm'> {
  arm: 'with' | 'without';
  codex_fix_verdicts: number;
  codex_fix_verdicts_per_job: number | null;
  mean_iterations: number | null;
  implementer_usd: number;
  implementer_complete: boolean;
  implementer_usd_per_delivered: number | null;
}

export interface ArmJob {
  state: JobState;
  created_at: string;
  iterations: number;
  cost_usd: number;
  cost_complete: boolean;
  codex: { blocker: number; major: number };
  claude_review: boolean | null;
  data: {
    job: Pick<Job, 'fix_session' | 'findings_checklist'>;
    summary: {
      fixRounds: ReadonlyArray<number | null>;
      gates: ReadonlyMap<number, { fix: boolean }>;
    };
    costs: ReadonlyArray<Pick<CostEntry, 'role' | 'usd'>>;
  };
}

type InPeriod = (ts: unknown) => boolean;

export function median(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

const meanIterations = (jobs: readonly ArmJob[]): number | null => (jobs.length === 0 ? null : jobs.reduce((total, row) => total + row.iterations, 0) / jobs.length);

export function armRows(rows: readonly ArmJob[], inPeriod: InPeriod): ArmRow[] {
  return (['on', 'off'] as const).map((arm) => armRow(arm, rows.filter((row) => row.claude_review === (arm === 'on') && inPeriod(row.created_at))));
}

export function fixSessionArmRows(rows: readonly ArmJob[], inPeriod: InPeriod): FixSessionArmRow[] {
  return (['fresh', 'resume'] as const).map((arm): FixSessionArmRow => {
    const jobs = rows.filter((row) => row.data.job.fix_session === arm && inPeriod(row.created_at));
    const rounds = jobs.flatMap((row) => row.data.summary.fixRounds);
    return {
      ...armRow(arm, jobs),
      mean_iterations: meanIterations(jobs),
      fix_round_usd: rounds.length === 0 ? null : rounds.reduce((total: number, cost) => total + (cost ?? 0), 0) / rounds.length,
      fix_round_complete: rounds.every((cost) => cost !== null),
    };
  });
}

export function findingsChecklistArmRows(rows: readonly ArmJob[], inPeriod: InPeriod): FindingsChecklistArmRow[] {
  return (['with', 'without'] as const).map((arm): FindingsChecklistArmRow => {
    const jobs = rows.filter((row) => {
      const checklist = row.data.job.findings_checklist;
      return checklist !== undefined && (checklist !== null) === (arm === 'with') && inPeriod(row.created_at);
    });
    const shared = armRow(arm, jobs);
    const fixVerdicts = jobs.reduce((total, row) => total + [...row.data.summary.gates.values()].filter((gate) => gate.fix).length, 0);
    const implementer = jobs.flatMap((row) => row.data.costs.filter((cost) => cost.role === 'implementer'));
    const implementerUsd = implementer.reduce((total, cost) => total + (cost.usd ?? 0), 0);
    const implementerComplete = implementer.every((cost) => cost.usd !== null);
    return {
      ...shared,
      codex_fix_verdicts: fixVerdicts,
      codex_fix_verdicts_per_job: jobs.length === 0 ? null : fixVerdicts / jobs.length,
      mean_iterations: meanIterations(jobs),
      implementer_usd: implementerUsd,
      implementer_complete: implementerComplete,
      implementer_usd_per_delivered: shared.delivered === 0 ? null : implementerUsd / shared.delivered,
    };
  });
}

function armRow<A extends string>(arm: A, jobs: readonly ArmJob[]): Omit<ArmRow, 'arm'> & { arm: A } {
  const delivered = jobs.filter((row) => DELIVERED_STATES.includes(row.state));
  const cost = jobs.reduce((total, row) => total + row.cost_usd, 0);
  const findings = jobs.reduce((total, row) => total + row.codex.blocker + row.codex.major, 0);
  return {
    arm, jobs: jobs.length, delivered: delivered.length, aborted: jobs.filter((row) => row.state === 'aborted').length,
    cost_usd: cost, cost_complete: jobs.every((row) => row.cost_complete), usd_per_delivered: delivered.length === 0 ? null : cost / delivered.length,
    median_iterations: median(delivered.map((row) => row.iterations)), codex_findings: findings, codex_findings_per_job: jobs.length === 0 ? null : findings / jobs.length,
  };
}
