// A workspace's own step as the workflow gives it, what it saved, whether that fits the step, and the
// words of its stop. The class in own-step.ts, which runs the steps, reads them here too.
// At Retry review or a message, followLeftAnswer finishes an answer that was saved and not followed.
// recoveredOwnStepStop restores the stop that a dead runner did not save, and leftAnswerStop gives the
// one of a saved answer when the recovery fails while it is carried out.
import { FactoryError } from '../errors.js';
import { type Job, type JobStore, now } from '../jobs.js';
import { SILENT_LINES } from '../notify.js';
import { fileNames } from '../own-files.js';
import { codexFields, judgementStop, ownStepFailed } from '../own-step-result.js';
import { oneLine } from '../review.js';
import type { ResultAttemptRef } from '../review-result-store.js';
import { isChangeCount, type OwnResultDetails, type ResultFinding, type ReviewResult } from '../review-results.js';
import { codexReads } from '../workflow-agent.js';
import { positionOf } from '../workflow-checkpoint.js';
import type { AttemptRecord } from '../workflow-checkpoint-schema.js';
import type { ConditionResult } from '../workflow-conditions.js';
import type { WorkflowDecision } from '../workflow-evaluator.js';
import { readersBefore } from '../workflow-readers.js';
import { recoverWorkflow } from '../workflow-recovery.js';
import { isOwnHandler, OWN_COMMAND_HANDLER, OWN_QUESTION_HANDLER, OWN_STEP_HANDLER, plainShell, type Step } from '../workflow-schema.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { boundResult } from './earlier-results.js';
import { commandFailed, commandUnknown } from './own-command.js';
import { answerNext, atRowRecovery, checkRow, endOf, endsOf, leftOutAt, questionOf, recoveryOf, type RowEnd, rowEnd, type SavedEnd, waitingStop } from './reader-fix.js';
import { refuseOverBudget, stepUsage } from './workflow-budget.js';
import { stepHandler } from './workflow-dispatch-adapters.js';
import { RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE, type Recovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { bindStep, gateFacts, type MarkedAnswer, markedAnswer, markedEnd, markedResult, nothingSaved, ownEndFits, savedUnderMark, sessionCutShort } from './workflow-gate-reads.js';
import { stepOf } from './workflow-hooks.js';
import { NO_TRANSITION_FOR_NO, questionAsked } from './workflow-step-control.js';

// Only the handler run has a shell command, and only the handler question a question, which is
// redacted and on one line. codex says that Codex reads a step with skills, and beforeImplement that the
// Implementer gets its answer with the first prompt.
export interface OwnAt { step: Step; handler: string | undefined; shell: string | undefined; question: string | undefined; codex: boolean; beforeImplement: boolean; row?: RowOf }

// failed is the stop of a failure that no way leads on from. fails marks a failure that leads on.
export type OwnStepAnswer =
  | { ref: ResultAttemptRef | undefined; failed: { code: string; message: string } }
  | { ref: ResultAttemptRef; failed?: undefined; findings: ResultFinding[]; left: string; fails?: true };

const changesIn = (result: ReviewResult): ResultFinding[] => result.findings.filter((finding) => finding.severity === 'major');

// Before the first change there is no Implementer to send a message to, and Retry runs the step.
export const early = (job: Job): boolean => job.state === 'running_step';

// After Implement only a reader that failed stops the job. A command that failed and a No lead on.
export const failureLeadsOn = (job: Job, handler: string | undefined): boolean => !early(job) && handler !== OWN_STEP_HANDLER;

// row gives how the row after Implement stands once the step at the cursor ended as given. It is
// undefined for any other step.
type RowOf = (ended: ConditionResult) => RowEnd | undefined;
export const rowOf = ({ snapshot, checkpoint }: Pick<Recovery, 'snapshot' | 'checkpoint'>, stepId: string): RowOf => (ended) =>
  (checkpoint === undefined ? undefined : rowEnd(snapshot.payload.workflow, checkpoint, stepId, ended));

// After Implement the way on is Retry review or a message. A command that never ran asks for nothing.
export function failedStop(job: Job, stepId: string, why: string, row?: RowOf): { code: string; message: string } {
  if (!early(job)) {
    const { left, asked, mixed } = row?.({ status: 'fail', findings: [] }) ?? { left: [], asked: [], mixed: false };
    return { code: 'review_failed', message: ownStepFailed(stepId, why.slice(0, 700), { asked: asked.some((id) => id !== stepId), left: left.length > 0, mixed }) };
  }
  const reason = oneLine(why).slice(0, 700);
  return { code: 'own_step_failed', message: `The step ${stepId} failed. ${reason}${/[.!?]$/u.test(reason) ? '' : '.'} Run sf retry to run it again.` };
}
const NOT_RECORDED = 'Its result could not be recorded.';
export function failedAt(job: Job, stepId: string, end: SavedEnd | undefined, command = false, question?: string, row?: RowOf): { code: string; message: string } {
  if (end?.changes !== undefined) {
    return { code: 'own_step_failed', message: judgementStop(stepId, end.changes, end.gone === true) };
  }
  if (question !== undefined) {
    return questionAsked(stepId, question, NO_TRANSITION_FOR_NO);
  }
  const why = end === undefined ? 'The runner ended before it saved the reason.' : end.error ?? NOT_RECORDED;
  return command ? commandFailed(stepId, why, end?.lines ?? '') : failedStop(job, stepId, why, row);
}

export function savedAnswer(job: Job, { step, handler, shell, question, row }: OwnAt, result: ReviewResult, ref: ResultAttemptRef, end: SavedEnd | undefined): OwnStepAnswer {
  if (result.status !== 'fail') {
    return { ref, findings: changesIn(result), left: leftOutAt(end) };
  }
  return failureLeadsOn(job, handler) ? { ref, findings: [], left: '', fails: true } : { ref, failed: failedAt(job, step.id, end, shell !== undefined, question, row) };
}

export function ownAt(job: Job, workflow: EffectiveWorkflow, stepId: string): OwnAt | undefined {
  const handler = stepHandler(workflow, stepId);
  const step = isOwnHandler(handler) ? stepOf(workflow, stepId) : undefined;
  if (step === undefined) {
    return undefined;
  }
  if (handler === OWN_QUESTION_HANDLER) {
    return typeof step.text === 'string' ? { step, handler, shell: undefined, question: questionOf(job, step.text), codex: false, beforeImplement: false } : undefined;
  }
  const shell = handler === OWN_COMMAND_HANDLER && step.command !== undefined ? plainShell(workflow.bindings, step.command) : undefined;
  return { step, handler, shell, question: undefined, codex: codexReads(workflow.bindings, step), beforeImplement: readersBefore(workflow).some((reader) => reader.step.id === stepId) };
}

// Only a person's answer answers a question. A command's saved end answers with an exit code or with
// a person's answer. One without either says nothing of what it did. A session's answer has neither.
// Its pass or judgement comes with the files that its step names and with no others, and it asks for
// changes only where its step judges.
export const answersStep = ({ step, handler }: OwnAt, own: OwnResultDetails | undefined): boolean => ownEndFits(handler, step, own);

// Whether the marked session of a visit has saved an answer that cannot be followed. Then its result
// is there and is not that of a session that was cut short, or the event of a pass or a judgement
// proves an answer that the result does not hold. Only a person may let the step run again then.
export async function lostAnswer(jobs: JobStore, job: Job, visit: string, attempt: AttemptRecord): Promise<boolean> {
  const { own_launch: launch } = attempt;
  if (launch === undefined) {
    return false;
  }
  const jobDir = jobs.dir(job.workspace, job.ticket);
  const left = await markedResult(jobDir, attempt, visit);
  if (left === undefined ? !(await nothingSaved(jobDir, launch)) : !sessionCutShort(left)) {
    return true;
  }
  return (await endsOf(jobs, job, attempt)).some((event) => event.attempt === launch.session && (isChangeCount(event.changes_requested) || typeof event.error !== 'string'));
}

// What is saved at a command or a question. After Implement a saved end that is damaged, or gone although
// its event is there, throws.
export const savedEndOf = (jobs: JobStore, job: Job, record: AttemptRecord, visit: string, { step, handler }: Pick<OwnAt, 'step' | 'handler'>): Promise<MarkedAnswer | undefined> =>
  (early(job) ? savedUnderMark(jobs.dir(job.workspace, job.ticket), record, visit) : markedEnd(jobs, job, record, visit, handler, step));

// Restore the own step's failure message if the runner stopped before saving it in job.json.
export async function recoveredOwnStepStop(ports: WorkflowPorts, job: Job, { reason, source }: Extract<WorkflowDecision, { kind: 'needs_human' }>): Promise<{ code: string; message: string } | undefined> {
  if (reason.code !== 'unhandled_result' || source.attempt === null) {
    return undefined;
  }
  const recovery = await recoveryOf(ports, job);
  const { snapshot, checkpoint } = recovery ?? {};
  const attempt = checkpoint?.attempts[source.attempt];
  const result = checkpoint?.results[source.stepId];
  const handler = attempt === undefined ? undefined : stepHandler(snapshot!.payload.workflow, attempt.stepId);
  if (attempt === undefined || !isOwnHandler(handler) || result?.attempt !== source.attempt || result.status !== 'fail') {
    return undefined;
  }
  const question = handler === OWN_QUESTION_HANDLER ? ownAt(job, snapshot!.payload.workflow, attempt.stepId)?.question : undefined;
  return failedAt(job, attempt.stepId, await endOf(ports.store.jobs, job, source.attempt, attempt), handler === OWN_COMMAND_HANDLER, question, rowOf(recovery!, attempt.stepId));
}

// The Stream shows an answer by its event. Write the event that a dead runner left out, once. A failure
// here stops the job before the answer is followed.
export async function tell(jobs: JobStore, job: Job, attempt: AttemptRecord, { attempt: answered, findings, own, metrics }: ReviewResult): Promise<void> {
  // The launch that an event names decides here, not its time: the clock may have been set back.
  if (own === undefined || (await endsOf(jobs, job, attempt)).some((event) => event.attempt === answered)) {
    return;
  }
  await jobs.appendEvent(job.workspace, job.ticket, {
    ts: now(), iteration: job.iteration, type: 'own_step', step: attempt.stepId, attempt: answered, summary: own.summary, comments: findings.length, to_fix: 0,
    ...(own.exit_code === undefined ? {} : { exit_code: own.exit_code }), ...(own.answer === undefined ? {} : { answer: own.answer }),
    ...(own.files === undefined ? {} : { files: fileNames(own.files) }),
    ...(own.changes_requested !== undefined ? { changes_requested: own.changes_requested } : own.error !== null ? { error: own.error } : {}), ...(own.left_out > 0 ? { left_out: own.left_out } : {}),
    ...codexFields(metrics.executor === 'codex' ? metrics : undefined),
  });
}

// Once the cursor has moved, use the last decision until the next attempt begins.
function leftAttempt({ payload: { workflow } }: Recovery['snapshot'], { position, decisions, attempts }: NonNullable<Recovery['checkpoint']>): { id: string; attempt: AttemptRecord } | undefined {
  const id = position.attempt ?? decisions.last?.decision.source.attempt ?? '';
  const attempt = attempts[id];
  const decision = `result:${id}`;
  const other = decisions.pending !== null && decisions.pending.id !== decision;
  const followed = position.attempt === null ? decisions.last?.id !== decision : decisions.applied.includes(decision);
  return attempt === undefined || !isOwnHandler(stepHandler(workflow, attempt.stepId)) || other || followed ? undefined : { id, attempt };
}

export async function leftAnswerStop(ports: WorkflowPorts, job: Job, error: unknown): Promise<{ code: string; message: string } | undefined> {
  const recovery = await recoveryOf(ports, job);
  const { snapshot, checkpoint } = recovery ?? {};
  const left = checkpoint === undefined ? undefined : leftAttempt(snapshot!, checkpoint);
  const result = left === undefined ? undefined : checkpoint!.results[left.attempt.stepId];
  if (left === undefined || left.attempt.disposition !== 'completed' || result?.attempt !== left.id) {
    return undefined;
  }
  const { stepId } = left.attempt;
  const row = rowOf(recovery!, stepId);
  const stops = result.status === 'fail' && !failureLeadsOn(job, stepHandler(snapshot!.payload.workflow, stepId));
  return waitingStop(error, stops ? failedAt(job, stepId, await endOf(ports.store.jobs, job, left.id, left.attempt), false, undefined, row).message : answerNext(stepId, result.findings.length, row(result)));
}

// A command that was started and saved no end may have done its work, so only its own stop lets it run
// again. Bring a job there that stands at another one, and refuse what was asked at that one.
async function holdUnknown({ store: core }: WorkflowPorts, job: Job, stepId: string): Promise<never> {
  const stop = commandUnknown(stepId);
  await core.transition(await core.transition(job, 'awaiting_review', 'review_retry', undefined, SILENT_LINES), 'needs_human', 'verdict', stop);
  throw new FactoryError('invalid_state', stop.message);
}

// Call under the runner lock. Finish applying an answer left at review_failed: the bound result, or
// else the marked session's. Without one, return so the step can run again, unless it is a command that
// was started. Check command permission and budget before changing the checkpoint. Refuse the command when
// a bound result cannot be verified, or when the answer does not fit its step. At the recovery stop
// after Implement that holds for a command and a question alone, so no message passes what they said by.
export async function followLeftAnswer(ports: WorkflowPorts, job: Job, guard: () => void): Promise<void> {
  const invalidStop = atRowRecovery(job);
  const recovery = invalidStop || (job.state === 'needs_human' && job.error?.code === 'review_failed') ? await recoveryOf(ports, job) : undefined;
  if (recovery?.checkpoint === undefined) {
    return;
  }
  const left = leftAttempt(recovery.snapshot, recovery.checkpoint);
  guard();
  await checkRow(ports, job, recovery.snapshot, recovery.checkpoint);
  if (left === undefined || (invalidStop && stepHandler(recovery.snapshot.payload.workflow, left.attempt.stepId) === OWN_STEP_HANDLER)) {
    return;
  }
  const { store, snapshot, checkpoint } = recovery;
  const { workflow } = snapshot.payload;
  const { id, attempt } = left;
  const { jobs } = ports.store;
  await refuseOverBudget(jobs, job, snapshot, checkpoint);
  if (attempt.disposition === 'active') {
    const { stepId } = attempt;
    const handler = stepHandler(workflow, stepId);
    const invalid = (): FactoryError => new FactoryError(RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE);
    const at = ownAt(job, workflow, stepId)!;
    const answered = async (): Promise<MarkedAnswer | undefined> => (handler === OWN_STEP_HANDLER ? markedAnswer(store.jobDir, attempt, id) : savedEndOf(jobs, job, attempt, id, at)).catch((error: unknown) => {
      console.error(error);
      throw invalid();
    });
    const published = attempt.adapterAttempt ?? (await answered())?.resultRef.attempt;
    if (published === undefined) {
      return handler === OWN_COMMAND_HANDLER && attempt.own_launch !== undefined ? holdUnknown(ports, job, stepId) : undefined;
    }
    const result = (await bindStep(ports, job, store, checkpoint, id, stepId, published)) ? await boundResult(jobs, job, id, (await store.load())!.attempts[id]!) : undefined;
    if (result === undefined || !answersStep(at, result.own)) {
      throw invalid();
    }
    if (handler !== OWN_STEP_HANDLER) {
      await jobs.endTornEvent(job.workspace, job.ticket);
      await tell(jobs, job, attempt, result);
    }
    const { status } = result;
    const findings = changesIn(result);
    const facts = await gateFacts(ports, job, { status, findings }, 'skill', {}, { workflow, checkpoint });
    await store.completeAttempt({ stepId, attempt: id, status, findings }, await stepUsage(jobs, job, store, workflow, id, 'skill'), { facts });
  } else if (attempt.disposition !== 'completed') {
    return;
  }
  const outcome = await recoverWorkflow(store, {
    now: Date.now(), worktree: job.worktree ?? '', ownedElsewhere: true, usageKeys: () => [], probeSession: async () => 'unavailable', probeEffect: async () => ({ kind: 'unavailable' }),
  });
  if (outcome.kind === 'dispatch') {
    // Record the next position without charging usage. The command starts its own attempt.
    await store.beginAttempt(positionOf(outcome.checkpoint), now(), []);
  }
}
