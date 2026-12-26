// Check batches before freezing or confirmation. Recheck the last continuation
// when replaying a confirmed Yes. See ADR 0006, "Decision modes, batches and the arbiter".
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

export type Recovered = Awaited<ReturnType<typeof validateRecovery>> & { checkpoint: WorkflowCheckpointV1 };

const QUALITY_FLOOR_STOPS: readonly string[] = ['tests_failed', 'e2e_failed', 'gate_failed'];
const RESERVED_HANDLERS: readonly string[] = ['push', 'approve', 'merge', 'raise_cap'];
const HARD_CAPS: readonly string[] = ['edge_cap', 'iteration_cap', 'cost_cap'];

// These answers need separate user approval even when the other requests can be confirmed together.
export function separateDecision(request: WorkflowDecisionRequestV1, handler: string, payload: unknown): boolean {
  return RESERVED_HANDLERS.includes(handler) || (handler === 'accept' && QUALITY_FLOOR_STOPS.includes(request.stop_code))
    || (request.cause.kind === 'cap' && HARD_CAPS.includes(request.cause.code) && handler !== 'stop')
    || (Array.isArray(payload) && payload.some((item: unknown) => typeof item === 'object' && item !== null && (item as SettleItem).choice === 'accept_risk'));
}

function project(position: WorkflowPosition, decision: WorkflowDecision): WorkflowPosition {
  const edgeUses: Partial<Record<number, number>> = { ...position.edgeUses };
  if (decision.incrementEdgeIndex !== undefined) {
    edgeUses[decision.incrementEdgeIndex] = (edgeUses[decision.incrementEdgeIndex] ?? 0) + 1;
  }
  const moves = decision.kind === 'back' || decision.kind === 'retry' || (decision.kind === 'advance' && decision.to !== null);
  return { stepId: moves ? decision.to! : position.stepId, attempt: moves ? null : position.attempt, iterations: position.iterations + decision.iterationDelta, edgeUses };
}

// Check the job at the request's saved stop without side effects. Go on sees the projected ledger.
// Triage resolves the selected Fix step's session using launch settings, without starting it.
// Missing admit leaves admission unproved.
export type Admit = (job: Job, request: Extract<RunnerRequest, { kind: 'accept' | 'simplify' | 'retry' }> | { kind: 'go_on'; ledger: LedgerEntry[] } | { kind: 'triage_fix'; step: string }) => void | Promise<void>;

export const triageFixStep = (settlement: TriageSettlement | undefined): string | undefined => (settlement?.decision.kind === 'back' ? settlement.decision.to : undefined);

// Strings in a triage payload are comment IDs.
const itemsOf = (payload: unknown): SettleItem[] => (Array.isArray(payload) ? payload : []).filter((item): item is SettleItem => typeof item !== 'string');

export function decisionAt(workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, position: WorkflowPosition, handler: string, budget: EffectiveCaps | undefined): WorkflowDecision | undefined {
  const going = goingOn(handler);
  const evaluated = going === undefined ? undefined : evaluateCommand(workflow, position, going, contextOf(checkpoint, Date.now(), budget));
  return evaluated?.kind === 'decision' ? evaluated.decision : undefined;
}

// For a workflow e2e Retry, verify the unavailable stop and the attempt's results, including
// joined children. Preflight must leave the Retry edge unstaged.
async function workflowRetryProof(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, request: WorkflowDecisionRequestV1): Promise<void> {
  if (!(await workflowRetryRequest(ports, job, request))) {
    return;
  }
  if (!(await attemptProved(ports.store.jobs.dir(job.workspace, job.ticket), checkpoint))) {
    throw new FactoryError(RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE);
  }
  await verifiedUnavailable(ports.store.jobs, job, checkpoint, workflow, request.stop_code);
}

