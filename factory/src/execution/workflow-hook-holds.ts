// The stop of a failed workflow hook (src/execution/workflow-hooks.ts) through the job's life: its
// publication (needs_human with hook_failed and "A workflow hook failed.", from whatever phase the
// run was in; never decision_requested, its request's decision_requested event appended once), the
// proof of its request (hookReceiptProved: the receipt the request binds, by key and canonical
// SHA-256, a failure of the request's run, snapshot, step and attempt), and what the user may do
// there: Restart (exempt from the pending request: a new run, the old one's records archived with
// it) and Abort (its request answered with Stop by the user and consumed, settleHookStop, the
// worktree kept); every other mutation is refused (refuseAtHookStop): a hook's failure takes no
// Say, Go on, Retry or Accept.
import { FactoryError } from '../errors.js';
import { type Job, now, RESTARTABLE_STATES, TERMINAL_STATES } from '../jobs.js';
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

// What a mutation other than Restart and Abort is refused with at a failed hook's stop.
export const HOOK_STOP_REFUSAL = 'A workflow hook failed: check the hook configuration, then restart the job (sf restart) or abort it (sf abort).';

// Whether the job waits at a failed hook's stop.
export const atHookStop = (job: Pick<Job, 'state' | 'error'>): boolean => job.state === 'needs_human' && job.error?.code === HOOK_FAILED;

// Refuses (invalid_state) a continuation at a failed hook's stop: Say, Go on, Retry, Accept and the rest.
export function refuseAtHookStop(job: Pick<Job, 'state' | 'error'>): void {
  if (atHookStop(job)) {
    throw new FactoryError('invalid_state', HOOK_STOP_REFUSAL);
  }
}

// Whether a request is a failed hook's.
export const isHookRequest = (request: Pick<WorkflowDecisionRequestV1, 'cause'>): boolean => request.cause.kind === 'infrastructure' && request.cause.code === HOOK_FAILED;

// Whether a request is proved by its receipt (src/workflow-hook-checkpoint.ts); any other cause: true.
export { hookReceiptProved };

// Restart's exemption: at a failed hook's stop, that hold's own unconsumed request does not refuse it.
export const restartExempt = (job: Pick<Job, 'state' | 'error'>, entry: DecisionRequestEntry): boolean => atHookStop(job) && entry.consumed === null && isHookRequest(entry.request);

// The run's unconsumed hook_failed request, proved by its receipt; undefined when there is none.
export function hookRequestOf(checkpoint: WorkflowCheckpointV1 | undefined): DecisionRequestEntry | undefined {
  return Object.values(checkpoint?.decision_requests ?? {}).find((entry) => entry.consumed === null && isHookRequest(entry.request) && hookReceiptProved(checkpoint, entry.request));
}

// The stop a failed hook publishes, its request's decision_requested event appended once (when the
// run staged one). Only in the job's runner, under the operation lock.
// usage: what the adapter measured before its during hook failed (agent-holds.ts carries it from the hold).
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
    // Under the decision lock, as every staging's event (it is appended once: a staging appended it already).
    await withDecisionLock(ports.settings.config.stateDir, job, () => appendRequestEvent(ports, job, entry));
  }
  return { code: HOOK_FAILED, message: HOOK_FAILED_MESSAGE };
}

// The attempt (or a join's child) whose before or during hook failed, completed where it still runs:
// no result of its own (needs_human, no findings), so the checkpoint holds the stop as the job does
// and no floor credit comes of it. Its usage: a before failure dispatched nothing, so each provider it
// expected reads zero; a during failure keeps what its adapter measured (usage; a provider it did not
// report stays unknown, its total incomplete). Only the job's runner writes the checkpoint: elsewhere
// (sf serve's pickup) the runner does it later.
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
    if (!(error instanceof FactoryError) || error.code !== 'checkpoint_lock_required') {
      throw error;
    }
  });
}

