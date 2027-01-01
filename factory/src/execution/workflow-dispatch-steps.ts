// The workflow gate records completed steps and advances the frozen workflow.
// A replay can use an applied decision if the runner stopped before publishing it.
// See ADR 0006, Snapshot and restart.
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
import { recoverWorkflow } from '../workflow-recovery.js';
import { isOwnHandler } from '../workflow-schema.js';
import { cleanCompletedWorktree, completedStays } from '../worktree.js';
import { type DeliveryAttempt } from './delivery-effects.js';
import { type ClassicStop, workflowStop } from './workflow-dispatch.js';
import { contextOf, enterWorkflow, type Recovery, RECOVERY_INVALID, stopInvalidRecovery, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { stagedApply, stopLostJoinProof } from './e2e-baseline.js';
import { carryProvedChecks, continuedFrom, FLOOR_UNMET, interruptedChecks, pinOf, preparationStale, retriedOf, staleCheck } from './workflow-command-adapters.js';
import { journalPublishes, roundJoin, stepHandler, usageKeysOf } from './workflow-dispatch-adapters.js';
import { reconcileAtGate } from './workflow-continuations.js';
import { NO_TEST_COMMAND } from './workflow-dispatch-pickup.js';
import { type HandOver, handOver } from './reader-start.js';
import { endsHere, nodeOf } from './workflow-dispatch-ends.js';
import { settlementHandoff } from './workflow-dispute-settlement.js';
import { reviewHold } from './workflow-design-proof.js';
import { visualOutcome } from './workflow-visual.js';
import { enterGuardFix, type FixAdmission, fixAdmission, guardFixStep, takesGuardFix } from './workflow-guard-fix.js';
import { decisionRequestFor } from './workflow-decisions.js';
import { commitDue, lastReviewTriageDue, triageHold } from './workflow-last-review-triage.js';
import { stalledUses } from './workflow-settled-round.js';
import { ownedImplementerSession } from '../agent-scratch.js';
import { gateFacts, bindStep, stepRan } from './workflow-gate-reads.js';
import { edgeQuestionAt } from './workflow-step-control.js';

export type Boundary = 'turn' | 'skill' | 'review' | 'prepare' | 'tests' | 'e2e' | 'dashboard_screenshots' | 'mr_text' | 'commit' | 'handover' | 'visual';

export interface StepOutcome {
  status: ResultStatus;
  findings?: ResultFinding[];
  // Bind only the result with this published attempt ID.
  attempt?: string;
  // unpublished means the step never ran, so there is no result to bind or hook to run.
  // wait means the step has yet to run. gateHeld means the token budget prevented the Codex review.
  unpublished?: true; wait?: true; gateHeld?: true;
  e2eBaseline?: BaselineGiven; // Comparison with the frozen target.
  // Set this when the result belongs to a specific child of the join.
  stepId?: string;
  stalled?: number; // Review edge count. Zero after progress or for an important job.
  target?: string; offPart?: boolean;
}

// Use the returned job for the next state change.
export interface GateAnswer {
  // If wait is set, run that step and call the gate again.
  go: boolean; job: Job; attempt?: DeliveryAttempt; wait?: Waited;
  // Rerun this check even if its record is settled or an earlier pass could be reused.
  fresh?: 'tests' | 'e2e';
  // Skip the test merge on a quality-floor Retry so tests prove the iteration's commit_tree.
  onWorktree?: true;
}

const DELIVERY_HANDLERS: readonly string[] = ['commit', 'handover'];

const CHILD_HANDLER: Partial<Record<Boundary, string>> = { tests: 'tests', e2e: 'e2e', mr_text: 'mr_text' };

// Prefer the reported child. Otherwise take the first matching child that has not completed.
function childOf(workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, join: JoinRecord | undefined, boundary: Boundary, outcome: StepOutcome): string | undefined {
  const handler = CHILD_HANDLER[boundary];
  const ofHandler = (id: string): boolean => handler !== undefined && stepHandler(workflow, id) === handler;
  if (join === undefined || handler === undefined) return undefined;
  if (outcome.stepId !== undefined && join.plan.childIds.includes(outcome.stepId) && ofHandler(outcome.stepId)) return outcome.stepId;
  return join.plan.childIds.find((id) => ofHandler(id) && checkpoint.attempts[join.childAttempts[id] ?? '']?.disposition !== 'completed');
}

const AFTER_CHECKS: readonly string[] = ['dashboard_screenshots', 'mr_text'];

const handlerOf = stepHandler;
// The step itself runs outside the operation lock.
type Waited = 'last_review' | 'visual' | 'design_review';
const waitedAt = (handler: string | undefined): Waited => (handler === 'visual' || handler === 'design_review' ? handler : 'last_review');
const usageKeys = usageKeysOf;

export class WorkflowSteps {
  readonly #ports: WorkflowPorts;
  // Hold the decision ID until the job's state change publishes it.
  readonly #marks = new Map<string, { createdAt: string; id: string }>();
  #handOver: HandOver | undefined;

  constructor(ports: WorkflowPorts) {
    this.#ports = ports;
  }

  // Hold the operation lock and pass the job as the completed step left it.
  async gate(job: Job, boundary: Boundary, outcome: StepOutcome, stop: ClassicStop = {}): Promise<GateAnswer> {
    const go: GateAnswer = { go: true, job };
    // Apply the continuation before reading the cursor. Retry may get here before any file write.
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
    if (checkpoint === undefined) {
      return go;
    }
    if (hookStopOf(checkpoint) !== undefined) {
      // A durable hook stop wins. Drain results without running hooks or routing.
      await this.#drained(job, store, workflow, checkpoint, boundary, outcome);
      return { go: false, job: await publishHookStop(this.#ports, job) };
    }
    if (boundary === 'dashboard_screenshots' && !place(workflow.flow).some((placed) => handlerOf(workflow, placed.node.id) === 'dashboard_screenshots')) {
      // A frozen workflow can omit the capture step. Let the caller continue.
      return go;
    }
    const unreconciled = await reconcileAtGate(this.#ports, job, checkpoint, this.#ports.locks.inFlight?.(job));
    checkpoint = (await store.load())!;
    const continuations = checkpoint.continuations ?? {};
    // Let the review round finish even if the dispute settlement that started it is still open.
    const own = boundary === 'review' ? settlementHandoff(job, checkpoint, snapshot.payload) : undefined;
    if (unreconciled.some((key) => key !== own) || pendingRequests(checkpoint.decision_requests).length > 0 || Object.values(checkpoint.decision_requests ?? {}).some((entry) => entry.consumed !== null && !entry.continued && `decision:${entry.consumed}` !== own && continuations[`decision:${entry.consumed}`]?.route !== 'classic')) {
      // Record any finished check or MR text that binds to an active child.
      // Block routing and launches while a request awaits an answer or a command awaits completion.
      // A decision answer's native handler can pass this barrier to finish its own command.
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
    stop = outcome.target === undefined ? stop : { ...stop, target: outcome.target, offPart: outcome.offPart === true };
    const continued = boundary === 'prepare' ? await this.#continued(job, workflow, store, checkpoint, outcome, stop) : undefined;
    if (continued !== undefined) {
      return continued;
    }
    if (boundary === 'mr_text' && attempt !== null && checkpoint.attempts[attempt]?.disposition === 'active' && handlerOf(workflow, checkpoint.position.stepId) === 'visual') {
      // Reuse only a capture published for this attempt. Otherwise ask the caller to capture it.
      const published = await visualOutcome(this.#ports.store.jobs, job, attempt);
      return published !== undefined ? this.gate(job, 'visual', published, stop) : { go: false, job, wait: 'visual', attempt: { id: attempt, startedAt: checkpoint.attempts[attempt]!.startedAt } };
    }
    const last = checkpoint.decisions.last;
    if (last !== null && endsHere(workflow, last.decision.source.stepId, boundary) && attempt !== null && checkpoint.attempts[attempt]?.disposition === 'active'
      && !endsHere(workflow, checkpoint.position.stepId, boundary) && !['last_review', 'design_review', 'evidence'].includes(handlerOf(workflow, checkpoint.position.stepId) ?? '')) {
      // The decision moved the cursor before the runner stopped. Replay its publication.
      return this.#republish(job, workflow, checkpoint, last.id, last.decision, boundary, stop);
    }
    // Let the journal replay its saved state change. At prepare, publish a saved stop here.
    if (last !== null && (await journalPublishes(job, last.id))) return boundary !== 'prepare' || last.decision.kind !== 'needs_human' ? go : this.#republish(job, workflow, checkpoint, last.id, last.decision, boundary, { ...stop, classic: stop.classic ?? { code: 'tests_unavailable', message: NO_TEST_COMMAND } });
    // When preparation replays with Commit due, the MR text gate begins the commit attempt.
    if (['tests', 'e2e', 'dashboard_screenshots', 'mr_text'].includes(boundary) && commitDue(workflow, checkpoint)) return boundary !== 'mr_text' ? go : this.#republish(job, workflow, await store.beginAttempt(positionOf(checkpoint), new Date().toISOString(), usageKeysOf(workflow, checkpoint.position.stepId)), last!.id, last!.decision, boundary, stop);
    const passing = attempt !== null && checkpoint.attempts[attempt]?.disposition === 'active' && (!endsHere(workflow, checkpoint.position.stepId, boundary) || handlerOf(workflow, checkpoint.position.stepId) === 'last_review_triage')
      ? await stepRan(this.#ports, job, workflow, checkpoint.position.stepId, boundary, checkpoint.attempts[attempt]!.startedAt) : undefined;
    if (passing?.wait === true) return { go: false, job, wait: waitedAt(handlerOf(workflow, checkpoint.position.stepId)), attempt: { id: attempt!, startedAt: checkpoint.attempts[attempt!]!.startedAt } };
    if (passing?.hold !== undefined) return { go: false, job: await triageHold(this.#ports, job, passing.hold, (decision, error, given) => decisionRequestFor(this.#ports, job, decision, error, given)) };
    if (passing !== undefined) {
      // Finish the attempt left active when the gate stopped or returned to launch a review.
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
    if (reviewed !== undefined && reviewed.attempt === attempt) {
      // If the runner stopped after Design review, route its saved result without rerunning it.
      const { decision, classic } = reviewHold(checkpoint, attempt) ?? { decision: evaluateSequential(workflow, positionOf(checkpoint), reviewed, contextOf(checkpoint, Date.now(), budgetOf(snapshot))), classic: undefined };
      return this.#follow(job, workflow, store, checkpoint, `result:${attempt}`, decision, boundary, classic === undefined ? stop : { ...stop, classic }, await gateFacts(this.#ports, job, outcome, boundary, stop, { workflow, checkpoint }));
    }
    if (attempt === null || checkpoint.attempts[attempt]?.disposition !== 'active' || !endsHere(workflow, checkpoint.position.stepId, boundary)) {
      console.error(`${job.workspace}/${job.ticket}: the workflow's cursor (${checkpoint.position.stepId}) is not at the ${boundary} that ended.`);
      await stopInvalidRecovery(this.#ports, job);
      return { go: false, job: (await this.#ports.store.jobs.read(job.workspace, job.ticket)) ?? job };
    }
    if ((boundary === 'commit' || boundary === 'handover') && outcome.status !== 'pass') {
      // The delivery handler owns its failure. Complete the attempt without evaluating an edge.
      // See ADR 0006, Delivery.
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

  // Leave an attempt open if its required result cannot be bound. After a durable hook stop,
  // record other published child results and usage without running hooks or deciding the join.
  async #complete(job: Job, store: WorkflowCheckpointStore, workflow: EffectiveWorkflow, start: WorkflowCheckpointV1, attempt: string, boundary: Boundary, outcome: StepOutcome, facts: Record<string, boolean>, drain = false):
    Promise<{ checkpoint: WorkflowCheckpointV1; decision?: WorkflowDecision; id: string; unbound?: string; halt?: Exclude<Completion, { kind: 'done' }> | { kind: 'stop' } }> {
    const stepId = start.position.stepId;
    const uses = outcome.stalled;
    // Save the review edge counts before completing the round so recovery uses the same Fix cap.
    let checkpoint = uses === undefined ? start : await store.amend((next) => (next.counters.edgeUses = stalledUses(workflow, stepId, next.counters.edgeUses, uses), true));
    const join = checkpoint.joins?.[attempt];
    if (join === undefined) {
      // Read usage after binding the result.
      const usage = () => this.#usage(job, store, workflow, attempt, boundary);
      // Delivery can route without a bound result. Its handler supplies the outcome.
      if (outcome.unpublished !== true && !(await bindStep(this.#ports, job, store, checkpoint, attempt, stepId, outcome.attempt)) && !DELIVERY_HANDLERS.includes(handlerOf(workflow, stepId) ?? '')) {
        return { checkpoint, id: '', unbound: stepId };
      }
      // Save the effective result, hook receipts and any request in one write.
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
        checkpoint = await store.recordSession(attempt, { provider: 'claude', sourceStepId: stepId, reference: job.session_id });
      }
      const decision = evaluateSequential(workflow, positionOf(checkpoint), result, contextOf(checkpoint, Date.now(), await budgetIn(store)));
      return { checkpoint, decision: await routedDecision(this.#ports.store.jobs.dir(job.workspace, job.ticket), job, workflow, checkpoint, attempt, decision), id: `result:${attempt}` };
    }
    const reviewers = boundary === 'review' ? await roundReviewers(this.#ports.store.jobs, job, checkpoint, join, outcome) : new Map<string, Settled>();
    // Use captures that agree with the verdict. A failed reviewer cannot justify a Fix.
    // A clean round needs every captured result to pass.
    const read = boundary === 'review' && outcome.status !== 'needs_human' ? await roundJoin(this.#ports.store.jobs, job) : undefined;
    const captured = read !== undefined && (outcome.status === 'findings') === [...read.results.values()].some(({ result: { status } }) => (outcome.status === 'findings' ? status === 'findings' : status !== 'pass')) ? read : undefined;
    let halt: Exclude<Completion, { kind: 'done' }> | { kind: 'stop' } | undefined = drain ? { kind: 'stop' } : undefined;
    // Resolve the child before any completion changes the match.
    const ownId = childOf(workflow, checkpoint, join, boundary, outcome);
    for (const childId of join.plan.childIds) {
      const child = checkpoint.joins![attempt]!.childAttempts[childId]!;
      if (checkpoint.attempts[child]?.disposition !== 'active') {
        continue;
      }
      // Keep a failed reviewer's binding on a Fix even if the capture disagrees.
      const round = (captured ?? (outcome.status === 'findings' && read?.results.get(childId)?.result.status === 'fail' ? read : undefined))?.results.get(childId);
      if (round !== undefined && reviewers.has(childId)) {
        await store.bindResult(child, round.bind);
        reviewers.set(childId, { outcome: { status: failedAsSkipped(round.result.status), findings: round.result.findings }, usage: reviewers.get(childId)!.usage });
      }
      const reviewer = reviewers.get(childId);
      const own = reviewer ?? (childId === ownId ? { outcome, usage: {} } : undefined);
      // MR preparation stops at the first check that does not pass. Skip the later children.
      const after = own === undefined && outcome.status !== 'pass' && ownId !== undefined && join.plan.childIds.indexOf(childId) > join.plan.childIds.indexOf(ownId);
      const settledAs = own ?? (after ? { outcome: { status: SKIPPED, findings: [] }, usage: {} } : undefined);
      if (settledAs !== undefined) {
        const bound = settledAs.outcome.status === SKIPPED || settledAs.outcome.unpublished === true || (await bindStep(this.#ports, job, store, checkpoint, child, childId));
        if (!bound && halt === undefined) return { checkpoint, id: '', unbound: childId };
        if (!bound) continue; // Leave unbound children open when draining.
        const plain: WorkflowResult = { stepId: childId, attempt: child, status: settledAs.outcome.status, findings: settledAs.outcome.findings ?? [] };
        const done = await completeHooked(this.#ports, job, store, child, plain, halt === undefined && settledAs.outcome.status !== SKIPPED && settledAs.outcome.unpublished !== true,
          async (hooked) => {
            const usage = reviewer === undefined && own !== undefined ? await stepUsage(this.#ports.store.jobs, job, store, workflow, child, boundary) : settledAs.usage;
            // Keep the comparison on the E2E child's attempt so routing can use its proof.
            const baseline = reviewer === undefined && childId === ownId
              ? await completionBaseline(this.#ports.store.jobs.dir(job.workspace, job.ticket), store, checkpoint, child, outcome.e2eBaseline)
              : {};
            return store.completeChild(attempt, hooked.result, [], usage, { ...completion(hooked, facts), ...baseline });
          });
        if (done.kind !== 'done') return { checkpoint, id: '', halt: done };
        halt ??= done.failed ? { kind: 'stop' } : undefined;
        checkpoint = done.checkpoint;
      }
    }
    if (halt !== undefined) return { checkpoint, id: '', halt };
    const now = checkpoint.joins![attempt]!;
    const evaluated = evaluateParallel(workflow, { ...positionOf(checkpoint), attempt }, now.plan, now.childAttempts, now.completions, contextOf(checkpoint, Date.now(), await budgetIn(store)));
    // Stop if a failed E2E run requiring comparison completed without its matching join entry.
    // Otherwise a pending join can wait for its remaining children.
    const lost = evaluated.kind === 'pending' && (await stopLostJoinProof(this.#ports, job, workflow, checkpoint, attempt));
    if (evaluated.kind === 'pending') return lost ? { checkpoint, id: '', halt: { kind: 'stale' } } : { checkpoint, id: '' };
    checkpoint = await store.completeAttempt(evaluated.result, {}, { facts });
    return { checkpoint, decision: await routedDecision(this.#ports.store.jobs.dir(job.workspace, job.ticket), job, workflow, checkpoint, attempt, evaluated.decision), id: `join:${attempt}` };
  }

  // Charge the same result once when it is reused after an earlier attempt completed.
  async #usage(job: Job, store: WorkflowCheckpointStore, workflow: EffectiveWorkflow, attempt: string, boundary: Boundary): ReturnType<typeof stepUsage> {
    const attempts = (await store.load())!.attempts;
    const { stepId, adapterAttempt, usageKeys: keys } = attempts[attempt]!;
    const charged = adapterAttempt !== undefined && Object.entries(attempts).some(([id, each]) => id !== attempt && each.stepId === stepId && each.disposition === 'completed' && each.adapterAttempt === adapterAttempt);
    return charged ? Object.fromEntries(keys.map((key) => [key, 0])) : stepUsage(this.#ports.store.jobs, job, store, workflow, attempt, boundary);
  }

  // Bind and record results at a hook stop without routing, running hooks or granting floor credit.
  async #drained(job: Job, store: WorkflowCheckpointStore, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, boundary: Boundary, outcome: StepOutcome): Promise<void> {
    const cursor = checkpoint.position.attempt;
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

  // Publish a current after hook hold before replacing the reviewers' attempts for a rerun.
  async #halted(job: Job, halt: Exclude<Completion, { kind: 'done' }> | { kind: 'stop' } | { kind: 'done'; failed: boolean }, boundary: Boundary, checkpoint: WorkflowCheckpointV1): Promise<GateAnswer> {
    const current = (await this.#ports.store.jobs.read(job.workspace, job.ticket)) ?? job;
    if (halt.kind === 'stale' || current.created_at !== job.created_at) return { go: false, job: current };
    if (halt.kind !== 'held') return { go: false, job: await publishHookStop(this.#ports, current) };
    const error = await guardedHold(this.#ports, current, halt.held.stop, halt.held.refusal, undefined, true);
    const published = error === undefined ? current : await this.#stop(current, { source: positionOf(checkpoint), findings: [], iterationDelta: 0, kind: 'needs_human', at: checkpoint.position.stepId, reason: { code: 'result_needs_human' } }, boundary, { classic: error });
    return { go: false, job: error !== undefined && boundary === 'review' ? await rerunRound(this.#ports, current, checkpoint.position.attempt!).then(() => published) : published };
  }

  // Stop when the workflow selects a handler the caller cannot run here.
  // The workflow is frozen, so an edited route takes effect on a new run.
  #route(job: Job, workflow: EffectiveWorkflow, stepIds: readonly string[], decision: WorkflowDecision, boundary: Boundary, stop: ClassicStop, checkpoint: WorkflowCheckpointV1): Promise<GateAnswer> | undefined {
    const expect = stop.expect;
    const other = expect === undefined ? undefined : stepIds.find((id) => !expect.includes(handlerOf(workflow, id) ?? ''));
    if (other === undefined || decision.kind === 'needs_human' || decision.kind === 'wait') return undefined;
    const stopped: Extract<WorkflowDecision, { kind: 'needs_human' }> = { source: positionOf(checkpoint), findings: [], iterationDelta: 0, kind: 'needs_human', at: other, reason: { code: 'result_needs_human' } };
    const message = `The workflow selects the step ${other}, which the factory does not run at this point (it runs ${expect!.join(', ')}). This job keeps the workflow it started with. Change the workflow file, then restart the job (sf restart), or abort it.`;
    return this.#stop(job, stopped, boundary, { classic: { code: 'workflow_route_unsupported', message } }).then((stoppedJob) => ({ go: false, job: stoppedJob }));
  }

  async #agentRun(job: Job): Promise<{ workflow: EffectiveWorkflow; checkpoint: WorkflowCheckpointV1; owned: string | null } | undefined> {
    const recovery = await validateRecovery(this.#ports, job).catch(() => undefined);
    const checkpoint = recovery?.checkpoint;
    if (recovery === undefined || checkpoint === undefined) {
      return undefined;
    }
    const owned = (await ownedImplementerSession(this.#ports.store.jobs.dir(job.workspace, job.ticket), job).catch(() => undefined)) ?? null;
    return { workflow: recovery.snapshot.payload.workflow, checkpoint, owned };
  }

  // The launch pins skills and identity to the single active attempt for this handler.
  // If there is no verified run or unique match, the launch uses its own settings.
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
    // resolveAgent validates the effort against the handler's allowed values.
    return resolved === undefined ? undefined : { ...(resolved.unsupported !== undefined ? {} : { ...(resolved.effort !== undefined ? { effort: resolved.effort as H extends 'codex_gate' ? CodexEffort : ReviewEffort } : {}), fresh: resolved.fresh }), launch: { stepId: stepId!, attempt: matching[0]! } };
  }

  // Resolve session freshness before launch. With no stepId, use the Guard Fix step.
  // Undefined leaves the choice to the launch settings.
  async freshAt(job: Job, stepId?: string): Promise<boolean | undefined> {
    const run = await this.#agentRun(job);
    const at = stepId ?? (run === undefined ? undefined : guardFixStep(run.workflow, run.checkpoint, job));
    const resolved = run === undefined || at === undefined ? undefined : resolveAgent(this.#ports.settings.config, job, run.workflow, run.checkpoint, at, run.owned);
    return resolved?.unsupported === undefined ? resolved?.fresh : undefined;
  }

  takesGuardFix(job: Job): Promise<boolean> {
    return takesGuardFix(this.#ports, job);
  }

  fixAdmission(job: Job): Promise<FixAdmission> {
    return fixAdmission(this.#ports, job);
  }

  async enterGuardFix(job: Job): Promise<void> {
    const id = await enterGuardFix(this.#ports, job);
    if (id !== undefined) this.markDecision(job, id);
  }

  // Clean can fail after the command that opened MR preparation was marked carried out.
  // Retry reopens that preparation using the workspace's current commands.
  async #continued(job: Job, workflow: EffectiveWorkflow, store: WorkflowCheckpointStore, checkpoint: WorkflowCheckpointV1, outcome: StepOutcome, stop: ClassicStop): Promise<GateAnswer | undefined> {
    const attempt = checkpoint.position.attempt;
    const record = attempt === null ? undefined : Object.values(checkpoint.continuations ?? {}).find((each) => each.route === 'workflow' && each.destination_attempt === attempt);
    if (record?.route !== 'workflow' || checkpoint.joins?.[attempt!] === undefined || checkpoint.attempts[attempt!]?.disposition !== 'active') {
      return undefined;
    }
    const workspace = await this.#ports.settings.resolve?.(job.workspace).catch(() => undefined);
    const resumed = record.continued_at !== null;
    const configured: Record<string, boolean> = resumed && workspace !== undefined ? { tests_configured: workspace.testCommand !== undefined, e2e_configured: workspace.e2eCommand !== undefined } : {};
    // A stale test merge forces the join to reopen so carried results can be checked again.
    const renewed = resumed || (await staleCheck(this.#ports.store.jobs)({ ...job, target_commit: stop.target ?? job.target_commit }, 'tests'));
    const start = renewed ? await this.#reopened(store, workflow, checkpoint, attempt!, configured) : checkpoint;
    if (start.context.facts.tests_configured === false && start.attempts[start.joins![attempt!]!.childAttempts.tests ?? '']?.disposition === 'active') {
      // No test command leaves the required check unmet. Settle it without launching tests.
      return this.gate(job, 'tests', { status: 'needs_human', unpublished: true }, { classic: { code: 'tests_unavailable', message: NO_TEST_COMMAND } });
    }
    const retried = resumed ? undefined : retriedOf(record);
    const { checkpoint: current, joined } = await this.#provedChecks(job, workflow, store, start, continuedFrom(start, record, attempt!), retried, stop, resumed);
    if (joined !== undefined) {
      const facts = await gateFacts(this.#ports, job, outcome, 'prepare', stop, { workflow, checkpoint: current });
      return this.#follow(job, workflow, store, await store.completeAttempt(joined.result, {}, { facts }), `join:${attempt}`, joined.decision, 'prepare', { ...stop, expect: AFTER_CHECKS }, facts);
    }
    return { go: true, job: current === checkpoint ? job : (await this.#ports.store.jobs.read(job.workspace, job.ticket)) ?? job, ...(retried !== undefined ? { fresh: retried } : {}),
      ...(record.action === 'retry' && record.original_stop.code === FLOOR_UNMET ? { onWorktree: true as const } : {}) };
  }

  // Carry proved checks for Clean's target, except the check that Retry forces to run fresh.
  // On reopening, require readable evidence. Delete a settled record for any check left open
  // unless the record is already stale, so the runner cannot mistake it for a finished check.
  async #provedChecks(job: Job, workflow: EffectiveWorkflow, store: WorkflowCheckpointStore, start: WorkflowCheckpointV1, before: JoinRecord | undefined, retried: 'tests' | 'e2e' | undefined, stop: ClassicStop, again: boolean): Promise<{ checkpoint: WorkflowCheckpointV1; joined?: ParallelJoined }> {
    const { store: { jobs }, settings } = this.#ports;
    const attempt = start.position.attempt!;
    const at = { ...job, target_commit: stop.target ?? job.target_commit };
    const workspace = await settings.resolve?.(job.workspace).catch(() => undefined);
    const active = (childId: string): boolean => start.attempts[start.joins![attempt]!.childAttempts[childId]!]?.disposition === 'active';
    const stale = preparationStale(jobs, stop.offPart);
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

  // Checks launch only after the preparation state change, so reopening can reset bound results.
  // Replace affected children and clear completions in one write so any carried result
  // must be proved for Clean's selected target. Replan if the configured commands changed.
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
        if (record.disposition === 'active' && !kept.includes(childId)) record.disposition = 'interrupted';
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

  async #unbound(job: Job, checkpoint: WorkflowCheckpointV1, stepId: string, boundary: Boundary, stop: ClassicStop): Promise<GateAnswer> {
    const stopped: Extract<WorkflowDecision, { kind: 'needs_human' }> = { source: positionOf(checkpoint), findings: [], iterationDelta: 0, kind: 'needs_human', at: stepId, reason: { code: 'result_mismatch' } };
    return { go: false, job: await this.#stop(job, stopped, boundary, stop) };
  }

  // Hold the operation lock. Go on from the saved place of a job before its first change: enter the
  // workflow, follow what is saved, and run the step at the cursor with run, end the job or stop it.
  // The end of a step comes back through the skill gate. At Implement the walk ends: the job goes to the
  // Implementer.
  async walk(job: Job, recovery: Recovery, run: (checkpoint: WorkflowCheckpointV1) => Promise<void>): Promise<void> {
    const { store, snapshot: { payload: { workflow } } } = recovery;
    await enterWorkflow(this.#ports, recovery);
    const now = Date.now();
    const outcome = await recoverWorkflow(store, {
      now, worktree: job.worktree ?? '', ownedElsewhere: true, usageKeys: (id) => usageKeys(workflow, id),
      probeSession: async () => 'unavailable', probeEffect: async () => ({ kind: 'unavailable' }),
    });
    if (outcome.kind === 'no_checkpoint' || outcome.kind === 'held') {
      await stopInvalidRecovery(this.#ports, job);
      return;
    }
    const { checkpoint } = outcome;
    const last = checkpoint.decisions.last?.id ?? 'start';
    if (outcome.kind === 'completed') {
      await this.#finish(await this.#named(job, last, outcome.decision));
    } else if ((outcome.kind === 'human_stop' || outcome.kind === 'cost_stop') && outcome.decision.kind === 'needs_human') {
      const { decision } = outcome;
      const classic = await (await import('./own-step-recovery.js')).recoveredOwnStepStop(this.#ports, job, decision);
      await this.#stop(await this.#named(job, last, decision), decision, 'skill', classic === undefined ? {} : { classic });
    } else if (outcome.kind === 'dispatch' || outcome.kind === 'running') {
      const { stepId } = outcome;
      const handler = handlerOf(workflow, stepId);
      const given = this.#handOver;
      const go = isOwnHandler(handler) ? run : handler !== 'implement' || given === undefined ? undefined
        : () => handOver(this.#ports, job, stepId, given, () => this.markDecision(job, last));
      if (go === undefined) return stopInvalidRecovery(this.#ports, job);
      const begun = outcome.kind === 'running' ? outcome
        : await beginAdmitted(checkpoint, last, stepId, (from, to) => store.beginAttempt(positionOf(from), new Date(now).toISOString(), usageKeys(workflow, to)));
      await ('checkpoint' in begun ? go(begun.checkpoint) : this.#follow(job, workflow, store, checkpoint, begun.id, begun.decision, 'skill', {}, checkpoint.context.facts));
    } else {
      await stopInvalidRecovery(this.#ports, job);
    }
  }

  // The parts that a hand-over needs are made after this one.
  bindHandOver(given: HandOver): void {
    this.#handOver = given;
  }

  // End a job that made no change. Remove its worktree and branch where nothing of value is in
  // them. A note on the job says what stays, and why. A cut before the job's write is finished by
  // the next walk, which finds what is gone already.
  async #finish(job: Job, note?: ClassicStop['note']): Promise<Job> {
    const { worktree, branch, base_commit: base } = job;
    const stays = worktree === null ? undefined : await this.#ports.locks.gitLocked(job.workspace, async () => {
      const { workCheckout } = await this.#ports.settings.resolve!(job.workspace);
      return cleanCompletedWorktree(workCheckout, worktree, branch, base);
    }).catch((error: unknown) => (console.error(error), completedStays(worktree, branch, `the cleanup could not run: ${error instanceof Error ? error.message : String(error)}`)));
    const core = this.#ports.store;
    return core.transition(stays === undefined ? { ...job, worktree: null } : { ...job, completion_note: stays }, 'completed', 'complete', undefined, undefined, note);
  }

  async #follow(job: Job, workflow: EffectiveWorkflow, store: WorkflowCheckpointStore, start: WorkflowCheckpointV1, firstId: string, firstDecision: WorkflowDecision, boundary: Boundary, stop: ClassicStop, facts: Record<string, boolean>): Promise<GateAnswer> {
    let checkpoint = start;
    let id = firstId;
    let decision = firstDecision;
    let current = job;
    for (let steps = 0; steps < 16; steps += 1) {
      if (decision.kind === 'wait') return { go: true, job: current };
      // Read triage eligibility again after the last review completes.
      facts = { ...facts, last_review_triage_due: lastReviewTriageDue(workflow, checkpoint) };
      // Recheck E2E proof between staging and applying. Lost proof leaves the decision pending.
      checkpoint = await stagedApply(this.#ports, current, store, workflow, id, decision);
      if (checkpoint.decisions.pending?.id === id) return { go: false, job: (await this.#ports.store.jobs.read(current.workspace, current.ticket)) ?? current };
      current = await this.#named(current, id, decision);
      if (decision.kind === 'needs_human') {
        return { go: false, job: await this.#stop(current, decision, boundary, stop) };
      }
      if (decision.to === null) {
        return current.state === 'running_step' ? { go: false, job: await this.#finish(current, stop.note) } : { go: true, job: current };
      }
      const at = new Date().toISOString();
      const admitted = await beginAdmitted(checkpoint, id, decision.to, (from, to) => store.beginAttempt(positionOf(from), at, usageKeys(workflow, to)));
      if (!('checkpoint' in admitted)) {
        ({ id, decision } = admitted);
        continue;
      }
      checkpoint = admitted.checkpoint;
      const begun = checkpoint.position.attempt!;
      const next = nodeOf(workflow, decision.to);
      const plan = next?.parallel === true ? planParallel(workflow, { ...positionOf(checkpoint), attempt: begun }, contextOf(checkpoint, Date.now(), await budgetIn(store))) : undefined;
      const unsupported = [decision.to, ...(plan?.childIds ?? [])].map((id) => resolveAgent(this.#ports.settings.config, current, workflow, checkpoint, id)?.unsupported).find((reason) => reason !== undefined);
      if (unsupported !== undefined) {
        const stopped: Extract<WorkflowDecision, { kind: 'needs_human' }> = { source: positionOf(checkpoint), findings: [], iterationDelta: 0, kind: 'needs_human', at: decision.to, reason: { code: 'result_needs_human' } };
        const message = `The workflow's settings for this step cannot be applied: ${unsupported}. This job keeps the workflow it started with. Change the workflow file, then restart the job (sf restart), or abort it.`;
        return { go: false, job: await this.#stop(current, stopped, boundary, { classic: { code: 'workflow_setting_unsupported', message } }) };
      }
      if (plan !== undefined) {
        const routed = this.#route(current, workflow, next!.children, decision, boundary, stop, checkpoint);
        if (routed !== undefined) {
          return routed;
        }
        const begunJoin = await store.beginJoin(plan, at, (childId) => usageKeys(workflow, childId));
        if (boundary === 'prepare' && facts.tests_configured === false && plan.childIds.includes('tests')) {
          // Settle the required tests as unavailable so the join can stop without a test run.
          return this.gate(current, 'tests', { status: 'needs_human', unpublished: true }, { classic: { code: 'tests_unavailable', message: NO_TEST_COMMAND } });
        }
        // A Retry after restoring the test command can reuse proved passes from this iteration.
        const ended = Object.entries(begunJoin.attempts).filter(([, each]) => plan.childIds.includes(each.stepId) && each.disposition === 'completed' && each.resultRef !== undefined);
        const proved = boundary === 'prepare' ? await this.#provedChecks(current, workflow, store, begunJoin, { plan, childAttempts: Object.fromEntries(ended.map(([child, each]) => [each.stepId, child])), completions: [] }, undefined, stop, true) : undefined;
        if (proved?.joined === undefined) return { go: true, job: current };
        checkpoint = await store.completeAttempt(proved.joined.result, {}, { facts });
        ({ id, decision, stop } = { id: `join:${begun}`, decision: proved.joined.decision, stop: { ...stop, expect: AFTER_CHECKS } });
        continue;
      }
      // Settle steps already run here before routing to a step the caller must launch.
      const ran = await stepRan(this.#ports, current, workflow, decision.to, boundary, at);
      if (ran?.wait === true) return { go: false, job: current, wait: waitedAt(handlerOf(workflow, decision.to)), attempt: { id: begun, startedAt: at } };
      if (ran?.hold !== undefined) return { go: false, job: await triageHold(this.#ports, current, ran.hold, (held, error, given) => decisionRequestFor(this.#ports, current, held, error, given)) };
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

  async #republish(job: Job, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, id: string, decision: WorkflowDecision, boundary: Boundary, stop: ClassicStop): Promise<GateAnswer> {
    const current = await this.#mark(job, id);
    if (decision.kind === 'needs_human') {
      return { go: false, job: await this.#stop(current, decision, boundary, stop) };
    }
    const attempt = checkpoint.position.attempt!;
    const delivery = ['commit', 'handover'].includes(handlerOf(workflow, checkpoint.position.stepId) ?? '');
    return { go: true, job: current, ...(delivery ? { attempt: { id: attempt, startedAt: checkpoint.attempts[attempt]!.startedAt } } : {}) };
  }

  // Send an iteration with an unreviewed Commit change back without counting it as a loop.
  // The next state change publishes the decision ID.
  async backToReview(job: Job, id: string, decision: WorkflowDecision): Promise<GateAnswer> {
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
    // Read facts for the iteration being reviewed. Save them also when a cut left the decision applied,
    // because the round is planned on them.
    const facts = await gateFacts(this.#ports, job, { status: 'pass' }, 'turn', {}, { workflow, checkpoint });
    let applied = await store.amend((next) => { next.context.facts = { ...next.context.facts, ...facts }; return true; });
    if (!checkpoint.decisions.applied.includes(id)) {
      await (checkpoint.decisions.pending?.id === id ? undefined : store.stageDecision(id, decision));
      applied = await store.applyDecision(id);
    }
    return this.#follow(job, workflow, store, applied, id, decision, 'turn', { expect: ['claude_review', 'codex_gate'] }, facts);
  }

  // A turn can publish its Report before job.json advances. Carry the turn's iteration, base,
  // conflict flag and spend into the next state change so a stop names the right iteration.
  async #mark(job: Job, id: string): Promise<Job> {
    // Save the decision ID with the state change so a crash cannot leave a false publication mark.
    this.#marks.set(`${job.workspace}/${job.ticket}`, { createdAt: job.created_at, id });
    const read = await this.#ports.store.jobs.read(job.workspace, job.ticket);
    if (read === undefined) return job;
    if (read.created_at !== job.created_at || job.iteration <= read.iteration) return read;
    const { iteration, base_commit, mr_conflict_turn, unpublished_cost_usd } = job;
    return { ...read, iteration, base_commit, mr_conflict_turn, ...(unpublished_cost_usd !== undefined ? { unpublished_cost_usd } : {}) };
  }

  // Before the first change the job names only a decision that ends or stops the walk. Another one is
  // published by no state change, so a later Pause or stop would name it. A stop for the budget
  // decides nothing about a step and stays unnamed. nameEntry alone names one that leads on, before
  // the first command starts.
  async #named(job: Job, id: string, decision: WorkflowDecision): Promise<Job> {
    const names = decision.kind === 'needs_human' ? !['cost_cap', 'usage_incomplete'].includes(decision.reason.code) : decision.kind === 'advance' && decision.to === null;
    return job.state !== 'running_step' || names ? this.#mark(job, id) : (await this.#ports.store.jobs.read(job.workspace, job.ticket)) ?? job;
  }

  markDecision(job: Pick<Job, 'workspace' | 'ticket' | 'created_at'>, id: string): void {
    this.#marks.set(`${job.workspace}/${job.ticket}`, { createdAt: job.created_at, id });
  }

  // Clear the mark on pickup. Return its ID only if it belongs to this run.
  takeMark(job: Job): string | undefined {
    const key = `${job.workspace}/${job.ticket}`;
    const mark = this.#marks.get(key);
    this.#marks.delete(key);
    return mark?.createdAt === job.created_at ? mark.id : undefined;
  }

  async #stop(job: Job, decision: Extract<WorkflowDecision, { kind: 'needs_human' }>, boundary: Boundary, stop: ClassicStop): Promise<Job> {
    const published = workflowStop(decision.reason, decision.at, stop.classic, stop.failedMessage, job.state === 'running_step');
    if (published.kind === 'hold') {
      // A hold leaves the job in its phase, so write its marker directly.
      const id = this.takeMark(job);
      const held: Job = id === undefined ? job : { ...job, workflow_decision: id };
      await this.#ports.store.jobs.write(held);
      return held;
    }
    job = { ...job, ...(await stop.beforeStop?.()) };
    // Stage any bound decision request before publishing its stop on the job.
    // A workflow of own steps alone asks a person at the used-up cap of a failure edge.
    const error = (await edgeQuestionAt(this.#ports, job, decision)) ?? (await decisionRequestFor(this.#ports, job, decision, published.error)) ?? published.error;
    // Keep the core.transition call form so the transitions test can find it.
    const core = this.#ports.store;
    if (job.state === 'running_step') {
      return core.transition(job, 'needs_human', 'stop_step', error, stop.lines, stop.note);
    }
    if (job.state === 'working') {
      return core.transition(job, 'needs_human', 'publish', error, stop.lines, stop.note);
    }
    if (job.state === 'awaiting_review') {
      return core.transition(job, 'needs_human', 'verdict', error, stop.lines, stop.note);
    }
    if (job.state === 'ready_for_human_review' && (boundary === 'prepare' || boundary === 'tests')) return core.transition(job, 'needs_human', 'fix', error, stop.lines, stop.note);
    if (job.state === 'preparing_mr' && (boundary === 'tests' || boundary === 'e2e')) {
      return core.transition(job, 'needs_human', 'tests', error, stop.lines, stop.note);
    }
    if (job.state === 'preparing_mr') {
      return core.transition(job, 'needs_human', 'mr_turn_end', error, stop.lines, stop.note);
    }
    if (job.state === 'needs_human' && boundary === 'tests' && journalOf(job) === undefined) {
      // With no test command, Retry can stop before it enters preparing_mr.
      return core.transition(job, 'needs_human', 'mr_retry', error, stop.lines, stop.note);
    }
    return job;
  }
}
