// The delivery builtins both engines share (ADR 0006, Snapshot and restart: delivery goes the
// classic way on both): the commit and rebase at Clean, the hand-over to the user's checkout and the
// push, each one attempt with its own unified result (src/review-results.ts, DeliveryResult) in the
// job's directory (src/review-result-store.ts, recordDeliveryResult). An attempt has an id and a
// start; the classic engine opens it where the step begins, a caller may supply its own. An attempt
// is settled once, under the operation lock: the job is read again and, unless it is still the job
// and the iteration the attempt began on (created_at and iteration), nothing is written and nothing
// logged. A result that cannot be written logs resultGapLine once; the classic outcome stands either
// way. No checkpoint, intent, receipt or probe: an interrupted delivery goes the classic way.
import type { Job, JobStore } from '../jobs.js';
import { now } from '../jobs.js';
import { commitAndRebase, commitOnPushedBranch, isUnreviewedReport, type MrFailure, type Prepared } from '../mr.js';
import type { Workspace } from '../registry.js';
import { type DeliveryResultRef, recordDeliveryResult, resultGapLine } from '../review-result-store.js';
import { attemptId, type DeliveryOutcome, deliveryResult, type DeliveryStep } from '../review-results.js';
import { cleanRecorder } from './base-preparation.js';
// The conflict turn's continue records through it too (MrPart.conflictIdle).
export { recordedContinue } from './base-preparation.js';
import type { MrContent, MrOutcome } from './dto.js';
import type { HandoverPart } from './handover-steps.js';
import type { MrPart } from './mr-steps.js';
import type { LockPort } from './ports.js';

// One delivery attempt: its id (attemptId of its start) and its start (ISO UTC).
export interface DeliveryAttempt {
  id: string;
  startedAt: string;
}

// The job and the iteration an attempt began on, which its settlement matches.
export type DeliveryOrigin = Pick<Job, 'workspace' | 'ticket' | 'created_at' | 'iteration'>;

// A new attempt that starts at startedAt (now by default).
export function openAttempt(startedAt: string = now()): DeliveryAttempt {
  return { id: attemptId(startedAt), startedAt };
}

// Settles the attempt of step that began on origin with outcome: its result written into the job's
// directory, its seconds through now. Nothing is written or logged when the job is gone, unreadable
// or not the one the attempt began on (another created_at or iteration); a write that fails logs
// resultGapLine once. Returns the result's reference when written. Never throws. Only under the
// operation lock.
export async function settleDelivery(jobs: JobStore, origin: DeliveryOrigin, step: DeliveryStep, attempt: DeliveryAttempt, outcome: DeliveryOutcome, log: (line: string) => void = (line) => console.error(line)): Promise<DeliveryResultRef | undefined> {
  const endedAt = now();
  const current = await jobs.read(origin.workspace, origin.ticket).catch(() => undefined);
  if (current === undefined || current.created_at !== origin.created_at || current.iteration !== origin.iteration) {
    return undefined;
  }
  const ref = await recordDeliveryResult(jobs.dir(origin.workspace, origin.ticket), deliveryResult(step, origin.iteration, outcome, { startedAt: attempt.startedAt, endedAt }, attempt.id));
  if (ref === undefined) {
    log(resultGapLine(origin, step));
  }
  return ref;
}

// How the commit and rebase at Clean ended (mr.ts's Prepared); an unreviewed change also says
// whether the iteration it would commit was itself published by MR preparation (repeated: the job
// then stops for the user instead of going back to review).
export type CommitEffectResult = Exclude<Prepared, { kind: 'unreviewed' }> | (Extract<Prepared, { kind: 'unreviewed' }> & { repeated: boolean });

// The commit attempt's outcome: ready passes; nothing to commit, a failed rebase, any other failure
// and a first unreviewed change (back to review) fail; a repeated unreviewed change and a conflict
// (the conflict turn) need the user.
export function commitOutcome(result: CommitEffectResult): DeliveryOutcome {
  switch (result.kind) {
    case 'ready':
      return { status: 'pass', reason: null };
    case 'conflict':
      return { status: 'needs_human', reason: 'rebase conflict' };
    case 'unreviewed':
      return { status: result.repeated ? 'needs_human' : 'fail', reason: 'unreviewed change' };
    case 'failed':
      return { status: 'fail', reason: result.failure.code === 'mr_empty' ? 'commit empty' : result.failure.code === 'mr_rebase_failed' ? 'rebase failed' : 'commit failed' };
  }
}