// The hook stop published from the job's phase (stopAction: publish, verdict or mr_turn_end; fix from a
// ready part whose move is at Clean; at needs_human under another code, the code alone); a job at it already or finished is left as it
// is. The job as written. Only under the operation lock.
export async function publishHookStop(ports: WorkflowPorts, job: Job): Promise<Job> {
  if (atHookStop(job) || TERMINAL_STATES.includes(job.state)) {
    return job;
  }
  const error = await hookStopError(ports, job);
  switch (stopAction(job.state)) {
    case 'publish':
      // from: working (stopAction)
      return ports.store.transition(job, 'needs_human', 'publish', error);
    case 'verdict':
      // from: awaiting_review (stopAction)
      return ports.store.transition(job, 'needs_human', 'verdict', error);
    case 'mr_turn_end':
      // from: preparing_mr (stopAction)
      return ports.store.transition(job, 'needs_human', 'mr_turn_end', error);
    default: {
      if (job.state === 'ready_for_human_review') {
        // from: ready_for_human_review (Clean's gate in a part's move onto its base)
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

// A change sf serve makes to the job's files outside its runner (TurnsPart's dismissal of the last
// review's comments), which the operation lock cannot hold (the file's serialized section is held by
// a Send while it takes that lock and waits for the runner). Refused first, before any effect, while
// a workflow decision of the job's run is pending (the job-scoped lock's check). Then read, first in
// the change's section (its job read, or its check before the first removal), takes the decision
// lock (holdDecisionLock; a staging takes it too) and checks again; the lock is held until the change
// settled, so a staging comes wholly before or after the check and the write. The lock order is the
// section, then the decision lock: a staging holds no section.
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

// Restart's check once the old job's runner drained (StartPart.restart): under the decision lock,
// whose release is returned (held through the archive and the claim, so a Stop's settlement and the
// Restart never interleave), the job read again: the same run, still restartable, and nothing pending
// that refuses a Restart (refusePendingDecision with its intent: a Stop the Abort consumed meanwhile
// refuses it). invalid_state otherwise, the lock released; a failed release is logged and never
// replaces the refusal.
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

// What a hook Stop's continuation never uses: it neither goes on nor publishes a decision.
const NO_GOING_ON: DecisionContinuations = {
  goOn: () => Promise.reject(new FactoryError('invalid_state', 'A Stop does not go on.')),
  publish: () => Promise.reject(new FactoryError('invalid_state', 'A Stop publishes no decision.')),
};

// A hook Stop the Abort consumed (settleHookStop) whose abort a cut left unwritten (the process ended
// in between, or the abort failed), carried out from its journal as the pickup finds it: the job
// aborted (its worktree kept) and the continuation finalized, under the decision lock and the job's
// runner lock (taken here unless the caller is the runner: owner; a live runner's is left to it).
// True when the job was aborted here. A request its receipt does not prove is not replayed.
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

// A hooked completion that did not go on (workflow-dispatch-hooks.ts's completeHooked), published
// outside the gate (the simplification's offer): a failed hook's durable stop; an after hook's
// sandbox stop as the step's guarded hold (its request, or the native stop; a stale refusal: nothing);
// nothing for a stale completion (the run moved on while the lock was given up). Always true: the
// caller publishes nothing of its own. Only under the operation lock, in the runner.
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
    // from: working, awaiting_review, preparing_mr (stopAction)
    await ports.store.transition(current, 'needs_human', action, error);
  }
  return true;
}

// Abort at a failed hook's stop (ControlPart.abort, after its runner drained): under the decision
// lock and the job's runner lock, the job read again (the same run, still at the hold) and its
// unconsumed request (proved by its receipt) answered with its Stop by the user and consumed (its
// stop continuation kept); the returned finish marks it carried out once the abort was written, and
// releases both locks (also when the abort failed: then nothing is marked). Undefined when there is no
// eligible request (a direct Abort), or the runner lock is another process's.
export async function settleHookStop(ports: WorkflowPorts, observed: Job): Promise<((aborted: Job | undefined) => Promise<void>) | undefined> {
  if (!atHookStop(observed) || observed.engine !== 'workflow') {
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
    // Journaled (its intent kept with the consumption): a cut before the abort is written is carried out by the pickup (replayHookAbort).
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
