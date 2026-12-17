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
//   meta.json): the review round (ReviewsPart.startReview);
// - review: a review round ended (each planned reviewer completed from its own record: its verdict,
//   items and usage; the join decides): the Fix (TurnsPart.fix) back to the fix step under
//   review_fix's cap, or Clean;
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
// A commit or a hand-over that did not succeed goes the classic way (a conflict turn, a review again,
// the hand-over's refusal): the run is pinned (delivery), ADR 0006's delivery exception. A job not on the workflow engine, a pinned
// run and one a missed command's classic handler is about to pin (Core.pinOnFirstChange) let the
// classic continuation run unchanged. A boundary whose decision was applied but whose continuation
// was cut off follows that decision again (never deciding twice), and a step the boundary passes
// through (Clean, the simplification pass, the last review, the evidence check) left active by a
// cut-off gate is completed where it stands. Any other cursor that is not at the step that ended
// stops the job (workflow_recovery_invalid).
import { dashboardEligiblePaths } from '../dashboard-screenshots.js';
import type { DecisionNote } from '../decision-records.js';
import { PROVIDERS } from '../workflow-checkpoint-schema.js';
import { resolveWorkflowEffort, resolveWorkflowSession } from '../workflow-agent.js';
import { FactoryError } from '../errors.js';
import { claudeReviews, type Job } from '../jobs.js';
import type { Workspace } from '../registry.js';
import type { ResultFinding } from '../review-results.js';
import { positionOf, type WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import type { JoinRecord, Usage, WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { type BaselineGiven, completionBaseline, routedDecision } from '../workflow-e2e-baseline.js';
import { hookStopOf } from '../workflow-hook-checkpoint.js';
import { type Completion, completeHooked, completion, discoverResult, rerunRound, roundReviewers, type Settled } from './workflow-dispatch-hooks.js';
import { guardedHold } from './workflow-guarded-decisions.js';
import { publishHookStop } from './workflow-hook-holds.js';
import { evaluateSequential, type WorkflowDecision, type WorkflowResult } from '../workflow-evaluator.js';
import { evaluateParallel, planParallel } from '../workflow-parallel.js';
import { place } from '../workflow-graph.js';
import { CLAUDE_EFFORTS, CODEX_EFFORTS, isGroup } from '../workflow-schema.js';
import type { CodexEffort, ReviewEffort } from '../config.js';
import { type ResultStatus, SKIPPED } from '../workflow-conditions.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { type DeliveryAttempt } from './delivery-effects.js';
import { type ClassicPair, jobEngine, runEngine, workflowStop } from './workflow-dispatch.js';
import { contextOf, pinClassic, RECOVERY_INVALID, stopInvalidRecovery, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { stagedApply } from './e2e-baseline.js';
import { carryProvedChecks, continuedFrom, FLOOR_UNMET, floorRetryTarget, readFloor, requiredChecks, retriedOf } from './workflow-command-adapters.js'; import { guardedEvidence } from './workflow-builtin-guards.js';
import { journalPublishes, reconcileAtGate, roundJoin, stepHandler, usageKeysOf } from './workflow-dispatch-adapters.js';
import { endsHere, nodeOf } from './workflow-dispatch-ends.js';
import { visualOutcome } from './workflow-visual.js';
import { decisionRequestFor } from './workflow-decisions.js';
import { dismissedToCommit, lastReviewTriageDue, triageHold, triageStep, type VerifiedReview } from './workflow-last-review-triage.js';
import { ownedImplementerSession } from '../agent-scratch.js';

// The classic boundaries a gate stands at; visual: the paired screenshots' capture ended (src/execution/workflow-visual.ts).
export type Boundary = 'turn' | 'review' | 'prepare' | 'tests' | 'e2e' | 'dashboard_screenshots' | 'mr_text' | 'commit' | 'handover' | 'visual';

// What the classic step ended with: the unified status, and for a review round asking for a Fix its
// blocking findings.
export interface StepOutcome {
  status: ResultStatus;
  findings?: ResultFinding[];
  // The attempt id of the result the step published, bound as it is (the dashboard's capture).
  attempt?: string;
  // The step never ran (the tests without a test command, a gate its gate level skipped), so it
  // published no result to bind.
  unpublished?: true; wait?: true; // wait: a last review dispatch reached has not run yet (#ran)
  e2eBaseline?: BaselineGiven; // a failed e2e run's comparison with the frozen target, kept on its attempt and routed by
  // The step the run belongs to (a check's guarded launch's own step), the join's child its boundary completes (childOf).
  stepId?: string;
}

// What a stop the gate publishes carries of the classic step it replaces: its code and message, its
// notification lines, its decision note; its state change's action (a check's stop is tests's).
export interface ClassicStop {
  classic?: ClassicPair;
  lines?: string[];
  note?: DecisionNote;
  // handover_due, for the commit's gate: readyStep's decision.
  handoverDue?: boolean;
  // What the classic step writes before its own stop (a Fix round's ledger): run before a stop's
  // state change, never when the classic continuation runs.
  beforeStop?: () => Promise<void>;
  // A failed check's bound message (the test or e2e step's failedMessage): the stop of its Fix
  // edge's cap (tests_fix, e2e_fix) carries it with tests_failed or e2e_failed.
  failedMessage?: string;
  // The action handlers the classic continuation runs next (a Fix turn, the review round's reviewers,
  // Clean, MR preparation's children, the commit, the hand-over): a step the evaluator selects that is
  // not one of them stops the job (workflow_route_unsupported), so classic never runs a step the
  // workflow did not choose. Absent: no check (a step completed in passing, the end of the flow).
  expect?: readonly string[];
}

// A gate's answer: whether the classic continuation runs, the job as the gate left it (carry it into
// the classic step's state change), and the attempt a delivery effect records.
export interface GateAnswer {
  go: boolean; job: Job; attempt?: DeliveryAttempt; wait?: 'last_review' | 'visual'; // wait: dispatch is at a last review (or paired screenshots) not run yet: launch it, then gate again (no stop)
  // A Retry continuation's check (#continued): it runs whatever the iteration's record says (an Accept
  // over its unavailable run included) and takes over no earlier pass: only its own new result earns credit.
  fresh?: 'tests' | 'e2e';
  // A Retry continuation of the quality floor's stop (#continued): its test run goes on the job's
  // worktree, never on the merge with the target (TestsContext.onWorktree).
  onWorktree?: true;
}

// The stop of a workflow job whose workspace has no test command (ADR 0006: the required tests check
// is unavailable, never met).
const NO_TEST_COMMAND = 'The workspace has no test command, so the required tests check cannot be met on the workflow engine. Add a test_command to the workspace and run sf retry, or roll the workspace back to classic.';

// The action handlers of the Implementer's turns (its session, no effort).
const IMPLEMENTER_HANDLERS: readonly string[] = ['implement', 'fix', 'mr_text'];

// The action handlers of the delivery steps whose classic outcome is authoritative (#unbound).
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

const handlerOf = stepHandler;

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

  // The facts of the classic template at a boundary, from the job, the config and the workspace (as
  // the registry holds it now, else none of its commands): a Fix due after a round or a check that
  // asked for one; the reviewers by the job's frozen choice and the config; the simplification pass
  // when the classic one ran on the iteration; the commands and the last review the workspace has;
  // the hand-over as readyStep decided it; the dashboard screenshots when the iteration's files show
  // files of the factory's own dashboard (dashboardEligiblePaths; required when its files cannot be read); the
  // last review's triage when the run's checkpoint (at) shows it due (lastReviewTriageDue), else not.
  async #facts(job: Job, outcome: StepOutcome, boundary: Boundary, stop: ClassicStop, at?: { workflow: EffectiveWorkflow; checkpoint: WorkflowCheckpointV1 }): Promise<Record<string, boolean>> {
    const { config } = this.#ports.settings;
    const workspace: Partial<Workspace> = (await this.#ports.settings.resolve?.(job.workspace).catch(() => undefined)) ?? {};
    const screenshots = await dashboardEligiblePaths(this.#ports.store.jobs, job, { name: job.workspace, product: workspace.product }).then((paths) => paths.length > 0, () => true);
    return {
      dashboard_screenshots_required: screenshots,
      fix_due: (boundary === 'review' && outcome.status === 'findings') || ((boundary === 'tests' || boundary === 'e2e') && outcome.status === 'fail'),
      claude_review_eligible: config.review && claudeReviews(job),
      gate_eligible: config.gate.on,
      review_enabled: config.review,
      simplify_due: job.simplify_iteration === job.iteration,
      tests_configured: workspace.testCommand !== undefined,
      e2e_configured: workspace.e2eCommand !== undefined,
      last_review_configured: workspace.lastReviewSkill !== undefined,
      handover_due: stop.handoverDue === true, last_review_triage_due: at !== undefined && lastReviewTriageDue(at.workflow, at.checkpoint),
    };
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
    if (unreconciled.length > 0 || Object.values(checkpoint.decision_requests ?? {}).some((entry) => entry.consumed === null || (!entry.continued && continuations[`decision:${entry.consumed}`]?.route !== 'classic'))) {
      // A stock command's continuation still unreconciled, a decision held for the user, or one answered
      // and not yet carried out (its publication pending): nothing routes, nothing new starts. A check, or the MR text, that
      // ended meanwhile keeps its bound result as its child's; the join decides once it is carried out.
      // A classic-route answer's native handler is the one going on: it passes.
      const join = attempt === null ? undefined : checkpoint.joins?.[attempt];
      const childId = childOf(workflow, checkpoint, join, boundary, outcome);
      const child = childId === undefined ? undefined : join?.childAttempts[childId];
      if (child !== undefined && checkpoint.attempts[child]?.disposition === 'active' && outcome.unpublished !== true && (await this.#bind(job, store, checkpoint, child, childId!))) {
        const done = await completeHooked(this.#ports, job, store, child, { stepId: childId!, attempt: child, status: outcome.status, findings: outcome.findings ?? [] }, true,
          async (hooked) => store.completeChild(attempt!, hooked.result, [], {}, { ...completion(hooked), ...(await completionBaseline(this.#ports.store.jobs.dir(job.workspace, job.ticket), store, checkpoint!, child, outcome.e2eBaseline)) })); // its e2e comparison too
        return done.kind === 'done' && !done.failed ? { go: false, job } : this.#halted(job, done, boundary, (await store.load()) ?? checkpoint);
      }
      return { go: false, job };
    }
    // A stock continuation's MR preparation first (a Skip's decision leaves simplify, which also ends here).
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
      && !endsHere(workflow, checkpoint.position.stepId, boundary) && handlerOf(workflow, checkpoint.position.stepId) !== 'last_review') { // a last review waited for goes on below (#ran)
      // This boundary's decision was applied (the cursor moved on to the step it began) but the
      // classic continuation was cut off (the runner ended): the classic step that came again follows
      // it once more, never deciding twice.
      return this.#republish(job, workflow, checkpoint, last.id, last.decision, boundary, stop);
    }
    if (last !== null && (await journalPublishes(job, last.id))) return go; // a journaled replay: its saved state change publishes this decision
    // A dismissal's MR preparation replayed (the cursor at the commit the triage's decision routes to): its checks and capture go on; the MR text's gate begins the commit's attempt, the guarded destination.
    if (attempt === null && ['tests', 'e2e', 'dashboard_screenshots', 'mr_text'].includes(boundary) && dismissedToCommit(workflow, checkpoint)) return boundary !== 'mr_text' ? go : this.#republish(job, workflow, await store.beginAttempt(positionOf(checkpoint), new Date().toISOString(), usageKeysOf(workflow, checkpoint.position.stepId)), last!.id, last!.decision, boundary, stop);
    const passing = attempt !== null && checkpoint.attempts[attempt]?.disposition === 'active' && (!endsHere(workflow, checkpoint.position.stepId, boundary) || handlerOf(workflow, checkpoint.position.stepId) === 'last_review_triage')
      ? await this.#ran(job, workflow, checkpoint.position.stepId, boundary, checkpoint.attempts[attempt]!.startedAt) : undefined;
    if (passing?.wait === true) return { go: false, job, wait: 'last_review', attempt: { id: attempt!, startedAt: checkpoint.attempts[attempt!]!.startedAt } }; // the last review at the cursor has not run for its attempt: the boundary launches it
    if (passing?.hold !== undefined) return { go: false, job: await triageHold(this.#ports, job, passing.hold, (decision, error, given) => decisionRequestFor(this.#ports, job, decision, error, given)) }; // the triage at the cursor run again: its comments held
    if (passing !== undefined) {
      // A step this boundary passes through, left active by a gate that was cut off (or waiting for its last review): completed where it stands, and the gate goes on from it.
      const facts = await this.#facts(job, outcome, boundary, stop, { workflow, checkpoint });
      const stepId = checkpoint.position.stepId;
      const result: WorkflowResult = { stepId, attempt: attempt!, status: passing.status, findings: passing.findings ?? [] };
      if (!(await this.#bind(job, store, checkpoint, attempt!, stepId))) {
        return this.#unbound(job, workflow, checkpoint, stepId, boundary, stop);
      }
      const done = await completeHooked(this.#ports, job, store, attempt!, result, true, (hooked) => store.completeAttempt(hooked.result, {}, completion(hooked, facts)));
      if (done.kind !== 'done' || done.failed) {
        return this.#halted(job, done, boundary, checkpoint);
      }
      checkpoint = done.checkpoint;
      const decision = evaluateSequential(workflow, positionOf(checkpoint), done.result, contextOf(checkpoint, Date.now()));
      return this.#follow(job, workflow, store, checkpoint, `result:${attempt}`, decision, boundary, passing.classic === undefined ? stop : { ...stop, classic: passing.classic }, facts);
    }
    if (attempt === null || checkpoint.attempts[attempt]?.disposition !== 'active' || !endsHere(workflow, checkpoint.position.stepId, boundary)) {
      // The cursor is not at the step that ended: the recovery data no longer matches the job.
      console.error(`${job.workspace}/${job.ticket}: the workflow's cursor (${checkpoint.position.stepId}) is not at the ${boundary} that ended.`);
      await stopInvalidRecovery(this.#ports, job);
      return { go: false, job: (await this.#ports.store.jobs.read(job.workspace, job.ticket)) ?? job };
    }
    if ((boundary === 'commit' || boundary === 'handover') && outcome.status !== 'pass') {
      // A commit or a hand-over that did not succeed goes the classic way, pinned: ADR 0006's
      // delivery exception (classic delivery and its recovery on both engines). Its result is bound when
      // found; the pinned run routes nothing on it either way.
      await this.#bind(job, store, checkpoint, attempt, checkpoint.position.stepId);
      checkpoint = await store.completeAttempt({ stepId: checkpoint.position.stepId, attempt, status: outcome.status, findings: [] }, {});
      return { go: true, job: await pinClassic(this.#ports, job, 'delivery') };
    }
    const facts = await this.#facts(job, outcome, boundary, stop, { workflow, checkpoint });
    const settled = await this.#complete(job, store, workflow, checkpoint, attempt, boundary, outcome, facts);
    checkpoint = settled.checkpoint;
    if (settled.halt !== undefined) {
      return this.#halted(job, settled.halt, boundary, checkpoint);
    }
    if (settled.unbound !== undefined) {
      return this.#unbound(job, workflow, checkpoint, settled.unbound, boundary, stop);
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
    let checkpoint = start;
    const stepId = checkpoint.position.stepId;
    const join = checkpoint.joins?.[attempt];
    if (join === undefined) {
      const usage = boundary === 'turn' ? await this.#turnUsage(job) : {};
      if (outcome.unpublished !== true && !(await this.#bind(job, store, checkpoint, attempt, stepId, outcome.attempt))) {
        return { checkpoint, id: '', unbound: stepId };
      }
      // The step's after hooks on its bound result (none for one that never ran): the effective result, its receipts and a failure's request completed in one write (a standalone e2e step's comparison too).
      const done = await completeHooked(this.#ports, job, store, attempt, { stepId, attempt, status: outcome.status, findings: outcome.findings ?? [] }, outcome.unpublished !== true,
        async (hooked) => store.completeAttempt(hooked.result, usage, { ...completion(hooked, facts), ...(await completionBaseline(this.#ports.store.jobs.dir(job.workspace, job.ticket), store, checkpoint, attempt, outcome.e2eBaseline)) }));
      if (done.kind !== 'done' || done.failed) {
        return { checkpoint: done.kind === 'done' ? done.checkpoint : checkpoint, id: '', halt: done.kind === 'done' ? { kind: 'stop' } : done };
      }
      checkpoint = done.checkpoint;
      const result = done.result;
      if (boundary === 'turn' && job.session_id !== null) {
        // The Implementer's session the turn left, for the steps that resume it (workflow-agent.ts).
        checkpoint = await store.recordSession(attempt, { provider: 'claude', sourceStepId: stepId, reference: job.session_id });
      }
      return { checkpoint, decision: await routedDecision(this.#ports.store.jobs.dir(job.workspace, job.ticket), job, workflow, checkpoint, attempt, evaluateSequential(workflow, positionOf(checkpoint), result, contextOf(checkpoint, Date.now()))), id: `result:${attempt}` };
    }
    const reviewers = boundary === 'review' ? await roundReviewers(this.#ports.store.jobs, job, checkpoint, join, outcome) : new Map<string, Settled>();
    // A round that did not stop: the join takes the captured round's results, bound to its attempts,
    // when they agree with the round's own decision (a Fix asked: a reviewer blocking; clean: none).
    const read = boundary === 'review' && outcome.status !== 'needs_human' ? await roundJoin(this.#ports.store.jobs, job) : undefined;
    const captured = read !== undefined && (outcome.status === 'findings') === [...read.results.values()].some((each) => each.result.status !== 'pass') ? read : undefined;
    let halt: Exclude<Completion, { kind: 'done' }> | { kind: 'stop' } | undefined = drain ? { kind: 'stop' } : undefined;
    const ownId = childOf(workflow, checkpoint, join, boundary, outcome); // the child this boundary's run belongs to, found before any child completes
    for (const childId of join.plan.childIds) {
      const child = checkpoint.joins![attempt]!.childAttempts[childId]!;
      if (checkpoint.attempts[child]?.disposition !== 'active') {
        continue;
      }
      const round = captured?.results.get(childId);
      if (round !== undefined && reviewers.has(childId)) {
        await store.bindResult(child, round.bind);
        reviewers.set(childId, { outcome: { status: round.result.status, findings: round.result.findings }, usage: reviewers.get(childId)!.usage });
      }
      const reviewer = reviewers.get(childId);
      const own = reviewer ?? (childId === ownId ? { outcome, usage: {} } : undefined);
      // A check that did not pass settles the children after it as not run (skipped): MR preparation stops there.
      const after = own === undefined && outcome.status !== 'pass' && ownId !== undefined && join.plan.childIds.indexOf(childId) > join.plan.childIds.indexOf(ownId);
      const settledAs = own ?? (after ? { outcome: { status: SKIPPED, findings: [] }, usage: {} } : undefined);
      if (settledAs !== undefined) {
        const bound = settledAs.outcome.status === SKIPPED || settledAs.outcome.unpublished === true || (await this.#bind(job, store, checkpoint, child, childId));
        if (!bound && halt === undefined) return { checkpoint, id: '', unbound: childId };
        if (!bound) continue; // draining: an unbound child is left as it is
        // A child that ran: its after hooks first (a skipped or unpublished one, or one draining, runs none); a failure is the run's stop before the join.
        const plain: WorkflowResult = { stepId: childId, attempt: child, status: settledAs.outcome.status, findings: settledAs.outcome.findings ?? [] };
        const done = await completeHooked(this.#ports, job, store, child, plain, halt === undefined && settledAs.outcome.status !== SKIPPED && settledAs.outcome.unpublished !== true, // its own e2e child keeps the comparison, never the group
          async (hooked) => store.completeChild(attempt, hooked.result, [], settledAs.usage, { ...completion(hooked, facts), ...(reviewer === undefined && childId === ownId ? await completionBaseline(this.#ports.store.jobs.dir(job.workspace, job.ticket), store, checkpoint, child, outcome.e2eBaseline) : {}) }));
        if (done.kind !== 'done') return { checkpoint, id: '', halt: done }; // stale or held (an after hook's guarded hold, rerun later: #halted): drains nothing
        halt ??= done.failed ? { kind: 'stop' } : undefined;
        checkpoint = done.checkpoint;
      }
    }
    if (halt !== undefined) return { checkpoint, id: '', halt };
    const now = checkpoint.joins![attempt]!;
    const evaluated = evaluateParallel(workflow, { ...positionOf(checkpoint), attempt }, now.plan, now.childAttempts, now.completions, contextOf(checkpoint, Date.now()));
    if (evaluated.kind === 'pending') {
      return { checkpoint, id: '' };
    }
    checkpoint = await store.completeAttempt(evaluated.result, {}, { facts });
    // The classic stalled-Fix cap the round was judged under, checked at the join: a Fix past it stops.
    const back = evaluated.decision.kind === 'back' && evaluated.decision.rule.kind === 'edge' ? evaluated.decision.rule : undefined;
    const decision: WorkflowDecision = back !== undefined && captured?.cap !== null && captured !== undefined && captured.stalled >= captured.cap
      ? { source: evaluated.decision.source, findings: evaluated.decision.findings, iterationDelta: 0, kind: 'needs_human', at: checkpoint.position.stepId, reason: { code: 'iteration_cap', cap: captured.cap, edgeId: back.edgeId, edgeIndex: back.edgeIndex } }
      : evaluated.decision;
    return { checkpoint, decision: await routedDecision(this.#ports.store.jobs.dir(job.workspace, job.ticket), job, workflow, checkpoint, attempt, decision), id: `join:${attempt}` };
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
    if (stepId === undefined || (outcome.unpublished !== true && !(await this.#bind(job, store, checkpoint, attempt!, stepId, outcome.attempt)))) {
      return;
    }
    const result = { stepId, attempt: attempt!, status: outcome.status, findings: outcome.findings ?? [] };
    const usage = boundary === 'turn' ? await this.#turnUsage(job) : {};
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
  // always the classic continuation, so only an edited workflow can select another step; the stop is
  // explicit and the user can roll the workspace back. The first ticket that brings a non-classic
  // route builds its dispatch.
  #route(job: Job, workflow: EffectiveWorkflow, stepIds: readonly string[], decision: WorkflowDecision, boundary: Boundary, stop: ClassicStop, checkpoint: WorkflowCheckpointV1): Promise<GateAnswer> | undefined {
    const expect = stop.expect;
    const other = expect === undefined ? undefined : stepIds.find((id) => !expect.includes(handlerOf(workflow, id) ?? ''));
    if (other === undefined || decision.kind === 'needs_human' || decision.kind === 'wait') return undefined;
    const stopped: Extract<WorkflowDecision, { kind: 'needs_human' }> = { source: positionOf(checkpoint), findings: [], iterationDelta: 0, kind: 'needs_human', at: other, reason: { code: 'result_needs_human' } };
    const message = `The workflow selects the step ${other}, which the classic continuation here does not run (it runs ${expect!.join(', ')}). Change the workflow, or roll the workspace back to classic.`;
    return this.#stop(job, stopped, boundary, { classic: { code: 'workflow_route_unsupported', message } }).then((stoppedJob) => ({ go: false, job: stoppedJob }));
  }

  // The agent step's session and effort (src/workflow-agent.ts: the step, its executor and action,
  // the job's frozen fix_session, the sessions the checkpoint recorded oldest first; the effort from
  // the classic base, SF_REVIEW_EFFORT or SF_CODEX_EFFORT, raised by escalate after a failed attempt
  // of its own) as the launch applies them (override): a review session's effort; a Fix round fresh or
  // resuming the job's session. unsupported: why a launch cannot take it (an Implementer turn's
  // effort, a resume of another session than the job's, a fresh MR text turn, a review session that
  // resumes); undefined for a step that is no agent's. owned: the Implementer session this run's scratch owns (null: none), whose reference alone is available; undefined: not asked.
  #resolveAgent(job: Job, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, stepId: string, owned?: string | null): { effort: string | undefined; fresh: boolean; unsupported?: string } | undefined {
    const node = place(workflow.flow).find((placed) => placed.node.id === stepId)?.node;
    const executors = workflow.bindings.executors ?? {};
    const actions = workflow.bindings.actions ?? {};
    if (node === undefined || isGroup(node) || !Object.hasOwn(executors, node.executor) || !Object.hasOwn(actions, node.action)) {
      return undefined;
    }
    const executor = executors[node.executor]!;
    const action = actions[node.action]!;
    const executorOf = (id: string): string => {
      const source = place(workflow.flow).find((placed) => placed.node.id === id)?.node;
      return source === undefined || isGroup(source) ? '' : source.executor;
    };
    const references = PROVIDERS.flatMap((provider) => Object.entries(checkpoint.sessions[provider] ?? {}).map(([id, saved]) => [id, saved, provider] as const))
      .sort(([, a], [, b]) => a.attempt.localeCompare(b.attempt))
      .map(([sourceStepId, saved, provider]) => ({ sourceStepId, executorId: executorOf(sourceStepId), reference: saved.reference, available: owned === undefined || (provider === 'claude' && saved.reference === owned) }));
    const session = resolveWorkflowSession(node, executor, action, job.fix_session, references);
    if (session === undefined) {
      return undefined;
    }
    const { config } = this.#ports.settings;
    const prior = Object.values(checkpoint.attempts).filter((attempt) => attempt.stepId === stepId && attempt.disposition === 'completed').length;
    const failed = ['fail', 'findings'].includes(checkpoint.results[stepId]?.status ?? '') ? prior : 0;
    const resolvedSession = session.kind === 'resume' ? session.reference : undefined;
    if (IMPLEMENTER_HANDLERS.includes(action.handler)) {
      // An Implementer turn takes no effort; it resumes the job's own session, or (a Fix) starts fresh.
      const effort = resolveWorkflowEffort(node, executor, undefined, failed);
      if (effort !== undefined) {
        return { effort: undefined, fresh: false, unsupported: `the step ${stepId} sets the effort ${effort}, which an Implementer turn does not take` };
      }
      if (resolvedSession !== undefined && resolvedSession !== job.session_id) {
        return { effort: undefined, fresh: false, unsupported: `the step ${stepId} resumes another session than the job's own` };
      }
      if (resolvedSession === undefined && action.handler === 'mr_text') {
        return { effort: undefined, fresh: false, unsupported: `the step ${stepId} starts a fresh session, which the MR text turn does not take` };
      }
      return { effort: undefined, fresh: resolvedSession === undefined && action.handler === 'fix' };
    }
    // A review session (the review, the gate, the simplification pass, the last review) always starts
    // fresh and takes its effort.
    if (resolvedSession !== undefined) {
      return { effort: undefined, fresh: true, unsupported: `the step ${stepId} resumes a session, which a review session does not take` };
    }
    const codex = action.handler === 'codex_gate';
    const effort = resolveWorkflowEffort(node, executor, codex ? config.codexEffort : config.reviewEffort, failed);
    if (effort !== undefined && !(codex ? CODEX_EFFORTS : CLAUDE_EFFORTS).some((known) => known === effort)) {
      return { effort: undefined, fresh: true, unsupported: `the step ${stepId} sets the effort ${effort}, which its review session does not take` };
    }
    return { effort, fresh: true };
  }

  // The per-attempt override of an agent step's launch: the one step of this handler whose attempt runs (the cursor's, or a child of its join) as
  // launch (the trusted destination a guarded launch takes its pinned skills and identity from), with its session and effort as the workflow resolves
  // them (none where its launch cannot take them); undefined for a job not on the workflow engine, a pinned run, no such attempt or two of them
  // (the launch uses its own settings).
  async override<H extends string>(job: Job, handler: H): Promise<{ effort?: H extends 'codex_gate' ? CodexEffort : ReviewEffort; fresh?: boolean; launch: { stepId: string; attempt: string } } | undefined> {
    if (job.workflow_superseded !== undefined || this.#pinPending(job) || runEngine(this.#ports.settings.engine ?? jobEngine, job) !== 'workflow') {
      return undefined;
    }
    const recovery = await validateRecovery(this.#ports, job).catch(() => undefined);
    const checkpoint = recovery?.checkpoint;
    if (recovery === undefined || checkpoint === undefined || checkpoint.superseded !== undefined) {
      return undefined;
    }
    const workflow = recovery.snapshot.payload.workflow;
    const cursor = checkpoint.position.attempt;
    const join = cursor === null ? undefined : checkpoint.joins?.[cursor];
    const running = [cursor, ...Object.values(join?.childAttempts ?? {})].filter((attempt): attempt is string => attempt !== null && checkpoint.attempts[attempt]?.disposition === 'active');
    const matching = running.filter((attempt) => handlerOf(workflow, checkpoint.attempts[attempt]!.stepId) === handler);
    const stepId = matching.length === 1 ? checkpoint.attempts[matching[0]!]!.stepId : undefined;
    const owned = (await ownedImplementerSession(this.#ports.store.jobs.dir(job.workspace, job.ticket), job).catch(() => undefined)) ?? null;
    const resolved = stepId === undefined ? undefined : this.#resolveAgent(job, workflow, checkpoint, stepId, owned);
    // #resolveAgent checked the effort against its launch's list (CODEX_EFFORTS for the gate).
    return resolved === undefined ? undefined : { ...(resolved.unsupported !== undefined ? {} : { ...(resolved.effort !== undefined ? { effort: resolved.effort as H extends 'codex_gate' ? CodexEffort : ReviewEffort } : {}), fresh: resolved.fresh }), launch: { stepId: stepId!, attempt: matching[0]! } };
  }

  // Why an agent step's resolved session or effort is one no launch takes (#resolveAgent); undefined
  // when its launch can apply it.
  #agentMismatch(job: Job, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, stepId: string): string | undefined {
    return this.#resolveAgent(job, workflow, checkpoint, stepId)?.unsupported;
  }

  // An attempt of the checkpoint bound to the unified result its classic step published for the
  // job's iteration (bindResult; the result found by src/execution/workflow-dispatch-adapters.ts's
  // discoverResult). readBoundResult reads it back for evaluateCommand and an Accept. True when bound,
  // or when the step publishes none (Clean, the evidence check); false when no readable sidecar
  // started inside the attempt's start-time bound: the caller does not route on it (fail closed,
  // #unbound). published: the attempt id the classic step says it published (the dashboard's
  // capture), bound only as that one.
  async #bind(job: Job, store: WorkflowCheckpointStore, checkpoint: WorkflowCheckpointV1, attempt: string, stepId: string, published?: string): Promise<boolean> {
    const workflow = (await store.snapshot())!.payload.workflow;
    const found = await discoverResult(this.#ports.store.jobs, job, store.jobDir, workflow, checkpoint, attempt, stepId, published);
    if (found === null) return true;
    if (found === undefined) {
      // The classic step's result could not be recorded (it logged its gap), or none started inside the bound.
      console.error(`${job.workspace}/${job.ticket}: the workflow found no unified result of ${stepId} to bind on iteration ${job.iteration}.`);
      return false;
    }
    await store.bindResult(attempt, found);
    return true;
  }

  // MR preparation entered by a stock command edge's continuation (its classic handler, prepareMr,
  // reached this gate with the cursor at the destination it began, applyContinuation): the classic
  // continuation runs, a check's continuation re-entering the preparation it left (carryProvedChecks);
  // a Retry's own check runs fresh (GateAnswer.fresh), so only its new run earns credit, and the
  // quality floor's Retry runs its tests on the job's worktree (GateAnswer.onWorktree), where the
  // proved tree is the iteration's commit_tree. Undefined when the cursor is no continuation's destination.
  // Every check proved already: the join decides at once, the capture or the MR text after it begun for the classic continuation.
  async #continued(job: Job, workflow: EffectiveWorkflow, store: WorkflowCheckpointStore, checkpoint: WorkflowCheckpointV1, outcome: StepOutcome, stop: ClassicStop): Promise<GateAnswer | undefined> {
    const attempt = checkpoint.position.attempt;
    const record = attempt === null ? undefined : Object.values(checkpoint.continuations ?? {}).find((each) => each.route === 'workflow' && each.continued_at === null && each.destination_attempt === attempt);
    const join = attempt === null ? undefined : checkpoint.joins?.[attempt];
    if (record?.route !== 'workflow' || join === undefined || checkpoint.attempts[attempt!]?.disposition !== 'active') {
      return undefined;
    }
    if (checkpoint.context.facts.tests_configured === false && join.plan.childIds.includes('tests') && checkpoint.attempts[join.childAttempts.tests!]?.disposition === 'active') {
      // No test command: the required tests check is unavailable, never met (as #follow settles it).
      return this.gate(job, 'tests', { status: 'needs_human', unpublished: true }, { classic: { code: 'tests_unavailable', message: NO_TEST_COMMAND } });
    }
    const before = continuedFrom(checkpoint, record, attempt!);
    const retried = retriedOf(record);
    const workspace = await this.#ports.settings.resolve?.(job.workspace).catch(() => undefined);
    const current = await carryProvedChecks(this.#ports.store.jobs, job, workspace, store, checkpoint, attempt!, before, (childId) => handlerOf(workflow, childId), retried);
    const now = current.joins![attempt!]!;
    const evaluated = now.plan.childIds.some((id) => current.attempts[now.childAttempts[id]!]?.disposition === 'active') ? undefined : evaluateParallel(workflow, { ...positionOf(current), attempt: attempt! }, now.plan, now.childAttempts, now.completions, contextOf(current, Date.now()));
    if (evaluated !== undefined && evaluated.kind !== 'pending') {
      const facts = await this.#facts(job, outcome, 'prepare', stop, { workflow, checkpoint: current });
      return this.#follow(job, workflow, store, await store.completeAttempt(evaluated.result, {}, { facts }), `join:${attempt}`, evaluated.decision, 'prepare', { ...stop, expect: ['dashboard_screenshots', 'mr_text'] }, facts);
    }
    return { go: true, job: current === checkpoint ? job : (await this.#ports.store.jobs.read(job.workspace, job.ticket)) ?? job, ...(retried !== undefined ? { fresh: retried } : {}),
      ...(record.action === 'retry' && record.original_stop.code === FLOOR_UNMET ? { onWorktree: true as const } : {}) };
  }

  // A completed attempt or child whose result #bind could not bind is not routed on: the job stops
  // (result_mismatch: workflow_result_mismatch, the other row): a non-delivery step (the Implementer's
  // turns, the reviews, the simplification pass, the checks, the MR text, the last review). For a
  // delivery step (the commit, the hand-over) the classic outcome is authoritative (ADR 0006's
  // delivery exception): the run is pinned (delivery) and the classic continuation goes on, routed on
  // by nothing of the workflow's.
  async #unbound(job: Job, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, stepId: string, boundary: Boundary, stop: ClassicStop): Promise<GateAnswer> {
    if (DELIVERY_HANDLERS.includes(handlerOf(workflow, stepId) ?? '')) return { go: true, job: await pinClassic(this.#ports, job, 'delivery') };
    const stopped: Extract<WorkflowDecision, { kind: 'needs_human' }> = { source: positionOf(checkpoint), findings: [], iterationDelta: 0, kind: 'needs_human', at: stepId, reason: { code: 'result_mismatch' } };
    return { go: false, job: await this.#stop(job, stopped, boundary, stop) };
  }

  // The usage of the turn that published the job's iteration: its meta.json's cost (null: unknown).
  async #turnUsage(job: Job): Promise<Usage> {
    const meta = await this.#ports.store.jobs.readMeta(job.workspace, job.ticket, job.iteration).catch(() => undefined);
    return { claude: meta?.cost_usd ?? null };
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
      checkpoint = await store.beginAttempt(positionOf(checkpoint), at, usageKeys(workflow, decision.to));
      const begun = checkpoint.position.attempt!;
      const next = nodeOf(workflow, decision.to);
      const plan = next?.parallel === true ? planParallel(workflow, { ...positionOf(checkpoint), attempt: begun }, contextOf(checkpoint, Date.now())) : undefined;
      // Each agent step about to run: its session and effort as the workflow resolves them, which the
      // classic launch must be able to apply.
      const unsupported = [decision.to, ...(plan?.childIds ?? [])].map((id) => this.#agentMismatch(current, workflow, checkpoint, id)).find((reason) => reason !== undefined);
      if (unsupported !== undefined) {
        const stopped: Extract<WorkflowDecision, { kind: 'needs_human' }> = { source: positionOf(checkpoint), findings: [], iterationDelta: 0, kind: 'needs_human', at: decision.to, reason: { code: 'result_needs_human' } };
        const message = `The workflow's settings for this step cannot be applied by the classic launch: ${unsupported}. Change the workflow, or roll the workspace back to classic.`;
        return { go: false, job: await this.#stop(current, stopped, boundary, { classic: { code: 'workflow_setting_unsupported', message } }) };
      }
      if (plan !== undefined) {
        const routed = this.#route(current, workflow, next!.children, decision, boundary, stop, checkpoint);
        if (routed !== undefined) {
          return routed;
        }
        await store.beginJoin(plan, at, (childId) => usageKeys(workflow, childId));
        if (boundary === 'prepare' && facts.tests_configured === false && plan.childIds.includes('tests')) {
          // No test command: the required tests check is unavailable, never met (the classic step would
          // skip it). It settles at once, and the join decides.
          return this.gate(current, 'tests', { status: 'needs_human', unpublished: true }, { classic: { code: 'tests_unavailable', message: NO_TEST_COMMAND } });
        }
        return { go: true, job: current };
      }
      // A step the classic part already ran within this boundary completes at once.
      const ran = await this.#ran(current, workflow, decision.to, boundary, at);
      if (ran?.wait === true) return { go: false, job: current, wait: handlerOf(workflow, decision.to) === 'visual' ? 'visual' : 'last_review', attempt: { id: begun, startedAt: at } }; // its attempt begun: the boundary launches the review (or the capture), then gates again
      if (ran?.hold !== undefined) return { go: false, job: await triageHold(this.#ports, current, ran.hold, (held, error, given) => decisionRequestFor(this.#ports, current, held, error, given)) }; // the triage's comments: its request held, its attempt active
      if (ran === undefined) {
        const routed = this.#route(current, workflow, [decision.to], decision, boundary, stop, checkpoint);
        if (routed !== undefined) {
          return routed;
        }
        return { go: true, job: current, ...(['commit', 'handover'].includes(handlerOf(workflow, decision.to) ?? '') ? { attempt: { id: begun, startedAt: at } } : {}) };
      }
      const result: WorkflowResult = { stepId: decision.to, attempt: begun, status: ran.status, findings: ran.findings ?? [] };
      if (!(await this.#bind(current, store, checkpoint, begun, decision.to))) {
        return this.#unbound(current, workflow, checkpoint, decision.to, boundary, stop);
      }
      const done = await completeHooked(this.#ports, current, store, begun, result, true, (hooked) => store.completeAttempt(hooked.result, {}, completion(hooked, facts)));
      if (done.kind !== 'done' || done.failed) {
        return this.#halted(current, done, boundary, checkpoint);
      }
      checkpoint = done.checkpoint;
      decision = evaluateSequential(workflow, positionOf(checkpoint), done.result, contextOf(checkpoint, Date.now()));
      id = `result:${begun}`;
      stop = ran.classic === undefined ? stop : { ...stop, classic: ran.classic };
    }
    throw new Error('The workflow gate did not settle.');
  }

  // A step the classic part already ran when this boundary's gate reaches it: Clean and the simplification pass before MR preparation; the last review (wait while it
  // has not run: the boundary launches it) and the evidence check before the commit. Undefined for a step still to run.
  async #ran(job: Job, workflow: EffectiveWorkflow, stepId: string, boundary: Boundary, since?: string): Promise<(StepOutcome & { classic?: ClassicPair; hold?: VerifiedReview }) | undefined> {
    const handler = handlerOf(workflow, stepId);
    if ((boundary === 'mr_text' || boundary === 'visual') && handler === 'last_review_triage') return triageStep(this.#ports, job); // the triage (its guarded builtin): an empty review passes, comments hold, missing proof stops
    if (boundary === 'review' && handler === 'clean') {
      // Clean (the reviewed paths acknowledged) is MR preparation's start: completed at its gate.
      return undefined;
    }
    if (boundary === 'prepare' && (handler === 'clean' || handler === 'simplify')) {
      return { status: 'pass' };
    }
    if (boundary === 'mr_text' && handler === 'last_review') {
      // Dispatch reached an eligible last review: passed only by one that ran for this attempt (started since it began: since) and passed (its record's comments), one that failed is the classic stop (Retry runs it again), none yet or an earlier attempt's: wait, the boundary launches it.
      const record = await this.#ports.store.jobs.readLastReview(job.workspace, job.ticket, job.iteration).then((found) => (since === undefined || found === undefined || found.started_at >= since ? found : undefined), () => undefined);
      return record === undefined ? { status: 'needs_human', wait: true } : 'comments' in record ? { status: 'pass' } : { status: 'needs_human', classic: { code: 'last_review_failed', message: `The last review of iteration ${job.iteration} did not pass. The MR was not prepared. Retry runs it again with the MR preparation.` } };
    }
    if (boundary === 'mr_text' && handler === 'visual') {
      return { status: 'needs_human', wait: true }; // its capture runs outside the lock, and its end gates at visual
    }
    if ((boundary === 'mr_text' || boundary === 'visual') && handler === 'evidence') {
      return this.#evidence(job, workflow);
    }
    return undefined;
  }

  // The frozen quality floor before the commit: each required check (the snapshot's tests and e2e)
  // met by a pass of its own run, a pass reused on the same tree and command, or the user's Accept over
  // a proved failure (readCommandCheck), and each citing a readable evidence file of its own
  // (checkCommandEvidence, as the guarded evidence builtin: guardedEvidence); needs_human otherwise, with what is missing or the builtin's refusal.
  // The stop's message names only the commands it takes: Retry where floorRetryTarget finds a check
  // to run again (floorRetry takes it then); else the Implementer told what to do.
  async #evidence(job: Job, workflow: EffectiveWorkflow): Promise<StepOutcome & { classic?: ClassicPair }> {
    const recovery = await validateRecovery(this.#ports, job);
    const payload = recovery.snapshot.payload;
    const workspace = await this.#ports.settings.resolve?.(job.workspace).catch(() => undefined);
    const floor = await readFloor(this.#ports.store.jobs, job, requiredChecks(payload, (stepId) => handlerOf(workflow, stepId)), workspace, (checks) => guardedEvidence(this.#ports, job, checks));
    if (floor.met) return { status: 'pass' };
    if (floor.refused !== undefined) return { status: 'needs_human', classic: floor.refused }; // the guarded evidence builtin's refusal: its own stop
    // Each required check without readable evidence of its own is named (an empty test log counts
    // for the tests, never for the e2e specs).
    const missing = floor.unmet.length > 0 ? floor.unmet.join('; ') : floor.noEvidence.map(({ id }) => `${id}: no readable evidence`).join('; ') || 'no readable evidence';
    const retryable = recovery.checkpoint !== undefined && typeof floorRetryTarget(payload, recovery.checkpoint, floor, (stepId) => handlerOf(workflow, stepId)) !== 'string';
    const next = retryable ?'Run the checks again with sf retry, or abort the job.' : 'Tell the Implementer what to do, or abort the job.';
    return { status: 'needs_human', classic: { code: FLOOR_UNMET, message: `The quality floor is not met before the commit (${missing}). ${next}` } };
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

  // job.json marked with the decision's ID (published once); the job as written.
  async #mark(job: Job, id: string): Promise<Job> {
    // Written with the publication's own state change (Core.transition takes it, takeMark), never
    // before it: a cut-off gate leaves no marker of a publication that did not happen.
    this.#marks.set(`${job.workspace}/${job.ticket}`, { createdAt: job.created_at, id });
    return (await this.#ports.store.jobs.read(job.workspace, job.ticket)) ?? job;
  }

  // The decision a gate applied for the job, for the state change that publishes it (once).
  takeMark(job: Job): string | undefined {
    const key = `${job.workspace}/${job.ticket}`;
    const mark = this.#marks.get(key);
    this.#marks.delete(key);
    return mark?.createdAt === job.created_at ? mark.id : undefined;
  }

  // A stop published from the job's phase, with the classic step's code and message, lines and note
  // when it has them: publish from working, verdict from awaiting_review, tests for a check's stop
  // and mr_turn_end otherwise from preparing_mr. A hold keeps the state.
  async #stop(job: Job, decision: Extract<WorkflowDecision, { kind: 'needs_human' }>, boundary: Boundary, stop: ClassicStop): Promise<Job> {
    const published = workflowStop(decision.reason, decision.at, stop.classic, stop.failedMessage);
    if (published.kind === 'hold') {
      // A hold keeps the state: no state change publishes it, so the marker is written alone.
      const id = this.takeMark(job);
      const held: Job = id === undefined ? job : { ...job, workflow_decision: id };
      await this.#ports.store.jobs.write(held);
      return held;
    }
    await stop.beforeStop?.();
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
    }
    if (job.state === 'preparing_mr' && (boundary === 'tests' || boundary === 'e2e')) {
      // from: preparing_mr (a check's gate)
      return core.transition(job, 'needs_human', 'tests', error, stop.lines, stop.note);
    }
    if (job.state === 'preparing_mr') {
      // from: preparing_mr (the MR text's gate)
      return core.transition(job, 'needs_human', 'mr_turn_end', error, stop.lines, stop.note);
    }
    return job;
  }
}
