// The rule by which a job is unusual beside others (ADR 0008, "What is unusual"), for the warnings of
// Stats, for the watcher and for the mark of a job before its end.
import type { JobCost } from './job-cost.js';
import { type Job, type JobState, type TaskPoints, TERMINAL_STATES } from './jobs.js';
import { median } from './stats-arms.js';

// Compare jobs with recent finished jobs in the same workspace.
const REFERENCE_JOBS = 30;
export const MIN_REFERENCE_JOBS = 5;
export const JOB_FACTOR = 3;
const JOB_MIN_COST_USD = 5;
const JOB_MIN_ITERATIONS = 5;

export const isTerminal = (state: JobState): boolean => TERMINAL_STATES.includes(state);
// A run that completed without a change counts as finished but is not compared with other jobs.
const isCompared = (state: JobState): boolean => isTerminal(state) && state !== 'completed';

type RunName = Pick<Job, 'workspace' | 'ticket' | 'created_at'>;
export const sameRun = (a: RunName, b: RunName): boolean => a.workspace === b.workspace && a.ticket === b.ticket && a.created_at === b.created_at;

// The numbers of a job by which it can be unusual. An unknown cost counts as none.
export interface MeasuredJob extends RunName, Pick<Job, 'state' | 'updated_at' | 'iteration' | 'gate_tokens' | 'points'> {
  cost: JobCost;
}

// The number of jobs that it was compared with, their points when all have the same as the job, and what is
// usual where it is far above.
export interface Unusual {
  compared: number;
  points?: TaskPoints;
  cost?: number;
  tokens?: number;
  iterations?: number;
}

// The jobs that a job of a workspace is compared with, the one whose state changed last first.
export const comparedJobs = <T extends Pick<Job, 'state' | 'updated_at'>>(jobs: readonly T[]): T[] => jobs.filter((job) => isCompared(job.state)).sort((a, b) => b.updated_at.localeCompare(a.updated_at));

// The jobs of one workspace whose cost a comparison needs, in the order of comparedJobs: always the last of
// every size, and the last of each number of points, which sizes limits to its own. A job leaves itself
// out, so each time one more than the reference is taken.
export function jobsToMeasure<T extends Pick<Job, 'state' | 'updated_at' | 'points'>>(jobs: readonly T[], sizes?: ReadonlySet<TaskPoints | undefined>): T[] {
  const seen = new Map<TaskPoints, number>();
  return comparedJobs(jobs).filter(({ points }, index) => {
    if (points === undefined) {
      return index <= REFERENCE_JOBS;
    }
    const before = seen.get(points) ?? 0;
    seen.set(points, before + 1);
    return index <= REFERENCE_JOBS || (before <= REFERENCE_JOBS && (sizes === undefined || sizes.has(points)));
  });
}

// The last others of the job's points, or of every size when there are too few of them or it has no points.
function referenceOf(job: MeasuredJob, compared: readonly MeasuredJob[]): { jobs: MeasuredJob[]; points?: TaskPoints } {
  const others = compared.filter((other) => other.workspace === job.workspace && !sameRun(other, job));
  const { points } = job;
  const sized = points === undefined ? [] : others.filter((other) => other.points === points).slice(0, REFERENCE_JOBS);
  return points !== undefined && sized.length >= MIN_REFERENCE_JOBS ? { jobs: sized, points } : { jobs: others.slice(0, REFERENCE_JOBS) };
}

// Finds whether a job is unusual beside the last others among compared, which comparedJobs gives. A
// completed run is never unusual.
export function unusualJob(job: MeasuredJob, compared: readonly MeasuredJob[]): Unusual | undefined {
  const { jobs: reference, ...size } = referenceOf(job, compared);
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
  return Object.keys(usual).length === 0 ? undefined : { compared: reference.length, ...size, ...usual };
}
