// sf serve's side of a workflow job's pickup (StartPart's recover and ensureResumable): servePickup,
// before the classic handling, and workflowReplay, whether a running job with no runner goes to a
// runner that replays its checkpoint. The runner's own pickup is WorkflowRecovery.recover
// (src/execution/workflow-dispatch-recovery.ts).
import { FactoryError } from '../errors.js';
import type { Job } from '../jobs.js';
import type { LedgerEntry } from '../ledger.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { hookStopOf } from '../workflow-hook-checkpoint.js';
import { readVerifiedSnapshot } from '../workflow-snapshot.js';
import { jobEngine, phaseOf, runEngine } from './workflow-dispatch.js';
import { isDeliveryStep, type ReplayContinuation } from './workflow-dispatch-adapters.js';
import { implementerStep, PICKUP_STATES, RECOVERY_INVALID, stopInvalidRecovery, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { pickUpHeld, restoreDecisionHold } from './workflow-decisions.js';
import { publishHookStop } from './workflow-hook-holds.js';
import { pinDelivery } from './workflow-pin.js';
import type { Admit } from './workflow-batch-admission.js';
import { conflictPickup, conflictRecorded } from './workflow-commit-conflict.js';
import { tryLock } from '../pid-lock.js';
import { lockPath } from '../runner.js';

// The classic turn of a working job sent again, as Resume sends it: session resume, "Continue where
// you stopped." on the job's session; fresh, a new session with the turn's prompt (the job's rules
// and findings first; the first prompt at iteration 0). Nothing when a turn of the job runs in this
// process; else replace (the interrupted attempt replaced in the checkpoint) first. Only under the
// operation lock.
export type Resend = (job: Job, replace: () => Promise<void>, session: 'resume' | 'fresh') => Promise<void>;

// The classic entry points the runner's pickup replays a workflow job's interrupted step with: the
// turn sent again (resend); MR preparation from its first step not settled (MrPart.replayPreparation);
// a turn's applied decision whose publication was cut off: the job to awaiting_review and its review
// round (republishTurn). Each only under the operation lock, in the runner.
export interface ReplayAdapters {
  resend?: Resend;
  // captureSince: the preparation's or the capture's attempt began then; fresh: the e2e run goes again whatever its record says.
  replayPreparation?: (job: Job, captureSince?: string, fresh?: 'e2e') => Promise<void>;
  // The paired screenshots or the evidence check after them: the MR draft validated again, the walk on from the cursor (MrPart.replayVisual).
  replayVisual?: (job: Job) => Promise<void>;
  republishTurn?: (job: Job) => Promise<void>;
  // A check's Fix decision applied, its Fix turn never sent: the classic Tests or E2E Fix.
  replayCheckFix?: (job: Job) => Promise<void>;
  // The classic going on after a decision's settlement (TurnsPart.goOn), under the lock; admit: a batched Yes's admission, also at its replay (workflow-batch-admission.ts).
  goOn?: (job: Job, ledger: LedgerEntry[]) => Promise<unknown>;
  admit?: Admit;
  // An open continuation's classic handler run again (pickUpContinuations), outside the lock.
  replay?: ReplayContinuation;
  // A consumed decision's classic route run again: its native command, pinned, in its journal (resumeDecisions), outside the lock.
  replayClassic?: (job: Job, key: string, kind: 'accept' | 'simplify' | 'retry') => Promise<unknown>;
  // The last review's triage carried out (workflow-last-review-triage.ts): a selection's Fix from the stop (TurnsPart.fix) and a
  // dismissal's MR preparation resumed up to its commit (MrPart.replayPreparation), under the lock.
  triageFix?: (job: Job, content: string, byUser: boolean) => Promise<unknown>;
  resumePrecommit?: (job: Job) => Promise<unknown>;
}

// sf serve's pickup of a workflow job at its start or catch-up (StartPart's recover and
// ensureResumable), before the classic handling: a job a live runner owns is left alone, and so is a
// classic one; one whose rebase conflict record at Commit is left behind stops at once, in any state
// (src/execution/workflow-commit-conflict.ts's conflictPickup); a paused or parked one (validated on Resume or the reset) and one not running; a
// running one whose recovery data is invalid stops (undefined: handled). Otherwise the job the
// classic handling goes on with, since the classic parts run the steps: a valid job's mirror of its
// checkpoint's superseded that a crash lost is repaired; a failed hook's durable stop is published
// (a hold staged with it, or the native hook_failed) before anything else is replayed; an
// interrupted MR preparation (mr_serve_restarted) and a cut-off hand-over (its repair, whatever the
// recovery data says) are pinned first (delivery); a working job whose turn died needs the user
// (serve_restarted); a job awaiting review gets a runner, which recovers the workflow when it takes
// the lock, under startRunners false at the catch-up. Only under the operation lock.
export async function servePickup(ports: WorkflowPorts, job: Job, owned: boolean): Promise<Job | undefined> {
  if (owned || runEngine(ports.settings.engine ?? jobEngine, job) !== 'workflow') {
    return job;
  }
  // A rebase conflict's rollback record at Commit left behind: the recovery stop, record and worktree kept, before any pin or replay.
  const conflict = await servedConflict(ports, job);
  if (conflict !== 'none') {
    return conflict === 'stopped' ? undefined : job;
  }
  if (job.handover !== undefined && job.handover.step !== null) {
    return pinDelivery(ports, job);
  }
  if (job.state === 'needs_human') {
    return pickUpHeld(ports, job);
  }
  if (!PICKUP_STATES.includes(job.state)) {
    return job;
  }
  let checkpoint: WorkflowCheckpointV1 | undefined;
  try {
    ({ checkpoint } = await validateRecovery(ports, job));
  } catch (error) {
    if (!(error instanceof FactoryError) || error.code !== RECOVERY_INVALID) {
      throw error;
    }
    await stopInvalidRecovery(ports, job);
    return undefined;
  }
  if (checkpoint?.superseded !== undefined) {
    const mirrored: Job = { ...job, workflow_superseded: checkpoint.superseded };
    if (job.workflow_superseded === undefined) {
      await ports.store.jobs.write(mirrored);
    }
    return mirrored;
  }
  if (checkpoint !== undefined && hookStopOf(checkpoint) !== undefined) { // a failed hook holds the run before any hold, classic stop or pin
    return publishHookStop(ports, job);
  }
  if (checkpoint !== undefined && (await restoreDecisionHold(ports, job, checkpoint, false))) { // a staged request holds before any classic stop or pin
    return (await ports.store.jobs.read(job.workspace, job.ticket)) ?? job;
  }
  // Only an interrupted delivery step (commit, hand-over, push) goes the classic way, pinned; an
  // interrupted check or MR text turn is its runner's to replay (workflowReplay).
  const cursor = checkpoint?.position.stepId;
  const workflow = (await readVerifiedSnapshot(ports.store.jobs.dir(job.workspace, job.ticket)))?.payload.workflow;
  return job.state === 'preparing_mr' && cursor !== undefined && workflow !== undefined && isDeliveryStep(workflow, cursor) ? pinDelivery(ports, job) : job;
}

// sf serve's side of conflictPickup: a job whose folder holds a conflict record is stopped as the owner of its runner lock
// (the checkpoint is the runner's), the job read again under it (still the same run); a lock a live runner holds leaves
// the job to that runner's own pickup (owned). none: no record.
async function servedConflict(ports: WorkflowPorts, job: Job): Promise<'none' | 'stopped' | 'owned'> {
  const dir = ports.store.jobs.dir(job.workspace, job.ticket);
  if (!(await conflictRecorded(dir))) {
    return 'none';
  }
  const taken = await tryLock(lockPath(dir));
  if ('owner' in taken) {
    return 'owned';
  }
  try {
    const current = await ports.store.jobs.read(job.workspace, job.ticket);
    return current !== undefined && current.created_at === job.created_at && (await conflictPickup(ports, current)) ? 'stopped' : 'none';
  } finally {
    await taken.held.release();
  }
}

// Whether sf serve hands a working or preparing_mr job with no runner to a runner that replays it,
// instead of the classic serve_restarted or mr_serve_restarted: a workflow run, not pinned, whose
// recovery data is valid and whose cursor's attempt did not complete: an Implementer step (implement
// or fix), the review round a turn's applied decision began (its publication cut off), MR
// preparation's group (a check or the MR text turn); or the initial run whose first turn still waits
// at the queue's head (no checkpoint yet: the runner takes the turn). An interrupted delivery step is
// never replayed (servePickup pins it), nor a run a failed hook stopped (servePickup publishes its stop).
// Only under the operation lock.
export async function workflowReplay(ports: WorkflowPorts, job: Job): Promise<boolean> {
  if ((job.state !== 'working' && job.state !== 'preparing_mr') || job.workflow_superseded !== undefined || runEngine(ports.settings.engine ?? jobEngine, job) !== 'workflow') {
    return false;
  }
  const recovery = await validateRecovery(ports, job).catch(() => undefined);
  if (recovery !== undefined && recovery.checkpoint === undefined) {
    // The initial working run whose first turn waits at the queue's head (validateRecovery's rule).
    return true;
  }
  const checkpoint = recovery?.checkpoint;
  if (checkpoint === undefined || checkpoint.superseded !== undefined || hookStopOf(checkpoint) !== undefined) {
    return false;
  }
  const workflow = recovery!.snapshot.payload.workflow;
  const cursor = checkpoint.position.stepId;
  const attempt = checkpoint.position.attempt;
  if (attempt === null || checkpoint.attempts[attempt]?.disposition === 'completed') {
    // A decision still to apply or whose next attempt was never begun (the gate or the runner cut
    // off): the runner's recovery applies it and begins that attempt; never at a delivery step.
    return !isDeliveryStep(workflow, cursor);
  }
  if (job.state === 'preparing_mr') {
    // A check or the MR text turn of MR preparation, the last review or the evidence check a gate was
    // completing, a check's Fix decision whose Fix turn was never sent; never a delivery step.
    return !isDeliveryStep(workflow, cursor);
  }
  // A turn that did not end, or a turn's decision (the review round) whose publication was cut off.
  return implementerStep(workflow, cursor) || phaseOf(workflow, cursor) === 'awaiting_review';
}