// Check the route before native admission so a missing route refuses before handler checks.
async function admission(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, payload: VerifiedSnapshot['payload'], request: WorkflowDecisionRequestV1, handler: string, ledger: LedgerEntry[], admit: Admit | undefined, fixStep?: string): Promise<FactoryError | undefined> {
  const route = Object.hasOwn(CLASSIC_ROUTES, handler) ? CLASSIC_ROUTES[handler] : undefined;
  try {
    if (handler === 'select_comments' && fixStep === undefined) {
      throw batchStale();
    }
    await checkAnswerRoute(ports, job, payload, checkpoint, request, handler);
    // A workflow Retry with missing or invalid evidence fails before the native handler checks it.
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

// Pass members in request-ID order. Undefined means the batch may be confirmed.
export async function preflight(ports: WorkflowPorts, job: Job, recovery: Recovered, members: readonly DecisionBatchMember[], admit?: Admit): Promise<FactoryError | undefined> {
  const { checkpoint, snapshot } = recovery;
  const workflow = snapshot.payload.workflow;
  const budget = budgetOf(snapshot);
  // Include pending charges without publishing a budget stop during preflight.
  const overBudget = (await budgetStopNow(ports.store.jobs, job, snapshot, checkpoint)) !== undefined;
  let position = positionOf(checkpoint);
  let ledger: LedgerEntry[] = await ports.store.jobs.readLedger(job.workspace, job.ticket).catch(() => []);
  const settled = new Set<string>();
  const memberIds = new Set(members.map((member) => member.request_id));
  // Only Stop can finish the batch while a request outside it is pending.
  const others = pendingRequests(checkpoint.decision_requests).some((entry) => !memberIds.has(entry.request.id));
  try {
    // A settlement or command would take the continuation and the rerun would be lost.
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
      // Stop and triage take the saved stop's continuation, so each must be the sole batch member.
      if (separateDecision(entry.request, offer.handler, payload) || ids.some((each) => settled.has(each)) || overBudget || ((offer.handler === 'stop' || triage) && members.length > 1)) {
        return batchStale();
      }
      const settlement = triage ? await settleTriageAnswer(ports, job, workflow, checkpoint, entry.request, offer.handler, payload, 'user', budget) : undefined;
      ids.forEach((each) => settled.add(each));
      const outcome = items.length > 0 ? settleItems(ledger, items, 'preflight', now()) : undefined;
      ledger = outcome === undefined || typeof outcome === 'string' ? ledger : outcome.ledger;
      const decision = decisionAt(workflow, checkpoint, position, offer.handler, budget);
      const last = index === members.length - 1;
      if ((!last && (decision === undefined || decision.kind === 'needs_human' || decision.kind === 'wait' || (decision.kind === 'advance' && decision.to === null))) || (last && others && offer.handler !== 'stop')) {
        return batchStale();
      }
      const off = (decision === undefined && offer.handler !== 'stop' && !triage) || offer.handler === 'select_comments';
      // Check the route from the cursor and counters left by earlier members.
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

// Recheck the continuation on the saved ledger plus the unapplied items to avoid double settlement.
export async function admitReplayed(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, request: WorkflowDecisionRequestV1, handler: string, unapplied: unknown, admit: Admit | undefined, triage?: TriageSettlement): Promise<FactoryError | undefined> {
  const store = await checkpointStore(ports, job);
  const budget = await budgetIn(store);
  if (handler === 'stop' || handler === 'dismiss_comments' || (handler !== 'select_comments' && decisionAt(workflow, checkpoint, positionOf(checkpoint), handler, budget) !== undefined)) {
    return undefined;
  }
  const ledger = await ports.store.jobs.readLedger(job.workspace, job.ticket).catch(() => []);
  const items = itemsOf(unapplied);
  const outcome = items.length > 0 ? settleItems(ledger, items, 'preflight', now()) : undefined;
  return admission(ports, job, checkpoint, (await store.snapshot())!.payload, request, handler, outcome === undefined || typeof outcome === 'string' ? ledger : outcome.ledger, admit, triageFixStep(triage));
}
