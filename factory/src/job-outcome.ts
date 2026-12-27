// How and when a run finished. Stats and the Digest read a completion from here, so both put it on
// the same moment.
import type { Job } from './jobs.js';
import { localTime } from './local-time.js';

export type FinishOutcome = 'pushed' | 'completed' | 'aborted' | 'failed';

export interface JobFinish {
  outcome: FinishOutcome;
  at: string;
}

// The times of the run's first push and first completion in its event log. Null: none was read.
export interface FinishMarks {
  pushed: string | null;
  completed: string | null;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

// The time of an event that marks a completion. Undefined for every other record.
export function completionTime(record: unknown): string | undefined {
  if (!isObject(record) || record.type !== undefined || typeof record.iteration !== 'number' || !isObject(record.state) || record.state.to !== 'completed') {
    return undefined;
  }
  return typeof record.ts === 'string' && localTime(record.ts) !== undefined ? record.ts : undefined;
}

// Undefined: the run is open and was never pushed. A run that was pushed keeps its first push, whatever
// a later landing recovery did. A completed run whose mark cannot be read ended at its last update.
export function jobFinish(job: Pick<Job, 'state' | 'updated_at'>, marks: FinishMarks): JobFinish | undefined {
  if (job.state === 'completed') {
    return { outcome: 'completed', at: marks.completed ?? job.updated_at };
  }
  if (marks.pushed !== null) {
    return { outcome: 'pushed', at: marks.pushed };
  }
  return job.state === 'pushed' || job.state === 'aborted' || job.state === 'failed' ? { outcome: job.state, at: job.updated_at } : undefined;
}
