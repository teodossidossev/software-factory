// The plan check of a queued ticket as the run queue sees it (src/queue.ts): PlanCheck,
// PLAN_NOT_CHECKED, planReason, planStatus and planHold, with startHold, the plan approval before
// them. Whether a plan lets its entry start
// (eligible) and what its row says (reason) are apart: a plan the factory's revision forced after its
// last round starts and still says why.
import { FactoryError } from './errors.js';
import { PLAN_APPROVAL_REQUIRED } from './plan-approval.js';
import type { QueueReads } from './queue-reads.js';
import type { QueueEntry } from './queue-store.js';

// The factory's plan revision of a queued ticket as its row shows it (src/plan-revision.ts):
// revising (a revision runs), retry (the first failure, tried again later), revised (round N of R
// saved or kept, its re-check awaited), needs_blockers and needs_majors (held for the user: the rounds
// are spent, or the plan is approved), failed (two failures), sandbox (no sandbox to revise in), forced
// (after the last round a plan held only by majors starts).
export type RevisionView =
  | { state: 'revising' }
  | { state: 'retry' }
  | { state: 'revised'; rounds: number; max: number }
  | { state: 'needs_blockers'; count: number }
  | { state: 'needs_majors'; count: number }
  | { state: 'failed' }
  | { state: 'sandbox' }
  | { state: 'forced'; rounds: number; majors: number };

// The Task check of a queued ticket's current Task file: ready, not_ready, failed, checking
// (pending or running), none, or not_needed (no check of this version, and checkNeed says
// it needs none), with its blocker and major counts; revision: the factory's plan revision of it,
// when one applies.
export interface PlanCheck {
  state: 'ready' | 'not_ready' | 'failed' | 'checking' | 'none' | 'not_needed';
  blockers: number;
  majors: number;
  revision?: RevisionView;
}

// Whether a plan lets its entry start, and why it does not or why it starts anyway (null: nothing to
// say).
export interface PlanStatus {
  eligible: boolean;
  reason: string | null;
}

// The reason of a plan with no check of its current Task file; a pass asks for its check.
export const PLAN_NOT_CHECKED = 'plan not checked';

// "1 blocker", "2 blockers".
export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

// What a row says of the factory's plan revision.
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
    case 'forced':
      return `forced after ${plural(view.rounds, 'revision')}: ${plural(view.majors, 'major')}`;
  }
}

// Why the scheduler skips a queued ticket for its plan, as its card says it; null when ready or not
// needed.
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

// Whether the plan lets its entry start and what its row says: a forced revision starts, saying so;
// any other revision view holds with its reason, whatever the check says (a round's re-check is
// awaited over a stale ready or a not needed plan); without one a ready or not needed plan starts and
// any other holds with planReason's.
export function planStatus(plan: PlanCheck): PlanStatus {
  if (plan.revision !== undefined) {
    return { eligible: plan.revision.state === 'forced', reason: revisionReason(plan.revision) };
  }
  if (plan.state === 'ready' || plan.state === 'not_needed') {
    return { eligible: true, reason: null };
  }
  return { eligible: false, reason: planReason(plan) };
}

// The run queue's plan check of a queued ticket, given its entry; in a view, with the look's shared
// reads (src/queue-reads.ts), which the scheduler's pass never gives.
export type PlanCheckOf = (workspace: string, ticket: string, entry?: QueueEntry, reads?: QueueReads) => Promise<PlanCheck>;

// Whether the entry's plan lets it start and what its row says: a manually forced entry and a queue
// without a plan check start, saying nothing; else planStatus of its plan check (given the entry and
// reads). A plan check that fails counts as not checked.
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

// The reasons of an entry held by its plan approval, before its plan check: the approval its
// workspace requires is missing or its History cannot be read (plan_approval_required), or the
// approval could not be checked otherwise (no Task file to read, a workflow the loader refuses).
export const PLAN_APPROVAL_HOLD = 'plan approval required';
export const PLAN_UNAVAILABLE = 'plan unavailable';

// The plan approval a queued ticket's start needs (src/plan-approval.ts checkPlanApproval on its saved
// Task file): resolves when it may start, rejects with plan_approval_required when not. reads: a
// view's shared reads, whose Task text it may check for the row it shows; without them (the
// scheduler's pass, a force) it reads the saved Task file afresh.
export type PlanApprovalCheck = (workspace: string, ticket: string, reads?: QueueReads) => Promise<void>;

// Whether the entry may start and what its row says: its plan approval first (planApproval; none adds
// no approval hold), for a forced entry and in a queue without a plan check too, then planHold; reads:
// a view's shared reads, given to both.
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
