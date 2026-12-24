// The user's settlement of an escalation (a Fix whose Report asks the user about its findings) on the
// frozen workflow: what it stands on and where it goes once every question is accepted. The settlement
// itself is src/execution/workflow-dispute-settlement.ts's. No review of the iteration has run at this
// stop, so there is no round to prove or to judge again: the proof is the turn's own result, and the
// iteration goes to its review round as it would have after a turn that asked nothing, on the settled
// ledger alone (roundUnsettled).
import type { Job, JobStore } from '../jobs.js';
import type { VerifiedSnapshot } from '../workflow-snapshot.js';
import type { ContinuationRecord, WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { budgetOf } from '../workflow-checkpoint-budget.js';
import { positionOf } from '../workflow-checkpoint.js';
import { evaluateSequential, type WorkflowDecision } from '../workflow-evaluator.js';
import { REVIEW_ROUND_GROUP } from '../workflow-review-input.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { keptLedger, LEDGER_CHANGED } from './settled-round-evidence.js';
import { latestRound } from './workflow-dispatch-adapters.js';
import { attemptProved } from './workflow-continuations.js';
import { contextOf, implementerStep } from './workflow-dispatch-recovery.js';

// Why a settlement at an escalation has no proof; undefined when it has: the cursor at a completed
// Implementer turn that ended needs_human, no other decision waiting to be applied, and the turn's bound
// result read back with its recorded bytes.
export async function escalationUnproved(jobDir: string, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1): Promise<string | undefined> {
  const { attempt, stepId } = checkpoint.position;
  const result = checkpoint.results[stepId];
  if (attempt === null || !implementerStep(workflow, stepId) || checkpoint.attempts[attempt]?.disposition !== 'completed' || result?.attempt !== attempt || result.status !== 'needs_human') {
    return 'the workflow does not stand at the turn that asked the questions';
  }
  if (checkpoint.decisions.pending !== null) {
    return 'another decision of the workflow is not applied yet';
  }
  return (await attemptProved(jobDir, checkpoint)) ? undefined : 'the result of the turn that asked the questions changed or is missing';
}

// The decision that takes the iteration to its review round: where the workflow goes from the turn when
// it passes with no findings, on the checkpoint's own context. Undefined when that is anywhere else.
export function roundDecision({ snapshot, checkpoint }: { snapshot: Pick<VerifiedSnapshot, 'payload'>; checkpoint: WorkflowCheckpointV1 }): WorkflowDecision | undefined {
  const source = positionOf(checkpoint);
  const decision = evaluateSequential(snapshot.payload.workflow, source, { stepId: source.stepId, attempt: source.attempt!, status: 'pass', findings: [] }, contextOf(checkpoint, Date.now(), budgetOf(snapshot)));
  return startsRound(decision) ? decision : undefined;
}

// Whether a settlement's decision starts the iteration's review round (roundDecision's): no stored
// round stands behind it. A dispute's settlement leaves that round, so its decision never does.
export const startsRound = (decision: WorkflowDecision): boolean => decision.kind === 'advance' && decision.to === REVIEW_ROUND_GROUP;

// Why the round of a published settlement (record, its attempt begun) cannot start: the ledger is no
// longer the settled one (keptLedger, which writes a lost one again). Undefined when it can, and once
// the round was captured since its attempt began: from then on its own outcome changes the ledger.
export async function roundUnsettled(jobs: JobStore, job: Job, checkpoint: WorkflowCheckpointV1, record: Extract<ContinuationRecord, { route: 'workflow' }>): Promise<{ reason: string } | undefined> {
  const began = checkpoint.attempts[record.destination_attempt!]!.startedAt;
  const captured = await latestRound(jobs, job);
  if (captured !== undefined && Date.parse(captured.round.captured_at) >= Date.parse(began)) {
    return undefined;
  }
  return (await keptLedger(jobs, job, record)).kept ? undefined : { reason: LEDGER_CHANGED };
}
