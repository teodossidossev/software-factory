// Routes escalation settlements and review reruns on the frozen workflow.
// An escalation has no captured review round for its iteration. Its proof is the Implementer
// turn's bound result. If the settlement enters review, the round starts on the settled ledger.
import { existsSync } from 'node:fs';
import { FactoryError } from '../errors.js';
import type { Job, JobStore } from '../jobs.js';
import type { VerifiedSnapshot } from '../workflow-snapshot.js';
import type { ContinuationRecord, WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { budgetOf } from '../workflow-checkpoint-budget.js';
import { positionOf } from '../workflow-checkpoint.js';
import { evaluateSequential, isCommandEdge, type WorkflowDecision } from '../workflow-evaluator.js';
import { readersAfter } from '../workflow-readers.js';
import { REVIEW_ROUND_GROUP } from '../workflow-review-input.js';
import { isOwnHandler, OWN_STEP_HANDLER } from '../workflow-schema.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { keptLedger, LEDGER_CHANGED } from './settled-round-evidence.js';
import { journaledReset } from './continuation-journal.js';
import { rowEnd } from './reader-fix.js';
import { latestRound, stepHandler } from './workflow-dispatch-adapters.js';
import { applyContinuation, attemptProved } from './workflow-continuations.js';
import { contextOf, implementerStep, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { disputeRoutes } from './workflow-dispute-settlement.js';

// Undefined means the stop's proof checks passed.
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

// Match the route of a passing turn with no findings, even when the actual turn escalated.
export function roundDecision({ snapshot, checkpoint }: { snapshot: Pick<VerifiedSnapshot, 'payload'>; checkpoint: WorkflowCheckpointV1 }): WorkflowDecision | undefined {
  const source = positionOf(checkpoint);
  const decision = evaluateSequential(snapshot.payload.workflow, source, { stepId: source.stepId, attempt: source.attempt!, status: 'pass', findings: [] }, contextOf(checkpoint, Date.now(), budgetOf(snapshot)));
  return startsRound(decision) ? decision : undefined;
}

// A budget hold before any reviewer ran can have no bound results to verify.
// Undefined means the available proof checks passed.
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

// The steps after Implement whose changes Fix still has to send, by ID in their order: readers that asked
// for one, and in a row also failed commands and questions with a No. stepId is the step at which the way
// to Fix began, or one of them on re-entry.
// On re-entry to Fix, ignore what they asked for if a completed Fix began at or after the step's attempt.
// Otherwise it may still need sending. A row sends once for all its steps, also where a message led to
// Fix from a step that failed.
export function ownStepFixOf(workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1): { stepId: string; again: boolean; asked: string[] } | undefined {
  const { position, decisions, results, attempts } = checkpoint;
  const decision = decisions.last?.decision;
  if (decision === undefined || !('to' in decision) || decision.to !== position.stepId || stepHandler(workflow, position.stepId) !== 'fix') {
    return undefined;
  }
  const again = (decision.kind === 'retry' || decision.kind === 'back') && decision.rule.kind === 'entry' && decision.source.stepId === position.stepId;
  const { readers } = readersAfter(workflow);
  const stepId = again ? readers.at(-1)?.step.id : decision.source.stepId;
  const row = stepId === undefined ? undefined : rowEnd(workflow, checkpoint, stepId);
  if (row !== undefined) {
    const visits = Object.values(attempts);
    const read = visits.findLastIndex((visit) => readers.some(({ step }) => step.id === visit.stepId));
    const sent = visits.slice(read + 1).some((visit) => visit.stepId === position.stepId && visit.disposition === 'completed');
    return sent || row.asked.length === 0 ? undefined : { stepId: stepId!, again, asked: row.asked };
  }
  const result = stepId === undefined || stepHandler(workflow, stepId) !== OWN_STEP_HANDLER ? undefined : results[stepId];
  const ran = result === undefined ? undefined : attempts[result.attempt];
  if (result?.status !== 'findings' || ran === undefined) {
    return undefined;
  }
  const unsent = again ? !Object.values(attempts).some((each) => each.stepId === position.stepId && each.disposition === 'completed' && each.startedAt >= ran.startedAt) : result.attempt === decision.source.attempt;
  return unsent ? { stepId: stepId!, again, asked: [stepId!] } : undefined;
}

// Retry a failed workspace step or the Fix that still needs to send its findings.
// Going straight to review could skip those findings. A command that was started never comes here: its
// saved end is followed first, and without one its own stop waits for a person.
export function againDecision(site: { snapshot: Pick<VerifiedSnapshot, 'payload'>; checkpoint: WorkflowCheckpointV1 }): WorkflowDecision | undefined {
  const { payload } = site.snapshot;
  const source = positionOf(site.checkpoint);
  if (source.attempt !== null && (isOwnHandler(stepHandler(payload.workflow, source.stepId)) || ownStepFixOf(payload.workflow, site.checkpoint) !== undefined)) {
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

// A rerun through a declared command edge takes the ordinary publication path.
export function runsAgain(record: ContinuationRecord | undefined, { transitions }: EffectiveWorkflow): boolean {
  if (record?.action !== 'rerun_review' || record.route !== 'workflow' || (record.decision.kind !== 'retry' && !startsRound(record.decision))) {
    return false;
  }
  const { rule } = record.decision as Extract<WorkflowDecision, { rule: unknown }>;
  return rule.kind !== 'edge' || !isCommandEdge(transitions![rule.edgeIndex]!);
}

// Clear both stored verdicts in the answer's journal before publishing awaiting_review
// so the rerun can only use fresh verdicts.
export async function enterAgain(ports: WorkflowPorts, job: Job, key: string): Promise<void> {
  if (job.worktree === null || !existsSync(job.worktree)) {
    throw new FactoryError('worktree_missing', `The worktree of ${job.workspace}/${job.ticket} is missing; sf reset the ticket and start again.`);
  }
  await applyContinuation(ports, job, key);
  await journaledReset(ports.store.jobs, job, 'review');
  await journaledReset(ports.store.jobs, job, 'gate');
  await ports.store.transition({ ...job, workflow_decision: key }, 'awaiting_review', 'go_on');
}

// Start outside the answer's journal so an immediate stop belongs to the round.
// Only the carry-out that changed the state can start it here. Recovery can omit start and
// let the runner resume the round.
export async function startAgain(ports: WorkflowPorts, start: ((job: Job) => Promise<unknown>) | undefined, before: Job, key: string): Promise<void> {
  const job = await ports.store.job(before.workspace, before.ticket);
  if (before.state === 'needs_human' && job.state === 'awaiting_review' && job.workflow_decision === key) {
    await start?.(job).catch((error: unknown) => console.error(error));
  }
}

export const startsRound = (decision: WorkflowDecision): boolean => decision.kind === 'advance' && decision.to === REVIEW_ROUND_GROUP;

// A new round needs its settlement ledger until a round is captured at or after its attempt starts.
// After capture the round may change the ledger itself. keptLedger can restore a lost write.
export async function roundUnsettled(jobs: JobStore, job: Job, checkpoint: WorkflowCheckpointV1, record: Extract<ContinuationRecord, { route: 'workflow' }>): Promise<{ reason: string } | undefined> {
  const began = checkpoint.attempts[record.destination_attempt!]!.startedAt;
  const captured = await latestRound(jobs, job);
  if (captured !== undefined && Date.parse(captured.round.captured_at) >= Date.parse(began)) {
    return undefined;
  }
  return (await keptLedger(jobs, job, record)).kept ? undefined : { reason: LEDGER_CHANGED };
}
