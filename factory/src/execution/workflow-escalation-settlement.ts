// The user's settlement of an escalation (a Fix whose Report asks the user about its findings) on the
// frozen workflow: what it stands on and where it goes once every question is accepted. The settlement
// itself is src/execution/workflow-dispute-settlement.ts's. No review of the iteration has run at this
// stop, so there is no round to prove or to judge again: the proof is the turn's own result, and the
// iteration goes to its review round as it would have after a turn that asked nothing, on the settled
// ledger alone (roundUnsettled).
//
// Beside it, what else goes on from a stop without a stored round: the proof of the user's Fix at a
// limit (limitUnproved), and the iteration's review round, or the own step that failed before it, once
// more with the ledger as it is (againDecision), for Retry review (workflow-command.ts) and for a rerun_review answer (enterAgain, startAgain).
import { existsSync } from 'node:fs';
import { FactoryError } from '../errors.js';
import type { Job, JobStore } from '../jobs.js';
import type { VerifiedSnapshot } from '../workflow-snapshot.js';
import type { ContinuationRecord, WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { budgetOf } from '../workflow-checkpoint-budget.js';
import { positionOf } from '../workflow-checkpoint.js';
import { evaluateSequential, isCommandEdge, type WorkflowDecision } from '../workflow-evaluator.js';
import { ownStep } from '../workflow-graph.js';
import { REVIEW_ROUND_GROUP } from '../workflow-review-input.js';
import { OWN_STEP_HANDLER } from '../workflow-schema.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { keptLedger, LEDGER_CHANGED } from './settled-round-evidence.js';
import { journaledReset } from './continuation-journal.js';
import { latestRound, stepHandler } from './workflow-dispatch-adapters.js';
import { applyContinuation, attemptProved } from './workflow-continuations.js';
import { contextOf, implementerStep, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { disputeRoutes } from './workflow-dispute-settlement.js';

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

// Why the user's Fix at a limit (the stop card's ticks) has no proof; undefined when it has: the cursor
// at the review round that stopped (one the gate budget held before any reviewer ran has no results), no
// other decision waiting to be applied, and the round's bound results read back with their recorded
// bytes. No review is reused, so no verdict is proved.
export async function limitUnproved(jobDir: string, checkpoint: WorkflowCheckpointV1): Promise<string | undefined> {
  const { attempt, stepId } = checkpoint.position;
  if (attempt === null || stepId !== REVIEW_ROUND_GROUP) {
    return 'the workflow does not stand at the review round that stopped';
  }
  if (checkpoint.decisions.pending !== null) {
    return 'another decision of the workflow is not applied yet';
  }
  return (await attemptProved(jobDir, checkpoint)) ? undefined : 'a result of the review round changed or is missing';
}

// The own step whose findings led to the Fix the cursor stands at, before that Fix's turn began: by its own
// decision, or by one that entered the Fix again (again: true), a Retry review's or a message's that a cut
// kept from sending it; then no Fix may have ended since the step ran, or the findings were sent long ago.
// Undefined anywhere else.
export function ownStepFixOf(workflow: EffectiveWorkflow, { position, decisions, results, attempts }: WorkflowCheckpointV1): { stepId: string; again: boolean } | undefined {
  const decision = decisions.last?.decision;
  if (decision === undefined || !('to' in decision) || decision.to !== position.stepId || stepHandler(workflow, position.stepId) !== 'fix') {
    return undefined;
  }
  const again = (decision.kind === 'retry' || decision.kind === 'back') && decision.rule.kind === 'entry' && decision.source.stepId === position.stepId;
  const stepId = again ? ownStep(workflow)?.step.id : decision.source.stepId;
  const result = stepId === undefined || stepHandler(workflow, stepId) !== OWN_STEP_HANDLER ? undefined : results[stepId];
  const ran = result === undefined ? undefined : attempts[result.attempt];
  if (result?.status !== 'findings' || ran === undefined) {
    return undefined;
  }
  const unsent = again ? !Object.values(attempts).some((each) => each.stepId === position.stepId && each.disposition === 'completed' && each.startedAt >= ran.startedAt) : result.attempt === decision.source.attempt;
  return unsent ? { stepId: stepId!, again } : undefined;
}

// The decision that runs the iteration's review round once more, in a new attempt and charging no edge:
// from the round that stopped that step again by the entry rule, from an escalation the round its turn
// leads to (roundDecision). From a workspace's own step (OWN_STEP_HANDLER) that failed, that step
// itself, which the round follows; from the Fix that its findings led to and that could not start, that
// Fix (OwnStep.start sends it), or its change comments would never reach the Implementer. Undefined where
// the frozen workflow does not enter the round now, and on one without the stock review routes (disputeRoutes).
export function againDecision(site: { snapshot: Pick<VerifiedSnapshot, 'payload'>; checkpoint: WorkflowCheckpointV1 }): WorkflowDecision | undefined {
  const { payload } = site.snapshot;
  const source = positionOf(site.checkpoint);
  if (source.attempt !== null && (stepHandler(payload.workflow, source.stepId) === OWN_STEP_HANDLER || ownStepFixOf(payload.workflow, site.checkpoint) !== undefined)) {
    return { source, findings: [], iterationDelta: 0, kind: 'retry', to: source.stepId, rule: { kind: 'entry' } };
  }
  if (source.attempt === null || !disputeRoutes(payload)) {
    return undefined;
  }
  if (source.stepId !== REVIEW_ROUND_GROUP) {
    return roundDecision(site);
  }
  const entered = evaluateSequential(payload.workflow, { ...source, attempt: null }, undefined, contextOf(site.checkpoint, Date.now(), budgetOf(site.snapshot)));
  return startsRound(entered) ? { source, findings: [], iterationDelta: 0, kind: 'retry', to: REVIEW_ROUND_GROUP, rule: { kind: 'entry' } } : undefined;
}

// Whether an answer's continuation is such a new round (againDecision's), and not the decision of a
// review edge the workflow declares, a stop of that edge included.
export function runsAgain(record: ContinuationRecord | undefined, { transitions }: EffectiveWorkflow): boolean {
  if (record?.action !== 'rerun_review' || record.route !== 'workflow' || (record.decision.kind !== 'retry' && !startsRound(record.decision))) {
    return false;
  }
  const { rule } = record.decision as Extract<WorkflowDecision, { rule: unknown }>;
  return rule.kind !== 'edge' || !isCommandEdge(transitions![rule.edgeIndex]!);
}

// An answer's new round entered, in the answer's journal: the decision applied and the round's attempts
// begun, both stored verdicts removed (a result binds only to an attempt begun before it, so both
// reviewers judge again), and the job published as awaiting review. startAgain starts it.
export async function enterAgain(ports: WorkflowPorts, job: Job, key: string): Promise<void> {
  if (job.worktree === null || !existsSync(job.worktree)) {
    throw new FactoryError('worktree_missing', `The worktree of ${job.workspace}/${job.ticket} is missing; sf reset the ticket and start again.`);
  }
  await applyContinuation(ports, job, key);
  await journaledReset(ports.store.jobs, job, 'review');
  await journaledReset(ports.store.jobs, job, 'gate');
  // from: needs_human (the answered stop)
  await ports.store.transition({ ...job, workflow_decision: key }, 'awaiting_review', 'go_on');
}

// The round an answer entered, started outside its journal: a stop the round comes to at once (the gate
// budget, before any reviewer ran) is the round's own. Only when this carry-out changed the state
// (before: the job as it found it), so a repeated answer never starts a running round again. start:
// absent in the runner's recovery, whose own resume starts the round. A failure is logged, as a
// settlement's round's is (resumeSettledRound): the runner's pickup starts the round again.
export async function startAgain(ports: WorkflowPorts, start: ((job: Job) => Promise<unknown>) | undefined, before: Job, key: string): Promise<void> {
  const job = await ports.store.job(before.workspace, before.ticket);
  if (before.state === 'needs_human' && job.state === 'awaiting_review' && job.workflow_decision === key) {
    await start?.(job).catch((error: unknown) => console.error(error));
  }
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