// The commit and rebase at Clean (mr.ts's commitAndRebase, as it is) under the workspace's Git
// lock, as one commit attempt: attempt, or one opened at entry. Settled at once (a conflict at its
// detection, before the conflict turn; an unreviewed change before its iteration is published); a
// failure inside is settled as commit failed and thrown as it was. How the change was brought onto
// the target is recorded as the job's base_preparation event (base-preparation.ts: a rebase outside
// a landing), unless input names its own onBase. Only under the operation lock.
export async function commitEffect(jobs: JobStore, locks: Pick<LockPort, 'gitLocked'>, job: Job, cwd: string, input: Parameters<typeof commitAndRebase>[1], attempt?: DeliveryAttempt): Promise<CommitEffectResult> {
  const own = attempt ?? openAttempt();
  let result: CommitEffectResult;
  try {
    const prepared = await locks.gitLocked(job.workspace, () => commitAndRebase(cwd, { ...input, onBase: input.onBase ?? cleanRecorder(jobs, job) }));
    result = prepared.kind === 'unreviewed' ? { ...prepared, repeated: isUnreviewedReport((await jobs.readIteration(job.workspace, job.ticket, job.iteration)).report) } : prepared;
  } catch (error) {
    await settleDelivery(jobs, job, 'commit', own, { status: 'fail', reason: 'commit failed' });
    throw error;
  }
  await settleDelivery(jobs, job, 'commit', own, commitOutcome(result));
  return result;
}

// The Clean commit of a recovered pushed branch (mr.ts's commitOnPushedBranch: one commit on top of
// the recovery's merge, no rebase) as one commit attempt, settled as commitEffect settles its own: a
// first push uses commitEffect; only a branch the automatic landing recovers comes here.
export async function recoveryCommitEffect(jobs: JobStore, locks: Pick<LockPort, 'gitLocked'>, job: Job, cwd: string, input: Parameters<typeof commitOnPushedBranch>[1], attempt?: DeliveryAttempt): Promise<CommitEffectResult> {
  const own = attempt ?? openAttempt();
  let result: CommitEffectResult;
  try {
    const prepared = await locks.gitLocked(job.workspace, () => commitOnPushedBranch(cwd, input));
    result = prepared.kind === 'unreviewed' ? { ...prepared, repeated: isUnreviewedReport((await jobs.readIteration(job.workspace, job.ticket, job.iteration)).report) } : prepared;
  } catch (error) {
    await settleDelivery(jobs, job, 'commit', own, { status: 'fail', reason: 'commit failed' });
    throw error;
  }
  await settleDelivery(jobs, job, 'commit', own, commitOutcome(result));
  return result;
}

// The refusals of a hand-over that leave the checkout to the user (checkout_dirty, checkout_busy,
// config_locked, handover_refused); handover_mismatch is a hand-over the factory undid.
const HANDOVER_REFUSALS: readonly string[] = ['checkout_dirty', 'checkout_busy', 'config_locked', 'handover_refused'];

// The hand-over attempt's outcome from its refusal's code (none: it passed).
export function handoverOutcome(code: string | undefined): DeliveryOutcome {
  if (code === undefined) {
    return { status: 'pass', reason: null };
  }
  if (code === 'handover_mismatch') {
    return { status: 'fail', reason: 'handover undone' };
  }
  return HANDOVER_REFUSALS.includes(code) ? { status: 'needs_human', reason: 'handover refused' } : { status: 'fail', reason: 'handover failed' };
}

// The hand-over of a prepared job (HandoverPart.handOver) as the attempt given, which it records.
export function handoverEffect(part: Pick<HandoverPart, 'handOver'>, job: Job, workspace: Workspace, content: MrContent, attempt: DeliveryAttempt): ReturnType<HandoverPart['handOver']> {
  return part.handOver(job, workspace, content, attempt);
}

// The push attempt's outcome from pushBranch's failure (none: sent): a protected branch is refused
// for the user, a send or Git LFS failure fails.
export function pushOutcome(failure: MrFailure | undefined): DeliveryOutcome {
  if (failure === undefined) {
    return { status: 'pass', reason: null };
  }
  return failure.code === 'mr_push_protected' ? { status: 'needs_human', reason: 'push refused' } : { status: 'fail', reason: 'push failed' };
}

// What a push is asked as: approve (asIs: a tip edited by hand is pushed as it is) or sf mr create
// from ready_for_human_review (the push, then the merge request).
export type PushRequest = { kind: 'approve'; asIs: boolean } | { kind: 'create_mr' };

// The user's explicit approval of a push: the run (the job's created_at) and the exact commit (its
// full OID) it sends.
export interface PushApproval {
  run: string;
  oid: string;
}

// What a caller of the push hands MrPart: the job it began on (its origin), its attempt, and the
// approval it carries (absent: the request's own, as MrPart read it when it was asked).
export interface PushDelivery {
  job: Job;
  attempt: DeliveryAttempt;
  approval?: PushApproval;
}

// The push of the job (MrPart.approve or MrPart.createMergeRequest) as the attempt given, with the
// user's explicit approval of the run and commit (MrPart's #prepareApprovedPush checks it under the
// lock; absent: the approval of the request as MrPart reads it when asked; the guarded push builtin
// always gives one): refused with invalid_state once the runner has settled when the job is no
// longer the one given (another created_at or iteration); every refusal before the send records nothing.
export function pushEffect(part: Pick<MrPart, 'approve' | 'createMergeRequest'>, job: Job, request: PushRequest, attempt: DeliveryAttempt, approval?: PushApproval): Promise<MrOutcome> {
  const delivery: PushDelivery = { job, attempt, ...(approval !== undefined ? { approval } : {}) };
  return request.kind === 'approve' ? part.approve(job.workspace, job.ticket, request.asIs, delivery) : part.createMergeRequest(job.workspace, job.ticket, delivery);
}
