// Retry a guarded stop from the verified checkpoint without evaluating a command edge.
// Hold the job's operation lock. A new result must bind to the replacement attempt.
import { FactoryError } from '../errors.js';
import type { Job, JobState } from '../jobs.js';
import type { RunnerRequest } from '../runner.js';
import { positionOf } from '../workflow-checkpoint.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { REVIEW_ROUND_GROUP } from '../workflow-review-input.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { RETRY_NEEDS_REVIEW } from './errors.js';
import { type CommandHandler, commandPosition } from './workflow-command-launch.js';
import { stepHandler, usageKeysOf } from './workflow-dispatch-adapters.js';
import { RECOVERY_INVALID, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { atGuardedStop, BUILTIN_UNAVAILABLE, latestBuiltinRefusal, stoppedEvidence } from './workflow-guarded-decisions.js';

export { atGuardedStop };

// Replay runs the named check fresh. Undefined resumes the unsettled checks.
export interface GuardedRetryPorts extends WorkflowPorts {
  replay(job: Job, check: CommandHandler | undefined): Promise<void>;
  // Without a capture handler, Retry cannot rerun the paired screenshots.
  visual?(job: Job): Promise<void>;
  handover(job: Job): Promise<Prepared>;
}

type Prepared = { state: JobState; iteration: number; branch: string };

export const guardedRetryAt = (job: Job, request: Pick<RunnerRequest, 'kind'>): boolean => request.kind === 'retry' && atGuardedStop(job);

// A refused hand-over requires its prepared commit. Other guarded retries require no commit.
export function checkGuardedRetry(job: Job, prepared = false): void {
  if (!atGuardedStop(job)) {
    throw new FactoryError('invalid_state', `A guarded Retry needs a job at a guarded stop; the job is ${job.state}${job.error?.code !== undefined ? ` (${job.error.code})` : ''}.`);
  }
  if (job.mr_conflict_turn === true) {
    throw new FactoryError('invalid_state', RETRY_NEEDS_REVIEW);
  }
  if (job.worktree === null || (job.prepared_commit !== null) !== prepared) {
    throw new FactoryError('invalid_state', `A guarded Retry needs the job's worktree and no prepared commit; the job is ${job.state} (${job.error?.code ?? 'no code'}).`);
  }
}

// Prefer the E2E stop because E2E follows tests.
// Missing or unreadable records cannot identify the stopped check.
export async function heldCheck(ports: Pick<WorkflowPorts, 'store'>, job: Job): Promise<CommandHandler | undefined> {
  for (const check of ['e2e', 'tests'] as const) {
    const record = await ports.store.jobs.readTests(job.workspace, job.ticket, job.iteration, check).catch(() => undefined);
    if (record?.stop_code !== undefined && record.outcome === 'unavailable') {
      return check;
    }
  }
  return undefined;
}

// Match the refusal's step and attempt when supplied. Null means the cursor's step has not started.
// Otherwise require an active attempt with no bound result. Evidence can retry its completed stop.
// Return undefined if neither the cursor nor an active child matches.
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

export const HELD_HOOK_REFUSAL = 'A hook of this step was held; the step cannot run again. Restart or abort the job.';
const heldHookRefusal = (): FactoryError => new FactoryError('invalid_state', HELD_HOOK_REFUSAL);

const RERUN_HOOK_HANDLERS = ['tests', 'e2e', 'mr_text'] as const;
type RerunHookHandler = typeof RERUN_HOOK_HANDLERS[number];
const rerunsHook = (handler: string): handler is RerunHookHandler => (RERUN_HOOK_HANDLERS as readonly string[]).includes(handler);

// A staged original result on an active attempt marks a hold, even for a builtin.
// Retry can stop after interrupting the held attempt or after starting its unbound replacement.
// A child's interrupted attempt must have started at or after the current join began.
export type HeldHook = { stepId: string; attempt: string; handler: string; kind: 'held' | 'half_replaced' | 'replaced' };

// Reviewers are excluded because a held review round reruns as a group.
// Recognize replacements only for steps Retry can rerun.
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

// Refuse messages before they change a job held by an after hook on a step that cannot rerun.
// Invalid recovery data cannot prove that hold.
export async function refuseHeldHook(ports: WorkflowPorts, job: Job): Promise<void> {
  if (!atGuardedStop(job)) {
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
  const held = checkpoint === undefined ? undefined : heldHook(checkpoint, snapshot.payload.workflow);
  if (held !== undefined && !rerunsHook(held.handler)) {
    throw heldHookRefusal();
  }
}

type Position = { stepId: string; attempt: string | null };
type GuardedPlan = { store: Awaited<ReturnType<typeof validateRecovery>>['store']; checkpoint: WorkflowCheckpointV1; workflow: EffectiveWorkflow } & (
  { kind: 'builtin'; builtin: HeldBuiltin } | { kind: 'visual'; visual: Position } | { kind: 'hook'; hook: HeldHook; rerun: RerunHookHandler } | { kind: 'check'; held: Position | undefined; check: CommandHandler | undefined });

// Check Retry without changing the job. Identify the refused builtin before checking
// for a prepared commit, which is required only for hand-over.
async function planGuardedRetry(ports: WorkflowPorts, job: Job, visual: boolean): Promise<GuardedPlan> {
  const builtinStop = job.error?.code === BUILTIN_UNAVAILABLE;
  if (!builtinStop || !atGuardedStop(job)) {
    checkGuardedRetry(job);
  }
  const { snapshot, store, checkpoint } = await validateRecovery(ports, job);
  if (checkpoint === undefined) {
    throw new FactoryError('invalid_state', 'The job\'s workflow run has no checkpoint to retry the step in.');
  }
  const workflow = snapshot.payload.workflow;
  const base = { store, checkpoint, workflow };
  if (builtinStop) {
    const refused = await latestBuiltinRefusal(ports.store.jobs.dir(job.workspace, job.ticket), job);
    const builtin = heldBuiltin(checkpoint, workflow, refused);
    if (builtin === undefined) {
      throw new FactoryError('invalid_state', `No refused builtin of ${job.workspace}/${job.ticket} is left to retry, or the workflow no longer holds its step there.`);
    }
    checkGuardedRetry(job, builtin.handler === 'handover');
    return { ...base, kind: 'builtin', builtin };
  }
  const held = visual ? heldPosition(checkpoint, workflow, 'visual') : undefined;
  if (held !== undefined && held.attempt !== null) {
    return { ...base, kind: 'visual', visual: held };
  }
  // A replacement check's own typed stop takes precedence over the earlier hook hold.
  const hook = heldHook(checkpoint, workflow);
  const rerun = hook?.handler;
  if (rerun !== undefined && !rerunsHook(rerun)) {
    throw heldHookRefusal();
  }
  if (hook !== undefined && rerun !== undefined && !(hook.kind === 'replaced' && (await heldCheck(ports, job)) === rerun)) {
    return { ...base, kind: 'hook', hook, rerun };
  }
  const check = await heldCheck(ports, job);
  const position = check === undefined ? undefined : heldPosition(checkpoint, workflow, check);
  // A cancelled run that changed a protected path can leave no check record to identify it.
  const cancelledChange = check === undefined && job.error?.code === 'sandbox_integrity_changed';
  if (!cancelledChange && position === undefined) {
    throw new FactoryError('invalid_state', `No guarded run of iteration ${job.iteration} is left to retry, or the workflow no longer holds its step there.`);
  }
  return { ...base, kind: 'check', held: position, check };
}

// Check Retry without changing the job or checkpoint.
// Check the clean verdict that supplies the accepted paths when Retry must run Clean again.
export async function admitGuardedRetry(ports: WorkflowPorts, job: Job, accepted: () => Promise<unknown>): Promise<void> {
  const plan = await planGuardedRetry(ports, job, true);
  await (plan.kind === 'builtin' && plan.builtin.handler === 'clean' ? accepted() : undefined);
}

// Hold the operation lock and pass the job read under it. prepare restarts MR preparation at Clean.
// Leaving the guarded stop prevents a second Retry of the same stop.
export async function guardedRetry(ports: GuardedRetryPorts, job: Job, prepare: () => Promise<Prepared>): Promise<Prepared> {
  const plan = await planGuardedRetry(ports, job, ports.visual !== undefined);
  const { store, checkpoint, workflow } = plan;
  if (plan.kind === 'builtin') {
    return retryBuiltin(ports, job, store, checkpoint, workflow, plan.builtin, prepare);
  }
  if (plan.kind === 'visual') {
    await freshAttempt(store, checkpoint, workflow, plan.visual);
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

// Leave the completed evidence attempt intact and reopen its cursor for a fresh attempt.
// If a previous Retry interrupted the held attempt and stopped, begin only its replacement.
// At a prelaunch cursor, dispatch begins the attempt. Replacing a held attempt adds no usage here.
async function freshAttempt(store: Awaited<ReturnType<typeof validateRecovery>>['store'], checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, held: Position | undefined): Promise<void> {
  if (held === undefined || held.attempt === null) {
    return;
  }
  const at = new Date().toISOString();
  const group = checkpoint.position.attempt;
  const disposition = checkpoint.attempts[held.attempt]?.disposition;
  if (group !== null && held.attempt !== group) {
    await store.replaceChild(group, held.stepId, at, {}, usageKeysOf(workflow, held.stepId));
  } else if (disposition === 'interrupted') {
    await store.beginAttempt(positionOf(checkpoint), at, usageKeysOf(workflow, held.stepId));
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

// Resume MR preparation at its checks without running Clean again.
async function replayFrom(ports: GuardedRetryPorts, job: Job, check: CommandHandler | undefined): Promise<Prepared> {
  const next = await ports.store.transition(job, 'preparing_mr', 'prepare_mr', undefined, undefined, { by: { command: 'retry', actor: 'unknown' } });
  await ports.replay(next, check);
  const now = await ports.store.job(job.workspace, job.ticket);
  return { state: now.state, iteration: now.iteration, branch: now.branch };
}

// Push is a user request and is never retried here.
const RETRIED_BUILTINS = ['clean', 'evidence', 'commit', 'handover'] as const;
type HeldBuiltin = { handler: typeof RETRIED_BUILTINS[number]; held: Position };

// Match the recorded refusal unless the sole held builtin began after it.
// If no refusal record applies to the current stop, require exactly one held builtin.
function heldBuiltin(checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, refused: Awaited<ReturnType<typeof latestBuiltinRefusal>>): HeldBuiltin | undefined {
  const retried = (handler: string): handler is HeldBuiltin['handler'] => (RETRIED_BUILTINS as readonly string[]).includes(handler);
  const found = RETRIED_BUILTINS.flatMap((handler) => {
    const held = heldPosition(checkpoint, workflow, handler);
    return held === undefined ? [] : [{ handler, held }];
  });
  const native = found.length === 1 ? found[0] : undefined;
  const begun = native === undefined || native.held.attempt === null ? undefined : checkpoint.attempts[native.held.attempt]?.startedAt;
  if (refused !== undefined && !(begun !== undefined && begun > refused.refused_at)) {
    const { handler } = refused.executor;
    const held = heldPosition(checkpoint, workflow, handler, refused);
    return retried(handler) && held !== undefined ? { handler, held } : undefined;
  }
  return native;
}

async function retryBuiltin(
  ports: GuardedRetryPorts, job: Job, store: Awaited<ReturnType<typeof validateRecovery>>['store'], checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow,
  { handler, held }: HeldBuiltin, prepare: () => Promise<Prepared>,
): Promise<Prepared> {
  await freshAttempt(store, checkpoint, workflow, held);
  if (handler === 'clean') {
    return prepare();
  }
  return handler === 'handover' ? ports.handover(job) : replayFrom(ports, job, undefined);
}
