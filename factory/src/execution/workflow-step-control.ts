// Tells whether a job stands at a workspace's own step before the first published change.
// See ADR 0006, Before the first published change there is no Implementer.
import type { Job, JobStore } from '../jobs.js';
import { WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import { READ_ONLY_SCRUB } from '../workflow-checkpoint-budget.js';
import { OWN_STEP_HANDLER } from '../workflow-schema.js';
import { stepHandler } from './workflow-dispatch-adapters.js';

export async function atEarlyOwnStep(jobs: Pick<JobStore, 'dir'>, job: Job): Promise<boolean> {
  if (job.state === 'running_step' || job.paused?.from === 'running_step') {
    return true;
  }
  if (job.state !== 'needs_human') {
    return false;
  }
  // Only such a step stops with this code, so the answer needs no saved workflow.
  if (job.error?.code === 'own_step_failed') {
    return true;
  }
  if (job.iteration !== 0) {
    return false;
  }
  // The first Implementer turn also stands in iteration 0, at a step with another handler.
  const store = new WorkflowCheckpointStore(jobs.dir(job.workspace, job.ticket), job, READ_ONLY_SCRUB);
  try {
    const checkpoint = await store.load();
    const snapshot = await store.snapshot();
    return checkpoint !== undefined && snapshot !== undefined && stepHandler(snapshot.payload.workflow, checkpoint.position.stepId) === OWN_STEP_HANDLER;
  } catch { // unreadable, malformed or mismatched checkpoint or snapshot: the stop keeps its row
    return false;
  }
}
