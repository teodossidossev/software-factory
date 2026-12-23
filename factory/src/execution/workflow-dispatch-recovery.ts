// The workflow engine's side of a job's runner (src/execution/workflow-dispatch.ts routes to it):
// the validation of a job's recovery data, the pickup after each lock the runner takes, the stop of a
// job whose recovery data is invalid, the first turn, the user's commands, the pin of a run to the
// classic engine, and the workflow's own reset of a parked job.
//
// Validation: the job's frozen workflow (src/workflow-snapshot.ts's readWorkflowSnapshot) and its
// checkpoint as the store loads it (src/workflow-checkpoint.ts: the snapshot's digest, the job's
// run). A job with a verified snapshot and no checkpoint is valid only on its initial working run
// (working, no published iteration) while the queue's head is its first turn; any other missing or
// refused data is invalid. The pickup validates every job that runs (working, awaiting_review,
// preparing_mr); a paused or parked one only on Resume or the reset. An invalid job stops
// (stopInvalidRecovery: the job read again under the operation lock, still the run and in a state
// with a recover row) with workflow_recovery_invalid, and Send refuses with that error while the data
// stays invalid.
//
// The pickup, under the operation lock as the runner's owner: a missing mirror of the checkpoint's
// superseded is repaired on job.json first; then src/workflow-recovery.ts's recoverWorkflow replays
// the checkpoint (an interrupted attempt replaced without a failure, a join's settled children
// kept, usage settled once per attempt, a decision staged and applied once per ID). An interrupted
// delivery step is marked interrupted and the run pinned (delivery), then left to the classic
// recovery (mr_serve_restarted, the hand-over's repair, the push's recorded state): no intent, no
// receipt, never a new push, never a new attempt. A stock command edge's continuation a cut left
// behind is picked up first, at any state (src/execution/workflow-decisions.ts's pickUpContinuations).
//
// The pin: every classic handler that changes a workflow job, after its guards and before it
// changes anything, records the checkpoint's superseded and mirrors it on job.json
// (workflow_superseded): a quick fix, a move, the classic recovery of an interrupted delivery step
// (the runner's pickup, or sf serve's under the job's runner lock it takes for the change), the
// Guard Fix MR preparation's worktree scan selects (delivery, pinGuardFix), and a
// command the workflow misses (undeclared, or no edge of it matches; at its classic handler's first
// change of the job's files,
// Core.pinOnFirstChange). The run is classic from then on, whatever the selector
// says; nothing unpins it.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FactoryError } from '../errors.js';
import { type Job, type JobState, now } from '../jobs.js';
import { ownedImplementerSession } from '../agent-scratch.js';
import { retireSay, type RunnerRequest } from '../runner.js';
import { checkpointRedactor, positionOf, readBoundResult, WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { pinClassic, pinDelivery, pinGuardFix } from './workflow-pin.js';
import { BudgetRefusal, budgetOf } from '../workflow-checkpoint-budget.js';
import { budgetStopNow, publishBudgetNotes, publishBudgetStop, publishBudgetWarning, refuseOverBudget, replayBudgetNotes } from './workflow-budget.js';
import { settleActive } from './workflow-sessions.js';
import { evaluateCommand, evaluateSequential, type CommandKind, isCommandEdge, type WorkflowDecision } from '../workflow-evaluator.js';
import { contextOf, recoverWorkflow, sessionUsable } from '../workflow-recovery.js';
import { baselineRecovery, comparisonAccept, OPTED_RETRY_REFUSAL, optedRetryAt, recoveredE2eStop, replaceUnfinished, STANDALONE_RETRY_REFUSAL, workflowRetryOf } from './e2e-baseline.js';
import { type BatchRequest, confirmBatch, type Confirmed, replayAtStop, replayConfirmed } from './workflow-confirmation.js';
import { readVerifiedSnapshot, type VerifiedSnapshot } from '../workflow-snapshot.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { place } from '../workflow-graph.js';
import { planParallel } from '../workflow-parallel.js';
import { isGroup } from '../workflow-schema.js';
import { canonicalStop, UNAVAILABLE_CHECKS } from '../stops.js';
import { type JobStorePort, type LockPort, lockedJob, type SettingsPort } from './ports.js';
import { checkAcceptable } from './test-step.js';
import { type CommandRoute, type EngineSelector, jobEngine, phaseMove, phaseOf, runEngine, stopAction, type WorkflowSide, workflowStop } from './workflow-dispatch.js';
import {
  attemptProved, authorizedAccept, commandFacts, comparisonRetryFrom, continuationAction, isDeliveryStep, openContinuation, originalStop, ownedRequest, pickUpContinuations, type ReplayContinuation, stepHandler, stockEdge, usageKeysOf,
  verifiedUnavailable, floorRetry, floorRetryAsked,
} from './workflow-dispatch-adapters.js';
import {
  answerRoute, type ArbiterGrant, classicRouteEnded, type DecisionAnswer, decisionRequestFor, type Resolved, resolveDecision, restoredReplay, restoreDecisionHold, resumeDecisions, withoutRefused,
} from './workflow-decisions.js';
import { finalizeJournals, sayBindingOf } from './continuation-effects.js';
import { hookStopOf } from '../workflow-hook-checkpoint.js';
import { publishHookStop } from './workflow-hook-holds.js';
import { withJournal } from './continuation-journal.js';
import { carriedReplay, guardedReplay, repairHeldPin, resumeGuardFix } from './workflow-dispatch-pickup.js';
import { visualOutcome } from './workflow-visual.js';
import { checkLastReviewSend } from '../last-review-choices.js';
import { dismissedToCommit, replayTriage } from './workflow-last-review-triage.js';
import { decisionContinuations, resumeSettlements, settleNative, type SettlementAdapters, type SettlementContinuations } from './workflow-dispute-settlement.js';
import { conflictPickup } from './workflow-commit-conflict.js';
import { refuseConflictHold } from '../turn-admission.js';
import { atHeldReview, heldReviewReplay, pickUpReview, settledOrRenewed } from './workflow-design-proof.js';

export const RECOVERY_INVALID = 'workflow_recovery_invalid';
export const RECOVERY_INVALID_MESSAGE = 'Workflow recovery data is missing or invalid.';
const invalid = (): FactoryError => new FactoryError(RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE);

// The states a job may stop from with workflow_recovery_invalid (the recover rows of JOB_TRANSITIONS).
const RECOVER_FROM: readonly JobState[] = ['working', 'preparing_mr', 'awaiting_review', 'paused', 'waiting_limit', 'ready_for_human_review', 'handed_over'];
// The states the pickup validates: the job runs.
export const PICKUP_STATES: readonly JobState[] = ['working', 'awaiting_review', 'preparing_mr'];

// What the workflow's side uses: the job store, the operation lock and the settings (the engine).
export interface WorkflowPorts {
  store: JobStorePort;
  // gitLocked: the workspace's Git lock (a declared Accept's delivered tree, authorizedAccept).
  locks: Pick<LockPort, 'locked' | 'gitLocked' | 'lockedJob' | 'inFlight' | 'applyInFlight' | 'unlocked'>;
  // resolve: the workspace as the registry holds it now (absent in a port made by hand: none known).
  settings: Pick<SettingsPort, 'config' | 'engine'> & Partial<Pick<SettingsPort, 'resolve' | 'steps'>>; // steps: the dispatch's trusted launch (agentLaunchFor)
}

// A job's recovery data as validated: its snapshot, its store and its checkpoint (none on the
// initial working run).
export interface Recovery { snapshot: VerifiedSnapshot; store: WorkflowCheckpointStore; checkpoint: WorkflowCheckpointV1 | undefined }

// The ids of the requests queued for the job's runner, oldest first.
async function queueHead(jobDir: string): Promise<RunnerRequest | undefined> {
  const names = (await readdir(join(jobDir, 'queue')).catch(() => [] as string[])).filter((name) => name.endsWith('.json') && !name.startsWith('.')).sort();
  const first = names[0];
  if (first === undefined) {
    return undefined;
  }
  try {
    return JSON.parse(await readFile(join(jobDir, 'queue', first), 'utf8')) as RunnerRequest;
  } catch { // a request being taken or not JSON is no first turn
    return undefined;
  }
}

// The job's checkpoint store, its redaction the job's worktree and the factory's tokens.
export async function checkpointStore(ports: WorkflowPorts, job: Job): Promise<WorkflowCheckpointStore> {
  const scrub = await checkpointRedactor({ worktree: job.worktree ?? '', stateDir: ports.settings.config.stateDir });
  // The run's first budget warning appended as it is committed, its notification sent after the change (src/execution/workflow-budget.ts).
  return new WorkflowCheckpointStore(ports.store.jobs.dir(job.workspace, job.ticket), job, scrub, (warning) => publishBudgetWarning(ports.store.jobs, job, warning, { detach: true }));
}

// The job's recovery data, validated (the file's header); invalid (workflow_recovery_invalid)
// otherwise. firstTurn: the caller is the first turn itself (the queue's head was taken).
export async function validateRecovery(ports: WorkflowPorts, job: Job, firstTurn = false): Promise<Recovery> {
  const dir = ports.store.jobs.dir(job.workspace, job.ticket);
  let snapshot: VerifiedSnapshot | undefined;
  let checkpoint: WorkflowCheckpointV1 | undefined;
  const store = await checkpointStore(ports, job);
  try {
    snapshot = await readVerifiedSnapshot(dir, jobEngine(job)); // the frozen engine: a fuse it requires or refuses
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
  if (checkpoint === undefined) {
    const initial = job.state === 'working' && job.iteration === 0;
    if (!initial || (!firstTurn && (await queueHead(dir))?.kind !== 'turn')) {
      throw invalid();
    }
  }
  return { snapshot, store, checkpoint };
}

// The edge caps' settings as the config resolves them (classic.yaml's review_fix reads
// SF_MAX_ITERATIONS, as the classic Fix round limit does): what the first turn freezes in the
// checkpoint's context.
export function edgeCapSettings(ports: WorkflowPorts): { SF_MAX_ITERATIONS: number; SF_GATE_MAX_ROUNDS: number } {
  return { SF_MAX_ITERATIONS: ports.settings.config.maxIterations, SF_GATE_MAX_ROUNDS: ports.settings.config.gateMaxRounds };
}

export { contextOf, sessionUsable }; // they live in src/workflow-recovery.ts, re-exported here for their importers

// The steps whose recorded session the Implementer's turns resume.
const IMPLEMENTER_SESSIONS: readonly string[] = ['implement', 'fix'];

// The steps MR preparation goes on from, by their action's handler: a gate's in passing (the last review's triage among them, run
// again where it stands), the capture, the MR text outside mr_prep, the paired screenshots (replayed by replayVisual, as the
// evidence check after them).
const PASSING_HANDLERS: readonly string[] = ['last_review', 'evidence', 'last_review_triage', 'dashboard_screenshots', 'mr_text', 'visual'];

// A declared Accept's authorization lives with the adapters (src/execution/workflow-dispatch-adapters.ts).
export { authorizedAccept };

// A decision staged and applied under its ID.
async function decide(store: WorkflowCheckpointStore, id: string, decision: WorkflowDecision): Promise<WorkflowCheckpointV1> {
  await store.stageDecision(id, decision);
  return store.applyDecision(id);
}

// The workflow's side of the runner of one job (WorkflowSide). runnerJob: runner mode's job.
export class WorkflowRecovery implements WorkflowSide {
  readonly #ports: WorkflowPorts;
  // The job store, held apart so every state change is written as this.#store.transition.
  readonly #store: JobStorePort;
  readonly #runnerJob: () => { workspace: string; ticket: string };
  readonly #select: EngineSelector;
  readonly #resume: (job: Job) => Promise<unknown>;
  readonly #guard: (job: Job, request: Exclude<RunnerRequest, { kind: 'turn' }>) => void;
  readonly #adapters: SettlementAdapters;
  // A continuation's handler run again by this reconcile (pickUpContinuations' replay): it launched the job's next step here, which the pickup's own replay leaves alone.
  #replayed = false;
  // A confirmed batch's members this pickup replayed: a reconcile right after carries out their last one's journal.
  #batchReplayed = false;
  // While recover reconciles: the round a settlement goes back to is the runner's resume's to start, never started here too.
  #recovering = false;

  // resume: the classic Resume of a paused or parked job without a message (the reset's); guard: the
  // classic request's state checks (ControlPart.checkRequest), the owner's before a declared command;
  // adapters: the classic entry points the pickup replays an interrupted step with.
  constructor(ports: WorkflowPorts, runnerJob: () => { workspace: string; ticket: string }, resume: (job: Job) => Promise<unknown>, guard: (job: Job, request: Exclude<RunnerRequest, { kind: 'turn' }>) => void = () => undefined, adapters: SettlementAdapters = {}) {
    this.#ports = ports;
    this.#store = ports.store;
    this.#guard = guard;
    this.#adapters = adapters;
    this.#runnerJob = runnerJob;
    this.#select = ports.settings.engine ?? jobEngine;
    this.#resume = resume;
  }

  // The runner's job as job.json holds it now, when its run is on the workflow engine.
  async #workflowJob(): Promise<Job | undefined> {
    const { workspace, ticket } = this.#runnerJob();
    const job = await this.#ports.store.jobs.read(workspace, ticket);
    return job !== undefined && runEngine(this.#select, job) === 'workflow' ? job : undefined;
  }

  stopInvalidRecovery(job: Job): Promise<void> {
    return stopInvalidRecovery(this.#ports, job);
  }

  // The continuations a cut left open, at any state and outside the operation lock (a replay runs
  // the classic handler, which takes it): the pickup's first step, and the runner's before each
  // request. Invalid recovery data is the pickup's stop to report (Send refuses on it); any other
  // failure is logged. Then a confirmed batch's Yes a cut left at its stop (replayAtStop), and the consumed decisions a cut left
  // in their journal, carried on from their saved resolutions (resumeDecisions): also on a run claimed on the workflow engine and
  // pinned to classic since (its classic route's pin) or aborted (its Stop), whose other continuations are archival.
  async reconcile(): Promise<void> {
    const { workspace, ticket } = this.#runnerJob();
    const open = await this.#ports.store.jobs.read(workspace, ticket);
    const stopped = open === undefined || this.#select(open) !== 'workflow' ? undefined
      : await validateRecovery(this.#ports, open).catch((error: unknown) => void (error instanceof FactoryError && error.code === RECOVERY_INVALID ? undefined : console.error(error)));
    if (open === undefined || stopped?.checkpoint === undefined) {
      return;
    }
    // A consumed triage answer a cut left before it was carried out goes first (replayTriage), then a dispute's settlement (resumeSettlements); the others are reconciled against the checkpoint they left.
    const checkpoint = await resumeSettlements(this.#ports, this.#continuations(), open, await replayTriage(this.#ports, this.#continuations(), open, stopped.checkpoint));
    const replay = this.#adapters.replay;
    const replaying: ReplayContinuation | undefined = replay === undefined ? undefined : (job, key, request) => {
      this.#replayed = true;
      return replay(job, key, request);
    };
    await pickUpContinuations(this.#ports, open, withoutRefused(open, checkpoint), replaying && carriedReplay(checkpoint, restoredReplay(this.#ports, this.#continuations(), replaying)), checkpoint.superseded !== undefined || open.workflow_superseded !== undefined);
    await replayAtStop(this.#ports, this.#continuations(), open, { store: stopped.store, checkpoint }, this.#adapters.admit);
    await resumeDecisions(this.#ports, this.#continuations(), open, (await stopped.store.load()) ?? stopped.checkpoint, ...[this.#adapters.replayClassic, ...(replaying === undefined ? [] : [undefined, this.#adapters.replayClassic].map((native) => answerRoute((job, request, kind) => this.command(job, request, kind), replaying, native)))]
      .map((route) => heldReviewReplay(this.#ports, guardedReplay(this.#ports, route, this.#adapters.replayClassic), this.#adapters.replayVisual && ((job) => ((this.#replayed = true), this.#adapters.replayVisual!(job))))));
    // A run pinned for its Guard Fix whose journal still owes the Fix's turn: sent now, keyed with it.
    await resumeGuardFix(this.#ports, this.#runnerJob(), this.#adapters.resend);
  }

  // The pickup (the file's header). Only in the runner, as the lock's owner.
  async recover(): Promise<void> {
    this.#replayed = false;
    this.#batchReplayed = false;
    // A rebase conflict's rollback record at Commit left behind: the recovery stop, before any replay or pin (workflow-commit-conflict.ts).
    const conflicted = await this.#ports.locks.locked(async () => {
      const job = await this.#workflowJob();
      return job !== undefined && (await conflictPickup(this.#ports, job));
    });
    if (conflicted) return;
    this.#recovering = true;
    await this.reconcile().finally(() => (this.#recovering = false));
    if (this.#replayed) {
      // A handler run again launched the job's next step here: the checkpoint's replay would launch it twice.
      return;
    }
    await this.#ports.locks.locked(async () => {
      const job = await this.#workflowJob();
      if (job === undefined || !PICKUP_STATES.includes(job.state)) {
        // A held job's lost pin mirror, then its missing budget notes (a decision stop's arbiter settlement), replayed all the same.
        await (job === undefined ? undefined : repairHeldPin(this.#ports, job).then((held) => replayBudgetNotes(this.#ports, held)));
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
      await publishBudgetNotes(this.#ports.store.jobs, job, recovery.snapshot, recovery.checkpoint); // a note the log lacks, replayed
      if (recovery.checkpoint === undefined) {
        return;
      }
      await this.#repairMirror(job, recovery.checkpoint);
      if (recovery.checkpoint.superseded !== undefined) {
        // The run is the classic engine's: its checkpoint is not replayed.
        return;
      }
      if (hookStopOf(recovery.checkpoint) !== undefined) {
        // A failed hook (a branch's included) is the run's durable stop: published, nothing replayed.
        await publishHookStop(this.#ports, job);
        return;
      }
      try {
        await this.#replay(job, recovery);
      } catch (error) {
        if (error instanceof BudgetRefusal) {
          // An attempt the final admission refused (a settlement raced the replay): the budget stop, published as a decision's.
          await publishBudgetStop(this.#ports, job, error);
          return;
        }
        // A replay that fails stops the job with its own reason; the runner goes on answering.
        const failure = error instanceof FactoryError ? { code: error.code, message: error.message } : { code: 'workflow_recovery_failed', message: `Workflow recovery failed: ${(error as Error).message}`.slice(0, 1000) };
        console.error(error);
        await stopRecovery(this.#ports, job, failure);
      }
    });
    await (this.#batchReplayed ? this.reconcile() : undefined); // a confirmed batch's last member's journal, carried out
  }

  // The checkpoint replayed as the lock's owner (src/workflow-recovery.ts's recoverWorkflow), with the
  // steps run by the classic parts (ownedElsewhere: an attempt they run is never replaced, none is
  // allocated; a delivery step that did not complete is marked interrupted and the run pinned, its
  // mirror written, and the classic recovery has it: serve's recover stops it as mr_serve_restarted
  // or repairs the hand-over); then what it decided is published once: a stop it holds, or the last
  // decision of a command a crash left unpublished. manualReset: the user's Resume, which releases a
  // manual reset's hold at the position. Only under the operation lock.
  async #replay(job: Job, recovery: Recovery, manualReset = false): Promise<void> {
    if (await pickUpReview(this.#ports, job, recovery, this.#adapters.replayVisual)) return; // a completed Design review: its hold published, or its gate gone on from
    const workflow = recovery.snapshot.payload.workflow;
    const now = Date.now();
    // A recorded session is usable while the job's own (sessionUsable) and, on a workflow claim, this run's scratch owns it (ownedImplementerSession).
    const owned = job.engine === 'workflow' ? await ownedImplementerSession(this.#store.jobs.dir(job.workspace, job.ticket), job) : undefined;
    const usable = (of: Job, reference: string | null): boolean => sessionUsable(of, reference) && (of.engine !== 'workflow' || reference === owned);
    const outcome = await recoverWorkflow(recovery.store, {
      now, worktree: job.worktree ?? '', usageKeys: (stepId) => usageKeysOf(workflow, stepId), ownedElsewhere: true,
      // The recorded session probed by the classic Go on's check and the owned state (usable); the replay
      // below sends the turn on it, or fresh, by the same check.
      probeSession: async (_worktree, saved) => (usable(job, saved.reference) ? 'usable' : 'unavailable'),
      // Delivery writes no intents: there is never an effect to probe.
      probeEffect: async () => ({ kind: 'unavailable' }),
      isDelivery: (stepId) => isDeliveryStep(workflow, stepId),
      // A confirmed batch's Yes a cut left (workflow-confirmation.ts), then a request's hold: a held job replays nothing (workflow-decisions.ts).
      replayConfirmed: async (checkpoint) => (this.#batchReplayed = await replayConfirmed(this.#ports, job, checkpoint, this.#adapters.admit)),
      restoreHold: (checkpoint) => restoreDecisionHold(this.#ports, job, checkpoint),
      ...baselineRecovery(this.#ports, job, workflow), // an e2e comparison's routing and its proof's recheck (else the recovery stop below)
      ...(manualReset && recovery.checkpoint !== undefined ? { manualReset: positionOf(recovery.checkpoint) } : {}),
    });
    if (outcome.kind === 'no_checkpoint' || outcome.kind === 'held') {
      return;
    }
    const current = (await this.#store.jobs.read(job.workspace, job.ticket)) ?? job;
    const last = outcome.checkpoint.decisions.last;
    if (outcome.kind === 'dispatch' && current.state === 'preparing_mr' && dismissedToCommit(workflow, outcome.checkpoint) && this.#adapters.replayPreparation !== undefined) {
      // A dismissal's MR preparation cut off before its MR text's gate began the commit: it goes on (settled checks skipped), and
      // that gate begins the commit's attempt; never begun here, where the classic recovery would take it for an interrupted delivery.
      await this.#adapters.replayPreparation(current);
      return;
    }
    if (outcome.kind === 'dispatch' && ['working', 'awaiting_review', 'preparing_mr'].includes(current.state)) {
      // A decision applied (by its gate or by this recovery) whose next attempt was never begun: begun
      // now (a parallel group with its plan), and replayed as an attempt the runner had begun.
      const at = new Date(now).toISOString();
      const begun = await recovery.store.beginAttempt(positionOf(outcome.checkpoint), at, usageKeysOf(workflow, outcome.stepId));
      const node = place(workflow.flow).find((placed) => placed.node.id === outcome.stepId)?.node;
      if (node !== undefined && isGroup(node) && node.kind === 'parallel') {
        await recovery.store.beginJoin(planParallel(workflow, { ...positionOf(begun), attempt: begun.position.attempt! }, contextOf(begun, now, budgetOf(recovery.snapshot))), at, (childId) => usageKeysOf(workflow, childId));
      }
      if (!manualReset) {
        await this.#replay(job, { ...recovery, checkpoint: await recovery.store.load() }, false);
      }
      return;
    }
    const join = outcome.kind === 'running' ? outcome.checkpoint.joins?.[outcome.attempt] : undefined;
    if (outcome.kind === 'running' && current.state === 'working' && implementerStep(workflow, outcome.stepId) && this.#adapters.resend !== undefined) {
      // The runner that ran the turn ended (sf serve handed the job here): the interrupted attempt is
      // replaced without a failure or a counter charged, and the turn sent again on the recorded
      // Implementer session when it is usable (the newest of implement's and fix's; none recorded yet:
      // the session the turn ran in, job.session_id), else fresh.
      const recorded = IMPLEMENTER_SESSIONS.map((id) => outcome.checkpoint.sessions.claude?.[id]).filter((saved) => saved !== undefined).sort((a, b) => a.attempt.localeCompare(b.attempt)).at(-1);
      const session = usable(current, recorded === undefined ? current.session_id : recorded.reference) ? 'resume' : 'fresh';
      await this.#adapters.resend(current, async () => { // the cut-off turn's sessions settled first, each once (its lost record: unknown, keyed by its id)
        const interrupted = await settleActive(this.#store.jobs, current, recovery.store, workflow).then(() => recovery.store.interruptAttempt(outcome.attempt, {}));
        await recovery.store.beginAttempt(positionOf(interrupted), new Date(now).toISOString(), usageKeysOf(workflow, outcome.stepId));
      }, session);
    } else if (outcome.kind === 'running' && current.state === 'preparing_mr' && join !== undefined && this.#adapters.replayPreparation !== undefined) {
      // MR preparation's runner ended during a check or a frozen join's MR text turn: each child not completed is replaced (no failure,
      // no counter), and the preparation goes on from its first step not settled; a capture older than the preparation runs afresh,
      // as does a replaced e2e child that opts into the E2E comparison (replaceUnfinished). The children's sessions are settled first, each once.
      const fresh = await settleActive(this.#store.jobs, current, recovery.store, workflow).then(() => replaceUnfinished(this.#ports, current, recovery.store, workflow, outcome.checkpoint, outcome.attempt, new Date(now).toISOString()));
      await this.#adapters.replayPreparation(current, outcome.checkpoint.attempts[outcome.attempt]!.startedAt, fresh);
    } else if (outcome.kind === 'running' && current.state === 'preparing_mr' && join === undefined && stepHandler(workflow, outcome.stepId) === 'e2e' && this.#adapters.replayPreparation !== undefined) {
      // A standalone e2e step whose runner ended during its run: its attempt replaced (no failure, no counter) and run afresh.
      const interrupted = await recovery.store.interruptAttempt(outcome.attempt, {});
      await recovery.store.beginAttempt(positionOf(interrupted), new Date(now).toISOString(), usageKeysOf(workflow, outcome.stepId));
      await this.#adapters.replayPreparation(current, undefined, 'e2e');
    } else if (outcome.kind === 'running' && current.state === 'preparing_mr' && this.#adapters.replayVisual !== undefined && visualReplay(workflow, outcome.stepId)) {
      // The paired screenshots (or the evidence check after them): a published capture is settled at its gate, never captured
      // again; an interrupted one is replaced (no failure, no counter) and captured again; the MR draft is not written again. A Design review likewise.
      if (stepHandler(workflow, outcome.stepId) === 'design_review' && (await settledOrRenewed(this.#ports, current, recovery.store, workflow, outcome.checkpoint))) return;
      if (stepHandler(workflow, outcome.stepId) === 'visual' && (await visualOutcome(this.#store.jobs, current, outcome.attempt)) === undefined) {
        const interrupted = await recovery.store.interruptAttempt(outcome.attempt, {});
        await recovery.store.beginAttempt(positionOf(interrupted), new Date(now).toISOString(), usageKeysOf(workflow, outcome.stepId));
      }
      await this.#adapters.replayVisual(current);
    } else if (outcome.kind === 'running' && current.state === 'preparing_mr' && PASSING_HANDLERS.includes(stepHandler(workflow, outcome.stepId) ?? '') && this.#adapters.replayPreparation !== undefined) {
      // A gate cut off in passing (the last review, the evidence check), or a runner that ended in the capture (its attempt's start given) or
      // the MR text turn: MR preparation goes on (settled checks skipped), and the next gate completes the step where it stands, no failure charged.
      await this.#adapters.replayPreparation(current, stepHandler(workflow, outcome.stepId) === 'dashboard_screenshots' ? outcome.checkpoint.attempts[outcome.attempt]!.startedAt : undefined);
    } else if (outcome.kind === 'running' && current.state === 'preparing_mr' && implementerStep(workflow, outcome.stepId) && this.#adapters.replayCheckFix !== undefined) {
      // A check's Fix decision (tests_fix, e2e_fix) applied, its Fix turn never sent: sent now.
      await this.#adapters.replayCheckFix(current);
    } else if (outcome.kind === 'running' && current.state === 'working' && phaseOf(workflow, outcome.stepId) === 'awaiting_review' && this.#adapters.republishTurn !== undefined) {
      // The turn's decision (the review round) was applied but its publication cut off: published now.
      await this.#adapters.republishTurn(current);
    } else if (outcome.kind === 'delivery_interrupted') {
      // Recovery pinned the run (delivery): job.json mirrors it, and the classic recovery has the step.
      await this.#repairMirror(current, outcome.checkpoint);
    } else if (outcome.kind === 'needs_human' || outcome.kind === 'proof_lost') {
      await stopInvalidRecovery(this.#ports, current);
    } else if ((outcome.kind === 'human_stop' || outcome.kind === 'cost_stop') && last !== null) {
      await this.publish(current, workflow, last.id, outcome.decision);
    } else if (last !== null && last.id.startsWith('command:')) {
      await this.publish(current, workflow, last.id, last.decision);
    }
  }

  // job.json's mirror of the checkpoint's superseded, written when missing.
  async #repairMirror(job: Job, checkpoint: WorkflowCheckpointV1): Promise<void> {
    if (checkpoint.superseded !== undefined && job.workflow_superseded === undefined) {
      await this.#ports.store.jobs.write({ ...job, workflow_superseded: checkpoint.superseded });
    }
  }

  // The first turn: the checkpoint initialized at the frozen workflow's root, its entry decided and
  // its first step's attempt begun. Under the operation lock; a run whose data is invalid stops.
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
      const workflow = recovery.snapshot.payload.workflow;
      const at = Date.now();
      const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
      const root = { stepId: workflow.flow.id, attempt: null, iterations: 0, edgeUses: {} };
      const store = recovery.store;
      let checkpoint = await store.initialize(root, { facts: {}, results: {}, usage, now: at, edgeCapSettings: edgeCapSettings(this.#ports) });
      const entry = evaluateSequential(workflow, positionOf(checkpoint), undefined, contextOf(checkpoint, at, budgetOf(recovery.snapshot)));
      checkpoint = await decide(store, 'entry:start', entry);
      if (entry.kind === 'advance' && entry.to !== null) {
        const begun = (await store.beginAttempt(positionOf(checkpoint), new Date(at).toISOString(), usageKeysOf(workflow, entry.to))).position.attempt!;
        // Unfused, its first turn's launch admitted (admitted_at: no record, unknown cost); fused, its dequeue stamps it (stampImplementerTurn).
        await (recovery.snapshot.payload.budget_fuse !== undefined ? undefined : store.amend((next) => (next.attempts[begun]!.admitted_at = new Date(at).toISOString(), true)));
      }
    });
  }

  // WorkflowSide.workflowRetry: the request's own record in the checkpoint, by workflowRetryRequest (none, or data that cannot be read: false).
  workflowRetry(job: Job, requestId: string): Promise<boolean> {
    return workflowRetryOf(this.#ports, job, requestId);
  }

  // Send while the data is invalid refuses (workflow_recovery_invalid), after a pending decision's.
  // Send past the frozen budget refuses too (a cost stop is Stop-only: src/execution/workflow-budget.ts's refuseOverBudget).
  // A hold of Commit's conflict turn refuses first, with its own words, before any budget or recovery check (turn-admission.ts).
  async checkSend(job: Job): Promise<void> {
    refuseConflictHold(job);
    return lockedJob(this.#ports.locks, { workspace: job.workspace, ticket: job.ticket }, async () => {
      const recovery = await validateRecovery(this.#ports, job);
      await refuseOverBudget(this.#store.jobs, job, recovery.snapshot, recovery.checkpoint);
    });
  }

  // Resume validates a paused or parked job: invalid data stops it and refuses the Resume. Resume
  // releases a hold (before the reset too) only within the cost caps: a cap reached refuses it with
  // the cap's message (invalid_state), the job left as it is.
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
      // The totals with what a parked attempt measured before it parked (its turn, its pass), unknown ones incomplete.
      const stop = await budgetStopNow(this.#store.jobs, job, recovery.snapshot, recovery.checkpoint);
      const published = stop === undefined ? undefined : workflowStop(stop, recovery.checkpoint!.position.stepId);
      if (published?.kind === 'stop') {
        throw new FactoryError('invalid_state', published.error.message);
      }
      // The Resume releases a manual reset's hold at the position (at or after the reset).
      if (recovery.checkpoint !== undefined && recovery.checkpoint.superseded === undefined) {
        await this.#replay(job, recovery, true);
      }
    });
  }

  // A user's command (src/workflow-evaluator.ts's evaluateCommand) at the checkpoint's position, its
  // classic guards rechecked first: every miss (undeclared, no current result, no edge that matches)
  // is the classic command's (fallback: the dispatch pins the run at the handler's first change). A
  // classic run's command is evaluated with the facts commandFacts derives from the original stop.
  // A stock edge's dispatching decision (classic.yaml's command edges) is staged with its
  // continuation under command:<kind>:<attempt> in one write, after its proof is verified, and handed
  // back (continue): the dispatch runs the classic handler as its adapter, the decision applied at
  // the handler's first change (Core.continueOnFirstChange). An unfinished continuation of the same
  // command at the stop it answered (or owning the same Say request) is carried on, never staged
  // again. Any other decision is staged and applied once under command:<kind>:<attempt>, and
  // published (a stop with its row's error, a move between phases with its transition, the
  // decision's ID on job.json). requestId: the runner request's ID (a Say's owned request).
  command(job: Job, request: Exclude<RunnerRequest, { kind: 'turn' }>, kind: CommandKind, requestId?: string): Promise<CommandRoute> {
    return lockedJob(this.#ports.locks, { workspace: job.workspace, ticket: job.ticket }, async () => {
      const current = await this.#ports.store.job(job.workspace, job.ticket);
      const { snapshot, store, checkpoint } = await validateRecovery(this.#ports, current);
      const workflow = snapshot.payload.workflow;
      const declared = checkpoint !== undefined && checkpoint.superseded === undefined && (workflow.transitions ?? []).some((transition) => isCommandEdge(transition, kind));
      // The owner rechecks the classic command's guards (the stop rows' preconditions with them) on the job as it is now, before a declared command is evaluated and before a missed one
      // pins the run: a refused command changes nothing. The Retry at the quality floor's stop is routed by floorRetry below, or refused: never the classic Retry, which pins the run.
      this.#guard(current, request);
      // A message at an after hook's hold of a step that cannot run again is refused before any Say transition is
      // evaluated, staged or applied, and before a missed Say pins the run (workflow-guarded-retry.ts's refuseHeldHook).
      if (kind === 'say') {
        await (await import('./workflow-guarded-retry.js')).refuseHeldHook(this.#ports, current);
      }
      // A Say that is the last review's Send goes only while the job still waits at the Send's iteration (checkLastReviewSend), before anything is evaluated.
      await (request.kind === 'say' ? checkLastReviewSend(this.#store.jobs, current, request.message) : undefined);
      await this.#checkUnavailableAccept(current, kind);
      const floor = floorRetryAsked(current, kind, declared && checkpoint !== undefined);
      // An opted-in e2e step's Retry at e2e_unavailable runs on a declared Retry route only (optedRetryAt refuses it undeclared, never a fallback).
      const optedRetry = await optedRetryAt(this.#ports, current, kind, checkpoint, declared);
      // A classic handler past the frozen budget would launch more work: refused, the cost stop Stop-only (refuseOverBudget).
      const fallback = async (): Promise<{ kind: 'fallback' }> => (await refuseOverBudget(this.#store.jobs, current, snapshot, checkpoint), { kind: 'fallback' } as const);
      // A settlement at a review_disputed stop stays on the frozen workflow (settleNative: its reply, or undefined for the classic handler below).
      const settled = !declared && checkpoint !== undefined && request.kind === 'settle' ? await settleNative(this.#ports, this.#continuations(), current, { snapshot, store, checkpoint }, request) : undefined;
      if (settled !== undefined) return settled;
      if (!declared || checkpoint === undefined) {
        // The classic handler of a command the workflow does not declare: the dispatch runs it with the run's pin (command) recorded at its first change (Core.pinOnFirstChange).
        return fallback();
      }
      const stop = originalStop(current, checkpoint);
      const open = await openContinuation(this.#ports, current, checkpoint, kind, stop, requestId);
      if (open !== undefined) {
        return { kind: 'continue', key: open } as const;
      }
      const position = positionOf(checkpoint);
      // The cursor's bound result is read back and verified before it routes anything.
      const bound = position.attempt === null ? undefined : checkpoint.attempts[position.attempt]?.resultRef;
      const dir = this.#store.jobs.dir(current.workspace, current.ticket);
      const verified = bound === undefined ? undefined : await readBoundResult(dir, bound);
      if (bound !== undefined && verified === undefined) {
        await this.stopInvalidRecovery(current);
        throw invalid();
      }
      const context = contextOf(checkpoint, Date.now(), budgetOf(snapshot));
      const facts = snapshot.payload.template_id === 'classic' ? commandFacts(checkpoint, workflow, stop?.code) : {};
      // An inconclusive E2E comparison's stop: Retry and Say matched on the failed result projected as needs_human (comparisonRetryFrom, as the arbiter's admission).
      const projected = floor ? undefined : await comparisonRetryFrom(dir, current, checkpoint, workflow, kind, stop?.code);
      const evaluated = floor ? await floorRetry(this.#store.jobs, current, snapshot.payload, checkpoint, this.#ports.settings, { ...context, facts: { ...context.facts, ...facts } }, (stepId) => stepHandler(workflow, stepId)) : evaluateCommand(workflow, position, kind, { ...context, facts: { ...context.facts, ...facts } }, projected);
      if (evaluated.kind !== 'decision' && ((kind === 'retry' && projected !== undefined) || optedRetry)) throw new FactoryError('invalid_state', OPTED_RETRY_REFUSAL);
      if (evaluated.kind !== 'decision') {
        return fallback();
      }
      const id = `command:${kind}:${position.attempt ?? 'none'}`;
      const stock = evaluated.decision.kind === 'needs_human' ? undefined : stockEdge(snapshot.payload, evaluated.decision);
      const stopReason = evaluated.decision.kind === 'needs_human' ? evaluated.decision.reason.code : undefined;
      // An opted-in e2e step's own declared Retry (no stock edge) is not carried out live: refused before anything is staged.
      // A budget stop (cost_cap, usage_incomplete) has no stock edge either: it is staged and published below, not refused here.
      if (optedRetry && stock === undefined && stopReason !== 'cost_cap' && stopReason !== 'usage_incomplete') throw new FactoryError('invalid_state', STANDALONE_RETRY_REFUSAL);
      if (stock !== undefined && stop !== undefined) {
        if (!(await attemptProved(dir, checkpoint))) {
          await this.stopInvalidRecovery(current);
          throw invalid();
        }
        // The proof the edge's command needs, checked before anything is written: a check's Accept
        // over its proved failure, a Retry over a run that could not happen (the quality floor's: floorRetry's); a Say's owned request.
        const accept = kind === 'accept' && (stop.code === 'tests_failed' || stop.code === 'e2e_failed') ? await authorizedAccept(this.#ports, current, checkpoint, workflow, stop.code) : undefined;
        if (kind === 'retry' && !floor) {
          await verifiedUnavailable(this.#store.jobs, current, checkpoint, workflow, stop.code);
        }
        const input = kind === 'say' ? await ownedRequest(dir, requestId) : undefined;
        if (kind === 'say' && input === undefined) {
          // A message that is not a held queued request (none to deliver once): the classic Say, pinned.
          return fallback();
        }
        // Its journal (src/execution/continuation-journal.ts) with the inputs known now: a Say's request.
        const intent = { iteration: current.iteration, effects: input === undefined ? [] : [{ kind: 'say' as const, selector: input.request_id, input_sha256: input.sha256, done: false }] };
        await store.stageContinuation(id, { action: continuationAction(kind, stock), original_stop: stop, continued_at: null, route: 'workflow', decision: evaluated.decision, destination_attempt: null, ...(input !== undefined ? { input } : {}), intent }, accept);
        return { kind: 'continue', key: id } as const;
      }
      // A declared Accept is recorded with the routing it authorizes, in the same change.
      await store.stageDecision(id, evaluated.decision, kind === 'accept' ? await authorizedAccept(this.#ports, current, checkpoint, workflow) : undefined);
      await store.applyDecision(id);
      const published = await this.publish(current, workflow, id, evaluated.decision);
      if (kind === 'say' && requestId !== undefined) {
        // Answered by the workflow without the classic Say: no delivery is owed, the held request retired.
        await retireSay(dir, requestId);
      }
      return { kind: 'decided', result: { state: published.state, decision: id } } as const;
    });
  }

  // An answer to a decision request, the user's or the arbiter's with its grant (src/execution/workflow-decisions.ts), under the lock.
  resolveDecision(job: Job, request: DecisionAnswer, grant?: ArbiterGrant): Promise<Resolved> {
    return this.#ports.locks.locked(() => resolveDecision(this.#ports, this.#continuations(), job, request, grant));
  }

  // The user's answer to a decision batch, under the lock (confirmBatch; its preflight admits a continuation off the workflow by the adapters' admit).
  confirmDecisionBatch(job: Job, request: BatchRequest): Promise<Confirmed> {
    return this.#ports.locks.locked(() => confirmBatch(this.#ports, this.#continuations(), job, request, this.#adapters.admit));
  }

  // What a decision's continuation, or a dispute's settlement, goes on with (decisionContinuations): this side's publication among it.
  #continuations(): SettlementContinuations {
    return decisionContinuations(this.#adapters, (current, workflow, id, decision) => this.publish(current, workflow, id, decision), this.#recovering, () => (this.#replayed = true));
  }

  // RunnerWork.finalize's step (src/execution/continuation-effects.ts's finalizeJournals), under the lock; invalid data finalizes nothing, nor is an answer the native budget stop refused (withoutRefused).
  async finalize(): Promise<void> {
    const { workspace, ticket } = this.#runnerJob();
    const job = await this.#ports.store.jobs.read(workspace, ticket);
    const recovery = job === undefined || this.#select(job) !== 'workflow' ? undefined : await validateRecovery(this.#ports, job).catch(() => undefined);
    if (job !== undefined && recovery?.checkpoint !== undefined) {
      await this.#ports.locks.locked(() => finalizeJournals(this.#ports, job, withoutRefused(job, recovery.checkpoint!)));
    }
  }

  // A held Say's journal binding (src/execution/continuation-effects.ts's sayBindingOf).
  sayBinding(job: Job, id: string): Promise<{ sha256: string; continuation: string } | undefined> {
    return sayBindingOf(this.#ports, job, id);
  }

  // A classic route's native command run in its continuation's journal.
  journal<T>(job: Job, key: string, work: () => Promise<T>): Promise<T> {
    return withJournal(this.#store.jobs, this.#ports.settings.config.stateDir, job, key, work);
  }

  // Go on at a review round's hold (agent-holds.ts's heldRoundGoOn; loaded when asked: agent-holds.ts reads this module).
  async heldRoundGoOn(job: Job, message: string): Promise<boolean> {
    return (await import('./agent-holds.js')).heldRoundGoOn(this.#ports, job, message);
  }
  heldReview = (job: Job): Promise<boolean> => atHeldReview(this.#ports, job); // Go on or a Retry at a Design review that never started

  // A classic-route continuation whose native command ran: it and its request carried out, under the lock.
  classicContinued(job: Job, requestId: string, key: string): Promise<void> {
    return this.#ports.locks.locked(() => classicRouteEnded(this.#ports, job, requestId, key));
  }

  // A classic-route continuation whose native command refused, under the lock (classicRouteEnded).
  classicRefused(job: Job, requestId: string): Promise<void> {
    return this.#ports.locks.locked(() => classicRouteEnded(this.#ports, job, requestId));
  }

  // A workflow job's Accept at a check that could not run is refused (invalid_state, test-step.ts's
  // checkAcceptable) before anything is written: the pin of a command the workflow misses would otherwise
  // hand it to the classic Accept, which takes an unavailable run.
  async #checkUnavailableAccept(job: Job, kind: CommandKind): Promise<void> {
    const code = canonicalStop(job.error?.code, job.error?.message, new Date());
    if (kind !== 'accept' || job.state !== 'needs_human' || !UNAVAILABLE_CHECKS.includes(code)) {
      return;
    }
    const check = code === 'e2e_unavailable' ? 'e2e' : 'tests';
    const record = await this.#store.jobs.readTests(job.workspace, job.ticket, job.iteration, check);
    checkAcceptable(record, check, job.iteration, true);
    comparisonAccept(check, record); // an inconclusive E2E comparison's stop: refused
  }

  // A decision's publication on job.json, once per decision ID (workflow_decision, written with the
  // change): a stop's error and row from working, awaiting_review or preparing_mr; a hold keeps the
  // state; a move between phases its transition; same-phase routing nothing. Only under the lock.
  async publish(job: Job, workflow: EffectiveWorkflow, id: string, decision: WorkflowDecision): Promise<Job> {
    if (job.workflow_decision === id) {
      return job;
    }
    const marked: Job = { ...job, workflow_decision: id };
    if (decision.kind === 'needs_human') {
      const stop = workflowStop(decision.reason, decision.at, await recoveredE2eStop(this.#ports, job, decision)); // an e2e run that could not run keeps e2e_unavailable
      // A bound, proved stop is staged as a decision request (src/execution/workflow-decisions.ts).
      const error = stop.kind === 'stop' ? (await decisionRequestFor(this.#ports, job, decision, stop.error)) ?? stop.error : undefined;
      switch (error === undefined ? undefined : stopAction(job.state)) {
        case 'publish':
          // from: working (stopAction)
          return this.#store.transition(marked, 'needs_human', 'publish', error);
        case 'verdict':
          // from: awaiting_review (stopAction)
          return this.#store.transition(marked, 'needs_human', 'verdict', error);
        case 'mr_turn_end':
          // from: preparing_mr (stopAction)
          return this.#store.transition(marked, 'needs_human', 'mr_turn_end', error);
      }
      const held: Job = job.state === 'needs_human' && error?.code === 'decision_requested' ? { ...marked, error } : marked; // already stopped: the request's hold, with the mark
      await this.#store.jobs.write(held);
      return held;
    }
    const to = decision.kind === 'wait' ? undefined : decision.to;
    switch (to === null || to === undefined ? undefined : phaseMove(job.state, phaseOf(workflow, to))?.action) {
      case 'publish':
        // from: working (phaseMove)
        return this.#store.transition(marked, 'awaiting_review', 'publish');
      case 'fix':
        // from: awaiting_review (phaseMove)
        return this.#store.transition(marked, 'working', 'fix');
      case 'prepare_mr':
        // from: awaiting_review, needs_human (phaseMove)
        return this.#store.transition(marked, 'preparing_mr', 'prepare_mr');
      case 'tests':
        // from: preparing_mr (phaseMove)
        return this.#store.transition(marked, 'working', 'tests');
    }
    await this.#store.jobs.write(marked);
    return marked;
  }

  // The workflow's reset of a parked job, in its runner (the file's header): skipped unless still
  // parked as the queue saw it (waiting_limit, its paused.at, its limit not yet seen); before the
  // reset it waits; the auto policy resumes it as Resume does without a message, within the cost
  // caps (a cap stops it); the manual one stamps reset_seen and notified_at and holds.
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
      const stop = await budgetStopNow(this.#store.jobs, current, recovery.snapshot, recovery.checkpoint); // with the parked attempts' pending charges
      if (stop !== undefined) {
        // The wake denied: the durable budget stop, published as a decision's (Stop-only cap_reached when bound), from: waiting_limit (the guard above).
        await publishBudgetStop(this.#ports, current, new BudgetRefusal(stop), undefined, { state: 'waiting_limit', action: 'limit_reset' });
        return 'failed';
      }
      return 'resume';
    }).then(async (outcome) => {
      if (outcome !== 'resume') {
        return outcome;
      }
      // The classic Resume takes the lock itself: outside the reset's acquisition.
      await this.#resume(job);
      return 'resumed';
    });
  }
}

// The job stops with workflow_recovery_invalid: read again (still the run given, in a state with a
// recover row; one stopped already is left). Only under the operation lock.
export function stopInvalidRecovery(ports: WorkflowPorts, job: Job): Promise<void> {
  return stopRecovery(ports, job, { code: RECOVERY_INVALID, message: RECOVERY_INVALID_MESSAGE });
}

// The job stops with a recovery's failure (its own code and message), as stopInvalidRecovery does.
// A job held by a workflow decision (needs_human, decision_requested) takes the failure in place of
// that hold's stop; a job stopped for any other reason is left as it is. Only under the operation lock.
export async function stopRecovery(ports: WorkflowPorts, job: Job, failure: { code: string; message: string }): Promise<void> {
  const current = await ports.store.jobs.read(job.workspace, job.ticket);
  if (current === undefined || current.created_at !== job.created_at) return;
  if (current.state === 'needs_human' && current.error?.code === 'decision_requested') {
    await ports.store.jobs.write({ ...current, error: failure });
    return;
  }
  if (!RECOVER_FROM.includes(current.state)) return;
  // Core implements the job store port; the call keeps the form the transitions test finds.
  const core = ports.store;
  // from: working, preparing_mr, awaiting_review, paused, waiting_limit, ready_for_human_review, handed_over (RECOVER_FROM)
  await core.transition(current, 'needs_human', 'recover', failure);
}

// sf serve's side of the pickup lives in src/execution/workflow-dispatch-pickup.ts.
export { servePickup, workflowReplay } from './workflow-dispatch-pickup.js';

// Whether a node is an Implementer step: its action's handler is implement or fix.
export function implementerStep(workflow: EffectiveWorkflow, stepId: string): boolean {
  const node = place(workflow.flow).find((placed) => placed.node.id === stepId)?.node;
  const actions = workflow.bindings.actions ?? {};
  return node !== undefined && !isGroup(node) && Object.hasOwn(actions, node.action) && ['implement', 'fix'].includes(actions[node.action]!.handler);
}

// The pins to classic live in src/execution/workflow-pin.ts.
export { pinClassic, pinDelivery, pinGuardFix };

// Whether the cursor's step is replayed by replayVisual: the paired screenshots, a Design review, or the
// evidence check of a workflow that has those screenshots (its MR draft is written before them).
function visualReplay(workflow: EffectiveWorkflow, stepId: string): boolean {
  const handler = stepHandler(workflow, stepId);
  return handler === 'visual' || handler === 'design_review' || (handler === 'evidence' && place(workflow.flow).some((placed) => stepHandler(workflow, placed.node.id) === 'visual'));
}
