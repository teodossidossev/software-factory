// Use eligible to decide whether to start. A plan forced after revision still shows a reason.
import { FactoryError } from './errors.js';
import { PLAN_APPROVAL_REQUIRED } from './plan-approval.js';
import type { QueueReads } from './queue-reads.js';
import type { QueueEntry } from './queue-store.js';

export type RevisionView =
  | { state: 'revising' }
  | { state: 'retry' }
  | { state: 'revised'; rounds: number; max: number }
  | { state: 'needs_blockers'; count: number }
  | { state: 'needs_majors'; count: number }
  | { state: 'failed' }
  | { state: 'sandbox' }
  | { state: 'waits'; row: string }
  | { state: 'forced'; rounds: number; majors: number };

// not_needed means there is no current check and the Task or workspace policy requires none.
export interface PlanCheck {
  state: 'ready' | 'not_ready' | 'failed' | 'checking' | 'none' | 'not_needed';
  blockers: number;
  majors: number;
  revision?: RevisionView;
}

export interface PlanStatus {
  eligible: boolean;
  reason: string | null;
}

export const PLAN_NOT_CHECKED = 'plan not checked';

export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

export function revisionReason(view: RevisionView): string {
  switch (view.state) {
    case 'revising':
      return 'plan revising';
    case 'retry':
      return 'plan revision retry pending';
    case 'revised':
      return `plan revised ${view.rounds}/${view.max}`;
    case 'needs_blockers':
      return `plan needs you: ${plural(view.count, 'blocker')}`;
    case 'needs_majors':
      return `plan needs you: ${plural(view.count, 'major')}`;
    case 'failed':
      return 'plan revision failed';
    case 'sandbox':
      return 'plan revision needs the sandbox';
    case 'waits':
      return view.row;
    case 'forced':
      return `forced after ${plural(view.rounds, 'revision')}: ${plural(view.majors, 'major')}`;
  }
}

export function planReason(plan: PlanCheck): string | null {
  switch (plan.state) {
    case 'ready':
    case 'not_needed':
      return null;
    case 'not_ready':
      return `plan not ready: ${plan.blockers} blocker, ${plan.majors} major`;
    case 'failed':
      return 'plan check failed';
    case 'checking':
      return 'plan being checked';
    case 'none':
      return PLAN_NOT_CHECKED;
  }
}

// Revision state takes precedence over the Task check. Only a forced revision lets it start.
export function planStatus(plan: PlanCheck): PlanStatus {
  if (plan.revision !== undefined) {
    return { eligible: plan.revision.state === 'forced', reason: revisionReason(plan.revision) };
  }
  if (plan.state === 'ready' || plan.state === 'not_needed') {
    return { eligible: true, reason: null };
  }
  return { eligible: false, reason: planReason(plan) };
}

export type PlanCheckOf = (workspace: string, ticket: string, entry?: QueueEntry, reads?: QueueReads) => Promise<PlanCheck>;

// Treat a rejected plan read as an unchecked plan.
export async function planHold(planCheck: PlanCheckOf | undefined, entry: QueueEntry, reads?: QueueReads): Promise<PlanStatus> {
  if (entry.force === true || planCheck === undefined) {
    return { eligible: true, reason: null };
  }
  const plan = await planCheck(entry.workspace, entry.ticket, entry, reads).catch((error: unknown): PlanCheck => {
    if (!(error instanceof FactoryError)) {
      console.error(error);
    }
    return { state: 'none', blockers: 0, majors: 0 };
  });
  return planStatus(plan);
}

export const PLAN_APPROVAL_HOLD = 'plan approval required';
export const PLAN_UNAVAILABLE = 'plan unavailable';

// Queue views may share Task reads. Scheduling and force checks read the saved Task afresh.
// Reject with plan_approval_required if the saved Task lacks required approval.
export type PlanApprovalCheck = (workspace: string, ticket: string, reads?: QueueReads) => Promise<void>;

// Approval also gates manually forced entries.
export async function startHold(planApproval: PlanApprovalCheck | undefined, planCheck: PlanCheckOf | undefined, entry: QueueEntry, reads?: QueueReads): Promise<PlanStatus> {
  if (planApproval !== undefined) {
    const held = await planApproval(entry.workspace, entry.ticket, reads).then(() => undefined, (error: unknown) => {
      if (!(error instanceof FactoryError)) {
        console.error(error);
      }
      return error instanceof FactoryError && error.code === PLAN_APPROVAL_REQUIRED ? PLAN_APPROVAL_HOLD : PLAN_UNAVAILABLE;
    });
    if (held !== undefined) {
      return { eligible: false, reason: held };
    }
  }
  return planHold(planCheck, entry, reads);
}
