// Record how the job branch was brought onto its target. A failed event write is logged.
import type { Job, JobStore } from '../jobs.js';
import { now } from '../jobs.js';
import type { BaseOutcome } from '../mr.js';
import { scrubText } from './auto-land.js';

export type BaseMethod = 'rebase' | 'merge';

// Redact each conflict path separately before persisting it in the event log.
// A null landing ID means preparation outside an automatic landing. A failed write is nonfatal.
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

export function cleanRecorder(jobs: Pick<JobStore, 'appendEvent'>, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>): (outcome: BaseOutcome) => Promise<void> {
  return (outcome) => recordBasePreparation(jobs, job, 'rebase', outcome, null);
}
