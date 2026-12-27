// What a visit of an own step left, read from the saved result that its attempt is bound to.
import type { Job, JobStore } from '../jobs.js';
import { readBoundResult } from '../review-result-store.js';
import type { ReviewResult } from '../review-results.js';
import type { AttemptRecord, WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { own } from '../workflow-conditions.js';
import { answersVisit } from './workflow-gate-reads.js';

// A binding proves an answer only as far as the same result would answer the visit unbound.
export async function boundResult(jobs: JobStore, job: Job, visit: string, attempt: AttemptRecord): Promise<ReviewResult | undefined> {
  const { stepId, adapterAttempt, resultRef, own_launch: launch } = attempt;
  const result = resultRef === undefined ? undefined : await readBoundResult(jobs.dir(job.workspace, job.ticket), resultRef);
  return result?.step === 'skill' && result.step_id === stepId && result.iteration === (launch?.iteration ?? job.iteration) && result.attempt === adapterAttempt
    && answersVisit(result, attempt, visit) ? result : undefined;
}

// The latest result of each step, by the step's ID. One that cannot be read is left out.
export async function latestResults(jobs: JobStore, job: Job, { attempts, results }: Pick<WorkflowCheckpointV1, 'attempts' | 'results'>): Promise<ReadonlyMap<string, ReviewResult>> {
  const latest = new Map<string, ReviewResult>();
  for (const [visit, attempt] of Object.entries(attempts)) {
    const saved = own(results, attempt.stepId)?.attempt === visit ? await boundResult(jobs, job, visit, attempt) : undefined;
    if (saved !== undefined) {
      latest.set(attempt.stepId, saved);
    }
  }
  return latest;
}
