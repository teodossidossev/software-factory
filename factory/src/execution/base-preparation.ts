// How a job's branch was brought onto its target, as the job's base_preparation events record it (src/job-events.ts): the
// rebase at Clean (commitEffect, through commitAndRebase's onBase) and after its conflict turn (MrPart.conflictIdle), and the
// merge of a landing's recovery (auto-land-recovery.ts). Each conflict file name is scrubbed on its own (scrubText); the
// Merge request screen shows them (src/dashboard-delivery.ts). Recording never fails the preparation: an event that cannot be
// written is logged.
import type { Job, JobStore } from '../jobs.js';
import { now } from '../jobs.js';
import type { BaseOutcome } from '../mr.js';
import { scrubText } from './auto-land.js';

// How the branch was brought onto the target: a rebase (Clean, the conflict turn) or a merge (a landing's recovery).
export type BaseMethod = 'rebase' | 'merge';

// Appends the job's base_preparation event: the method, the outcome's state, the landing's ID (null outside a landing) and the
// outcome's conflict files, each scrubbed. Never throws: a failed write is logged.
export async function recordBasePreparation(
  jobs: Pick<JobStore, 'appendEvent'>,
  job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>,
  method: BaseMethod,
  outcome: BaseOutcome,
  landingId: string | null,
  log: (line: string) => void = (line) => console.error(line),
): Promise<void> {
  try {
    await jobs.appendEvent(job.workspace, job.ticket, {
      ts: now(), iteration: job.iteration, type: 'base_preparation', method, state: outcome.state, landing_id: landingId, conflict_files: outcome.files.map((file) => scrubText(file)),
    });
  } catch (error) {
    log(`${job.workspace}/${job.ticket}: the base_preparation event could not be written: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// The continue of the conflict turn's rebase (MrPart.conflictIdle) recorded, no landing: done without a failure, failed with one,
// the conflict's files either way. The failure is handed back as it came.
export async function recordedContinue<T>(jobs: Pick<JobStore, 'appendEvent'>, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>, files: string[], failure: T | undefined): Promise<T | undefined> {
  await recordBasePreparation(jobs, job, 'rebase', failure === undefined ? { state: 'done', files } : { state: 'failed', files }, null);
  return failure;
}

// The recorder of the rebase at Clean, for commitAndRebase's onBase: no landing.
export function cleanRecorder(jobs: Pick<JobStore, 'appendEvent'>, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>): (outcome: BaseOutcome) => Promise<void> {
  return (outcome) => recordBasePreparation(jobs, job, 'rebase', outcome, null);
}
