// Shared job lifecycle errors and stop codes for sf accept and sf retry.
import { FactoryError } from '../errors.js';
import { internalError } from '../http.js';
import type { Job } from '../jobs.js';
import { codesWith, GUARDED_RETRY_STOPS, OWN_STEP_STOPS, storedCodesWithAction } from '../stops.js';

export const GATE_OVERRIDE_CODES: readonly string[] = codesWith('gate');

// Accepting a ledger stop requires a clean verdict when Claude review is enabled.
export const LEDGER_ACCEPT_CODES: readonly string[] = codesWith('ledger');

// Keep the order used in the Retry refusal. Unlisted codes follow.
const RETRY_ORDER: readonly string[] = [
  'fetch_failed', 'mr_serve_restarted', 'mr_interrupted', 'mr_commit_failed', 'mr_rebase_failed', 'mr_failed', 'guard_hit', 'guard_terms_invalid', 'guard_failed', 'tests_unavailable', 'builds_on_not_ready',
];
const retryRank = (code: string): number => (RETRY_ORDER.includes(code) ? RETRY_ORDER.indexOf(code) : RETRY_ORDER.length);
// Include stored aliases. Workflow steps and guarded stops have their own Retry paths.
export const MR_RETRY_CODES: readonly string[] = storedCodesWithAction('retry').filter((code) => !OWN_STEP_STOPS.includes(code) && !GUARDED_RETRY_STOPS.includes(code)).sort((a, b) => retryRank(a) - retryRank(b));

export const RETRY_NEEDS_REVIEW = 'The MR preparation published a change that no reviewer saw; tell the Implementer to go on (the iteration is reviewed again).';

const CUT_PREPARATION = {
  mr_interrupted: 'The job was paused while its MR was being prepared; ',
  mr_serve_restarted: 'sf serve restarted and the runner of the job had ended during MR preparation; ',
} as const;

// A conflict turn requires a new review because it can publish unreviewed changes.
export function cutPreparation(job: Pick<Job, 'workspace' | 'ticket' | 'mr_conflict_turn'>, code: keyof typeof CUT_PREPARATION): { code: string; message: string } {
  const retry = job.mr_conflict_turn ? '' : `sf retry ${job.workspace} ${job.ticket} (the MR is prepared again, without a new review) or with `;
  return { code, message: `${CUT_PREPARATION[code]}go on with ${retry}sf say (its iteration is reviewed again and a clean verdict prepares the branch again), or abort or reset the job.` };
}

// Log unexpected errors locally and keep their details out of the reply.
export function mrFailure(error: unknown): { code: string; message: string } {
  if (error instanceof FactoryError) {
    return { code: error.code, message: error.message };
  }
  console.error(error);
  return internalError('The merge request failed inside the factory.');
}

function handedOverError(job: Job): FactoryError {
  return new FactoryError('handed_over', `${job.ticket} is in your checkout on ${job.branch}; take it back first.`);
}

// Block operations that need the branch back, including when hand-over was interrupted.
// Startup attempts to repair the hand-over if no runner owns the job.
export function checkNotInCheckout(job: Job): void {
  if (job.state === 'handed_over') {
    throw handedOverError(job);
  }
  if (job.handover !== undefined && job.handover.step !== null) {
    throw cutOffError(job, job.handover.step);
  }
}

export function cutOffError(job: Job, step: string): FactoryError {
  return new FactoryError('invalid_state', `A step of the hand-over of ${job.workspace}/${job.ticket} (${step}) was cut off; sf serve repairs it when it starts again.`);
}
