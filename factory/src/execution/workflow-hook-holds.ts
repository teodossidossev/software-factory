// A failed workflow hook holds the job at hook_failed and blocks continuation.
// If the workflow offers Stop, its request is bound to the failed receipt.
// Restart can bypass that pending request, and Abort can consume it.
// The request emits a decision_requested event. The hold itself uses needs_human.
import { FactoryError } from '../errors.js';
import { type Job, now, oldRun, RESTARTABLE_STATES, TERMINAL_STATES } from '../jobs.js';
import { lockPath } from '../runner.js';
import { type HeldLock, tryLock } from '../pid-lock.js';
import { lockedJob } from './ports.js';
import type { Usage, WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import type { DecisionRequestEntry, WorkflowDecisionRequestV1 } from '../workflow-decision-records.js';
import { HOOK_FAILED, HOOK_FAILED_MESSAGE, hookReceiptProved, hookStopOf } from '../workflow-hook-checkpoint.js';
import type { ClassicPair } from './workflow-dispatch.js';
import { stopAction } from './workflow-dispatch.js';
import { checkpointStore, RECOVERY_INVALID, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { appendRequestEvent, type DecisionContinuations, holdDecisionLock, refusePendingDecision, withDecisionLock } from './workflow-decisions.js';
import { continueWith } from './workflow-decision-continue.js';
import type { Completion } from './workflow-dispatch-hooks.js';
import { guardedHold } from './workflow-guarded-decisions.js';

export const HOOK_STOP_REFUSAL = 'A workflow hook failed: check the hook configuration, then restart the job (sf restart) or abort it (sf abort).';

export const atHookStop = (job: Pick<Job, 'state' | 'error'>): boolean => job.state === 'needs_human' && job.error?.code === HOOK_FAILED;

export function refuseAtHookStop(job: Pick<Job, 'state' | 'error'>): void {
  if (atHookStop(job)) {
    throw new FactoryError('invalid_state', HOOK_STOP_REFUSAL);
  }
}

export const isHookRequest = (request: Pick<WorkflowDecisionRequestV1, 'cause'>): boolean => request.cause.kind === 'infrastructure' && request.cause.code === HOOK_FAILED;

export { hookReceiptProved };

export const restartExempt = (job: Pick<Job, 'state' | 'error'>, entry: DecisionRequestEntry): boolean => atHookStop(job) && entry.consumed === null && isHookRequest(entry.request);

export function hookRequestOf(checkpoint: WorkflowCheckpointV1 | undefined): DecisionRequestEntry | undefined {
  return Object.values(checkpoint?.decision_requests ?? {}).find((entry) => entry.consumed === null && isHookRequest(entry.request) && hookReceiptProved(checkpoint, entry.request));
}

// Call under the runner's operation lock. Usage is what the adapter measured before its
// during hook failed.
export async function hookStopError(ports: WorkflowPorts, job: Job, usage?: Usage): Promise<ClassicPair> {
  const checkpoint = (await validateRecovery(ports, job).catch((error: unknown) => {
    if (error instanceof FactoryError && error.code === RECOVERY_INVALID) {
      return undefined;
    }
    throw error;
  }))?.checkpoint;
  const entry = hookRequestOf(checkpoint);
  if (checkpoint !== undefined) {
    await settleFailedAttempt(ports, job, checkpoint, usage);
  }
  if (entry !== undefined) {
    // Repair a missing request event under the same lock used to stage it.
    await withDecisionLock(ports.settings.config.stateDir, job, () => appendRequestEvent(ports, job, entry));
  }
  return { code: HOOK_FAILED, message: HOOK_FAILED_MESSAGE };
}

// A before hook failed before the provider ran, so settle zero for each expected provider.
// A during failure leaves unmeasured usage unknown. Only the runner can write the checkpoint.
async function settleFailedAttempt(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, usage: Usage = {}): Promise<void> {
  const failed = hookStopOf(checkpoint);
  const record = failed === undefined ? undefined : checkpoint.attempts[failed.attempt];
  if (failed === undefined || record?.disposition !== 'active') {
    return;
  }
  const measured: Usage = failed.trigger === 'before' ? Object.fromEntries(record.usageKeys.map((key) => [key, 0])) : usage;
  const result = { stepId: failed.step_id, attempt: failed.attempt, status: 'needs_human' as const, findings: [] };
  const group = Object.entries(checkpoint.joins ?? {}).find(([, join]) => join.childAttempts[failed.step_id] === failed.attempt)?.[0];
  const store = await checkpointStore(ports, job);
  await (group !== undefined ? store.completeChild(group, result, [], measured) : store.completeAttempt(result, measured)).catch((error: unknown) => {
    // Server pickup can publish the hold, but the runner must settle the checkpoint.
    if (!(error instanceof FactoryError) || error.code !== 'checkpoint_lock_required') {
      throw error;
    }
  });
}

// Call under the operation lock.
export async function publishHookStop(ports: WorkflowPorts, job: Job): Promise<Job> {
  if (atHookStop(job) || TERMINAL_STATES.includes(job.state)) {
    return job;
  }
  const error = await hookStopError(ports, job);
  switch (stopAction(job.state)) {
    case 'publish':
      return ports.store.transition(job, 'needs_human', 'publish', error);
    case 'verdict':
      return ports.store.transition(job, 'needs_human', 'verdict', error);
    case 'mr_turn_end':
      return ports.store.transition(job, 'needs_human', 'mr_turn_end', error);
    default: {
      if (job.state === 'ready_for_human_review') {
        return ports.store.transition(job, 'needs_human', 'fix', error);
      }
      if (job.state !== 'needs_human') {
        return job;
      }
      const held: Job = { ...job, error };
      await ports.store.jobs.write(held);
      return held;
    }
  }
}

// Check for pending decisions under the job lock before entering the file's serialized section.
// Inside the section, call read before editing to block decision staging until the edit ends.
// Send can hold the section while waiting on the runner, so take only the decision lock there.
export async function guardedChange<T>(ports: WorkflowPorts, scope: { workspace: string; ticket: string }, change: (read: () => Promise<Job | undefined>) => Promise<T>): Promise<T> {
  await lockedJob(ports.locks, scope, async () => undefined);
  let held: HeldLock | undefined;
  const read = async (): Promise<Job | undefined> => {
    held ??= await holdDecisionLock(ports.settings.config.stateDir, scope);
    const job = await ports.store.jobs.read(scope.workspace, scope.ticket);
    if (job !== undefined) {
      await refusePendingDecision(ports, job);
    }
    return job;
  };
  try {
    return await change(read);
  } finally {
    await held?.release();
  }
}

// After the runner drains, recheck the run under the decision lock. The caller must release it
// after archiving and claiming the new run, so a Stop settlement cannot interleave.
export async function restartRecheck(ports: WorkflowPorts, observed: Job): Promise<() => Promise<void>> {
  const decision = await holdDecisionLock(ports.settings.config.stateDir, observed);
  try {
    const job = await ports.store.jobs.read(observed.workspace, observed.ticket);
    if (job === undefined || job.created_at !== observed.created_at || !RESTARTABLE_STATES.includes(job.state)) {
      throw new FactoryError('invalid_state', `The job changed while its runner stopped; it is ${job?.state ?? 'gone'}. Look at it again before a Restart.`);
    }
    await refusePendingDecision(ports, job, false, 'restart');
    return () => decision.release();
  } catch (error) {
    await decision.release().catch((failure: unknown) => console.error(`${observed.workspace}/${observed.ticket}: the restart's decision lock could not be released: ${failure instanceof Error ? failure.message : String(failure)}`));
    throw error;
  }
}

const NO_GOING_ON: DecisionContinuations = {
  publish: () => Promise.reject(new FactoryError('invalid_state', 'A Stop publishes no decision.')),
};

// Replay a consumed hook Stop if the abort failed or was interrupted. The worktree is kept.
// Pass owner only if this process holds the runner lock. Otherwise try to take it.
export async function replayHookAbort(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, owner: boolean): Promise<boolean> {
  const entry = Object.values(checkpoint.decision_requests ?? {}).find((each) => isHookRequest(each.request) && each.consumed !== null && !each.continued);
  const resolution = entry?.resolutions.find((each) => each.id === entry.consumed);
  const record = resolution === undefined ? undefined : checkpoint.continuations?.[`decision:${resolution.id}`];
  if (entry === undefined || resolution === undefined || record?.route !== 'stop' || record.intent === undefined || TERMINAL_STATES.includes(job.state) || !hookReceiptProved(checkpoint, entry.request)) {
    return false;
  }
  const decision = await holdDecisionLock(ports.settings.config.stateDir, job);
  const runner = owner ? undefined : await tryLock(lockPath(ports.store.jobs.dir(job.workspace, job.ticket))).catch(() => undefined);
  try {
    if (!owner && (runner === undefined || !('held' in runner))) {
      return false;
    }
    const current = (await ports.store.jobs.read(job.workspace, job.ticket)) ?? job;
    if (current.created_at !== job.created_at || TERMINAL_STATES.includes(current.state)) {
      return false;
    }
    await continueWith(ports, NO_GOING_ON, current, await checkpointStore(ports, current), entry.request, resolution, { request_id: entry.request.id, resolution_id: resolution.id, state: current.state });
    return true;
  } finally {
    await (runner !== undefined && 'held' in runner ? runner.held.release() : undefined);
    await decision.release();
  }
}

// Call in the runner under the operation lock. Returning true tells the caller to skip its
// own publication, even if the completion went stale.
export async function publishHalted(ports: WorkflowPorts, job: Job, halt: Exclude<Completion, { kind: 'done' }> | { kind: 'done'; failed: boolean }): Promise<true> {
  const current = (await ports.store.jobs.read(job.workspace, job.ticket)) ?? job;
  if (halt.kind === 'stale' || current.created_at !== job.created_at) {
    return true;
  }
  if (halt.kind !== 'held') {
    await publishHookStop(ports, current);
    return true;
  }
  const error = await guardedHold(ports, current, halt.held.stop, halt.held.refusal, undefined, true);
  const action = stopAction(current.state);
  if (error !== undefined && action !== undefined) {
    await ports.store.transition(current, 'needs_human', action, error);
  }
  return true;
}

// Call after the runner drains. If a proved Stop request is consumed, call the returned function
// even when the abort fails. It releases both locks and marks the continuation only after abort.
// Without an eligible request or runner lock, the caller can abort directly.
export async function settleHookStop(ports: WorkflowPorts, observed: Job): Promise<((aborted: Job | undefined) => Promise<void>) | undefined> {
  if (!atHookStop(observed) || oldRun(observed)) {
    return undefined;
  }
  const decision = await holdDecisionLock(ports.settings.config.stateDir, observed);
  const runner = await tryLock(lockPath(ports.store.jobs.dir(observed.workspace, observed.ticket))).catch(() => undefined);
  const release = async (): Promise<void> => {
    await (runner !== undefined && 'held' in runner ? runner.held.release() : undefined);
    await decision.release();
  };
  try {
    const job = await ports.store.jobs.read(observed.workspace, observed.ticket);
    const store = await checkpointStore(ports, observed);
    const checkpoint = await store.load().catch(() => undefined);
    const entry = hookRequestOf(checkpoint);
    const stop = entry?.request.offers.find((offer) => offer.handler === 'stop');
    if (runner === undefined || !('held' in runner) || job === undefined || job.created_at !== observed.created_at || !atHookStop(job) || entry === undefined || stop === undefined) {
      await release();
      return undefined;
    }
    const { resolution } = await store.resolveDecisionRequest({ requestId: entry.request.id, priorHead: entry.head, action: stop.action, payload: null, actor: 'user', at: now(), reason: 'Aborted at the failed hook.' });
    const key = `decision:${resolution.id}`;
    // Journal the Stop with consumption so pickup can finish an interrupted abort.
    await store.consumeDecisionResolution(entry.request.id, resolution.id, undefined, {
      action: 'stop', route: 'stop', original_stop: { code: HOOK_FAILED, message: HOOK_FAILED_MESSAGE }, continued_at: null, intent: { iteration: job.iteration, effects: [] },
    });
    return async (aborted) => {
      try {
        if (aborted?.state === 'aborted') {
          await store.markContinuation(key, now());
          await store.markDecisionContinued(entry.request.id);
        }
      } finally {
        await release();
      }
    };
  } catch (error) {
    await release();
    throw error;
  }
}
