// Tells whether a job stands at a workspace's own step that a person controls, what it takes there, and
// what a person's answer makes of the step. Before the first published change that is every step. After
// Implement it is a question that waits and a command whose end nobody saw: their two stops take the same
// answers and the same Retry, refuse the same requests, and lead back to awaiting_review, where the row
// goes on. See ADR 0006, Before the first published change there is no Implementer, and Commands and
// questions after Implement.
import { access, constants, readdir } from 'node:fs/promises';
import { FactoryError } from '../errors.js';
import { type Job, type JobStore, oldRun } from '../jobs.js';
import { MAX_SUMMARY_CHARS } from '../last-review.js';
import type { OwnAnswer, OwnStepOutcome } from '../own-step-result.js';
import { safeText } from '../review-results.js';
import type { RunnerRequest } from '../runner.js';
import { ANSWERED_STOPS, EARLY_RETRY_STOPS, OWN_STEP_STOPS } from '../stops.js';
import { checkpointRedactor, positionOf, samePosition, WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import { budgetOf, READ_ONLY_SCRUB } from '../workflow-checkpoint-budget.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { evaluateSequential, resolveNode, type WorkflowDecision, type WorkflowResult } from '../workflow-evaluator.js';
import { ownSequence, place } from '../workflow-graph.js';
import { contextOf, routedResult } from '../workflow-recovery.js';
import { OWN_COMMAND_HANDLER, OWN_STEP_HANDLER } from '../workflow-schema.js';
import { EARLIER_CLOSE, EARLIER_OPEN, handedOver, readersAfter, runningReaders } from '../workflow-readers.js';
import { canonical, readVerifiedSnapshot } from '../workflow-snapshot.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { earlierSteps, stepResultsText } from './earlier-results.js';
import { atCommandStop, commandStop, factoryRetryRefused, mayRunAgain, OWN_COMMAND_UNKNOWN } from './own-command.js';
import type { SettingsPort } from './ports.js';
import { startsReading } from './reader-start.js';
import { reviewRedactor } from './review-denials.js';
import { stepHandler } from './workflow-dispatch-adapters.js';
import { type Recovery, RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';

export async function atEarlyOwnStep(jobs: Pick<JobStore, 'dir'>, job: Job): Promise<boolean> {
  if (job.state === 'running_step' || job.paused?.from === 'running_step') {
    return true;
  }
  if (job.state !== 'needs_human') {
    return false;
  }
  // Only such a step stops with these codes, after Implement too, so the answer needs no saved workflow.
  if (OWN_STEP_STOPS.includes(job.error?.code ?? '')) {
    return true;
  }
  if (job.iteration !== 0 || oldRun(job)) {
    return false;
  }
  const dir = jobs.dir(job.workspace, job.ticket);
  try {
    const workflow = (await readVerifiedSnapshot(dir, 'workflow'))?.payload.workflow;
    const readers = workflow === undefined ? [] : runningReaders(workflow);
    if (workflow === undefined || ownSequence(workflow) || (readers.length > 0 && job.workflow_decision === undefined)) {
      // Where every step is an own one, or no Implementer has the job yet, the saved place adds nothing
      // and may be unreadable.
      return workflow !== undefined;
    }
    // The first Implementer turn also stands in iteration 0, at a step with another handler.
    const checkpoint = await new WorkflowCheckpointStore(dir, job, READ_ONLY_SCRUB).load();
    return readers.length > 0 ? !handedOver(job, readers, checkpoint) : checkpoint !== undefined && stepHandler(workflow, checkpoint.position.stepId) === OWN_STEP_HANDLER;
  } catch { // unreadable, malformed or mismatched checkpoint or snapshot: the stop keeps its row, and a command meets its own checks
    return false;
  }
}

// The state in which the workspace's own step at the cursor runs, and to which Retry and an answer lead.
// The steps before Implement end before the first version is published, and the others stand behind it.
export const stepPhase = ({ iteration }: Pick<Job, 'iteration'>): 'running_step' | 'awaiting_review' => (iteration === 0 ? 'running_step' : 'awaiting_review');

// The command of the row after Implement at which a job in review stands, and since when. launched says
// that it was started: with the reviews off the job rests there and nothing runs. Undefined at any other
// step, and once its end is taken.
export async function rowCommand(jobs: Pick<JobStore, 'dir'>, job: Job): Promise<{ stepId: string; since: string | null; launched: boolean } | undefined> {
  if (job.state !== 'awaiting_review' || oldRun(job)) {
    return undefined;
  }
  const dir = jobs.dir(job.workspace, job.ticket);
  try {
    const workflow = (await readVerifiedSnapshot(dir, 'workflow'))?.payload.workflow;
    if (workflow === undefined || !readersAfter(workflow).readers.some(({ handler }) => handler === OWN_COMMAND_HANDLER)) {
      return undefined;
    }
    const checkpoint = await new WorkflowCheckpointStore(dir, job, READ_ONLY_SCRUB).load();
    const { stepId, attempt } = checkpoint?.position ?? { stepId: '', attempt: null };
    const visit = attempt === null ? undefined : checkpoint!.attempts[attempt];
    return stepHandler(workflow, stepId) === OWN_COMMAND_HANDLER && visit?.disposition !== 'completed' ? { stepId, since: visit?.startedAt ?? null, launched: visit?.own_launch !== undefined } : undefined;
  } catch { // unreadable, malformed or mismatched checkpoint or snapshot: nothing says that a command is at work, so the reviewers' words stand
    return undefined;
  }
}

// The checkpoint is written before the first launch and never removed. A job that begins at an own step
// and has none has not entered its workflow, unless it names a saved decision: then the checkpoint is
// lost.
export function awaitsEntry(job: Job, workflow: EffectiveWorkflow): boolean {
  return job.workflow_decision === undefined && job.iteration === 0 && startsReading(workflow)
    && (job.state === 'running_step' || job.state === 'needs_human' || job.paused?.from === 'running_step');
}

// What those steps left for the Implementer, in a block for every prompt that opens a fresh session at
// iteration 0. The bound visits give it, so it is the same each time while their results can be read.
// Empty without such results, and where the records cannot be read: the prompt then says less.
export async function readersBlock(jobs: JobStore, job: Job): Promise<string> {
  if (job.iteration !== 0 || oldRun(job)) {
    return '';
  }
  const dir = jobs.dir(job.workspace, job.ticket);
  try {
    const snapshot = await readVerifiedSnapshot(dir, 'workflow');
    const readers = new Set(snapshot === undefined ? [] : runningReaders(snapshot.payload.workflow).map(({ step }) => step.id));
    if (snapshot === undefined || readers.size === 0) {
      return '';
    }
    const checkpoint = await new WorkflowCheckpointStore(dir, job, READ_ONLY_SCRUB).load();
    if (checkpoint?.snapshot_digest !== snapshot.digest) {
      return '';
    }
    const left = (await earlierSteps(jobs, job, snapshot.payload.workflow, checkpoint)).filter(({ step }) => readers.has(step));
    return left.length === 0 ? '' : `${EARLIER_OPEN}${stepResultsText(left)}${EARLIER_CLOSE}`;
  } catch (error) {
    console.error(error);
    return '';
  }
}

// After the decision that ends the workflow only the cleanup and the job's last state are left.
export async function workflowOver(jobs: Pick<JobStore, 'dir'>, job: Job): Promise<boolean> {
  if (job.paused?.from !== 'running_step') {
    return false;
  }
  const checkpoint = await new WorkflowCheckpointStore(jobs.dir(job.workspace, job.ticket), job, READ_ONLY_SCRUB).load();
  const last = checkpoint?.decisions.last?.decision;
  return last?.kind === 'advance' && last.to === null;
}

// Resume before the first change writes nothing into the worktree, so no write of its own would fail
// on a file in the worktree's place or on a closed folder. It asks this before it takes anything.
export async function checkStepWorktree(job: Job, worktree: string): Promise<void> {
  try {
    await readdir(worktree);
    await access(worktree, constants.X_OK);
  } catch { // not a folder, closed, or not readable for another reason: no step can read it
    throw new FactoryError('worktree_missing', `The worktree of ${job.workspace}/${job.ticket} is not a folder that can be read. Put it back, then resume the job, or restart the ticket if it has stopped.`);
  }
}

// The stop when the factory could not follow the workflow before the first change. What is saved
// stays, and Retry goes on from there. A refusal with a code of its own keeps its words.
export async function unfinishedStop(stateDir: string, job: Job, error: unknown): Promise<{ code: string; message: string }> {
  const said = (await checkpointRedactor({ worktree: job.worktree ?? '', stateDir })).text(error instanceof Error ? error.message : String(error));
  return error instanceof FactoryError ? { code: error.code, message: said.slice(0, 1000) } : { code: 'own_step_failed', message: `The workflow step could not finish: ${said}`.slice(0, 1000) };
}

export const STEP_CONTROLS = 'Use Pause, Resume, Retry, Answer or Abort while the workflow is at this step.';

// These need an Implementer or a change. The kinds not listed here keep their own checks.
const NEEDS_CHANGE: ReadonlySet<RunnerRequest['kind']> = new Set(['say', 'quick_fix', 'fix', 'clean', 'move', 'review', 'accept', 'settle', 'simplify']);

// Asked before every other check, when a request comes in and again when the runner takes it.
// True means that Retry runs the step at the cursor, or that this step takes the answer. False leaves
// the request to its own checks. The time of an answer comes first: a job that moved on tells the page
// so, whatever state it is in.
export async function checkStepRequest(jobs: Pick<JobStore, 'dir'>, job: Job, request: AnswerRequest | { kind: Exclude<RunnerRequest['kind'], 'answer'> }): Promise<boolean> {
  if (request.kind === 'answer') {
    if (request.at !== job.updated_at) {
      throw new FactoryError('invalid_state', 'The job has moved on since the page showed this stop. Look at it again.');
    }
    if (job.state !== 'needs_human' || oldRun(job) || !ANSWERED_STOPS.includes(job.error?.code ?? '')) {
      throw new FactoryError('invalid_state', `An answer needs a workflow step that asks a question, or whose command has no result. The job is ${job.state}.`);
    }
    return true;
  }
  const { kind } = request;
  if ((kind !== 'retry' && !NEEDS_CHANGE.has(kind)) || !(await atEarlyOwnStep(jobs, job))) {
    return false;
  }
  if (kind !== 'retry') {
    throw new FactoryError('invalid_state', STEP_CONTROLS);
  }
  if (job.state !== 'needs_human' || !EARLY_RETRY_STOPS.some((code) => code === job.error?.code)) {
    throw new FactoryError('invalid_state', `Retry needs a workflow step that failed, or that the sign-in or the sandbox stopped; the job is ${job.state}${job.error !== undefined ? ` (${job.error.code})` : ''}.`);
  }
  return true;
}

// The stop of a command at which a Retry was asked for, and whether the factory gave the Retry by
// itself, in the queued request.
export interface AskedAt { asked_at?: string | undefined; by_factory?: true }

// The same check for a request that comes in. A person's Retry at the stop of a command then names that
// stop in queued, and one that the factory gives by itself is refused there.
export async function admitStepRequest(ports: WorkflowPorts, job: Job, request: Parameters<typeof checkStepRequest>[2], queued: AskedAt): Promise<boolean> {
  if (!(await checkStepRequest(ports.store.jobs, job, request))) {
    return false;
  }
  if (request.kind === 'retry' && atCommandStop(job)) {
    if (queued.by_factory === true) throw factoryRetryRefused();
    const { checkpoint } = await validateRecovery(ports, job);
    queued.asked_at = checkpoint === undefined ? undefined : commandStop(job, checkpoint);
  }
  return true;
}

type AnswerRequest = Extract<RunnerRequest, { kind: 'answer' }>;
export const WORKFLOW_QUESTION = 'workflow_question';

// An answer on its way to the step that waits for it. The step says when it is saved. One that never
// got that far, because a read failed first or the runner is about to end, was not saved either.
export interface StepAnswer extends OwnAnswer { stepId: string; saved: boolean }

// Without the mark of a launch nothing says which run of a command the answer is for, and the step
// would start it. A question has no launch and needs no mark.
export function stepAnswer({ answer, text }: AnswerRequest, checkpoint: WorkflowCheckpointV1 | undefined, question = false): StepAnswer {
  const { stepId, attempt } = checkpoint?.position ?? {};
  if (stepId === undefined || (!question && checkpoint?.attempts[attempt ?? '']?.own_launch === undefined)) {
    throw new FactoryError('invalid_state', 'The run that this answer is for is no longer saved. Retry the step, or abort the job.');
  }
  return { stepId, yes: answer === 'yes', text, saved: false };
}

export const ANSWER_UNSAVED = 'The last answer could not be saved.';
export const answerUnsaved = (): FactoryError => new FactoryError('answer_unsaved', `${ANSWER_UNSAVED} Answer again.`);

export const NO_TRANSITION_FOR_NO = 'The last answer was No, and this workflow has no transition for it.';

// The question is one line, and always the first. Only the second line says how the last answer ended.
export const questionAsked = (stepId: string, question: string, last?: string): { code: string; message: string } => ({
  code: WORKFLOW_QUESTION, message: `The step ${stepId} asks: ${question}${last === undefined ? '' : `\n${last}`}`,
});

// What a Retry or an answer takes away in the checkpoint before the job leaves its stop. A result
// whose decision led nowhere gets a new visit of its step, and after an unhandled No the next answer
// opens a visit of the same question. An answer to a command keeps its launch mark until the step
// marks the answer in its place.
export async function takeStepRequest(job: Job, { store, snapshot, checkpoint }: Recovery, request: AnswerRequest | { kind: 'retry'; asked_at?: string | undefined }): Promise<StepAnswer | undefined> {
  const question = job.error?.code === WORKFLOW_QUESTION;
  const answer = request.kind === 'answer' ? stepAnswer(request, checkpoint, question) : undefined;
  const again = checkpoint !== undefined && (request.kind === 'retry' ? mayRunAgain(job, snapshot.payload.workflow, checkpoint, request.asked_at)
    : question && checkpoint.attempts[checkpoint.position.attempt ?? '']?.disposition === 'completed');
  if (!again) {
    return answer;
  }
  try {
    await store.amend((next) => {
      const { position, decisions: { last } } = next;
      if (position.attempt !== null && job.error?.code === OWN_COMMAND_UNKNOWN) {
        // Without the mark of its launch the command runs again in the same visit.
        delete next.attempts[position.attempt]?.own_launch;
        delete next.attempts[position.attempt]?.admitted_at;
        return true;
      }
      if (position.attempt === null || last?.decision.kind !== 'needs_human' || last.decision.reason.code !== 'unhandled_result' || last.decision.source.attempt !== position.attempt) return false;
      position.attempt = null;
      delete next.results[position.stepId];
      return true;
    });
  } catch (error) {
    if (!question) {
      throw error;
    }
    console.error(error);
    throw answerUnsaved();
  }
  return answer;
}

// The stop at which a person says whether the result of a step is good enough, because the failure
// edge that it selects has used its cap. See ADR 0006, When the rounds run out.
export const WORKFLOW_EDGE_QUESTION = 'workflow_edge_question';

interface UsedCap { attempt: string; edgeIndex: number; result: WorkflowResult; question: string }

// Undefined unless the decision is the stop of the completed failure at the cursor, in a workflow of
// own steps alone, and that failure still selects the same used-up edge and stops at the same step.
function usedCap(workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, decision: WorkflowDecision | undefined): UsedCap | undefined {
  const position = positionOf(checkpoint);
  const { stepId, attempt } = position;
  const result = checkpoint.results[stepId];
  if (!ownSequence(workflow) || decision?.kind !== 'needs_human' || decision.reason.code !== 'edge_cap' || !samePosition(decision.source, position)
    || attempt === null || checkpoint.attempts[attempt]?.disposition !== 'completed' || result?.attempt !== attempt || result.status !== 'fail') {
    return undefined;
  }
  const { edgeIndex, cap } = decision.reason;
  const context = contextOf(checkpoint, Date.now(), undefined);
  const selected = evaluateSequential(workflow, position, result, context);
  const edge = workflow.transitions?.[edgeIndex];
  const target = place(workflow.flow).find(({ node }) => node.id === edge?.to)?.node;
  const to = target === undefined ? undefined : resolveNode(target, context);
  if (selected.kind !== 'needs_human' || selected.at !== decision.at || canonical(selected.reason) !== canonical(decision.reason) || to === undefined) {
    return undefined;
  }
  return {
    attempt, edgeIndex, result,
    question: `The step ${stepId} sent the work back to ${to.id} ${cap} ${cap === 1 ? 'time' : 'times'}, the most this workflow allows. Is its result good enough to go on?`,
  };
}

const edgeQuestion = ({ question }: UsedCap, last?: string): { code: string; message: string } => ({ code: WORKFLOW_EDGE_QUESTION, message: `${question}${last === undefined ? '' : `\n${last}`}` });

// The question in place of the stop that the decision has elsewhere. Undefined keeps that stop.
export async function edgeQuestionAt(ports: WorkflowPorts, job: Job, decision: WorkflowDecision): Promise<{ code: string; message: string } | undefined> {
  if (job.state !== 'running_step' || decision.kind !== 'needs_human' || decision.reason.code !== 'edge_cap') {
    return undefined;
  }
  const { snapshot, checkpoint } = await validateRecovery(ports, job);
  const used = checkpoint === undefined ? undefined : usedCap(snapshot.payload.workflow, checkpoint, decision);
  return used === undefined ? undefined : edgeQuestion(used);
}

// The ID of the route that an answer chose, which is not the ID of the stop on the same visit.
const capRouteId = (attempt: string): string => `cap:${attempt}`;

// The cap that the job asks about: the applied decision that its stop published, not yet answered.
// The ID of that decision names the visit, so an answer cannot land on another visit of the step.
// A visit that already has an answer, or the applied route of one, takes no other.
function askedCap(job: Job, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1 | undefined): UsedCap {
  const { pending = null, last = null, applied = [] } = checkpoint?.decisions ?? {};
  const used = checkpoint === undefined || pending !== null || last === null || last.id !== job.workflow_decision || !applied.includes(last.id) ? undefined : usedCap(workflow, checkpoint, last.decision);
  if (used === undefined || last?.id !== `result:${used.attempt}` || applied.includes(capRouteId(used.attempt)) || checkpoint?.attempts[used.attempt]?.cap_answer !== undefined) {
    throw new FactoryError(RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE);
  }
  return used;
}

// Take the answer at a used-up cap. One write saves it on the visit together with the route that it
// chose, and recovery applies that route once. Before that write the job still asks, also after a
// restart. Yes routes the visit as a pass. No follows the failure edge once more. Whether the job may
// start another step is asked of its round and cost limits as always.
export async function answerEdgeQuestion(ports: Pick<WorkflowPorts, 'store'> & { settings: SettingsPort }, job: Job, { store, snapshot, checkpoint }: Recovery, { answer, text }: AnswerRequest): Promise<Job> {
  const { workflow } = snapshot.payload;
  const asked = askedCap(job, workflow, checkpoint);
  // Keep the core.transition call form so the transitions test can find it.
  const core = ports.store;
  const next = await core.transition(job, 'running_step', 'answer_step');
  try {
    // Redact before the cut, which could leave part of a secret visible.
    const words = safeText(text, await reviewRedactor(ports.settings, job)).slice(0, MAX_SUMMARY_CHARS);
    await store.amend((saved) => {
      const { attempt, edgeIndex, result } = askedCap(job, workflow, saved);
      saved.attempts[attempt]!.cap_answer = { answer, text: words };
      const context = contextOf(saved, Date.now(), budgetOf(snapshot));
      const decision = evaluateSequential(workflow, positionOf(saved), routedResult(result, saved.attempts), context, undefined, answer === 'no' ? edgeIndex : undefined);
      saved.decisions.pending = { id: capRouteId(attempt), decision };
      return true;
    });
  } catch (error) {
    console.error(error);
    await core.transition(next, 'needs_human', 'stop_step', edgeQuestion(asked, ANSWER_UNSAVED));
    throw answerUnsaved();
  }
  return next;
}

// Yes is a pass with the words as the summary, and No is a failure. The text is redacted.
export function answerOutcome({ yes, text }: OwnAnswer, at: string, question = false): OwnStepOutcome {
  const given = { answer: { yes, text }, model: null, startedAt: at, endedAt: at };
  return yes ? { ok: true, output: { summary: text, comments: [] }, costUsd: null, ...given } : { ok: false, message: question ? 'The answer is No.' : 'A person said that its command failed.', ...given };
}
