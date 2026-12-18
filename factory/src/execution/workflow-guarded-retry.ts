// The Retry of a guarded workflow step (src/execution/workflow-guarded-decisions.ts's typed stops:
// a command's sandbox refusal, a protected path that changed, a command that could not run, a
// builtin without its capability), in the job's runner, under the job's lock and the checkpoint's
// owner: never sf retry's classic MR preparation (src/execution/errors.ts's MR_RETRY_CODES leaves
// these stops out) and never a command edge that would pin the run to classic. Both ways in reach it:
// the user's sf retry at the native stop (sf serve's request checks it with MrPart.checkRetryMr,
// which takes a guarded stop; the dispatch hands it to the runner's Retry, MrPart.retryMrInRunner,
// without evaluating a command), and a bound request's Retry, consumed under its resolution
// (consumeDecisionResolution, the decision's own checks and guardedProof first), whose classic route
// puts the job back at its saved stop and runs the same Retry.
//
// The Retry checks again, on the job as it is now (checkGuardedRetry, then guardedRetry): the stop (a
// typed stop of a workflow run not pinned to classic), the run (the runner's job), the snapshot
// (verified recovery data), the step (the frozen workflow still runs the check, at the cursor or as
// an active child of it), its attempt (none, or one without a result), no conflict turn since and the
// worktree. It then runs the held step once: its transition out of the stop is the one change a
// second Retry cannot repeat. A command's check runs again in MR preparation on the workflow, as a
// new launch with a policy built afresh and no earlier pass taken over (MrPart.replayPreparation with
// the check retried: fresh); a cancelled run that changed a protected file left no record, so MR
// preparation's unsettled checks run again; a builtin's stop runs MR preparation again (its Clean and
// the builtins after it).
//
// An after hook's hold outside a review round (workflow-dispatch-hooks.ts's completeHooked: its
// sandbox did not start, or it changed a protected path) leaves its step's attempt active with the
// original staged and its result bound: heldHook finds it in the checkpoint alone. A check (tests,
// e2e) runs again fresh and the MR text's turn runs again, each in a new attempt; any other step
// cannot run again without its earlier result, so its Retry and every message are refused
// (HELD_HOOK_REFUSAL: Restart or Abort).
import { FactoryError } from '../errors.js';
import type { Job, JobState } from '../jobs.js';
import type { RunnerRequest } from '../runner.js';
import { positionOf } from '../workflow-checkpoint.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { REVIEW_ROUND_GROUP } from '../workflow-review-input.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { type CommandHandler, commandPosition } from './workflow-command-launch.js';
import { stepHandler, usageKeysOf } from './workflow-dispatch-adapters.js';
import { RECOVERY_INVALID, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { atGuardedStop, BUILTIN_UNAVAILABLE, latestBuiltinRefusal, stoppedEvidence } from './workflow-guarded-decisions.js';

export { atGuardedStop };

// What the Retry runs with beside the workflow's ports: MR preparation's replay with a check run
// again, fresh (none: its unsettled checks run as they are).
export interface GuardedRetryPorts extends WorkflowPorts {
  replay(job: Job, check: CommandHandler | undefined): Promise<void>;
  // The paired screenshots captured again at the cursor's fresh attempt (MrPart.replayVisual); absent: no visual Retry.
  visual?(job: Job): Promise<void>;
  // The hand-over of a prepared job again (a refused hand-over's Retry), its state after it.
  handover(job: Job): Promise<Prepared>;
}

type Prepared = { state: JobState; iteration: number; branch: string };

// Whether a request is the guarded Retry of the job's stop.
export const guardedRetryAt = (job: Job, request: Pick<RunnerRequest, 'kind'>): boolean => request.kind === 'retry' && atGuardedStop(job);

// The state checks of a guarded Retry (sf serve and the runner): a guarded stop, no conflict turn
// whose change no reviewer saw, the worktree and no prepared commit (but for a refused hand-over,
// whose commit is prepared: prepared). invalid_state otherwise.
export function checkGuardedRetry(job: Job, prepared = false): void {
  if (!atGuardedStop(job)) {
    throw new FactoryError('invalid_state', `A guarded Retry needs a workflow job at a guarded stop; the job is ${job.state}${job.error?.code !== undefined ? ` (${job.error.code})` : ''}.`);
  }
  if (job.mr_conflict_turn === true) {
    throw new FactoryError('invalid_state', 'The MR preparation ran a conflict turn whose changes no reviewer saw; tell the Implementer to go on (the iteration is reviewed again).');
  }
  if (job.worktree === null || (job.prepared_commit !== null) !== prepared) {
    throw new FactoryError('invalid_state', `A guarded Retry needs the job's worktree and no prepared commit; the job is ${job.state} (${job.error?.code ?? 'no code'}).`);
  }
}

// The check whose guarded run stopped the iteration: the e2e run's record when it holds a typed stop
// (it runs after the tests), else the test run's; undefined when neither does.
export async function heldCheck(ports: Pick<WorkflowPorts, 'store'>, job: Job): Promise<CommandHandler | undefined> {
  for (const check of ['e2e', 'tests'] as const) {
    const record = await ports.store.jobs.readTests(job.workspace, job.ticket, job.iteration, check).catch(() => undefined);
    if (record?.stop_code !== undefined && record.outcome === 'unavailable') {
      return check;
    }
  }
  return undefined;
}

// Where the held step stopped in the checkpoint, exactly: the cursor at the step whose handler is
// handler (its attempt, or the prelaunch position), or an active child of the cursor's join that is
// that step; with an attempt that never got a result. Undefined anywhere else: no fallback to another
// position. expected: the refusal's own step and attempt, which the position must be (a builtin's).
// The evidence check is the one exception: its gate completes its attempt with the refusal's
// needs_human and stops there (stoppedEvidence), so that completed attempt is the held one.
export function heldPosition(checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, handler: string, expected?: { step_id: string; attempt: string | null }): { stepId: string; attempt: string | null } | undefined {
  const position = commandPosition(checkpoint, workflow, handler);
  if (position === undefined || (expected !== undefined && (expected.step_id !== position.stepId || expected.attempt !== position.attempt))) {
    return undefined;
  }
  const atCursor = checkpoint.position.stepId === position.stepId && checkpoint.position.attempt === position.attempt;
  if (position.attempt === null) {
    return atCursor ? position : undefined;
  }
  const record = checkpoint.attempts[position.attempt];
  return (record?.disposition === 'active' && record.resultRef === undefined) || (handler === 'evidence' && atCursor && stoppedEvidence(checkpoint, position.attempt)) ? position : undefined;
}

// The refusal of an after hook's hold at a step that cannot run again (the file's header).
export const HELD_HOOK_REFUSAL = 'A hook of this step was held; the step cannot run again. Restart or abort the job.';
const heldHookRefusal = (): FactoryError => new FactoryError('invalid_state', HELD_HOOK_REFUSAL);

// The handlers whose after hook's hold a Retry runs again: the checks run fresh, the MR text's turn again.
const RERUN_HOOK_HANDLERS = ['tests', 'e2e', 'mr_text'] as const;
type RerunHookHandler = typeof RERUN_HOOK_HANDLERS[number];
const rerunsHook = (handler: string): handler is RerunHookHandler => (RERUN_HOOK_HANDLERS as readonly string[]).includes(handler);

// Where an after hook's hold left its step, found in the checkpoint alone: held (its attempt active
// with its original staged; a builtin binds no result, so the staged entry alone decides), half
// replaced (the cursor's attempt interrupted by a Retry that stopped before its new attempt began) or
// replaced (a Retry's new attempt, active, with no result or staged entry, beside an interrupted
// attempt of the step with one; a child's begun no earlier than its join's attempt).
export type HeldHook = { stepId: string; attempt: string; handler: string; kind: 'held' | 'half_replaced' | 'replaced' };

// The first held position of the cursor's attempt and its join's children (a review round's reviewers
// are not: rerunHeldRound runs that round again). Half replaced and replaced count only for a step a
// Retry runs again (tests, e2e, the MR text).
export function heldHook(checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow): HeldHook | undefined {
  const cursor = checkpoint.position.attempt;
  if (cursor === null) {
    return undefined;
  }
  const join = checkpoint.position.stepId === REVIEW_ROUND_GROUP ? undefined : checkpoint.joins?.[cursor];
  const joinStart = checkpoint.attempts[cursor]?.startedAt;
  const staged = (attempt: string): boolean => checkpoint.hook_results?.[attempt] !== undefined;
  const candidates = [cursor, ...Object.values(join?.childAttempts ?? {})];
  for (const attempt of candidates) {
    const record = checkpoint.attempts[attempt];
    if (record === undefined) {
      continue;
    }
    const handler = stepHandler(workflow, record.stepId) ?? '';
    const atCursor = attempt === cursor;
    if (record.disposition === 'active' && staged(attempt)) {
      return { stepId: record.stepId, attempt, handler, kind: 'held' };
    }
    if (!rerunsHook(handler)) {
      continue;
    }
    if (atCursor && record.disposition === 'interrupted' && staged(attempt)) {
      return { stepId: record.stepId, attempt, handler, kind: 'half_replaced' };
    }
    const earlier = Object.entries(checkpoint.attempts).some(([id, each]) => id !== attempt && each.stepId === record.stepId && each.disposition === 'interrupted' && staged(id)
      && (atCursor || (joinStart !== undefined && each.startedAt >= joinStart)));
    if (record.disposition === 'active' && record.resultRef === undefined && record.adapterAttempt === undefined && !staged(attempt) && earlier) {
      return { stepId: record.stepId, attempt, handler, kind: 'replaced' };
    }
  }
  return undefined;
}

// Refuses, before any change, every message at an after hook's hold of a step that cannot run again
// (heldHook's held position of any handler but tests, e2e and the MR text) on a job at a guarded stop
// whose checkpoint is verified and the run's own; anything else passes. Recovery data that does not
// verify proves no hold.
export async function refuseHeldHook(ports: WorkflowPorts, job: Job): Promise<void> {
  if (!atGuardedStop(job) || job.workflow_superseded !== undefined) {
    return;
  }
  let recovery;
  try {
    recovery = await validateRecovery(ports, job);
  } catch (error) {
    if (error instanceof FactoryError && error.code === RECOVERY_INVALID) {
      return;
    }
    throw error;
  }
  const { snapshot, checkpoint } = recovery;
  const held = checkpoint === undefined || checkpoint.superseded !== undefined ? undefined : heldHook(checkpoint, snapshot.payload.workflow);
  if (held !== undefined && !rerunsHook(held.handler)) {
    throw heldHookRefusal();
  }
}

// What a guarded Retry runs again, found by its checks (planGuardedRetry): the held builtin, the
// paired screenshots, an after hook's held step (a check fresh, the MR text's turn) or a guarded check
// (none: a cancelled run's MR preparation from its unsettled checks); with the run's recovery data
// (checkpoint: as it loads; owned: the run's own, not pinned to classic).
type Position = { stepId: string; attempt: string | null };
type GuardedPlan = { store: Awaited<ReturnType<typeof validateRecovery>>['store']; checkpoint: WorkflowCheckpointV1 | undefined; owned: boolean; workflow: EffectiveWorkflow } & (
  { kind: 'builtin'; builtin: HeldBuiltin } | { kind: 'visual'; visual: Position } | { kind: 'hook'; hook: HeldHook; rerun: RerunHookHandler } | { kind: 'check'; held: Position | undefined; check: CommandHandler | undefined });

// The guarded Retry's own checks, in its order, with no effect (the file's header): the state
// (checkGuardedRetry, a builtin's after its held step: a refused hand-over's commit is prepared), the
// run's recovery data and its ownership, then the held position (heldBuiltin, the paired screenshots'
// attempt when visual, heldHook, heldCheck and heldPosition). A refusal is the guarded Retry's error.
async function planGuardedRetry(ports: WorkflowPorts, job: Job, visual: boolean): Promise<GuardedPlan> {
  const builtinStop = job.error?.code === BUILTIN_UNAVAILABLE;
  if (!builtinStop || !atGuardedStop(job)) {
    checkGuardedRetry(job);
  }
  // The run, its snapshot and its checkpoint verified again as they are now (the checkpoint is the run's
  // own and of that snapshot: workflow-checkpoint.ts's load).
  const { snapshot, store, checkpoint } = await validateRecovery(ports, job);
  // A run pinned to classic since keeps its guard and its checkpoint as archive: the step runs again
  // fresh, with no attempt of the workflow's to replace.
  const owned = job.workflow_superseded === undefined && checkpoint !== undefined && checkpoint.superseded === undefined;
  if (!owned && job.workflow_superseded === undefined) {
    throw new FactoryError('invalid_state', 'The job\'s workflow run has no checkpoint to retry the step in.');
  }
  const workflow = snapshot.payload.workflow;
  const base = { store, checkpoint, owned, workflow };
  if (builtinStop) {
    const refused = await latestBuiltinRefusal(ports.store.jobs.dir(job.workspace, job.ticket), job);
    const builtin = heldBuiltin(owned ? checkpoint : undefined, workflow, refused);
    if (builtin === undefined) {
      throw new FactoryError('invalid_state', `No refused builtin of ${job.workspace}/${job.ticket} is left to retry, or the workflow no longer holds its step there.`);
    }
    checkGuardedRetry(job, builtin.handler === 'handover');
    return { ...base, kind: 'builtin', builtin };
  }
  // The paired screenshots' typed stop: exactly the cursor's visual attempt, never completed, replaced once and captured again.
  const held = owned && visual ? heldPosition(checkpoint!, workflow, 'visual') : undefined;
  if (held !== undefined && held.attempt !== null) {
    return { ...base, kind: 'visual', visual: held };
  }
  // An after hook's hold (the file's header): a check fresh, the MR text's turn again, in a new attempt
  // (none for a replaced one, whose new attempt is begun); any other step refused. A replaced position
  // gives way to its check's own typed stop since (heldCheck naming it): that stop's route below.
  const hook = owned ? heldHook(checkpoint!, workflow) : undefined;
  const rerun = hook?.handler;
  if (rerun !== undefined && !rerunsHook(rerun)) {
    throw heldHookRefusal();
  }
  if (hook !== undefined && rerun !== undefined && !(hook.kind === 'replaced' && (await heldCheck(ports, job)) === rerun)) {
    return { ...base, kind: 'hook', hook, rerun };
  }
  const check = await heldCheck(ports, job);
  const position = !owned || check === undefined ? undefined : heldPosition(checkpoint!, workflow, check);
  // A cancelled run that changed a protected file left no record: MR preparation's unsettled checks run again.
  const cancelledChange = check === undefined && job.error?.code === 'sandbox_integrity_changed';
  if (!cancelledChange && (check === undefined || (owned && position === undefined))) {
    throw new FactoryError('invalid_state', `No guarded run of iteration ${job.iteration} is left to retry, or the workflow no longer holds its step there.`);
  }
  return { ...base, kind: 'check', held: position, check };
}

// The guarded Retry's admission with no effect (a batched Yes's, through MrPart.admitRetry): its own
// checks (planGuardedRetry), and for a held Clean the clean verdict MR preparation reads its accepted
// paths with (accepted: retryAccepted). A refusal is the guarded Retry's own error.
export async function admitGuardedRetry(ports: WorkflowPorts, job: Job, accepted: () => Promise<unknown>): Promise<void> {
  const plan = await planGuardedRetry(ports, job, true);
  await (plan.kind === 'builtin' && plan.builtin.handler === 'clean' ? accepted() : undefined);
}

// The guarded Retry in the runner (the file's header): job, as the runner read it under its lock;
// prepare, MR preparation run again (a builtin's stop). Its checks first (planGuardedRetry), then the
// held step run again. Only under the job's lock.
export async function guardedRetry(ports: GuardedRetryPorts, job: Job, prepare: () => Promise<Prepared>): Promise<Prepared> {
  const plan = await planGuardedRetry(ports, job, ports.visual !== undefined);
  const { store, checkpoint, workflow } = plan;
  if (plan.kind === 'builtin') {
    return retryBuiltin(ports, job, store, plan.owned ? checkpoint : undefined, workflow, plan.builtin, prepare);
  }
  if (plan.kind === 'visual') {
    await freshAttempt(store, checkpoint, workflow, plan.visual);
    // from: needs_human (checkGuardedRetry)
    const next = await ports.store.transition(job, 'preparing_mr', 'prepare_mr', undefined, undefined, { by: { command: 'retry', actor: 'unknown' } });
    await ports.visual!(next);
    const now = await ports.store.job(job.workspace, job.ticket);
    return { state: now.state, iteration: now.iteration, branch: now.branch };
  }
  if (plan.kind === 'hook') {
    await freshAttempt(store, checkpoint, workflow, plan.hook.kind === 'replaced' ? undefined : plan.hook);
    return replayFrom(ports, job, plan.rerun === 'mr_text' ? undefined : plan.rerun);
  }
  await freshAttempt(store, checkpoint, workflow, plan.held);
  return replayFrom(ports, job, plan.check);
}

// A new attempt of the held step in place of the one that stopped (under the checkpoint's owner,
// the runner), once: the step's new result binds to it, never to the attempt the refusal named. The
// prelaunch position has no attempt to replace (the dispatch begins one). The evidence check's attempt
// its gate completed with the stop (stoppedEvidence) is left as it is: the cursor goes back to the
// step's prelaunch position, as a retry decision puts it, and a new attempt of it begins there, which
// the MR text step's gate runs the check in again. An after hook's held attempt is replaced the same
// way, with no usage (the gate settles none for the steps a Retry runs again: tests, e2e, the MR text);
// the cursor's attempt a Retry interrupted before it stopped (half replaced) only gets its new attempt.
async function freshAttempt(store: Awaited<ReturnType<typeof validateRecovery>>['store'], checkpoint: WorkflowCheckpointV1 | undefined, workflow: EffectiveWorkflow, held: { stepId: string; attempt: string | null } | undefined): Promise<void> {
  if (held === undefined || held.attempt === null) {
    return;
  }
  const at = new Date().toISOString();
  const group = checkpoint!.position.attempt;
  const disposition = checkpoint!.attempts[held.attempt]?.disposition;
  if (group !== null && held.attempt !== group) {
    await store.replaceChild(group, held.stepId, at, {}, usageKeysOf(workflow, held.stepId));
  } else if (disposition === 'interrupted') {
    await store.beginAttempt(positionOf(checkpoint!), at, usageKeysOf(workflow, held.stepId));
  } else if (disposition === 'completed') {
    const reopened = await store.amend((next) => {
      next.position = { stepId: held.stepId, attempt: null };
      return true;
    });
    await store.beginAttempt(positionOf(reopened), at, usageKeysOf(workflow, held.stepId));
  } else {
    const interrupted = await store.interruptAttempt(held.attempt, {});
    await store.beginAttempt(positionOf(interrupted), at, usageKeysOf(workflow, held.stepId));
  }
}

// MR preparation again from its checks (check: one run again, fresh; none: the unsettled ones), then
// the dashboard capture as it is and the MR text step, whose end runs the evidence check, the commit
// and the hand-over: Clean does not run again.
async function replayFrom(ports: GuardedRetryPorts, job: Job, check: CommandHandler | undefined): Promise<Prepared> {
  // from: needs_human (checkGuardedRetry)
  const next = await ports.store.transition(job, 'preparing_mr', 'prepare_mr', undefined, undefined, { by: { command: 'retry', actor: 'unknown' } });
  await ports.replay(next, check);
  const now = await ports.store.job(job.workspace, job.ticket);
  return { state: now.state, iteration: now.iteration, branch: now.branch };
}

// The builtins a Retry runs again (the push is the user's own request, never retried).
const RETRIED_BUILTINS = ['clean', 'evidence', 'commit', 'handover'] as const;
type HeldBuiltin = { handler: typeof RETRIED_BUILTINS[number]; held: { stepId: string; attempt: string | null } | undefined };

// The builtin a builtin_unavailable stop holds. With its refusal record (latestBuiltinRefusal), that
// record's handler at the checkpoint's exact held position (heldPosition with the refusal's own step
// and attempt; a pinned run has none to check). Without one (the native stop, which staged no
// decision request), the one builtin step the owned checkpoint holds exactly: at the cursor (its
// attempt or the prelaunch position) or as an active child of its join, with no result; none, or more
// than one, is undefined (a pinned run has no position to find it at). A record older than the attempt
// the checkpoint holds (an earlier stop's, retried since, whose attempt was replaced) is not this
// stop's: the native stop after it staged none, so the search decides.
function heldBuiltin(checkpoint: WorkflowCheckpointV1 | undefined, workflow: EffectiveWorkflow, refused: Awaited<ReturnType<typeof latestBuiltinRefusal>>): HeldBuiltin | undefined {
  const retried = (handler: string): handler is HeldBuiltin['handler'] => (RETRIED_BUILTINS as readonly string[]).includes(handler);
  const found = checkpoint === undefined ? [] : RETRIED_BUILTINS.flatMap((handler) => {
    const held = heldPosition(checkpoint, workflow, handler);
    return held === undefined ? [] : [{ handler, held }];
  });
  const native = found.length === 1 ? found[0] : undefined;
  const begun = native?.held?.attempt === null || native === undefined ? undefined : checkpoint!.attempts[native.held!.attempt]?.startedAt;
  if (refused !== undefined && !(begun !== undefined && begun > refused.refused_at)) {
    const { handler } = refused.executor;
    const held = checkpoint === undefined ? undefined : heldPosition(checkpoint, workflow, handler, refused);
    return retried(handler) && (checkpoint === undefined || held !== undefined) ? { handler, held } : undefined;
  }
  return native;
}

// A builtin's Retry: the held builtin (heldBuiltin), a new attempt of it once, and that step run
// again: Clean through MR preparation (prepare), the evidence check and the commit from the MR text
// step (replayFrom), the hand-over again (ports.handover).
async function retryBuiltin(
  ports: GuardedRetryPorts, job: Job, store: Awaited<ReturnType<typeof validateRecovery>>['store'], checkpoint: WorkflowCheckpointV1 | undefined, workflow: EffectiveWorkflow,
  { handler, held }: HeldBuiltin, prepare: () => Promise<Prepared>,
): Promise<Prepared> {
  await freshAttempt(store, checkpoint, workflow, held);
  if (handler === 'clean') {
    return prepare();
  }
  return handler === 'handover' ? ports.handover(job) : replayFrom(ports, job, undefined);
}
