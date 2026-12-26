// The stop codes and the refusals of the job lifecycle: the
// codes sf accept and sf retry take on, the errors more than one part throws, and the stops
// of a cut-off MR preparation.
import { FactoryError } from '../errors.js';
import { internalError } from '../http.js';
import type { Job } from '../jobs.js';
import { codesWith, GUARDED_RETRY_STOPS, storedCodesWithAction } from '../stops.js';

// The codes of a job the gate handed to the user, which sf accept may take on to MR preparation
// (src/stops.ts, the gate group).
export const GATE_OVERRIDE_CODES: readonly string[] = codesWith('gate');

// The ledger's stops that sf accept takes on as well, with a clean Claude review.
export const LEDGER_ACCEPT_CODES: readonly string[] = codesWith('ledger');

// The needs_human codes of a transient stop of MR preparation after the deciding clean verdict and
// before the branch is prepared: sf retry runs MR preparation again, without a new review. Not
// after a conflict turn (mr_conflict_turn): its resolution is code no reviewer saw. Every code of a
// row with a Retry in src/stops.ts, aliases included: the guard's stops of MR preparation too (after
// a "!" line in guard-terms.txt, for example), a test command that could not run, and a part
// whose ticket it builds on has no prepared commit (src/builds-on.ts). The order is
// the one sf retry names them in; a code it does not name goes last.
const RETRY_ORDER: readonly string[] = [
  'fetch_failed', 'mr_serve_restarted', 'mr_interrupted', 'mr_commit_failed', 'mr_rebase_failed', 'mr_failed', 'guard_hit', 'guard_terms_invalid', 'guard_failed', 'tests_unavailable', 'builds_on_not_ready',
];
// The guarded workflow stops (GUARDED_RETRY_STOPS) are not among them: their Retry is the workflow's.
const retryRank = (code: string): number => (RETRY_ORDER.includes(code) ? RETRY_ORDER.indexOf(code) : RETRY_ORDER.length);
export const MR_RETRY_CODES: readonly string[] = storedCodesWithAction('retry').filter((code) => !GUARDED_RETRY_STOPS.includes(code)).sort((a, b) => retryRank(a) - retryRank(b));

// The refusal of a Retry after MR preparation published a change that no reviewer saw (mr_conflict_turn).
export const RETRY_NEEDS_REVIEW = 'The MR preparation published a change that no reviewer saw; tell the Implementer to go on (the iteration is reviewed again).';

const CUT_PREPARATION = {
  mr_interrupted: 'The job was paused while its MR was being prepared; ',
  mr_serve_restarted: 'sf serve restarted and the runner of the job had ended during MR preparation; ',
} as const;

// The stop of a job whose MR preparation was cut off, by a pause (control.ts) or with its runner
// (start.ts), and what takes it on: no Retry after a conflict turn, as MR_RETRY_CODES says.
export function cutPreparation(job: Pick<Job, 'workspace' | 'ticket' | 'mr_conflict_turn'>, code: keyof typeof CUT_PREPARATION): { code: string; message: string } {
  const retry = job.mr_conflict_turn ? '' : `sf retry ${job.workspace} ${job.ticket} (the MR is prepared again, without a new review) or with `;
  return { code, message: `${CUT_PREPARATION[code]}go on with ${retry}sf say (its iteration is reviewed again and a clean verdict prepares the branch again), or abort or reset the job.` };
}

// An error as an outcome's {code, message}; anything but a FactoryError is logged and kept generic.
export function mrFailure(error: unknown): { code: string; message: string } {
  if (error instanceof FactoryError) {
    return { code: error.code, message: error.message };
  }
  console.error(error);
  return internalError('The merge request failed inside the factory.');
}

// The refusal of an action a handed-over job does not take before Take it back.
function handedOverError(job: Job): FactoryError {
  return new FactoryError('handed_over', `${job.ticket} is in your checkout on ${job.branch}; take it back first.`);
}

// The refusal of the actions that need the branch back from the user's checkout: a
// handed-over job, or one whose hand-over step was cut off and waits for recover().
export function checkNotInCheckout(job: Job): void {
  if (job.state === 'handed_over') {
    throw handedOverError(job);
  }
  if (job.handover !== undefined && job.handover.step !== null) {
    throw cutOffError(job, job.handover.step);
  }
}

// The refusal of an action on a job whose hand-over step was cut off: recover() repairs it.
export function cutOffError(job: Job, step: string): FactoryError {
  return new FactoryError('invalid_state', `A step of the hand-over of ${job.workspace}/${job.ticket} (${step}) was cut off; sf serve repairs it when it starts again.`);
}
