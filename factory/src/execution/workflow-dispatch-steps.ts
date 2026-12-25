// The workflow engine's step-by-step dispatch at the classic parts' boundaries (ADR 0006): before
// a classic continuation starts the next step, its gate completes the ending step's attempt in the
// checkpoint with the step's result, its measured usage and the facts read from the job and its
// workspace, decides the next move with the evaluator (src/workflow-evaluator.ts, and
// src/workflow-parallel.ts for a parallel group's join), and stages and applies it once under its
// stable ID. Steps the classic part already ran within the same boundary (Clean, the
// simplification pass, the last review, the evidence check) are begun and completed in order as the
// decisions reach them. A stop is published (the stop table of src/execution/workflow-dispatch.ts,
// with the classic step's own code, message, notification lines and decision note when it has one)
// and the classic continuation does not run; while a decision request is unanswered no gate routes
// or starts anything (a check or MR text that ends meanwhile keeps its result as its child's); a
// dispatch begins the next step's attempt (a parallel
// group with its frozen plan of children) and the classic entry point runs it as the adapter:
// - turn: an Implementer turn ended (implement or fix, published; its usage from the iteration's
//   meta.json): the review round (ReviewsPart.startReview), or a workspace's own step before it (skill: src/execution/own-step.ts);
// - review: a review round ended (each planned reviewer completed from its own record: its verdict,
//   items and usage; the join decides): the Fix (TurnsPart.fix) back to the fix step under
//   review_fix's cap, which counts the rounds without progress (StepOutcome.stalled), or Clean;
// - prepare: MR preparation begins (MrPart.prepareMr, after Clean and the simplification pass): the
//   mr_prep group, its children (the tests, the e2e specs when configured, the MR text) run one at
//   a time in declaration order by the classic steps (TestStep.start, E2eStep.start, MrTextStep);
//   without a test command the tests' child settles at once as unavailable (never met) and the join
//   stops the job; MR preparation a stock command edge's continuation began (an Accept, a Skip, a
//   Retry) goes on from its begun attempt, a check's re-entry rebinding the checks already proved
//   (#continued);
// - tests, e2e: a check ended: its child completes; a failed or unavailable check settles the
//   children after it as not run (MR preparation stops at the first check that does not pass, as the
//   classic one does) and the join decides: a Tests or E2E Fix under its cap, or a stop; past the
//   checks, the dashboard screenshots when the iteration changes the dashboard
//   (dashboard_screenshots_required), else the MR text;
// - dashboard_screenshots: the capture ended (DashboardScreenshotsStep): its pass bound to the very
//   attempt it published, or its stop (dashboard_screenshots_missing); a frozen workflow without the
//   step (MR text inside mr_prep) lets the classic continuation run unchanged;
// - mr_text: the MR text is valid (MrPart.mrIdle, before the commit): its step (or, in a frozen
//   workflow, its child of mr_prep) completes, the flow advances to the last review (completed from the classic one's result), the evidence check (the
//   frozen quality floor: readCommandCheck and checkCommandEvidence of every required check, a
//   reuse only on the same tree and command), the last review's triage where it is due (its comments
//   held for a decision: src/execution/workflow-last-review-triage.ts), then the commit, whose attempt
//   (beginAttempt's id and start) the commit effect records; at a private overlay's paired screenshots
//   after the last review its attempt is begun and returned (wait: visual) for the capture outside the lock;
// - visual: the capture ended (src/execution/workflow-visual.ts): its published result bound to the
//   attempt (or an advisory needs_human with none), then the evidence check, the last review's triage
//   where it is due, and the commit's attempt;
// - commit: the commit is ready (readyStep): the hand-over when it is due, whose attempt the
//   hand-over effect records, or the end of the flow; handover: its outcome.
// A proved rebase conflict at Commit stays there while it is resolved (src/execution/workflow-commit-conflict.ts, never
// through this gate); its resolution's plain decision back to the review round begins the fresh round here (conflictReview).
// A commit or a hand-over that did not succeed ends its attempt, and nothing is decided on it (ADR 0006's delivery
// exception): its classic outcome stands, and the run goes on from there (gate). A job not on the workflow engine, a pinned
// run and one a missed command's classic handler is about to pin (Core.pinOnFirstChange) let the
// classic continuation run unchanged. A boundary whose decision was applied but whose continuation
// was cut off follows that decision again (never deciding twice), and a step the boundary passes
// through (Clean, the simplification pass, the last review, the evidence check) left active by a
// cut-off gate is completed where it stands. Any other cursor that is not at the step that ended
// stops the job (workflow_recovery_invalid).
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveAgent } from './workflow-agent-session.js';
import { FactoryError } from '../errors.js';
import type { Job } from '../jobs.js';
import { journalOf } from './continuation-journal.js';
import type { ResultFinding } from '../review-results.js';
import { positionOf, type WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import { admitBudget } from '../workflow-checkpoint-budget.js';
import { activeJoin, freshAttempt, type JoinRecord, type WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { type BaselineGiven, completionBaseline, routedDecision } from '../workflow-e2e-baseline.js';
import { beginAdmitted, budgetIn, budgetOf, stepUsage } from './workflow-budget.js';
import { pendingRequests } from '../workflow-decision-records.js';
import { hookStopOf } from '../workflow-hook-checkpoint.js';
import { type Completion, completeHooked, completion, failedAsSkipped, rerunRound, roundReviewers, type Settled } from './workflow-dispatch-hooks.js';
import { guardedHold } from './workflow-guarded-decisions.js';
import { publishHookStop } from './workflow-hook-holds.js';
import { evaluateSequential, type WorkflowDecision, type WorkflowResult } from '../workflow-evaluator.js';
import { evaluateParallel, type ParallelJoined, planParallel } from '../workflow-parallel.js';
import { place } from '../workflow-graph.js';
import type { CodexEffort, ReviewEffort } from '../config.js';
import { type ResultStatus, SKIPPED } from '../workflow-conditions.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { type DeliveryAttempt } from './delivery-effects.js';
import { type ClassicStop, jobEngine, runEngine, workflowStop } from './workflow-dispatch.js';
import { contextOf, RECOVERY_INVALID, stopInvalidRecovery, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { stagedApply, stopLostJoinProof } from './e2e-baseline.js';
import { carryProvedChecks, continuedFrom, FLOOR_UNMET, interruptedChecks, pinOf, preparationStale, retriedOf, staleCheck } from './workflow-command-adapters.js';
import { journalPublishes, roundJoin, stepHandler, usageKeysOf } from './workflow-dispatch-adapters.js';
import { reconcileAtGate } from './workflow-continuations.js';
import { NO_TEST_COMMAND } from './workflow-dispatch-pickup.js';
import { endsHere, nodeOf } from './workflow-dispatch-ends.js';
import { settlementHandoff } from './workflow-dispute-settlement.js';
import { reviewHold } from './workflow-design-proof.js';
import { visualOutcome } from './workflow-visual.js';
import { enterGuardFix, guardFixStep, takesGuardFix } from './workflow-guard-fix.js';
import { decisionRequestFor } from './workflow-decisions.js';
import { commitDue, lastReviewTriageDue, triageHold } from './workflow-last-review-triage.js';
import { stalledUses } from './workflow-settled-round.js';
import { ownedImplementerSession } from '../agent-scratch.js';
import { gateFacts, bindStep, stepRan } from './workflow-gate-reads.js';

// The classic boundaries a gate stands at; visual: the paired screenshots' capture ended (src/execution/workflow-visual.ts).
export type Boundary = 'turn' | 'skill' | 'review' | 'prepare' | 'tests' | 'e2e' | 'dashboard_screenshots' | 'mr_text' | 'commit' | 'handover' | 'visual';

// What the classic step ended with: the unified status, and for a review round asking for a Fix its
// blocking findings.
export interface StepOutcome {
  status: ResultStatus;
  findings?: ResultFinding[];
  // The attempt id of the result the step published, bound as it is (the dashboard's capture).
  attempt?: string;
  // The step never ran (the tests without a test command, a gate its gate level skipped), so it
  // published no result to bind.
  unpublished?: true; wait?: true; gateHeld?: true; // wait: a last review dispatch reached has not run yet (stepRan); gateHeld: a review round whose gate its token budget held
  e2eBaseline?: BaselineGiven; // a failed e2e run's comparison with the frozen target, kept on its attempt and routed by
  // The step the run belongs to (a check's guarded launch's own step), the join's child its boundary completes (childOf).
  stepId?: string;
  stalled?: number; // a review round that asks for a Fix: the number for its edges' counters under SF_MAX_ITERATIONS (judgeRound's uses)
  target?: string; offPart?: boolean; // prepare: the target commit Clean selected for this preparation, not saved yet (a continuation's carried proof is pinned to it); whether it takes a part off the other ticket's commit (preparationStale)
}

// A gate's answer: whether the classic continuation runs, the job as the gate left it (carry it into
// the classic step's state change), and the attempt a delivery effect records.
export interface GateAnswer {
  go: boolean; job: Job; attempt?: DeliveryAttempt; wait?: Waited; // wait: dispatch is at a last review (or paired screenshots, or a Design review) not run yet: launch it, then gate again (no stop)
  // A Retry continuation's check (#continued): it runs whatever the iteration's record says (an Accept
  // over its unavailable run included) and takes over no earlier pass: only its own new result earns credit.
  fresh?: 'tests' | 'e2e';
  // A Retry continuation of the quality floor's stop (#continued): its test run goes on the job's
  // worktree, never on the merge with the target (TestsContext.onWorktree).
  onWorktree?: true;
}

// The action handlers of the delivery steps whose classic outcome is authoritative (#complete).
const DELIVERY_HANDLERS: readonly string[] = ['commit', 'handover'];

// The handler of the child a boundary completes in a parallel group.
const CHILD_HANDLER: Partial<Record<Boundary, string>> = { tests: 'tests', e2e: 'e2e', mr_text: 'mr_text' };

// The child a boundary completes in a join (a workflow may have more than one of its handler): the step its run
// belongs to (outcome.stepId, a child of that handler), else the join's first child of the handler whose attempt is
// not completed, in plan order (the one running, as commandPosition finds it); undefined without a join or such a child.
function childOf(workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, join: JoinRecord | undefined, boundary: Boundary, outcome: StepOutcome): string | undefined {
  const handler = CHILD_HANDLER[boundary];
  const ofHandler = (id: string): boolean => handler !== undefined && stepHandler(workflow, id) === handler;
  if (join === undefined || handler === undefined) return undefined;
  if (outcome.stepId !== undefined && join.plan.childIds.includes(outcome.stepId) && ofHandler(outcome.stepId)) return outcome.stepId;
  return join.plan.childIds.find((id) => ofHandler(id) && checkpoint.attempts[join.childAttempts[id] ?? '']?.disposition !== 'completed');
}

// The handlers the classic continuation runs once MR preparation's checks are all proved already.
const AFTER_CHECKS: readonly string[] = ['dashboard_screenshots', 'mr_text'];

const handlerOf = stepHandler;
// The handlers a gate waits at while their step runs outside the lock (GateAnswer.wait); any other's step is a last review.
type Waited = 'last_review' | 'visual' | 'design_review';
const waitedAt = (handler: string | undefined): Waited => (handler === 'visual' || handler === 'design_review' ? handler : 'last_review');
// The providers a step's attempt reports usage for (the adapters' usageKeysOf).
const usageKeys = usageKeysOf;

export class WorkflowSteps {
  readonly #ports: WorkflowPorts;

  readonly #pinPending: (job: Job) => boolean;
  // The decision each job's gate applied, waiting for the state change that publishes it.
  readonly #marks = new Map<string, { createdAt: string; id: string }>();

  // pinPending: whether the job's run is about to be pinned to classic (Core.pinOnFirstChange: an
  // missed command's classic handler runs).
  constructor(ports: WorkflowPorts, pinPending: (job: Job) => boolean = () => false) {
    this.#ports = ports;
    this.#pinPending = pinPending;
  }

  // The gate at a classic boundary (the file's header), in the runner under the operation lock, with
  // the job as the classic step left it.
  async gate(job: Job, boundary: Boundary, outcome: StepOutcome, stop: ClassicStop = {}): Promise<GateAnswer> {
    const go: GateAnswer = { go: true, job };
    // A pinned run, or one a missed command's classic handler is about to pin (its first change
    // records the pin), is the classic engine's: the classic continuation runs.
    if (job.workflow_superseded !== undefined || this.#pinPending(job) || runEngine(this.#ports.settings.engine ?? jobEngine, job) !== 'workflow') {
      return go;
    }
    // A stock command's handler at its first gate with no change made yet (a Retry's preparation): its
    // continuation applied first, so the gate finds its destination.
    await this.#ports.locks.applyInFlight?.(job);
    let recovery;
    try {
      recovery = await validateRecovery(this.#ports, job);
    } catch (error) {
      if (error instanceof FactoryError && error.code === RECOVERY_INVALID) {
        await stopInvalidRecovery(this.#ports, job);
        return { go: false, job };
      }
      throw error;
    }
    const { store, snapshot } = recovery;
    let checkpoint = recovery.checkpoint;
    const workflow = snapshot.payload.workflow;
    const attempt = checkpoint?.position.attempt ?? null;
    if (checkpoint === undefined || checkpoint.superseded !== undefined) {
      return go;
    }
    if (hookStopOf(checkpoint) !== undefined) {
      // A hook of the run failed (a branch's included): its durable stop holds before any edge or join; the attempt this boundary ends (a sibling's too) completes with its published original and usage, no hook and no routing.
      await this.#drained(job, store, workflow, checkpoint, boundary, outcome);
      return { go: false, job: await publishHookStop(this.#ports, job) };
    }
    if (boundary === 'dashboard_screenshots' && !place(workflow.flow).some((placed) => handlerOf(workflow, placed.node.id) === 'dashboard_screenshots')) {
      // A workflow frozen before the step (the MR text a child of mr_prep): the capture is classic's alone.
      return go;
    }
    // The stock command continuations not reconciled yet first (a Say this turn carried among them).
    const unreconciled = await reconcileAtGate(this.#ports, job, checkpoint, this.#ports.locks.inFlight?.(job));
    checkpoint = (await store.load())!;
    const continuations = checkpoint.continuations ?? {};
    // A dispute's settlement whose own handoff this round is (settlementHandoff) goes past the barrier.
    const own = boundary === 'review' ? settlementHandoff(job, checkpoint, snapshot.payload) : undefined;
    if (unreconciled.some((key) => key !== own) || pendingRequests(checkpoint.decision_requests).length > 0 || Object.values(checkpoint.decision_requests ?? {}).some((entry) => entry.consumed !== null && !entry.continued && `decision:${entry.consumed}` !== own && continuations[`decision:${entry.consumed}`]?.route !== 'classic')) {
      // A stock command's continuation still unreconciled, a decision held for the user, or one answered
      // and not yet carried out (its publication pending): nothing routes, nothing new starts. A check, or the MR text, that
      // ended meanwhile keeps its bound result as its child's; the join decides once it is carried out.
      // A classic-route answer's native handler is the one going on: it passes.
      const join = attempt === null ? undefined : checkpoint.joins?.[attempt];
      const childId = childOf(workflow, checkpoint, join, boundary, outcome);
      const child = childId === undefined ? undefined : join?.childAttempts[childId];
      if (child !== undefined && checkpoint.attempts[child]?.disposition === 'active' && outcome.unpublished !== true && (await bindStep(this.#ports, job, store, checkpoint, child, childId!))) {
        const done = await completeHooked(this.#ports, job, store, child, { stepId: childId!, attempt: child, status: outcome.status, findings: outcome.findings ?? [] }, true,
          async (hooked) => store.completeChild(attempt!, hooked.result, [], await stepUsage(this.#ports.store.jobs, job, store, workflow, child, boundary), {
            ...completion(hooked), ...(await completionBaseline(this.#ports.store.jobs.dir(job.workspace, job.ticket), store, checkpoint!, child, outcome.e2eBaseline)),
          }));
        return done.kind === 'done' && !done.failed ? { go: false, job } : this.#halted(job, done, boundary, (await store.load()) ?? checkpoint);
      }
      return { go: false, job };
    }
    // A stock continuation's MR preparation first (a Skip's decision leaves simplify, which also ends here).
    stop = outcome.target === undefined ? stop : { ...stop, target: outcome.target, offPart: outcome.offPart === true };
    const continued = boundary === 'prepare' ? await this.#continued(job, workflow, store, checkpoint, outcome, stop) : undefined;
    if (continued !== undefined) {
      return continued;
    }
    if (boundary === 'mr_text' && attempt !== null && checkpoint.attempts[attempt]?.disposition === 'active' && handlerOf(workflow, checkpoint.position.stepId) === 'visual') {
      // The paired screenshots at the cursor: their published capture settles at the visual gate, which walks on to the commit; none yet (a replay), the boundary captures.
      const published = await visualOutcome(this.#ports.store.jobs, job, attempt);
      return published !== undefined ? this.gate(job, 'visual', published, stop) : { go: false, job, wait: 'visual', attempt: { id: attempt, startedAt: checkpoint.attempts[attempt]!.startedAt } };
    }
    const last = checkpoint.decisions.last;
    if (last !== null && endsHere(workflow, last.decision.source.stepId, boundary) && attempt !== null && checkpoint.attempts[attempt]?.disposition === 'active'
      && !endsHere(workflow, checkpoint.position.stepId, boundary) && !['last_review', 'design_review', 'evidence'].includes(handlerOf(workflow, checkpoint.position.stepId) ?? '')) { // a review waited for, or an evidence check cut off, goes on below (stepRan)
      // This boundary's decision was applied (the cursor moved on to the step it began) but the
      // classic continuation was cut off (the runner ended): the classic step that came again follows
      // it once more, never deciding twice.
      return this.#republish(job, workflow, checkpoint, last.id, last.decision, boundary, stop);
    }
    // A journaled replay: its saved state change publishes this decision; a stop saved in Clean's gate is published here (past Clean, only one without a test command stops there), any other by the classic handler.
    if (last !== null && (await journalPublishes(job, last.id))) return boundary !== 'prepare' || last.decision.kind !== 'needs_human' ? go : this.#republish(job, workflow, checkpoint, last.id, last.decision, boundary, { ...stop, classic: stop.classic ?? { code: 'tests_unavailable', message: NO_TEST_COMMAND } });
    // MR preparation replayed with the commit due (commitDue: a dismissal's, a Retry's): its checks and capture go on; the MR text's gate begins the commit's attempt, the guarded destination.
    if (['tests', 'e2e', 'dashboard_screenshots', 'mr_text'].includes(boundary) && commitDue(workflow, checkpoint)) return boundary !== 'mr_text' ? go : this.#republish(job, workflow, await store.beginAttempt(positionOf(checkpoint), new Date().toISOString(), usageKeysOf(workflow, checkpoint.position.stepId)), last!.id, last!.decision, boundary, stop);
    const passing = attempt !== null && checkpoint.attempts[attempt]?.disposition === 'active' && (!endsHere(workflow, checkpoint.position.stepId, boundary) || handlerOf(workflow, checkpoint.position.stepId) === 'last_review_triage')
      ? await stepRan(this.#ports, job, workflow, checkpoint.position.stepId, boundary, checkpoint.attempts[attempt]!.startedAt) : undefined;
    if (passing?.wait === true) return { go: false, job, wait: waitedAt(handlerOf(workflow, checkpoint.position.stepId)), attempt: { id: attempt!, startedAt: checkpoint.attempts[attempt!]!.startedAt } }; // the review at the cursor has not run for its attempt: the boundary launches it
    if (passing?.hold !== undefined) return { go: false, job: await triageHold(this.#ports, job, passing.hold, (decision, error, given) => decisionRequestFor(this.#ports, job, decision, error, given)) }; // the triage at the cursor run again: its comments held
    if (passing !== undefined) {
      // A step this boundary passes through, left active by a gate that was cut off (or waiting for its last review): completed where it stands, and the gate goes on from it.
      const facts = await gateFacts(this.#ports, job, outcome, boundary, stop, { workflow, checkpoint });
      const stepId = checkpoint.position.stepId;
      const result: WorkflowResult = { stepId, attempt: attempt!, status: passing.status, findings: passing.findings ?? [] };
      if (!(await bindStep(this.#ports, job, store, checkpoint, attempt!, stepId))) return this.#unbound(job, checkpoint, stepId, boundary, stop);
      const done = await completeHooked(this.#ports, job, store, attempt!, result, true, async (hooked) => store.completeAttempt(hooked.result, await stepUsage(this.#ports.store.jobs, job, store, workflow, attempt!, boundary), completion(hooked, facts)));
      if (done.kind !== 'done' || done.failed) return this.#halted(job, done, boundary, checkpoint);
      checkpoint = done.checkpoint;
      const { decision, classic } = reviewHold(checkpoint, attempt) ?? { decision: evaluateSequential(workflow, positionOf(checkpoint), done.result, contextOf(checkpoint, Date.now(), budgetOf(snapshot))), classic: passing.classic };
      return this.#follow(job, workflow, store, checkpoint, `result:${attempt}`, decision, boundary, classic === undefined ? stop : { ...stop, classic }, facts);
    }
    const reviewed = boundary === 'mr_text' && attempt !== null && checkpoint.attempts[attempt]?.design_proof !== undefined && !checkpoint.decisions.applied.includes(`result:${attempt}`) ? checkpoint.results[checkpoint.position.stepId] : undefined;
    if (reviewed !== undefined && reviewed.attempt === attempt) { // a Design review completed before a cut (pickUpReview): its decision, never decided yet, followed now
      const { decision, classic } = reviewHold(checkpoint, attempt) ?? { decision: evaluateSequential(workflow, positionOf(checkpoint), reviewed, contextOf(checkpoint, Date.now(), budgetOf(snapshot))), classic: undefined };
      return this.#follow(job, workflow, store, checkpoint, `result:${attempt}`, decision, boundary, classic === undefined ? stop : { ...stop, classic }, await gateFacts(this.#ports, job, outcome, boundary, stop, { workflow, checkpoint }));
    }
    if (attempt === null || checkpoint.attempts[attempt]?.disposition !== 'active' || !endsHere(workflow, checkpoint.position.stepId, boundary)) {
      // The cursor is not at the step that ended: the recovery data no longer matches the job.
      console.error(`${job.workspace}/${job.ticket}: the workflow's cursor (${checkpoint.position.stepId}) is not at the ${boundary} that ended.`);
      await stopInvalidRecovery(this.#ports, job);
      return { go: false, job: (await this.#ports.store.jobs.read(job.workspace, job.ticket)) ?? job };
    }
    if ((boundary === 'commit' || boundary === 'handover') && outcome.status !== 'pass') {
      // A commit or a hand-over that did not succeed: its attempt ends with that status, its result bound when
      // found, and nothing is decided on it. The classic outcome stands (the job's stop, or ready without the
      // hand-over); a Retry (putPreparationBack), a message or a change asked for goes on from this position.
      await bindStep(this.#ports, job, store, checkpoint, attempt, checkpoint.position.stepId);
      await store.completeAttempt({ stepId: checkpoint.position.stepId, attempt, status: outcome.status, findings: [] }, {});
      return go;
    }
    const facts = await gateFacts(this.#ports, job, outcome, boundary, stop, { workflow, checkpoint });
    const settled = await this.#complete(job, store, workflow, checkpoint, attempt, boundary, outcome, facts);
    checkpoint = settled.checkpoint;
    if (settled.halt !== undefined) {
      return this.#halted(job, settled.halt, boundary, checkpoint);
    }
    if (settled.unbound !== undefined) {
      return this.#unbound(job, checkpoint, settled.unbound, boundary, stop);
    }
    if (settled.decision === undefined) {
      return go;
    }
    return this.#follow(job, workflow, store, checkpoint, settled.id, settled.decision, boundary, stop, facts);
  }

  // The ending attempt completed (a group's child, then the join once every child settled) and the
  // decision there; none while the group waits for its children. unbound: the step or child whose
  // result could not be bound, left uncompleted (#unbound). Once a child's completion halts the run (or from the start, drain: the
  // run's stop found at the boundary), every other settled child drains: its published original and usage, no hook, no join.
  async #complete(job: Job, store: WorkflowCheckpointStore, workflow: EffectiveWorkflow, start: WorkflowCheckpointV1, attempt: string, boundary: Boundary, outcome: StepOutcome, facts: Record<string, boolean>, drain = false):
    Promise<{ checkpoint: WorkflowCheckpointV1; decision?: WorkflowDecision; id: string; unbound?: string; halt?: Exclude<Completion, { kind: 'done' }> | { kind: 'stop' } }> {
    const stepId = start.position.stepId;
    const uses = outcome.stalled;
    // A Fix round's number in its edges' counters before anything of it completes: whatever evaluates the finished round, a recovery too, finds it.
    let checkpoint = uses === undefined ? start : await store.amend((next) => (next.counters.edgeUses = stalledUses(workflow, stepId, next.counters.edgeUses, uses), true));
    const join = checkpoint.joins?.[attempt];
    if (join === undefined) {
      const usage = () => this.#usage(job, store, workflow, attempt, boundary); // read once its result is bound
      // A delivery step's classic outcome stands without its result too (ADR 0006's delivery exception): routed on unbound.
      if (outcome.unpublished !== true && !(await bindStep(this.#ports, job, store, checkpoint, attempt, stepId, outcome.attempt)) && !DELIVERY_HANDLERS.includes(handlerOf(workflow, stepId) ?? '')) {
        return { checkpoint, id: '', unbound: stepId };
      }
      // The step's after hooks on its bound result (none for one that never ran): the effective result, its receipts and a failure's request completed in one write (a standalone e2e step's comparison too).
      const done = await completeHooked(this.#ports, job, store, attempt, { stepId, attempt, status: outcome.status, findings: outcome.findings ?? [] }, outcome.unpublished !== true,
        async (hooked) => store.completeAttempt(hooked.result, await usage(), {
          ...completion(hooked, facts), ...(await completionBaseline(this.#ports.store.jobs.dir(job.workspace, job.ticket), store, checkpoint, attempt, outcome.e2eBaseline)),
        }));
      if (done.kind !== 'done' || done.failed) {
        return { checkpoint: done.kind === 'done' ? done.checkpoint : checkpoint, id: '', halt: done.kind === 'done' ? { kind: 'stop' } : done };
      }
      checkpoint = done.checkpoint;
      const result = done.result;
      if (boundary === 'turn' && job.session_id !== null) {
        // The Implementer's session the turn left, for the steps that resume it (workflow-agent.ts).
        checkpoint = await store.recordSession(attempt, { provider: 'claude', sourceStepId: stepId, reference: job.session_id });
      }
      const decision = evaluateSequential(workflow, positionOf(checkpoint), result, contextOf(checkpoint, Date.now(), await budgetIn(store)));
      return { checkpoint, decision: await routedDecision(this.#ports.store.jobs.dir(job.workspace, job.ticket), job, workflow, checkpoint, attempt, decision), id: `result:${attempt}` };
    }
    const reviewers = boundary === 'review' ? await roundReviewers(this.#ports.store.jobs, job, checkpoint, join, outcome) : new Map<string, Settled>();
    // A round that did not stop: the join takes the captured round's results, bound to its attempts,
    // when they agree with the round's own decision (a Fix: a reviewer has findings, a failed one does not count; clean: every one passed).
    const read = boundary === 'review' && outcome.status !== 'needs_human' ? await roundJoin(this.#ports.store.jobs, job) : undefined;
    const captured = read !== undefined && (outcome.status === 'findings') === [...read.results.values()].some(({ result: { status } }) => (outcome.status === 'findings' ? status === 'findings' : status !== 'pass')) ? read : undefined;
    let halt: Exclude<Completion, { kind: 'done' }> | { kind: 'stop' } | undefined = drain ? { kind: 'stop' } : undefined;
    const ownId = childOf(workflow, checkpoint, join, boundary, outcome); // the child this boundary's run belongs to, found before any child completes
    for (const childId of join.plan.childIds) {
      const child = checkpoint.joins![attempt]!.childAttempts[childId]!;
      if (checkpoint.attempts[child]?.disposition !== 'active') {
        continue;
      }
      const round = (captured ?? (outcome.status === 'findings' && read?.results.get(childId)?.result.status === 'fail' ? read : undefined))?.results.get(childId); // beside a Fix a failed one is bound either way
      if (round !== undefined && reviewers.has(childId)) {
        await store.bindResult(child, round.bind);
        reviewers.set(childId, { outcome: { status: failedAsSkipped(round.result.status), findings: round.result.findings }, usage: reviewers.get(childId)!.usage });
      }
      const reviewer = reviewers.get(childId);
      const own = reviewer ?? (childId === ownId ? { outcome, usage: {} } : undefined);
      // A check that did not pass settles the children after it as not run (skipped): MR preparation stops there.
      const after = own === undefined && outcome.status !== 'pass' && ownId !== undefined && join.plan.childIds.indexOf(childId) > join.plan.childIds.indexOf(ownId);
      const settledAs = own ?? (after ? { outcome: { status: SKIPPED, findings: [] }, usage: {} } : undefined);
      if (settledAs !== undefined) {
        const bound = settledAs.outcome.status === SKIPPED || settledAs.outcome.unpublished === true || (await bindStep(this.#ports, job, store, checkpoint, child, childId));
        if (!bound && halt === undefined) return { checkpoint, id: '', unbound: childId };
        if (!bound) continue; // draining: an unbound child is left as it is
        // A child that ran: its after hooks first (a skipped or unpublished one, or one draining, runs none); a failure is the run's stop before the join.
        const plain: WorkflowResult = { stepId: childId, attempt: child, status: settledAs.outcome.status, findings: settledAs.outcome.findings ?? [] };
        const done = await completeHooked(this.#ports, job, store, child, plain, halt === undefined && settledAs.outcome.status !== SKIPPED && settledAs.outcome.unpublished !== true,
          async (hooked) => {
            const usage = reviewer === undefined && own !== undefined ? await stepUsage(this.#ports.store.jobs, job, store, workflow, child, boundary) : settledAs.usage;
            // its own e2e child keeps the comparison, never the group
            const baseline = reviewer === undefined && childId === ownId
              ? await completionBaseline(this.#ports.store.jobs.dir(job.workspace, job.ticket), store, checkpoint, child, outcome.e2eBaseline)
              : {};
            return store.completeChild(attempt, hooked.result, [], usage, { ...completion(hooked, facts), ...baseline });
          });
        if (done.kind !== 'done') return { checkpoint, id: '', halt: done }; // stale or held (an after hook's guarded hold, rerun later: #halted): drains nothing
        halt ??= done.failed ? { kind: 'stop' } : undefined;
        checkpoint = done.checkpoint;
      }
    }
    if (halt !== undefined) return { checkpoint, id: '', halt };
    const now = checkpoint.joins![attempt]!;
    const evaluated = evaluateParallel(workflow, { ...positionOf(checkpoint), attempt }, now.plan, now.childAttempts, now.completions, contextOf(checkpoint, Date.now(), await budgetIn(store)));
    // A join that cannot finish on its proof (an opted-in e2e child completed on a failure without its join completion): the recovery stop, then #halted's stale answer.
    const lost = evaluated.kind === 'pending' && (await stopLostJoinProof(this.#ports, job, workflow, checkpoint, attempt));
    if (evaluated.kind === 'pending') return lost ? { checkpoint, id: '', halt: { kind: 'stale' } } : { checkpoint, id: '' };
    checkpoint = await store.completeAttempt(evaluated.result, {}, { facts });
    return { checkpoint, decision: await routedDecision(this.#ports.store.jobs.dir(job.workspace, job.ticket), job, workflow, checkpoint, attempt, evaluated.decision), id: `join:${attempt}` };
  }

  // What a completing step measured (stepUsage); nothing more when an earlier attempt of the step completed on the very result
  // bound to this one: that charged it (the simplification pass, passed again after a Retry's Clean without a second run).
  async #usage(job: Job, store: WorkflowCheckpointStore, workflow: EffectiveWorkflow, attempt: string, boundary: Boundary): ReturnType<typeof stepUsage> {
    const attempts = (await store.load())!.attempts;
    const { stepId, adapterAttempt, usageKeys: keys } = attempts[attempt]!;
    const charged = adapterAttempt !== undefined && Object.entries(attempts).some(([id, each]) => id !== attempt && each.stepId === stepId && each.disposition === 'completed' && each.adapterAttempt === adapterAttempt);
    return charged ? Object.fromEntries(keys.map((key) => [key, 0])) : stepUsage(this.#ports.store.jobs, job, store, workflow, attempt, boundary);
  }

  // The attempt a boundary ends on a run its hook stopped (the cursor's, or this boundary's child), completed with its published original and usage: no hook, no routing, no floor credit of its own.
  async #drained(job: Job, store: WorkflowCheckpointStore, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, boundary: Boundary, outcome: StepOutcome): Promise<void> {
    const cursor = checkpoint.position.attempt;
    // A review round's reviewers all end here: each drains from its own record (#complete's drain).
    if (boundary === 'review' && cursor !== null && checkpoint.joins?.[cursor] !== undefined) return void (await this.#complete(job, store, workflow, checkpoint, cursor, boundary, outcome, {}, true));
    const childId = cursor === null ? undefined : childOf(workflow, checkpoint, checkpoint.joins?.[cursor], boundary, outcome);
    const child = cursor === null || childId === undefined ? undefined : checkpoint.joins?.[cursor]?.childAttempts[childId];
    const attempt = child ?? (cursor !== null && checkpoint.joins?.[cursor] === undefined && endsHere(workflow, checkpoint.position.stepId, boundary) ? cursor : undefined);
    const stepId = attempt === undefined || checkpoint.attempts[attempt]?.disposition !== 'active' ? undefined : checkpoint.attempts[attempt]!.stepId;
    if (stepId === undefined || (outcome.unpublished !== true && !(await bindStep(this.#ports, job, store, checkpoint, attempt!, stepId, outcome.attempt)))) {
      return;
    }
    const result = { stepId, attempt: attempt!, status: outcome.status, findings: outcome.findings ?? [] };
    const usage = await stepUsage(this.#ports.store.jobs, job, store, workflow, attempt!, boundary);
    await (child !== undefined ? store.completeChild(cursor!, result, [], usage) : store.completeAttempt(result, usage));
  }

  // What a completion that did not route leaves: a failed hook's durable stop published; an after hook's sandbox stop published as the step's guarded
  // hold (its native stop; a stale refusal: nothing), then, at a review round, every reviewer begun anew for its rerun (rerunRound); a stale completion: nothing.
  async #halted(job: Job, halt: Exclude<Completion, { kind: 'done' }> | { kind: 'stop' } | { kind: 'done'; failed: boolean }, boundary: Boundary, checkpoint: WorkflowCheckpointV1): Promise<GateAnswer> {
    const current = (await this.#ports.store.jobs.read(job.workspace, job.ticket)) ?? job;
    if (halt.kind === 'stale' || current.created_at !== job.created_at) return { go: false, job: current };
    if (halt.kind !== 'held') return { go: false, job: await publishHookStop(this.#ports, current) };
    const error = await guardedHold(this.#ports, current, halt.held.stop, halt.held.refusal, undefined, true);
    const published = error === undefined ? current : await this.#stop(current, { source: positionOf(checkpoint), findings: [], iterationDelta: 0, kind: 'needs_human', at: checkpoint.position.stepId, reason: { code: 'result_needs_human' } }, boundary, { classic: error });
    return { go: false, job: error !== undefined && boundary === 'review' ? await rerunRound(this.#ports, current, checkpoint.position.attempt!).then(() => published) : published };
  }

  // The route check (ClassicStop.expect): the steps the evaluator selected to run next (a step, or a
  // parallel group's children) against the handlers the classic continuation runs. A step it does not
  // run stops the job (workflow_route_unsupported) before anything runs; undefined when they agree.
  // Deliberately a stop, not a dispatch: the engine runs the classic template here, whose routes are
  // always the classic continuation, so only an edited workflow can select another step. The job keeps
  // the workflow its claim froze, so the message sends the user to the file and a new run (Restart), or
  // to Abort. The first ticket that brings a non-classic route builds its dispatch.
  #route(job: Job, workflow: EffectiveWorkflow, stepIds: readonly string[], decision: WorkflowDecision, boundary: Boundary, stop: ClassicStop, checkpoint: WorkflowCheckpointV1): Promise<GateAnswer> | undefined {
    const expect = stop.expect;
    const other = expect === undefined ? undefined : stepIds.find((id) => !expect.includes(handlerOf(workflow, id) ?? ''));
    if (other === undefined || decision.kind === 'needs_human' || decision.kind === 'wait') return undefined;
    const stopped: Extract<WorkflowDecision, { kind: 'needs_human' }> = { source: positionOf(checkpoint), findings: [], iterationDelta: 0, kind: 'needs_human', at: other, reason: { code: 'result_needs_human' } };
    const message = `The workflow selects the step ${other}, which the classic continuation here does not run (it runs ${expect!.join(', ')}). This job keeps the workflow it started with. Change the workflow file, then restart the job (sf restart), or abort it.`;
    return this.#stop(job, stopped, boundary, { classic: { code: 'workflow_route_unsupported', message } }).then((stoppedJob) => ({ go: false, job: stoppedJob }));
  }

  // The run an agent launch's override reads: its frozen workflow, its checkpoint and the Implementer
  // session its scratch owns (null: none); undefined for a job not on the workflow engine, a pinned run
  // or no current checkpoint (the launch uses its own settings).
  async #agentRun(job: Job): Promise<{ workflow: EffectiveWorkflow; checkpoint: WorkflowCheckpointV1; owned: string | null } | undefined> {
    if (job.workflow_superseded !== undefined || this.#pinPending(job) || runEngine(this.#ports.settings.engine ?? jobEngine, job) !== 'workflow') {
      return undefined;
    }
    const recovery = await validateRecovery(this.#ports, job).catch(() => undefined);
    const checkpoint = recovery?.checkpoint;
    if (recovery === undefined || checkpoint === undefined || checkpoint.superseded !== undefined) {
      return undefined;
    }
    const owned = (await ownedImplementerSession(this.#ports.store.jobs.dir(job.workspace, job.ticket), job).catch(() => undefined)) ?? null;
    return { workflow: recovery.snapshot.payload.workflow, checkpoint, owned };
  }

  // The per-attempt override of an agent step's launch: the one step of this handler whose attempt runs (the cursor's, or a child of its join) as
  // launch (the trusted destination a guarded launch takes its pinned skills and identity from), with its session and effort as the workflow resolves
  // them (src/execution/workflow-agent-session.ts; none where its launch cannot take them); undefined for a job not on the workflow engine, a pinned
  // run, no such attempt or two of them (the launch uses its own settings).
  async override<H extends string>(job: Job, handler: H): Promise<{ effort?: H extends 'codex_gate' ? CodexEffort : ReviewEffort; fresh?: boolean; launch: { stepId: string; attempt: string } } | undefined> {
    const run = await this.#agentRun(job);
    if (run === undefined) {
      return undefined;
    }
    const { workflow, checkpoint } = run;
    const cursor = checkpoint.position.attempt;
    const join = cursor === null ? undefined : checkpoint.joins?.[cursor];
    const running = [cursor, ...Object.values(join?.childAttempts ?? {})].filter((attempt): attempt is string => attempt !== null && checkpoint.attempts[attempt]?.disposition === 'active');
    const matching = running.filter((attempt) => handlerOf(workflow, checkpoint.attempts[attempt]!.stepId) === handler);
    const stepId = matching.length === 1 ? checkpoint.attempts[matching[0]!]!.stepId : undefined;
    const resolved = stepId === undefined ? undefined : resolveAgent(this.#ports.settings.config, job, workflow, checkpoint, stepId, run.owned);
    // resolveAgent checked the effort against its launch's list (CODEX_EFFORTS for the gate).
    return resolved === undefined ? undefined : { ...(resolved.unsupported !== undefined ? {} : { ...(resolved.effort !== undefined ? { effort: resolved.effort as H extends 'codex_gate' ? CodexEffort : ReviewEffort } : {}), fresh: resolved.fresh }), launch: { stepId: stepId!, attempt: matching[0]! } };
  }

  // Whether the launch of stepId's next attempt, not begun yet (a triage selection's Fix, before its
  // answer moves the cursor; none given: a Guard Fix's before its entry, at the step it enters), starts fresh as override will
  // resolve it once that attempt runs, with nothing written; undefined where override gives none (the launch's own settings decide).
  async freshAt(job: Job, stepId?: string): Promise<boolean | undefined> {
    const run = await this.#agentRun(job);
    const at = stepId ?? (run === undefined ? undefined : guardFixStep(run.workflow, run.checkpoint, job));
    const resolved = run === undefined || at === undefined ? undefined : resolveAgent(this.#ports.settings.config, job, run.workflow, run.checkpoint, at, run.owned);
    return resolved?.unsupported === undefined ? resolved?.fresh : undefined;
  }

  // Whether the job's Guard Fix goes on its frozen workflow (src/execution/workflow-guard-fix.ts's admission, its refusal thrown).
  takesGuardFix(job: Job): Promise<boolean> {
    return takesGuardFix(this.#ports, job, this.#pinPending(job));
  }

  // The saved Guard Fix's entry into its step (enterGuardFix there), its decision published with the job's change to working; nothing for any other run.
  async enterGuardFix(job: Job): Promise<void> {
    const id = await enterGuardFix(this.#ports, job, this.#pinPending(job));
    if (id !== undefined) this.markDecision(job, id);
  }

  // MR preparation entered by a stock command edge's continuation (its classic handler, prepareMr,
  // reached this gate with the cursor at the destination it began, applyContinuation): the classic
  // continuation runs, a check's continuation re-entering the preparation it left (carryProvedChecks);
  // the own check of a Retry not carried out yet runs fresh (GateAnswer.fresh), so only its new run earns credit, and the
  // quality floor's Retry runs its tests on the job's worktree (GateAnswer.onWorktree), where the
  // proved tree is the iteration's commit_tree. Undefined when the cursor is no continuation's destination.
  // Every check proved already: the join decides at once, the capture or the MR text after it begun for the classic continuation.
  // The record counts carried out too (continued_at): Clean refused after the command began the preparation (its fetch
  // failed), and a Retry of that stop runs Clean again and goes on in it, as that command's, with the workspace's commands
  // as they are now (#reopened).
  async #continued(job: Job, workflow: EffectiveWorkflow, store: WorkflowCheckpointStore, checkpoint: WorkflowCheckpointV1, outcome: StepOutcome, stop: ClassicStop): Promise<GateAnswer | undefined> {
    const attempt = checkpoint.position.attempt;
    const record = attempt === null ? undefined : Object.values(checkpoint.continuations ?? {}).find((each) => each.route === 'workflow' && each.destination_attempt === attempt);
    if (record?.route !== 'workflow' || checkpoint.joins?.[attempt!] === undefined || checkpoint.attempts[attempt!]?.disposition !== 'active') {
      return undefined;
    }
    const workspace = await this.#ports.settings.resolve?.(job.workspace).catch(() => undefined);
    const resumed = record.continued_at !== null;
    const configured: Record<string, boolean> = resumed && workspace !== undefined ? { tests_configured: workspace.testCommand !== undefined, e2e_configured: workspace.e2eCommand !== undefined } : {};
    // A command not carried out yet whose gate was cut off here keeps the children that ended, but for passes on another merge.
    const renewed = resumed || (await staleCheck(this.#ports.store.jobs, this.#ports.settings.engine)({ ...job, target_commit: stop.target ?? job.target_commit }, 'tests'));
    const start = renewed ? await this.#reopened(store, workflow, checkpoint, attempt!, configured) : checkpoint;
    if (start.context.facts.tests_configured === false && start.attempts[start.joins![attempt!]!.childAttempts.tests ?? '']?.disposition === 'active') {
      // No test command: the required tests check is unavailable, never met (as #follow settles it).
      return this.gate(job, 'tests', { status: 'needs_human', unpublished: true }, { classic: { code: 'tests_unavailable', message: NO_TEST_COMMAND } });
    }
    const retried = resumed ? undefined : retriedOf(record); // once carried out, the rule of #provedChecks alone tells what runs again
    const { checkpoint: current, joined } = await this.#provedChecks(job, workflow, store, start, continuedFrom(start, record, attempt!), retried, stop, resumed);
    if (joined !== undefined) {
      const facts = await gateFacts(this.#ports, job, outcome, 'prepare', stop, { workflow, checkpoint: current });
      return this.#follow(job, workflow, store, await store.completeAttempt(joined.result, {}, { facts }), `join:${attempt}`, joined.decision, 'prepare', { ...stop, expect: AFTER_CHECKS }, facts);
    }
    return { go: true, job: current === checkpoint ? job : (await this.#ports.store.jobs.read(job.workspace, job.ticket)) ?? job, ...(retried !== undefined ? { fresh: retried } : {}),
      ...(record.action === 'retry' && record.original_stop.code === FLOOR_UNMET ? { onWorktree: true as const } : {}) };
  }

  // A begun preparation's checks before any of them runs: those the iteration's record proves for the target Clean selected
  // carried over from before's attempts (carryProvedChecks); joined: the join, when that completed every child. again: only a
  // check that the quality floor would take now is, whatever an earlier Retry asked for, and the record of any other open check
  // that the classic step would take as settled is removed, so that step runs it; not a pass that settles nothing for this
  // preparation (preparationStale), which is never carried and runs anyway. retried: the check of a Retry not carried out yet, never carried (GateAnswer.fresh).
  async #provedChecks(job: Job, workflow: EffectiveWorkflow, store: WorkflowCheckpointStore, start: WorkflowCheckpointV1, before: JoinRecord | undefined, retried: 'tests' | 'e2e' | undefined, stop: ClassicStop, again: boolean): Promise<{ checkpoint: WorkflowCheckpointV1; joined?: ParallelJoined }> {
    const { store: { jobs }, settings } = this.#ports;
    const attempt = start.position.attempt!;
    const at = { ...job, target_commit: stop.target ?? job.target_commit };
    const workspace = await settings.resolve?.(job.workspace).catch(() => undefined);
    const active = (childId: string): boolean => start.attempts[start.joins![attempt]!.childAttempts[childId]!]?.disposition === 'active'; // one that ended is not carried again
    const stale = preparationStale(jobs, settings.engine, stop.offPart);
    const testsStale = await stale(at, 'tests');
    const carried = (childId: string): string | undefined => (active(childId) && !(testsStale && handlerOf(workflow, childId) === 'tests') ? handlerOf(workflow, childId) : undefined);
    const checkpoint = await carryProvedChecks(jobs, job, workspace, store, start, attempt, before, carried, retried, pinOf(at), again);
    for (const check of again ? await interruptedChecks(jobs, job, checkpoint) : []) {
      if (!(await stale(at, check))) await rm(join(jobs.dir(job.workspace, job.ticket), `${check}-${job.iteration}.json`), { force: true });
    }
    const { plan, childAttempts, completions } = checkpoint.joins![attempt]!;
    if (plan.childIds.some((id) => checkpoint.attempts[childAttempts[id]!]?.disposition === 'active')) return { checkpoint };
    const evaluated = evaluateParallel(workflow, { ...positionOf(checkpoint), attempt }, plan, childAttempts, completions, contextOf(checkpoint, Date.now(), await budgetIn(store)));
    return evaluated.kind === 'pending' ? { checkpoint } : { checkpoint, joined: evaluated };
  }

  // The join of a preparation that goes on after a cut or a refusal of Clean (#continued), in one write: each child that a
  // result was bound to or that ended there already (a check carried over, or settled as never run) in a new active attempt,
  // its completion and result dropped, so that it is proved against the target that this Clean selected, or runs and binds
  // its own outcome; and, where the workspace's commands are no longer what the facts say (configured), the facts and the
  // children planned from them. Nothing has run in the preparation yet: a check runs only after its state change, and no
  // Retry comes back to Clean then.
  async #reopened(store: WorkflowCheckpointStore, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, attempt: string, configured: Record<string, boolean>): Promise<WorkflowCheckpointV1> {
    const { plan, childAttempts } = checkpoint.joins![attempt]!;
    const untouched = ({ disposition, adapterAttempt }: WorkflowCheckpointV1['attempts'][string]): boolean => disposition === 'active' && adapterAttempt === undefined;
    const changed = Object.entries(configured).some(([fact, value]) => checkpoint.context.facts[fact] !== value);
    if (!changed && plan.childIds.every((childId) => untouched(checkpoint.attempts[childAttempts[childId]!]!))) {
      return checkpoint;
    }
    const context = contextOf(checkpoint, Date.now(), await budgetIn(store));
    const planned = changed ? planParallel(workflow, { ...positionOf(checkpoint), attempt }, { ...context, facts: { ...context.facts, ...configured } }) : plan;
    const snapshot = await store.snapshot();
    const startedAt = new Date().toISOString();
    return store.amend((next) => {
      admitBudget(next, snapshot);
      const group = activeJoin(next, attempt);
      const old = group.childAttempts;
      const kept = planned.childIds.filter((childId) => old[childId] !== undefined && untouched(next.attempts[old[childId]]!));
      for (const [childId, child] of Object.entries(old)) {
        const record = next.attempts[child]!;
        if (record.disposition === 'active' && !kept.includes(childId)) record.disposition = 'interrupted'; // nothing ran on it
      }
      group.childAttempts = Object.fromEntries(planned.childIds.map((childId) => {
        const child = kept.includes(childId) ? old[childId]! : freshAttempt(next, startedAt);
        next.attempts[child] ??= { stepId: childId, startedAt, usageKeys: [...usageKeys(workflow, childId)], disposition: 'active', artifacts: [] };
        return [childId, child];
      }));
      const ended = new Set(group.completions.map(({ result }) => result.attempt));
      next.results = Object.fromEntries(Object.entries(next.results).filter(([, result]) => !ended.has(result.attempt)));
      group.completions = [];
      group.plan = { ...planned, childIds: [...planned.childIds] };
      next.context.facts = { ...next.context.facts, ...configured };
      return true;
    });
  }

  // A completed attempt or child whose result bindStep could not bind is not routed on: the job stops
  // (result_mismatch: workflow_result_mismatch, the other row): a non-delivery step (the Implementer's
  // turns, the reviews, the simplification pass, the checks, the MR text, the last review).
  async #unbound(job: Job, checkpoint: WorkflowCheckpointV1, stepId: string, boundary: Boundary, stop: ClassicStop): Promise<GateAnswer> {
    const stopped: Extract<WorkflowDecision, { kind: 'needs_human' }> = { source: positionOf(checkpoint), findings: [], iterationDelta: 0, kind: 'needs_human', at: stepId, reason: { code: 'result_mismatch' } };
    return { go: false, job: await this.#stop(job, stopped, boundary, stop) };
  }

  // A decision followed: applied once, then published (a stop), or the next step begun; steps the
  // classic part already ran in this boundary completed in order, and the evidence check run.
  async #follow(job: Job, workflow: EffectiveWorkflow, store: WorkflowCheckpointStore, start: WorkflowCheckpointV1, firstId: string, firstDecision: WorkflowDecision, boundary: Boundary, stop: ClassicStop, facts: Record<string, boolean>): Promise<GateAnswer> {
    let checkpoint = start;
    let id = firstId;
    let decision = firstDecision;
    let current = job;
    for (let steps = 0; steps < 16; steps += 1) {
      if (decision.kind === 'wait') return { go: true, job: current };
      facts = { ...facts, last_review_triage_due: lastReviewTriageDue(workflow, checkpoint) }; // the triage's fact as the last completion left it (a last review bound and passed), before routing past the evidence check
      checkpoint = await stagedApply(this.#ports, current, store, workflow, id, decision); // its proof rechecked between staging and applying (src/workflow-e2e-baseline.ts)
      if (checkpoint.decisions.pending?.id === id) return { go: false, job: (await this.#ports.store.jobs.read(current.workspace, current.ticket)) ?? current }; // proof lost: left pending, the guarded recovery stop taken
      current = await this.#mark(current, id);
      if (decision.kind === 'needs_human') {
        return { go: false, job: await this.#stop(current, decision, boundary, stop) };
      }
      if (decision.to === null) {
        return { go: true, job: current };
      }
      const at = new Date().toISOString();
      const admitted = await beginAdmitted(checkpoint, id, decision.to, (from, to) => store.beginAttempt(positionOf(from), at, usageKeys(workflow, to))); // refused: the budget stop there
      if (!('checkpoint' in admitted)) {
        ({ id, decision } = admitted);
        continue;
      }
      checkpoint = admitted.checkpoint;
      const begun = checkpoint.position.attempt!;
      const next = nodeOf(workflow, decision.to);
      const plan = next?.parallel === true ? planParallel(workflow, { ...positionOf(checkpoint), attempt: begun }, contextOf(checkpoint, Date.now(), await budgetIn(store))) : undefined;
      // Each agent step about to run: its session and effort as the workflow resolves them, which the
      // classic launch must be able to apply.
      const unsupported = [decision.to, ...(plan?.childIds ?? [])].map((id) => resolveAgent(this.#ports.settings.config, current, workflow, checkpoint, id)?.unsupported).find((reason) => reason !== undefined);
      if (unsupported !== undefined) {
        const stopped: Extract<WorkflowDecision, { kind: 'needs_human' }> = { source: positionOf(checkpoint), findings: [], iterationDelta: 0, kind: 'needs_human', at: decision.to, reason: { code: 'result_needs_human' } };
        const message = `The workflow's settings for this step cannot be applied by the classic launch: ${unsupported}. This job keeps the workflow it started with. Change the workflow file, then restart the job (sf restart), or abort it.`;
        return { go: false, job: await this.#stop(current, stopped, boundary, { classic: { code: 'workflow_setting_unsupported', message } }) };
      }
      if (plan !== undefined) {
        const routed = this.#route(current, workflow, next!.children, decision, boundary, stop, checkpoint);
        if (routed !== undefined) {
          return routed;
        }
        const begunJoin = await store.beginJoin(plan, at, (childId) => usageKeys(workflow, childId));
        if (boundary === 'prepare' && facts.tests_configured === false && plan.childIds.includes('tests')) {
          // No test command: the required tests check is unavailable, never met (the classic step would
          // skip it). It settles at once, and the join decides.
          return this.gate(current, 'tests', { status: 'needs_human', unpublished: true }, { classic: { code: 'tests_unavailable', message: NO_TEST_COMMAND } });
        }
        // Checks that passed already on this iteration (a Retry at tests_unavailable once the test command, removed after they passed, is back) are carried from their latest attempts.
        const ended = Object.entries(begunJoin.attempts).filter(([, each]) => plan.childIds.includes(each.stepId) && each.disposition === 'completed' && each.resultRef !== undefined);
        const proved = boundary === 'prepare' ? await this.#provedChecks(current, workflow, store, begunJoin, { plan, childAttempts: Object.fromEntries(ended.map(([child, each]) => [each.stepId, child])), completions: [] }, undefined, stop, true) : undefined;
        if (proved?.joined === undefined) return { go: true, job: current };
        checkpoint = await store.completeAttempt(proved.joined.result, {}, { facts });
        ({ id, decision, stop } = { id: `join:${begun}`, decision: proved.joined.decision, stop: { ...stop, expect: AFTER_CHECKS } });
        continue;
      }
      // A step the classic part already ran within this boundary completes at once.
      const ran = await stepRan(this.#ports, current, workflow, decision.to, boundary, at);
      if (ran?.wait === true) return { go: false, job: current, wait: waitedAt(handlerOf(workflow, decision.to)), attempt: { id: begun, startedAt: at } }; // its attempt begun: the boundary launches the review (or the capture), then gates again
      if (ran?.hold !== undefined) return { go: false, job: await triageHold(this.#ports, current, ran.hold, (held, error, given) => decisionRequestFor(this.#ports, current, held, error, given)) }; // the triage's comments: its request held, its attempt active
      if (ran === undefined) {
        const routed = this.#route(current, workflow, [decision.to], decision, boundary, stop, checkpoint);
        if (routed !== undefined) return routed;
        return { go: true, job: current, ...(['commit', 'handover'].includes(handlerOf(workflow, decision.to) ?? '') ? { attempt: { id: begun, startedAt: at } } : {}) };
      }
      const result: WorkflowResult = { stepId: decision.to, attempt: begun, status: ran.status, findings: ran.findings ?? [] };
      if (!(await bindStep(this.#ports, current, store, checkpoint, begun, decision.to))) return this.#unbound(current, checkpoint, decision.to, boundary, stop);
      const done = await completeHooked(this.#ports, current, store, begun, result, true, async (hooked) => store.completeAttempt(hooked.result, await this.#usage(current, store, workflow, begun, boundary), completion(hooked, facts)));
      if (done.kind !== 'done' || done.failed) {
        return this.#halted(current, done, boundary, checkpoint);
      }
      checkpoint = done.checkpoint;
      decision = evaluateSequential(workflow, positionOf(checkpoint), done.result, contextOf(checkpoint, Date.now(), await budgetIn(store)));
      id = `result:${begun}`;
      stop = ran.classic === undefined ? stop : { ...stop, classic: ran.classic };
    }
    throw new Error('The workflow gate did not settle.');
  }

  // An applied decision whose publication was cut off, followed again: a stop published, else the
  // classic continuation runs (with the begun commit's or hand-over's attempt).
  async #republish(job: Job, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, id: string, decision: WorkflowDecision, boundary: Boundary, stop: ClassicStop): Promise<GateAnswer> {
    const current = await this.#mark(job, id);
    if (decision.kind === 'needs_human') {
      return { go: false, job: await this.#stop(current, decision, boundary, stop) };
    }
    const attempt = checkpoint.position.attempt!;
    const delivery = ['commit', 'handover'].includes(handlerOf(workflow, checkpoint.position.stepId) ?? '');
    return { go: true, job: current, ...(delivery ? { attempt: { id: attempt, startedAt: checkpoint.attempts[attempt]!.startedAt } } : {}) };
  }

  // A rebase conflict resolved at Commit (src/execution/workflow-commit-conflict.ts): its plain decision back to the
  // review round staged and applied once (no proof to recheck, no counter, no continuation), then the fresh round begun as
  // any decision's destination is (#follow): the budget's admission, the agent settings and the route check, a refusal
  // published as the stop; its decision ID published with the job's next state change (takeMark). The job: its new
  // iteration written. Invalid recovery data stops the job (workflow_recovery_invalid).
  async conflictReview(job: Job, id: string, decision: WorkflowDecision): Promise<GateAnswer> {
    const recovery = await validateRecovery(this.#ports, job).catch((error: unknown) => {
      if (error instanceof FactoryError && error.code === RECOVERY_INVALID) return undefined;
      throw error;
    });
    if (recovery?.checkpoint === undefined) {
      await stopInvalidRecovery(this.#ports, job);
      return { go: false, job: (await this.#ports.store.jobs.read(job.workspace, job.ticket)) ?? job };
    }
    const { store, snapshot, checkpoint } = recovery;
    const { workflow } = snapshot.payload;
    let applied = checkpoint;
    // The round's facts by the iteration it reviews, not by the last gate's: a quick fix judged full since then has its reviewers.
    const facts = await gateFacts(this.#ports, job, { status: 'pass' }, 'turn', {}, { workflow, checkpoint });
    if (!checkpoint.decisions.applied.includes(id)) {
      await store.amend((next) => { next.context.facts = { ...next.context.facts, ...facts }; return true; });
      await (checkpoint.decisions.pending?.id === id ? undefined : store.stageDecision(id, decision));
      applied = await store.applyDecision(id);
    }
    return this.#follow(job, workflow, store, applied, id, decision, 'turn', { expect: ['claude_review', 'codex_gate'] }, facts);
  }

  // The decision's ID kept for the state change that publishes it (once); the job as job.json holds it.
  // A turn's gate is given the job its Report and Patch were published for, an iteration ahead of
  // job.json until the state change writes it: what that publication set (the iteration, its carried
  // spend, its base and its conflict turn) stays the given job's, so a stop is published at the
  // iteration of the Report that raised it, as the classic turn's is.
  async #mark(job: Job, id: string): Promise<Job> {
    // Written with the publication's own state change (Core.transition takes it, takeMark), never
    // before it: a cut-off gate leaves no marker of a publication that did not happen.
    this.#marks.set(`${job.workspace}/${job.ticket}`, { createdAt: job.created_at, id });
    const read = await this.#ports.store.jobs.read(job.workspace, job.ticket);
    if (read === undefined) return job;
    if (read.created_at !== job.created_at || job.iteration <= read.iteration) return read;
    const { iteration, base_commit, mr_conflict_turn, unpublished_cost_usd } = job;
    return { ...read, iteration, base_commit, mr_conflict_turn, ...(unpublished_cost_usd !== undefined ? { unpublished_cost_usd } : {}) };
  }

  // A decision applied outside the gates (a stop of the conflict at Commit, src/execution/workflow-commit-conflict.ts),
  // published with the job's next state change as a gate's is, in place of any mark not taken yet.
  markDecision(job: Pick<Job, 'workspace' | 'ticket' | 'created_at'>, id: string): void {
    this.#marks.set(`${job.workspace}/${job.ticket}`, { createdAt: job.created_at, id });
  }

  // The decision a gate applied for the job, for the state change that publishes it (once).
  takeMark(job: Job): string | undefined {
    const key = `${job.workspace}/${job.ticket}`;
    const mark = this.#marks.get(key);
    this.#marks.delete(key);
    return mark?.createdAt === job.created_at ? mark.id : undefined;
  }

  // A stop published from the job's phase, with the classic step's code and message, lines and note
  // when it has them: publish from working, verdict from awaiting_review, fix from ready_for_human_review,
  // tests for a check's stop and mr_turn_end otherwise from preparing_mr, mr_retry for a Retry's missing
  // test command from needs_human. A hold keeps the state.
  async #stop(job: Job, decision: Extract<WorkflowDecision, { kind: 'needs_human' }>, boundary: Boundary, stop: ClassicStop): Promise<Job> {
    const published = workflowStop(decision.reason, decision.at, stop.classic, stop.failedMessage);
    if (published.kind === 'hold') {
      // A hold keeps the state: no state change publishes it, so the marker is written alone.
      const id = this.takeMark(job);
      const held: Job = id === undefined ? job : { ...job, workflow_decision: id };
      await this.#ports.store.jobs.write(held);
      return held;
    }
    job = { ...job, ...(await stop.beforeStop?.()) };
    // A stop the workflow binds a decision for is staged as a request first and published as
    // decision_requested (src/execution/workflow-decisions.ts); any other keeps its native stop.
    const error = (await decisionRequestFor(this.#ports, job, decision, published.error)) ?? published.error;
    // The job store port Core implements (the call form the transitions test finds).
    const core = this.#ports.store;
    if (job.state === 'working') {
      // from: working (an Implementer turn's gate)
      return core.transition(job, 'needs_human', 'publish', error, stop.lines, stop.note);
    }
    if (job.state === 'awaiting_review') {
      // from: awaiting_review (a review round's gate)
      return core.transition(job, 'needs_human', 'verdict', error, stop.lines, stop.note);
    } // from: ready_for_human_review (Clean's gate in a part's move onto its base; without a test command, the tests' that follows it)
    if (job.state === 'ready_for_human_review' && (boundary === 'prepare' || boundary === 'tests')) return core.transition(job, 'needs_human', 'fix', error, stop.lines, stop.note);
    if (job.state === 'preparing_mr' && (boundary === 'tests' || boundary === 'e2e')) {
      // from: preparing_mr (a check's gate)
      return core.transition(job, 'needs_human', 'tests', error, stop.lines, stop.note);
    }
    if (job.state === 'preparing_mr') {
      // from: preparing_mr (the MR text's gate)
      return core.transition(job, 'needs_human', 'mr_turn_end', error, stop.lines, stop.note);
    }
    if (job.state === 'needs_human' && boundary === 'tests' && journalOf(job) === undefined) {
      // from: needs_human (a Retry whose Clean passed without a test command: the tests settled before the preparation's state change)
      return core.transition(job, 'needs_human', 'mr_retry', error, stop.lines, stop.note);
    }
    return job;
  }
}
