// Recover a runner's job on its frozen workflow. WorkflowDispatch filters out old runs.
// With a verified snapshot and no checkpoint, only the first working turn may run, or the
// workspace's own steps that have not entered their workflow.
// ADR 0006, Delivery amendment. Pickup never starts a new attempt for an interrupted delivery.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FactoryError } from '../errors.js';
import { type Job, type JobState, now } from '../jobs.js';
import { ownedImplementerSession } from '../agent-scratch.js';
import { handedSays, type RunnerRequest } from '../runner.js';
import { checkpointRedactor, positionOf, WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import { activeAttempts, freshAttempt, type WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { BudgetRefusal, budgetOf } from '../workflow-checkpoint-budget.js';
import { budgetStopNow, publishBudgetNotes, publishBudgetStop, publishBudgetWarning, refuseOverBudget, replayBudgetNotes } from './workflow-budget.js';
import { settleActive } from './workflow-sessions.js';
import { enterReview, neverSent, ranInSession, toldWhole } from './workflow-guard-fix.js';
import { evaluateSequential, type CommandKind, type WorkflowDecision } from '../workflow-evaluator.js';
import { contextOf, recoverWorkflow, sessionUsable } from '../workflow-recovery.js';
import { baselineRecovery, recoveredE2eStop, replaceUnfinished } from './e2e-baseline.js';
import { type BatchRequest, confirmBatch, type Confirmed, replayAtStop, replayConfirmed } from './workflow-confirmation.js';
import { readVerifiedSnapshot, type VerifiedSnapshot } from '../workflow-snapshot.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { isAncestor } from '../worktree.js';
import { place } from '../workflow-graph.js';
import { planParallel } from '../workflow-parallel.js';
import { REVIEW_ROUND_GROUP } from '../workflow-review-input.js';
import { CAP_LIMITS, type CapSetting, factoryLimit, isGroup } from '../workflow-schema.js';
import { type JobStorePort, type LockPort, lockedJob, type SettingsPort } from './ports.js';
import { type CommandSite, movePart, refuseLostSay, routeCommand, settleAnsweredSay } from './workflow-command.js';
import { type CommandRoute, phaseMove, phaseOf, stopAction, type WorkflowSide, workflowStop } from './workflow-dispatch.js';
import { authorizedAccept, isDeliveryStep, stepHandler, usageKeysOf } from './workflow-dispatch-adapters.js';
import { pickUpContinuations, type ReplayContinuation } from './workflow-continuations.js';
import {
  answerRoute, type ArbiterGrant, classicRouteEnded, type DecisionAnswer, decisionRequestFor, type Resolved, resolveDecision, restoredReplay, restoreDecisionHold, resumeDecisions, withoutRefused,
} from './workflow-decisions.js';
import { finalizeJournals, sayBindingOf } from './continuation-effects.js';
import { hookStopOf } from '../workflow-hook-checkpoint.js';
import { publishHookStop } from './workflow-hook-holds.js';
import { carriedReplay, guardedReplay, recoveredUntestedStop, stoppedUntested } from './workflow-dispatch-pickup.js';
import { type FrozenLimits, frozenLimit } from './workflow-step-model.js';
import { visualOutcome } from './workflow-visual.js';
import { commitDue, dismissedToCommit, replayTriage } from './workflow-last-review-triage.js';
import { decisionContinuations, type SettlementAdapters, type SettlementContinuations } from './workflow-dispute-settlement.js';
import { resumeSettlements } from './workflow-settlement-handoff.js';
import { atHeldReview, heldReviewReplay, pickUpReview, settledOrRenewed } from './workflow-design-proof.js';
import type { HeldCommand } from './agent-holds.js';
import { awaitsEntry, checkStepRequest } from './workflow-step-control.js';
import { reviewFacts } from './workflow-gate-reads.js';

export const RECOVERY_INVALID = 'workflow_recovery_invalid';
export const RECOVERY_INVALID_MESSAGE = 'Workflow recovery data is missing or invalid.';
const invalid = (): FactoryError => new FactoryError(RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE);

// These states have a recover transition in JOB_TRANSITIONS.
const RECOVER_FROM: readonly JobState[] = ['working', 'running_step', 'preparing_mr', 'awaiting_review', 'paused', 'waiting_limit', 'ready_for_human_review', 'handed_over'];
export const PICKUP_STATES: readonly JobState[] = ['working', 'running_step', 'awaiting_review', 'preparing_mr'];

export interface WorkflowPorts {
  store: JobStorePort;
  locks: Pick<LockPort, 'locked' | 'gitLocked' | 'lockedJob' | 'inFlight' | 'applyInFlight' | 'unlocked'>;
  // resolve reads the workspace registry. steps can supply a trusted launch.
  settings: Pick<SettingsPort, 'config'> & Partial<Pick<SettingsPort, 'resolve' | 'steps'>>;
}

export interface Recovery { snapshot: VerifiedSnapshot; store: WorkflowCheckpointStore; checkpoint: WorkflowCheckpointV1 | undefined }

async function queueHead(jobDir: string): Promise<RunnerRequest | undefined> {
  const names = (await readdir(join(jobDir, 'queue')).catch(() => [] as string[])).filter((name) => name.endsWith('.json') && !name.startsWith('.')).sort();
  const first = names[0];
  if (first === undefined) {
    return undefined;
  }
  try {
    return JSON.parse(await readFile(join(jobDir, 'queue', first), 'utf8')) as RunnerRequest;
  } catch { // A dequeued or unreadable request cannot prove this is the first turn.
    return undefined;
  }
}

export async function checkpointStore(ports: WorkflowPorts, job: Job): Promise<WorkflowCheckpointStore> {
  const scrub = await checkpointRedactor({ worktree: job.worktree ?? '', stateDir: ports.settings.config.stateDir });
  // Append the warning after the checkpoint write. Notify without holding up that change.
  return new WorkflowCheckpointStore(ports.store.jobs.dir(job.workspace, job.ticket), job, scrub, (warning) => publishBudgetWarning(ports.store.jobs, job, warning, { detach: true }));
}

// firstTurn means the runner has already dequeued the initial turn.
export async function validateRecovery(ports: WorkflowPorts, job: Job, firstTurn = false): Promise<Recovery> {
  const dir = ports.store.jobs.dir(job.workspace, job.ticket);
  let snapshot: VerifiedSnapshot | undefined;
  let checkpoint: WorkflowCheckpointV1 | undefined;
  const store = await checkpointStore(ports, job);
  try {
    snapshot = await readVerifiedSnapshot(dir, job.engine ?? 'classic');
    checkpoint = snapshot === undefined ? undefined : await store.load();
  } catch (error) {
    if (error instanceof FactoryError) {
      throw invalid();
    }
    throw error;
  }
  if (snapshot === undefined) {
    throw invalid();
  }
  if (checkpoint === undefined && !awaitsEntry(job, snapshot.payload.workflow)) {
    const initial = job.state === 'working' && job.iteration === 0;
    if (!initial || (!firstTurn && (await queueHead(dir))?.kind !== 'turn')) {
      throw invalid();
    }
  }
  return { snapshot, store, checkpoint };
}

export function edgeCapSettings(ports: WorkflowPorts, payload: FrozenLimits): Record<CapSetting, number> {
  const capOf = (setting: CapSetting): number => frozenLimit(payload, CAP_LIMITS[setting]) ?? factoryLimit(CAP_LIMITS[setting], ports.settings.config);
  return { SF_MAX_ITERATIONS: capOf('SF_MAX_ITERATIONS'), SF_GATE_MAX_ROUNDS: capOf('SF_GATE_MAX_ROUNDS') };
}

export { contextOf, sessionUsable };

const PASSING_HANDLERS: readonly string[] = ['last_review', 'evidence', 'last_review_triage', 'dashboard_screenshots', 'mr_text', 'visual'];

export { authorizedAccept };

// Write the checkpoint at the workflow's root and apply the decision of the entry. After a cut
// between these writes, go on with what is saved: a staged entry applies as it stands, and an
// applied one is left alone.
export async function enterWorkflow(ports: WorkflowPorts, { snapshot, store, checkpoint: saved }: Recovery): Promise<WorkflowCheckpointV1> {
  const { workflow } = snapshot.payload;
  const at = Date.now();
  const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
  const root = { stepId: workflow.flow.id, attempt: null, iterations: 0, edgeUses: {} };
  const checkpoint = saved ?? (await store.initialize(root, { facts: {}, results: {}, usage, now: at, edgeCapSettings: edgeCapSettings(ports, snapshot.payload) }));
  const { last, pending } = checkpoint.decisions;
  if (last !== null) {
    return checkpoint;
  }
  const id = pending?.id ?? 'entry:start';
  await (pending === null ? store.stageDecision(id, evaluateSequential(workflow, positionOf(checkpoint), undefined, contextOf(checkpoint, at, budgetOf(snapshot)))) : undefined);
  return store.applyDecision(id);
}

export class WorkflowRecovery implements WorkflowSide {
  readonly #ports: WorkflowPorts;
  readonly #store: JobStorePort;
  readonly #runnerJob: () => { workspace: string; ticket: string };
  readonly #resume: (job: Job) => Promise<unknown>;
  readonly #guard: (job: Job, request: Exclude<RunnerRequest, { kind: 'turn' }>) => void;
  readonly #adapters: SettlementAdapters;
  #replayed = false;
  #batchReplayed = false;
  #recovering = false;
  #leftHold = false;

  constructor(ports: WorkflowPorts, runnerJob: () => { workspace: string; ticket: string }, resume: (job: Job) => Promise<unknown>, guard: (job: Job, request: Exclude<RunnerRequest, { kind: 'turn' }>) => void = () => undefined, adapters: SettlementAdapters = {}) {
    this.#ports = ports;
    this.#store = ports.store;
    this.#guard = guard;
    this.#adapters = adapters;
    this.#runnerJob = runnerJob;
    this.#resume = resume;
  }

  #readJob(): Promise<Job | undefined> {
    const { workspace, ticket } = this.#runnerJob();
    return this.#store.jobs.read(workspace, ticket);
  }

  stopInvalidRecovery(job: Job): Promise<void> {
    return stopInvalidRecovery(this.#ports, job);
  }

  // Call outside the operation lock so command handlers can take it.
  // Leave invalid recovery data for the caller to handle.
  // Replay consumed answers from saved resolutions, even on an aborted run.
  async reconcile(request?: RunnerRequest): Promise<void> {
    const open = await this.#readJob();
    const stopped = open === undefined ? undefined
      : await validateRecovery(this.#ports, open).catch((error: unknown) => void (error instanceof FactoryError && error.code === RECOVERY_INVALID ? undefined : console.error(error)));
    if (open === undefined || stopped?.checkpoint === undefined) {
      return;
    }
    // Generic replay needs the checkpoint left by triage and settlement recovery.
    const checkpoint = await resumeSettlements(this.#ports, this.#continuations(), open, await replayTriage(this.#ports, this.#continuations(), open, stopped.checkpoint));
    const replay = this.#adapters.replay;
    const replaying: ReplayContinuation | undefined = replay === undefined ? undefined : async (job, key, command) => {
      // At pickup, a message whose turn ended at an agent hold waits for Go on or Retry.
      if ((await import('./agent-holds.js')).keptAtHold(job, checkpoint, key, this.#recovering, request)) return undefined;
      this.#replayed = true;
      return replay(job, key, command);
    };
    await pickUpContinuations(this.#ports, open, withoutRefused(open, checkpoint), replaying && carriedReplay(checkpoint, restoredReplay(this.#ports, this.#continuations(), replaying)));
    await replayAtStop(this.#ports, this.#continuations(), open, { store: stopped.store, checkpoint }, this.#adapters.admit);
    const { retry, replayVisual } = this.#adapters;
    const retried = retry && (async () => {
      const answered = await retry();
      this.#replayed ||= (await this.#ports.store.jobs.read(open.workspace, open.ticket))?.state !== 'needs_human';
      return answered;
    });
    const route = guardedReplay(replaying && answerRoute((job, command, kind) => this.command(job, command, kind), replaying), retried, (job) => this.heldStep(job, { kind: 'retry' }));
    await resumeDecisions(this.#ports, this.#continuations(), open, (await stopped.store.load()) ?? stopped.checkpoint, heldReviewReplay(this.#ports, route, replayVisual && ((job) => ((this.#replayed = true), replayVisual(job)))));
  }

  // Requires the runner lock and takes the operation lock after reconciling continuations.
  async recover(): Promise<void> {
    this.#replayed = false;
    this.#batchReplayed = false;
    this.#recovering = true;
    this.#leftHold = false;
    // If replayed Retry releases an agent hold, reconcile again to send the waiting user message.
    await this.reconcile().then(() => (this.#leftHold ? this.reconcile() : undefined)).finally(() => (this.#recovering = false));
    if (this.#replayed) {
      // The continuation handler owns the next step. Replaying the cursor could start it twice.
      return;
    }
    await this.#ports.locks.locked(async () => {
      const job = await this.#readJob();
      if (job === undefined || !PICKUP_STATES.includes(job.state)) {
        // Held jobs can also have missing warnings, for example after an arbiter settlement.
        await (job === undefined ? undefined : replayBudgetNotes(this.#ports, job));
        return;
      }
      if (job.state === 'running_step') {
        // The walk checks the records itself and stops the job when it cannot go on.
        await this.#ports.store.jobs.endTornEvent(job.workspace, job.ticket).then(() => replayBudgetNotes(this.#ports, job)).catch((error: unknown) => console.error(error));
        await this.#adapters.walk?.(job);
        return;
      }
      let recovery: Recovery;
      try {
        recovery = await validateRecovery(this.#ports, job);
      } catch (error) {
        if (error instanceof FactoryError && error.code === RECOVERY_INVALID) {
          await this.stopInvalidRecovery(job);
          return;
        }
        throw error;
      }
      await publishBudgetNotes(this.#ports.store.jobs, job, recovery.snapshot, recovery.checkpoint);
      if (recovery.checkpoint === undefined) {
        return;
      }
      if (hookStopOf(recovery.checkpoint) !== undefined) {
        // A failed hook stops replay even when it belongs to a branch.
        await publishHookStop(this.#ports, job);
        return;
      }
      try {
        // Stop an interrupted turn if its bound message cannot be recovered.
        await (job.state === 'working' ? refuseLostSay(this.#store.jobs.dir(job.workspace, job.ticket), recovery.checkpoint) : undefined);
        await this.#replay(job, recovery);
      } catch (error) {
        if (error instanceof BudgetRefusal) {
          // A settlement can reach the cap between replay and final admission.
          await publishBudgetStop(this.#ports, job, error);
          return;
        }
        // Preserve a workspace step's saved answer if recovery fails while carrying it out.
        const kept = await (await import('./own-step-recovery.js')).leftAnswerStop(this.#ports, job, error).catch((unread: unknown) => (console.error(unread), undefined));
        const failure = kept ?? (error instanceof FactoryError ? { code: error.code, message: error.message } : { code: 'workflow_recovery_failed', message: `Workflow recovery failed: ${(error as Error).message}`.slice(0, 1000) });
        console.error(error);
        await stopRecovery(this.#ports, job, failure);
      }
    });
    await (this.#leftHold ? this.#startHeldRound() : undefined);
    // Reconcile the last batch member's journal after replaying the confirmed batch.
    await (this.#batchReplayed ? this.reconcile() : undefined);
  }

  // Call under the operation lock. manualReset lets Resume release the reset hold.
  // Leave active attempts intact so step handlers can recover their saved results.
  async #replay(job: Job, recovery: Recovery, manualReset = false): Promise<void> {
    if (await pickUpReview(this.#ports, job, recovery, this.#adapters.replayVisual)) return;
    const workflow = recovery.snapshot.payload.workflow;
    if (job.state === 'awaiting_review' && isDeliveryStep(workflow, recovery.checkpoint!.position.stepId)) {
      await enterReview(this.#ports, job); // Commit published the review before entering its round.
      return;
    }
    recovery = { ...recovery, checkpoint: await restoreLegacyRound(this.#ports, job, recovery) };
    const now = Date.now();
    // Resume only the job's session when this run's scratch also owns it.
    const owned = await ownedImplementerSession(this.#store.jobs.dir(job.workspace, job.ticket), job);
    const usable = (of: Job, reference: string | null): boolean => sessionUsable(of, reference) && reference === owned;
    const outcome = await recoverWorkflow(recovery.store, {
      now, worktree: job.worktree ?? '', usageKeys: (stepId) => usageKeysOf(workflow, stepId), ownedElsewhere: true,
      probeSession: async (_worktree, saved) => (usable(job, saved.reference) ? 'usable' : 'unavailable'),
      // Delivery writes no effect intent. There is nothing to probe.
      probeEffect: async () => ({ kind: 'unavailable' }),
      isDelivery: (stepId) => isDeliveryStep(workflow, stepId),
      // Apply a confirmed batch before checking for a decision hold that would block replay.
      replayConfirmed: async (checkpoint) => (this.#batchReplayed = await replayConfirmed(this.#ports, job, checkpoint, this.#adapters.admit)),
      restoreHold: (checkpoint) => restoreDecisionHold(this.#ports, job, checkpoint),
      ...baselineRecovery(this.#ports, job, workflow),
      ...(manualReset && recovery.checkpoint !== undefined ? { manualReset: positionOf(recovery.checkpoint) } : {}),
    });
    if (outcome.kind === 'no_checkpoint' || outcome.kind === 'held') {
      return;
    }
    const current = (await this.#store.jobs.read(job.workspace, job.ticket)) ?? job;
    const last = outcome.checkpoint.decisions.last;
    const commits = dismissedToCommit(workflow, outcome.checkpoint) ? this.#adapters.replayPreparation : this.#adapters.replayVisual;
    if (outcome.kind === 'dispatch' && current.state === 'preparing_mr' && commitDue(workflow, outcome.checkpoint) && commits !== undefined) {
      // Commit has yet to begin. Once its attempt exists, delivery recovery owns any interruption.
      await commits(current);
      return;
    }
    // A paused review goes on from the step at the cursor or sends the Fix that is due there, and both ask
    // for an attempt. Resume does not recover again, so begin it here, as for a job in awaiting_review.
    const resumes = outcome.kind === 'dispatch' && current.paused?.from === 'awaiting_review' && !isDeliveryStep(workflow, outcome.stepId);
    if (outcome.kind === 'dispatch' && (resumes || ['working', 'awaiting_review', 'preparing_mr'].includes(current.state))) {
      const at = new Date(now).toISOString();
      await openJoin(recovery, await recovery.store.beginAttempt(positionOf(outcome.checkpoint), at, usageKeysOf(workflow, outcome.stepId)), now);
      if (!manualReset) {
        await this.#replay(job, { ...recovery, checkpoint: await recovery.store.load() }, false);
      }
      return;
    }
    // A review round can have begun before its join was open, whatever the job's state says: working behind a turn,
    // awaiting_review behind a reader that asked for no change, or paused since.
    await (outcome.kind === 'running' && phaseOf(workflow, outcome.stepId) === 'awaiting_review' ? openJoin(recovery, outcome.checkpoint, now) : undefined);
    const join = outcome.kind === 'running' ? outcome.checkpoint.joins?.[outcome.attempt] : undefined;
    if (outcome.kind === 'running' && current.state === 'working' && implementerStep(workflow, outcome.stepId) && this.#adapters.resend !== undefined) {
      // The job records a new session at init. The checkpoint gets it when the turn ends.
      // Prefer the job's session when the log proves this turn used it.
      const recorded = Object.entries(outcome.checkpoint.sessions.claude ?? {}).filter(([id]) => implementerStep(workflow, id)).map(([, saved]) => saved).sort((a, b) => a.attempt.localeCompare(b.attempt)).at(-1);
      const reference = recorded === undefined || (await ranInSession(this.#store.jobs, current, outcome.checkpoint)) ? current.session_id : recorded.reference;
      // A session that never received the Fix cannot resume it.
      const session = !(await neverSent(this.#store.jobs, current, outcome.checkpoint)) && usable(current, reference) ? 'resume' : 'fresh';
      // A fresh session needs the whole saved Fix, even when it is already in the Task.
      const whole = session === 'fresh' && current.last_applied_fix?.n === current.iteration;
      await this.#adapters.resend(whole ? toldWhole(current) : current, async () => {
        // Settle usage before replacing the interrupted attempt without charging a failure.
        const interrupted = await settleActive(this.#store.jobs, current, recovery.store, workflow).then(() => recovery.store.interruptAttempt(outcome.attempt, {}));
        await recovery.store.beginAttempt(positionOf(interrupted), new Date(now).toISOString(), usageKeysOf(workflow, outcome.stepId));
        if (whole && current.session_id !== null) await this.#store.jobs.write({ ...current, session_id: null });
      }, session, await (await import('./agent-holds.js')).refusedPrompt(this.#store.jobs, current));
    } else if (outcome.kind === 'running' && current.state === 'preparing_mr' && join !== undefined && this.#adapters.replayPreparation !== undefined) {
      // Settle usage before replacing unfinished children. Redo captures older than the join.
      // A replacement E2E child with a baseline comparison must run fresh.
      const fresh = await settleActive(this.#store.jobs, current, recovery.store, workflow).then(() => replaceUnfinished(this.#ports, current, recovery.store, workflow, outcome.checkpoint, outcome.attempt, new Date(now).toISOString()));
      if (await stoppedUntested(this.#ports, current, workflow, outcome.checkpoint, outcome.attempt)) return;
      await this.#adapters.replayPreparation(current, outcome.checkpoint.attempts[outcome.attempt]!.startedAt, fresh);
    } else if (outcome.kind === 'running' && current.state === 'preparing_mr' && join === undefined && stepHandler(workflow, outcome.stepId) === 'e2e' && this.#adapters.replayPreparation !== undefined) {
      const interrupted = await recovery.store.interruptAttempt(outcome.attempt, {});
      await recovery.store.beginAttempt(positionOf(interrupted), new Date(now).toISOString(), usageKeysOf(workflow, outcome.stepId));
      await this.#adapters.replayPreparation(current, undefined, 'e2e');
    } else if (outcome.kind === 'running' && current.state === 'preparing_mr' && this.#adapters.replayVisual !== undefined && visualReplay(workflow, outcome.stepId)) {
      // A published screenshot capture can settle at its gate. Replaying it reuses the MR draft.
      if (stepHandler(workflow, outcome.stepId) === 'design_review' && (await settledOrRenewed(this.#ports, current, recovery.store, workflow, outcome.checkpoint))) return;
      if (stepHandler(workflow, outcome.stepId) === 'visual' && (await visualOutcome(this.#store.jobs, current, outcome.attempt)) === undefined) {
        const interrupted = await recovery.store.interruptAttempt(outcome.attempt, {});
        await recovery.store.beginAttempt(positionOf(interrupted), new Date(now).toISOString(), usageKeysOf(workflow, outcome.stepId));
      }
      await this.#adapters.replayVisual(current);
    } else if (outcome.kind === 'running' && current.state === 'preparing_mr' && PASSING_HANDLERS.includes(stepHandler(workflow, outcome.stepId) ?? '') && this.#adapters.replayPreparation !== undefined) {
      // Reuse settled checks and let the next gate complete the interrupted step in place.
      await this.#adapters.replayPreparation(current, stepHandler(workflow, outcome.stepId) === 'dashboard_screenshots' ? outcome.checkpoint.attempts[outcome.attempt]!.startedAt : undefined);
    } else if (outcome.kind === 'running' && current.state === 'preparing_mr' && implementerStep(workflow, outcome.stepId) && this.#adapters.replayCheckFix !== undefined) {
      await this.#adapters.replayCheckFix(current);
    } else if (outcome.kind === 'running' && current.state === 'working' && phaseOf(workflow, outcome.stepId) === 'awaiting_review' && this.#adapters.republishTurn !== undefined) {
      // The checkpoint entered review before the job's state was published.
      await this.#adapters.republishTurn(await publishedJob(this.#store.jobs, current, outcome.checkpoint));
    } else if (outcome.kind === 'delivery_interrupted') {
      return; // Delivery recovery stops an interrupted commit or repairs the hand-over.
    } else if (outcome.kind === 'needs_human' || outcome.kind === 'proof_lost') {
      await stopInvalidRecovery(this.#ports, current);
    } else if ((outcome.kind === 'human_stop' || outcome.kind === 'cost_stop') && last !== null) {
      await this.publish(await publishedJob(this.#store.jobs, current, outcome.checkpoint), workflow, last.id, outcome.decision);
    } else if (last !== null && last.id.startsWith('command:')) {
      await this.publish(current, workflow, last.id, last.decision);
    }
  }

  firstTurn(job: Job): Promise<void> {
    return this.#ports.locks.locked(async () => {
      let recovery: Recovery;
      try {
        recovery = await validateRecovery(this.#ports, job, true);
      } catch (error) {
        if (error instanceof FactoryError && error.code === RECOVERY_INVALID) {
          await this.stopInvalidRecovery(job);
        }
        throw error;
      }
      if (recovery.checkpoint !== undefined) {
        return;
      }
      const { store, snapshot: { payload } } = recovery;
      const at = now();
      const checkpoint = await enterWorkflow(this.#ports, recovery);
      const entry = checkpoint.decisions.last!.decision;
      if (entry.kind === 'advance' && entry.to !== null) {
        const begun = (await store.beginAttempt(positionOf(checkpoint), at, usageKeysOf(payload.workflow, entry.to))).position.attempt!;
        // Stamp unfused launches for usage recovery. A fused turn gets its stamp at dequeue.
        await (payload.budget_fuse !== undefined ? undefined : store.amend((next) => (next.attempts[begun]!.admitted_at = at, true)));
      }
    });
  }

  stepRequest(job: Job, request: RunnerRequest): Promise<boolean> {
    return checkStepRequest(this.#store.jobs, job, request);
  }

  checkSend(job: Job): Promise<void> {
    return lockedJob(this.#ports.locks, { workspace: job.workspace, ticket: job.ticket }, async () => {
      const recovery = await validateRecovery(this.#ports, job);
      await refuseOverBudget(this.#store.jobs, job, recovery.snapshot, recovery.checkpoint);
    });
  }

  // Check pending usage before clearing the hold. A budget refusal leaves the job at the hold.
  checkResume(job: Job): Promise<void> {
    return lockedJob(this.#ports.locks, { workspace: job.workspace, ticket: job.ticket }, async () => {
      let recovery: Recovery;
      try {
        recovery = await validateRecovery(this.#ports, job);
      } catch (error) {
        if (error instanceof FactoryError && error.code === RECOVERY_INVALID) {
          await this.stopInvalidRecovery(job);
        }
        throw error;
      }
      // Before the first change the walk follows what is saved and asks for the budget at the next launch.
      if (job.paused?.from === 'running_step') return;
      const stop = await budgetStopNow(this.#store.jobs, job, recovery.snapshot, recovery.checkpoint);
      const published = stop === undefined ? undefined : workflowStop(stop, recovery.checkpoint!.position.stepId);
      if (published?.kind === 'stop') {
        throw new FactoryError('invalid_state', published.error.message);
      }
      if (recovery.checkpoint !== undefined) {
        await this.#replay(job, recovery, true);
      }
    });
  }

  #site(): CommandSite {
    return {
      ports: this.#ports, guard: this.#guard, continuations: () => this.#continuations(),
      publish: (current, workflow, id, decision) => this.publish(current, workflow, id, decision),
    };
  }

  move(job: Job): Promise<string> {
    const scope = { workspace: job.workspace, ticket: job.ticket };
    return lockedJob(this.#ports.locks, scope, () => movePart(this.#site(), scope));
  }

  // requestId binds a Say to the runner's saved request.
  command(job: Job, request: Exclude<RunnerRequest, { kind: 'turn' }>, kind: CommandKind, requestId?: string): Promise<CommandRoute> {
    return lockedJob(this.#ports.locks, { workspace: job.workspace, ticket: job.ticket }, async () => {
      if (kind === 'review' || kind === 'say') {
        // Carry out the workspace step's saved answer first, after the command's state checks.
        const current = await this.#store.job(job.workspace, job.ticket);
        await (await import('./own-step-recovery.js')).followLeftAnswer(this.#ports, current, () => this.#guard(current, request));
      }
      return routeCommand(this.#site(), { workspace: job.workspace, ticket: job.ticket }, request, kind, requestId);
    });
  }

  resolveDecision(job: Job, request: DecisionAnswer, grant?: ArbiterGrant): Promise<Resolved> {
    return this.#ports.locks.locked(() => resolveDecision(this.#ports, this.#continuations(), job, request, grant));
  }

  confirmDecisionBatch(job: Job, request: BatchRequest): Promise<Confirmed> {
    return this.#ports.locks.locked(() => confirmBatch(this.#ports, this.#continuations(), job, request, this.#adapters.admit));
  }

  #continuations(): SettlementContinuations {
    return decisionContinuations(this.#adapters, (current, workflow, id, decision) => this.publish(current, workflow, id, decision), this.#recovering, () => (this.#replayed = true));
  }

  // Filter out budget-refused journals before generic finalization.
  async finalize(): Promise<void> {
    const job = await this.#readJob();
    const recovery = job === undefined ? undefined : await validateRecovery(this.#ports, job).catch(() => undefined);
    if (job !== undefined && recovery?.checkpoint !== undefined) {
      const { store, checkpoint } = recovery;
      await this.#ports.locks.locked(async () => {
        await finalizeJournals(this.#ports, job, withoutRefused(job, checkpoint));
        // Reload after finalization so a delivered message cannot answer another stop of that code.
        const left = checkpoint.continuations === undefined ? undefined : await store.load();
        for (const key of Object.keys(left?.continuations ?? {})) {
          await settleAnsweredSay(this.#ports, job, store, left!, key);
        }
      });
    }
  }

  sayBinding(job: Job, id: string): Promise<{ sha256: string; continuation: string } | undefined> {
    return sayBindingOf(this.#ports, job, id);
  }

  async heldRoundGoOn(job: Job, message: string): Promise<boolean> {
    return (await import('./agent-holds.js')).heldRoundGoOn(this.#ports, job, message);
  }
  heldReview = (job: Job): Promise<boolean> => atHeldReview(this.#ports, job);

  // Call in the runner with its turns ended, outside the operation lock.
  // Undefined leaves the job as it was. Native delegates a Retry to the handler that reruns Clean.
  // A replayed Retry leaves the hold without taking an edge. Pickup runs the step.
  async heldStep(given: Job, command: HeldCommand): Promise<{ state: JobState } | 'native' | undefined> {
    const next = await this.#ports.locks.locked(async () => (await import('./agent-holds.js')).leaveHold(this.#ports, await this.#readJob(), given, command, this.#guard));
    if (next === undefined || next === 'native') {
      return next;
    }
    handedSays.clear(); // The old turn has ended. Let recovery send its bound Say again.
    if (this.#recovering) {
      this.#leftHold = true;
      return { state: next.state };
    }
    await this.recover();
    await this.#startHeldRound();
    return { state: (await this.#store.job(next.workspace, next.ticket)).state };
  }

  #startHeldRound(): Promise<void> {
    return this.#ports.locks.locked(async () => {
      const job = await this.#readJob();
      await (job?.state === 'awaiting_review' ? this.#adapters.resumeRound?.(job) : undefined);
    });
  }

  classicContinued(job: Job, requestId: string, key: string): Promise<void> {
    return this.#ports.locks.locked(() => classicRouteEnded(this.#ports, job, requestId, key));
  }

  // Restore the request's hold when the command refused at the saved stop.
  classicRefused(job: Job, requestId: string): Promise<void> {
    return this.#ports.locks.locked(() => classicRouteEnded(this.#ports, job, requestId));
  }

  // Call under the operation lock. Write the decision ID with the job change so replay is safe.
  async publish(job: Job, workflow: EffectiveWorkflow, id: string, decision: WorkflowDecision): Promise<Job> {
    if (job.workflow_decision === id) {
      return job;
    }
    const marked: Job = { ...job, workflow_decision: id };
    if (decision.kind === 'needs_human') {
      // Preserve specific failure codes when their result records prove them.
      const untested = recoveredUntestedStop(workflow, (await validateRecovery(this.#ports, job).catch(() => undefined))?.checkpoint, decision.source.attempt);
      const classic = untested ?? (await recoveredE2eStop(this.#ports, job, decision)) ?? (await (await import('./own-step-recovery.js')).recoveredOwnStepStop(this.#ports, job, decision));
      const stop = workflowStop(decision.reason, decision.at, classic, undefined, job.state === 'running_step');
      const error = stop.kind === 'stop' ? (await decisionRequestFor(this.#ports, job, decision, stop.error)) ?? stop.error : undefined;
      switch (error === undefined ? undefined : stopAction(job.state)) {
        case 'publish':
          return this.#store.transition(marked, 'needs_human', 'publish', error);
        case 'stop_step':
          return this.#store.transition(marked, 'needs_human', 'stop_step', error);
        case 'verdict':
          return this.#store.transition(marked, 'needs_human', 'verdict', error);
        case 'mr_turn_end':
          return this.#store.transition(marked, 'needs_human', 'mr_turn_end', error);
      }
      const held: Job = job.state === 'needs_human' && error?.code === 'decision_requested' ? { ...marked, error } : marked;
      await this.#store.jobs.write(held);
      return held;
    }
    const to = decision.kind === 'wait' ? undefined : decision.to;
    switch (to === null || to === undefined ? undefined : phaseMove(job.state, phaseOf(workflow, to))?.action) {
      case 'publish':
        return this.#store.transition(marked, 'awaiting_review', 'publish');
      case 'fix':
        return this.#store.transition(marked, 'working', 'fix');
      case 'prepare_mr':
        return this.#store.transition(marked, 'preparing_mr', 'prepare_mr');
      case 'tests':
        return this.#store.transition(marked, 'working', 'tests');
    }
    await this.#store.jobs.write(marked);
    return marked;
  }

  // Match the queued reset to its parking timestamp so it cannot wake a later hold.
  limitReset(job: Job, request: Extract<RunnerRequest, { kind: 'limit_reset' }>): Promise<unknown> {
    return this.#ports.locks.locked(async () => {
      const current = await this.#ports.store.jobs.read(job.workspace, job.ticket);
      if (current === undefined || current.state !== 'waiting_limit' || current.limit === undefined || current.limit.reset_seen === true || current.paused?.at !== request.parkedAt) {
        return 'skipped';
      }
      if (Date.now() < Date.parse(current.limit.resets_at)) {
        return 'waiting';
      }
      if (!request.resume) {
        await this.#ports.store.jobs.write({ ...current, limit: { ...current.limit, reset_seen: true, notified_at: now() } });
        return 'waiting';
      }
      let recovery: Recovery;
      try {
        recovery = await validateRecovery(this.#ports, current);
      } catch (error) {
        if (error instanceof FactoryError && error.code === RECOVERY_INVALID) {
          await this.stopInvalidRecovery(current);
          return 'failed';
        }
        throw error;
      }
      if (current.paused.from === 'running_step') return 'resume'; // The walk asks for the budget at the next launch.
      const stop = await budgetStopNow(this.#store.jobs, current, recovery.snapshot, recovery.checkpoint);
      if (stop !== undefined) {
        await publishBudgetStop(this.#ports, current, new BudgetRefusal(stop), undefined, { state: 'waiting_limit', action: 'limit_reset' });
        return 'failed';
      }
      return current.paused.from === 'preparing_mr' ? 'replay' : 'resume';
    }).then(async (outcome) => {
      if (outcome !== 'resume' && outcome !== 'replay') {
        return outcome;
      }
      // Resume takes the operation lock itself.
      await this.#resume(job);
      if (outcome === 'resume') {
        return 'resumed';
      }
      await this.recover();
      return (await this.#store.jobs.read(job.workspace, job.ticket))?.state === 'needs_human' ? 'failed' : 'resumed';
    });
  }
}

// Open the join of the parallel group at the cursor, unless it is open. Without one the round's reviewers
// have no attempts of their own, and what they cost is lost.
async function openJoin({ snapshot, store }: Pick<Recovery, 'snapshot' | 'store'>, checkpoint: WorkflowCheckpointV1, at: number): Promise<void> {
  const { workflow } = snapshot.payload;
  const { stepId, attempt } = checkpoint.position;
  const node = place(workflow.flow).find((placed) => placed.node.id === stepId)?.node;
  if (attempt === null || node === undefined || !isGroup(node) || node.kind !== 'parallel' || checkpoint.joins?.[attempt] !== undefined) {
    return;
  }
  await store.beginJoin(planParallel(workflow, { ...positionOf(checkpoint), attempt }, contextOf(checkpoint, at, budgetOf(snapshot))), new Date(at).toISOString(), (childId) => usageKeysOf(workflow, childId));
}

// Hold the operation lock. An earlier release passed a small change on without its reviews: it saved
// review facts that ask for no reviewer and opened the round without one. Call this before such a round is
// planned, dispatched or settled. It saves the facts that apply to the job and gives the open round its
// missing reviewers; children that are there and their results stay. A round that was passed without a
// reviewer opens again while the job still waits for its review, because no preparation has begun.
// One write, so a cut leaves the round as it was or whole. Each reviewer's launch checks the budget.
// A job in preparation goes on where it stands.
export async function restoreLegacyRound(ports: WorkflowPorts, job: Job, { snapshot, store, checkpoint }: Recovery): Promise<WorkflowCheckpointV1 | undefined> {
  const phase = job.paused?.from ?? job.state;
  if (job.quick_fix === undefined || checkpoint === undefined || (phase !== 'working' && phase !== 'awaiting_review')) {
    return checkpoint;
  }
  const { workflow } = snapshot.payload;
  const facts: Record<string, boolean> = reviewFacts(ports.settings.config, job);
  const stale = Object.entries(facts).some(([fact, value]) => checkpoint.context.facts[fact] !== value);
  const { position, attempts, joins = {} } = checkpoint;
  const nodes = place(workflow.flow);
  const entry = (stepId: string): number => nodes.find(({ node }) => node.id === stepId)?.entry ?? -1;
  // Attempt IDs sort by time, so the last round is the one that the cursor left.
  const passed = phase === 'awaiting_review' && !isDeliveryStep(workflow, position.stepId) && entry(position.stepId) > entry(REVIEW_ROUND_GROUP);
  const round = position.stepId === REVIEW_ROUND_GROUP ? position.attempt : passed ? Object.keys(attempts).filter((id) => attempts[id]!.stepId === REVIEW_ROUND_GROUP).sort().at(-1) ?? null : null;
  const join = round === null ? undefined : joins[round];
  const reopens = stale && join?.plan.childIds.length === 0 && attempts[round!]?.disposition === 'completed';
  if (round === null || join === undefined || !(reopens || attempts[round]?.disposition === 'active')) {
    return stale ? store.amend((next) => (Object.assign(next.context.facts, facts), true)) : checkpoint;
  }
  const startedAt = now();
  const context = contextOf(checkpoint, Date.parse(startedAt), budgetOf(snapshot));
  const planned = planParallel(workflow, { ...positionOf(checkpoint), stepId: REVIEW_ROUND_GROUP, attempt: round }, { ...context, facts: { ...context.facts, ...facts } }).childIds;
  const missing = planned.filter((childId) => join.childAttempts[childId] === undefined);
  if (!stale && missing.length === 0) {
    return checkpoint;
  }
  return store.amend((next) => {
    const begin = (stepId: string): string => {
      const id = freshAttempt(next, startedAt);
      next.attempts[id] = { stepId, startedAt, usageKeys: usageKeysOf(workflow, stepId), disposition: 'active', artifacts: [] };
      return id;
    };
    Object.assign(next.context.facts, facts);
    let group = round;
    if (reopens) {
      for (const id of activeAttempts(next)) {
        if (next.attempts[id]?.disposition === 'active') next.attempts[id].disposition = 'interrupted';
      }
      next.results = Object.fromEntries(Object.entries(next.results).filter(([, result]) => result.attempt < round));
      next.decisions.pending = null;
      group = begin(REVIEW_ROUND_GROUP);
      next.position = { stepId: REVIEW_ROUND_GROUP, attempt: group };
    }
    const childAttempts = { ...join.childAttempts, ...Object.fromEntries(missing.map((childId) => [childId, begin(childId)])) };
    const childIds = nodes.map(({ node }) => node.id).filter((childId) => childAttempts[childId] !== undefined);
    next.joins = { ...next.joins, [group]: { plan: { groupId: REVIEW_ROUND_GROUP, groupAttempt: group, childIds }, childAttempts, completions: join.completions } };
    return true;
  });
}

// A turn publishes its iteration before job.json names it. After a cut in between, give the job what the
// turn's end would have saved. The result bound to the turn's attempt names the iteration: its gate binds
// it only once the iteration is complete. One that cannot be read fails the recovery, because the readers
// would otherwise get the version before the turn.
async function publishedJob(jobs: Pick<JobStorePort['jobs'], 'readMeta'>, job: Job, { attempts, decisions }: Pick<WorkflowCheckpointV1, 'attempts' | 'decisions'>): Promise<Job> {
  const turn = decisions.last?.decision.source.attempt ?? null;
  const bound = turn === null ? undefined : attempts[turn]?.resultRef;
  if (job.state !== 'working' || bound?.step !== 'implementer' || bound.iteration <= job.iteration) {
    return job;
  }
  const { base_commit: base = job.base_commit } = await jobs.readMeta(job.workspace, job.ticket, bound.iteration);
  const onTarget = job.worktree !== null && job.target_commit !== null && job.target_commit !== job.base_commit && (await isAncestor(job.worktree, job.target_commit, 'HEAD'));
  return { ...job, iteration: bound.iteration, base_commit: base, ...(onTarget ? { mr_conflict_turn: false } : {}), ...(job.unpublished_cost_usd === undefined ? {} : { unpublished_cost_usd: 0 }) };
}

export function stopInvalidRecovery(ports: WorkflowPorts, job: Job): Promise<void> {
  return stopRecovery(ports, job, { code: RECOVERY_INVALID, message: RECOVERY_INVALID_MESSAGE });
}

// Call under the operation lock. Reread the job so a stale failure cannot stop a replacement run.
// A recovery failure can replace a decision hold.
export async function stopRecovery(ports: WorkflowPorts, job: Job, failure: { code: string; message: string }): Promise<void> {
  const current = await ports.store.jobs.read(job.workspace, job.ticket);
  if (current === undefined || current.created_at !== job.created_at) return;
  if (current.state === 'needs_human' && current.error?.code === 'decision_requested') {
    await ports.store.jobs.write({ ...current, error: failure });
    return;
  }
  if (!RECOVER_FROM.includes(current.state)) return;
  // The transitions test looks for this call on core.
  const core = ports.store;
  await core.transition(current, 'needs_human', 'recover', failure);
}

export { servePickup, workflowReplay } from './workflow-dispatch-pickup.js';

export function implementerStep(workflow: EffectiveWorkflow, stepId: string): boolean {
  const node = place(workflow.flow).find((placed) => placed.node.id === stepId)?.node;
  const actions = workflow.bindings.actions ?? {};
  return node !== undefined && !isGroup(node) && Object.hasOwn(actions, node.action) && ['implement', 'fix'].includes(actions[node.action]!.handler);
}

// Revalidate the saved draft and replay from the cursor without another MR text turn.
function visualReplay(workflow: EffectiveWorkflow, stepId: string): boolean {
  return ['last_review', 'last_review_triage', 'visual', 'design_review', 'evidence'].includes(stepHandler(workflow, stepId) ?? '');
}
