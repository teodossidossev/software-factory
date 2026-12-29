// The rule by which a job is expensive beside others, for the warnings of Stats and for the watcher.
import type { JobCost } from './job-cost.js';
import { type Job, type JobState, TERMINAL_STATES } from './jobs.js';
import { median } from './stats-arms.js';

// Compare jobs with recent finished jobs in the same workspace.
export const REFERENCE_JOBS = 30;
export const MIN_REFERENCE_JOBS = 5;
export const JOB_FACTOR = 3;
const JOB_MIN_COST_USD = 5;
const JOB_MIN_ITERATIONS = 5;

export const isTerminal = (state: JobState): boolean => TERMINAL_STATES.includes(state);
// A run that completed without a change counts as finished but is not compared with other jobs.
const isCompared = (state: JobState): boolean => isTerminal(state) && state !== 'completed';

// The numbers of a job by which it can be unusual. An unknown cost counts as none.
export interface MeasuredJob extends Pick<Job, 'workspace' | 'state' | 'updated_at' | 'iteration' | 'gate_tokens'> {
  cost: JobCost;
}

// The number of jobs that it was compared with, and what is usual where it is far above.
export interface Unusual {
  compared: number;
  cost?: number;
  tokens?: number;
  iterations?: number;
}

// The jobs that a job of a workspace is compared with, the one whose state changed last first.
export const comparedJobs = <T extends Pick<Job, 'state' | 'updated_at'>>(jobs: readonly T[]): T[] => jobs.filter((job) => isCompared(job.state)).sort((a, b) => b.updated_at.localeCompare(a.updated_at));

// Finds whether a job is expensive beside the last others among compared, which comparedJobs gives. A
// completed run is never expensive.
export function unusualJob(job: MeasuredJob, compared: readonly MeasuredJob[]): Unusual | undefined {
  const reference = compared.filter((other) => other !== job && other.workspace === job.workspace).slice(0, REFERENCE_JOBS);
  if (job.state === 'completed' || reference.length < MIN_REFERENCE_JOBS) {
    return undefined;
  }
  const above = (value: (one: MeasuredJob) => number, least: number, key: 'cost' | 'tokens' | 'iterations'): Partial<Unusual> => {
    const usual = median(reference.map(value))!;
    return value(job) > JOB_FACTOR * usual && value(job) >= least && (key !== 'tokens' || usual > 0) ? { [key]: usual } : {};
  };
  const usual = {
    ...above((one) => one.cost.usd ?? 0, JOB_MIN_COST_USD, 'cost'), ...above((one) => one.gate_tokens, 0, 'tokens'), ...above((one) => one.iteration, JOB_MIN_ITERATIONS, 'iterations'),
  };
  return Object.keys(usual).length === 0 ? undefined : { compared: reference.length, ...usual };
}
