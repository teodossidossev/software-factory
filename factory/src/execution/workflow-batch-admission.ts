// Whether a decision batch's members may be confirmed together, and whether its last continuation off
// the workflow is admitted now (ADR 0006, batches): the preflight that freezing and either answer run
// (src/execution/workflow-confirmation.ts's header), the separate decisions that never join a batch,
// and the admission of a confirmed Yes's last continuation again when the pickup replays it.
//
// Admission: the native handler's own checks with no effect, on the job back at the request's saved
// stop, given by the runner as admit (src/execution.ts): a Retry's whole (MrPart.admitRetry: at a
// guarded stop the guarded Retry's, its held position and a held Clean's clean verdict included; else
// sf serve's and the runner's, its clean review or gate verdict and an opted-in E2E Retry's stored
// target included; one the workflow's own Retry route carries checked first by that route's proof:
// workflowRetryProof), an Accept's or a Skip's before anything is written (ReviewsPart.admitAccept: the
// clean Claude review and its marked paths, but at the Fix round limit), another command's state
// checks, the classic going on's (TurnsPart.admitGoOn) on the ledger its settlement leaves, a triage
// selection's Fix from the stop (TurnsPart.admitFix), its session resolved for the Fix step its
// settlement routes to, not begun yet. None given: no admission is proved (decision_batch_stale).
import { FactoryError } from '../errors.js';
import { type Job, now } from '../jobs.js';
import type { LedgerEntry } from '../ledger.js';
import type { RunnerRequest } from '../runner.js';
import { positionOf } from '../workflow-checkpoint.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import type { SettleItem } from '../workflow-decision-policy.js';
import { batchStale, type DecisionBatchMember, pendingRequests, settleItems, type WorkflowDecisionRequestV1 } from '../workflow-decision-records.js';
import { evaluateCommand, type WorkflowDecision, type WorkflowPosition } from '../workflow-evaluator.js';
import type { VerifiedSnapshot } from '../workflow-snapshot.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { workflowRetryRequest } from './e2e-baseline.js';
import { checkAnswer, checkContinuation } from './workflow-confirmation.js';
import { checkAnswerRoute, goingOn } from './workflow-decision-continue.js';
import { CLASSIC_ROUTES, decisionMessage, recheck } from './workflow-decisions.js';
import { verifiedUnavailable } from './workflow-dispatch-adapters.js';
import { attemptProved } from './workflow-continuations.js';
import { checkpointStore, contextOf, RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE, type validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { budgetIn, budgetOf } from '../workflow-checkpoint-budget.js';
import type { EffectiveCaps } from '../workflow-budget.js';
import { budgetStopNow } from './workflow-budget.js';
import { settleTriageAnswer, TRIAGE_HANDLERS, type TriageSettlement } from './workflow-last-review-triage.js';

// The run's recovery data at its decision stop, with its checkpoint.
export type Recovered = Awaited<ReturnType<typeof validateRecovery>> & { checkpoint: WorkflowCheckpointV1 };

// The stops whose Accept is a quality-floor Accept, the handlers that push or raise a hard cap, and
// the evaluator's hard caps: what only the user's own separate decision takes.
const QUALITY_FLOOR_STOPS: readonly string[] = ['tests_failed', 'e2e_failed', 'gate_failed'];
const RESERVED_HANDLERS: readonly string[] = ['push', 'approve', 'merge', 'raise_cap'];
const HARD_CAPS: readonly string[] = ['edge_cap', 'iteration_cap', 'cost_cap'];

// Whether an answer is a separate decision of the user's (a quality-floor Accept, a push, a hard cap's
// increase, a ledger accept_risk): never a batch member, it stays a single request. By the request's
// cause, the offer's resolved handler (an alias's included) and the exact payload.
export function separateDecision(request: WorkflowDecisionRequestV1, handler: string, payload: unknown): boolean {
  return RESERVED_HANDLERS.includes(handler) || (handler === 'accept' && QUALITY_FLOOR_STOPS.includes(request.stop_code))
    || (request.cause.kind === 'cap' && HARD_CAPS.includes(request.cause.code) && handler !== 'stop')
    || (Array.isArray(payload) && payload.some((item: unknown) => typeof item === 'object' && item !== null && (item as SettleItem).choice === 'accept_risk'));
}

// The cursor after a decision (applyDecision's move and counters).
function project(position: WorkflowPosition, decision: WorkflowDecision): WorkflowPosition {
  const edgeUses: Partial<Record<number, number>> = { ...position.edgeUses };
  if (decision.incrementEdgeIndex !== undefined) {
    edgeUses[decision.incrementEdgeIndex] = (edgeUses[decision.incrementEdgeIndex] ?? 0) + 1;
  }
  const moves = decision.kind === 'back' || decision.kind === 'retry' || (decision.kind === 'advance' && decision.to !== null);
  return { stepId: moves ? decision.to! : position.stepId, attempt: moves ? null : position.attempt, iterations: position.iterations + decision.iterationDelta, edgeUses };
}

// The native handler's own checks of a continuation off the workflow, with no effect, run on the job
// back at the request's saved stop, as its carry-out restores it (the header). Refused: the native
// FactoryError. Absent: no admission is proved.
// triage_fix: a triage selection's Fix from the stop (TurnsPart.admitFix), step the Fix step its
// settlement routes to, whose attempt is not begun yet (its session resolved as its launch will).
export type Admit = (job: Job, request: Extract<RunnerRequest, { kind: 'accept' | 'simplify' | 'retry' }> | { kind: 'go_on'; ledger: LedgerEntry[] } | { kind: 'triage_fix'; step: string }) => void | Promise<void>;

// The Fix step a triage selection's settlement routes to (its Fix edge); undefined for a dismissal.
export const triageFixStep = (settlement: TriageSettlement | undefined): string | undefined => (settlement?.decision.kind === 'back' ? settlement.decision.to : undefined);

// A settlement's items (a triage's payload holds comment IDs instead).
const itemsOf = (payload: unknown): SettleItem[] => (Array.isArray(payload) ? payload : []).filter((item): item is SettleItem => typeof item !== 'string');

// The workflow decision a member's continuation takes at position (evaluateCommand), if any, under
// budget: the caps of the job's frozen fuse (budgetOf), when there are.
export function decisionAt(workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, position: WorkflowPosition, handler: string, budget: EffectiveCaps | undefined): WorkflowDecision | undefined {
  const going = goingOn(handler);
  const evaluated = going === undefined ? undefined : evaluateCommand(workflow, position, going, contextOf(checkpoint, Date.now(), budget));
  return evaluated?.kind === 'decision' ? evaluated.decision : undefined;
}

// A Retry that goes on through the workflow's own declared Retry route (an opted-in e2e step's
// e2e_unavailable request: workflowRetryRequest) checked by that route's own proof, with nothing
// written, as WorkflowRecovery.command checks it before it stages the edge: every bound result of the
// cursor's attempt and of its joined children read back verified (attemptProved; refused as there,
// workflow_recovery_invalid, without the stop that route then writes), and the run that could not
// happen (verifiedUnavailable, refused in its words). Any other request: nothing to check.
async function workflowRetryProof(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, request: WorkflowDecisionRequestV1): Promise<void> {
  if (!(await workflowRetryRequest(ports, job, request))) {
    return;
  }
  if (!(await attemptProved(ports.store.jobs.dir(job.workspace, job.ticket), checkpoint))) {
    throw new FactoryError(RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE);
  }
  await verifiedUnavailable(ports.store.jobs, job, checkpoint, workflow, request.stop_code);
}

// The last continuation admitted now, its route on the frozen workflow (checkAnswerRoute) and its native
// checks (admit, on the ledger it goes on with): undefined; else the refusal, or decision_batch_stale
// when no admission is proved (no admit).
// A triage selection's continuation is its Fix from the stop at fixStep (none: unproved). A Retry
// the workflow's own route carries checked by that route's proof first (workflowRetryProof).
async function admission(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, payload: VerifiedSnapshot['payload'], request: WorkflowDecisionRequestV1, handler: string, ledger: LedgerEntry[], admit: Admit | undefined, fixStep?: string): Promise<FactoryError | undefined> {
  const route = Object.hasOwn(CLASSIC_ROUTES, handler) ? CLASSIC_ROUTES[handler] : undefined;
  try {
    if (handler === 'select_comments' && fixStep === undefined) {
      throw batchStale();
    }
    await checkAnswerRoute(ports, job, payload, checkpoint, request, handler);
    await (handler === 'retry' ? workflowRetryProof(ports, job, checkpoint, payload.workflow, request) : undefined);
    await (admit ?? (() => Promise.reject(batchStale())))({ ...job, error: { code: request.stop_code, message: request.stop_message ?? decisionMessage(job) } }, handler === 'select_comments' ? { kind: 'triage_fix', step: fixStep! } : route === undefined ? { kind: 'go_on', ledger } : { kind: route.kind });
    return undefined;
  } catch (error) {
    if (error instanceof FactoryError) {
      return error;
    }
    throw error;
  }
}

// Whether the members (in request-ID order) may be confirmed together (src/execution/workflow-confirmation.ts's
// header): undefined when they may; else why not: the native refusal of the last continuation's
// admission, in its own words, or decision_batch_stale.
export async function preflight(ports: WorkflowPorts, job: Job, recovery: Recovered, members: readonly DecisionBatchMember[], admit?: Admit): Promise<FactoryError | undefined> {
  const { checkpoint, snapshot } = recovery;
  const workflow = snapshot.payload.workflow;
  const budget = budgetOf(snapshot);
  // The frozen budget with the active attempts' pending charges (budgetStopNow), read without effects:
  // past it no member goes (an answer alone is refused there and the budget stop published: refuseWorkPastBudget).
  const overBudget = (await budgetStopNow(ports.store.jobs, job, snapshot, checkpoint)) !== undefined;
  let position = positionOf(checkpoint);
  let ledger: LedgerEntry[] = await ports.store.jobs.readLedger(job.workspace, job.ticket).catch(() => []);
  const settled = new Set<string>();
  const memberIds = new Set(members.map((member) => member.request_id));
  // A request left pending beside the members: only a Stop's continuation leaves it as it is (any other publishes a stop or a move, or is refused while it is pending).
  const others = pendingRequests(checkpoint.decision_requests).some((entry) => !memberIds.has(entry.request.id));
  try {
    // A rerun goes with other reruns only (planSiblings' rule, src/execution/workflow-decision-continue.ts):
    // beside a settlement or any other continuation, the review asked for would not run.
    const handlers = members.map((member) => checkAnswer(checkpoint, { request: member.request_id, action: member.action, payload: member.payload }).offer.handler);
    if (handlers.includes('rerun_review') && handlers.some((each) => each !== 'rerun_review')) {
      return batchStale();
    }
    for (const [index, member] of members.entries()) {
      const { entry, offer, payload } = checkAnswer(checkpoint, { request: member.request_id, action: member.action, payload: member.payload });
      await recheck(ports, job, snapshot.digest, workflow, entry.request, member.action);
      await checkContinuation(ports, job, offer.handler, payload, ledger);
      const items = itemsOf(payload);
      const ids = items.map((item) => item.id);
      const triage = TRIAGE_HANDLERS.includes(offer.handler);
      // A Stop and a triage (its own Fix or commit) each hold the stop's one continuation: alone only.
      if (separateDecision(entry.request, offer.handler, payload) || ids.some((each) => settled.has(each)) || overBudget || ((offer.handler === 'stop' || triage) && members.length > 1)) {
        return batchStale();
      }
      // A triage's settlement checked as its answer's is (the request proved, the evaluator's route, the Fix's size).
      const settlement = triage ? await settleTriageAnswer(ports, job, workflow, checkpoint, entry.request, offer.handler, payload, 'user', budget) : undefined;
      ids.forEach((each) => settled.add(each));
      const outcome = items.length > 0 ? settleItems(ledger, items, 'preflight', now()) : undefined;
      ledger = outcome === undefined || typeof outcome === 'string' ? ledger : outcome.ledger;
      const decision = decisionAt(workflow, checkpoint, position, offer.handler, budget);
      const last = index === members.length - 1;
      if ((!last && (decision === undefined || decision.kind === 'needs_human' || decision.kind === 'wait' || (decision.kind === 'advance' && decision.to === null))) || (last && others && offer.handler !== 'stop')) {
        // A member before the last that does not move the cursor; beside another pending request, a last one other than Stop.
        return batchStale();
      }
      // The last one's continuation off the workflow (a native command, the classic going on on the projected ledger, a selection's Fix) admitted now by its own checks.
      const off = (decision === undefined && offer.handler !== 'stop' && !triage) || offer.handler === 'select_comments';
      // Its route is asked at the position and the counters that the members before it leave.
      const at = { ...checkpoint, position: { stepId: position.stepId, attempt: position.attempt }, counters: { ...checkpoint.counters, iterations: position.iterations, edgeUses: position.edgeUses } };
      const refusal = last && off ? await admission(ports, job, at, snapshot.payload, entry.request, offer.handler, ledger, admit, triageFixStep(settlement)) : undefined;
      if (refusal !== undefined) {
        return refusal;
      }
      position = decision === undefined ? position : project(position, decision);
    }
  } catch (error) {
    if (error instanceof FactoryError) {
      return batchStale();
    }
    throw error;
  }
  return undefined;
}

// A confirmed Yes's last member admitted again before the pickup consumes it (replayConfirmed), as
// preflight admits it: a continuation off the workflow at the cursor now (the members before it
// applied) or a triage selection's Fix, no Stop or dismissal, by its native handler's own checks on the
// ledger its settlement leaves (its items not applied yet, unapplied, settled onto the job's), a
// selection's Fix at the step its settlement (triage) routes to. undefined when admitted; else the
// refusal (decision_batch_stale with no admit).
export async function admitReplayed(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, request: WorkflowDecisionRequestV1, handler: string, unapplied: unknown, admit: Admit | undefined, triage?: TriageSettlement): Promise<FactoryError | undefined> {
  const store = await checkpointStore(ports, job);
  const budget = await budgetIn(store); // the frozen fuse's caps, read from the verified snapshot
  if (handler === 'stop' || handler === 'dismiss_comments' || (handler !== 'select_comments' && decisionAt(workflow, checkpoint, positionOf(checkpoint), handler, budget) !== undefined)) {
    return undefined;
  }
  const ledger = await ports.store.jobs.readLedger(job.workspace, job.ticket).catch(() => []);
  const items = itemsOf(unapplied);
  const outcome = items.length > 0 ? settleItems(ledger, items, 'preflight', now()) : undefined;
  return admission(ports, job, checkpoint, (await store.snapshot())!.payload, request, handler, outcome === undefined || typeof outcome === 'string' ? ledger : outcome.ledger, admit, triageFixStep(triage));
}
