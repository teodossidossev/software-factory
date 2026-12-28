// What the row after Implement hands to the Implementer: the text of its one Fix with a block for each
// step that asked for something, or a line where a long row leaves no room for blocks, how the row stands
// at the end of a step, what is still unsent, and what a stop says of an answer that was saved and not
// followed. See ADR 0006, Several readers after Implement, and Commands and questions after Implement. In a
// row of readers alone a stop says "readers", and in one with a command or a question "steps".
// The saved ends of the workspace's own steps are read here too, because the Fix needs them.
import { readFile } from 'node:fs/promises';
import { FactoryError } from '../errors.js';
import type { Job, JobStore } from '../jobs.js';
import { MAX_COMMENTS } from '../last-review.js';
import { judgementWords } from '../own-step-result.js';
import { Redactor } from '../redact.js';
import { cutBuffer, oneLine } from '../review.js';
import { isChangeCount, type OwnResultDetails, type ResultFinding } from '../review-results.js';
import { MAX_FIX_BYTES } from '../task-file.js';
import { fence } from '../test-command.js';
import type { AttemptRecord, WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import type { ConditionResult } from '../workflow-conditions.js';
import { questionLine } from '../workflow-own.js';
import { asksByFailure, currentResults, readersAfter, restOfRow } from '../workflow-readers.js';
import { OWN_COMMAND_HANDLER, OWN_QUESTION_HANDLER, OWN_STEP_HANDLER } from '../workflow-schema.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { journalOf } from './continuation-journal.js';
import { boundResult } from './earlier-results.js';
import { messageEntry } from './workflow-command.js';
import { stepHandler } from './workflow-dispatch-adapters.js';
import { RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE, type Recovery, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { ownStepFixOf } from './workflow-escalation-settlement.js';
import { stepOf } from './workflow-hooks.js';

type Change = Pick<ResultFinding, 'path' | 'line' | 'text'>;

// A reader that asked for changes. left says how many of its comments were left out.
interface AskedReader { stepId: string; findings: readonly Change[]; left: string }
// A command that ended with an exit code that counts as a failure, a question answered with No, and a
// command that a person says has failed. The output, the question and the words are redacted.
type AskedStep = AskedReader | { stepId: string; exitCode: number; output: string } | { stepId: string; question: string; words: string } | { stepId: string; words: string };

const itSays = (words: string): string[] => (oneLine(words) === '' ? [] : [`It says: ${oneLine(words)}`]);

const bytes = (text: string): number => Buffer.byteLength(text, 'utf8');
const CUT = '…';
// At most so many bytes of a saved text and never less than the sign of the cut. The text is redacted
// already: its start stays, or of an output its end.
const startOf = (text: string, most: number): string =>
  (bytes(text) <= most ? text : `${cutBuffer(Buffer.from(text, 'utf8'), Math.max(0, most - bytes(CUT)))}${CUT}`);
const endOfOutput = (text: string, most: number): string =>
  (bytes(text) <= most ? text : `${CUT}${Buffer.from(text, 'utf8').subarray(bytes(text) - Math.max(0, most - bytes(CUT))).toString('utf8').replace(/^�+/u, '')}`);

const changeLine = ({ path, line, text }: Change): string => `${path === null ? '' : `\`${oneLine(path)}${line === null ? '' : `:${line}`}\`: `}${oneLine(text.replace(/^\[change\] /, ''))}`;

// most is the room of each comment, output, question and text of a person.
function blockOf(iteration: number, step: AskedStep, most: number): string {
  const { stepId } = step;
  if ('findings' in step) {
    return [`The step ${stepId} read iteration ${iteration} and asks for these changes${step.left}:`, ...step.findings.map((finding) => `- ${startOf(changeLine(finding), most)}`)].join('\n');
  }
  if ('exitCode' in step) {
    const output = endOfOutput(step.output, most);
    // A longer fence than any in the output, so that no line of it can end the block or begin a section.
    const marks = fence(output);
    return [`The step ${stepId} ran its command on iteration ${iteration}, and it ended with exit code ${step.exitCode}. The end of its output:`, '', `${marks}text`, output, marks].join('\n');
  }
  const said = 'question' in step ? `The step ${stepId} asked: ${startOf(step.question, most)} The answer is No.`
    : `The step ${stepId} ran its command on iteration ${iteration}. Nobody saw how it ended, and a person says that it failed.`;
  return [said, ...itSays(startOf(oneLine(step.words), most))].join('\n');
}

// What the block of a step says, in one line. most is the room of all its texts together. A person's words
// come before the question, because the cut takes the end.
function shortOf(step: AskedStep, most: number): string {
  const { stepId } = step;
  if ('exitCode' in step) {
    const output = endOfOutput(oneLine(step.output), most);
    return `- ${stepId} exit ${step.exitCode}${output === '' ? '' : `: ${output}`}`;
  }
  const [ended, text] = 'findings' in step ? [`${judgementWords(step.findings.length)}${step.left}`, step.findings.map(changeLine).join(' ')]
    : 'question' in step ? ['answered No', `${step.words} The question: ${step.question}`] : ['said to have failed', step.words];
  const says = startOf(oneLine(text), most);
  return `- ${stepId} ${ended}${says === '' ? '' : `: ${says}`}`;
}

// Without the texts this fits in a Fix for every row that rowLengthProblems in workflow-readers.ts accepts:
// ROW_LINE_BYTES there has room for the rest of the longest line beside its ID, and ROW_BYTES leaves room
// for the heading.
function shortText(iteration: number, asked: readonly AskedStep[], most: number): string {
  return [
    `Steps that failed or ask for a change on iteration ${iteration}: ${asked.length}. A Fix has no room for a block of each, so they stand here in one line each, in the order of the row.`,
    ...asked.map((step) => shortOf(step, most)),
  ].join('\n');
}

// The rest of the limit is for the key of the command that sends the Fix, which stands in front of it.
export const MAX_ROW_FIX_BYTES = MAX_FIX_BYTES - 1024;

// The text for the largest number that keeps it within the limit, or undefined when it is over with 0 too.
// A person's words can hold a NUL, or half a character where they were cut when they were saved. A Fix takes neither.
function fitting(textFor: (n: number) => string): string | undefined {
  const cutTo = (n: number): string => Buffer.from(textFor(n).replaceAll('\0', ''), 'utf8').toString('utf8');
  const whole = cutTo(Number.POSITIVE_INFINITY);
  if (bytes(whole) <= MAX_ROW_FIX_BYTES) {
    return whole;
  }
  let [fits, over] = [-1, MAX_ROW_FIX_BYTES + 1];
  while (over - fits > 1) {
    const n = Math.floor((fits + over) / 2);
    [fits, over] = bytes(cutTo(n)) <= MAX_ROW_FIX_BYTES ? [n, over] : [fits, n];
  }
  return fits < 0 ? undefined : cutTo(fits);
}

// One block for each step that asked for something, in the order of the row. A long row does not fit in a
// Fix whole. Then the longest texts are cut, all to the same length, and each block and each comment stays.
// Where the blocks do not fit without their texts either, each step has one line, its text cut in the same
// way. These lines fit for every row that the settings accept. They can be too long only for a saved
// workflow with a longer row. A Fix over the limit is refused when it is written.
export function rowFixText(iteration: number, asked: readonly AskedStep[]): string {
  return fitting((most) => asked.map((step) => blockOf(iteration, step, most)).join('\n\n'))
    ?? fitting((most) => shortText(iteration, asked, most))
    ?? shortText(iteration, asked, 0);
}

// Use review_failed so Retry review or a message can recover the saved answer.
export const waitingStop = (error: unknown, next: string): { code: string; message: string } =>
  ({ code: 'review_failed', message: `${(error instanceof Error ? error.message : String(error)).slice(0, 600)}\n${next}` });

const nextFrom = (stepId: string, changes: number): string => (changes > 0
  ? `The changes the step ${stepId} asks for (${changes}) were not sent to the Implementer. Retry review sends them, and so does a message, before your text.`
  : `The step ${stepId} has no change for the Implementer. Retry review goes on with the reviews. A message goes to the Implementer, and the reviews follow.`);

// left holds the steps behind this one that would run, and asked those that asked for something, both by
// ID in the order of the row. changes counts what the readers want changed, and one for each failed
// command and each No. mixed says that the row has a command or a question, and halted that this step is
// a reader that failed, so the job stops there.
export interface RowEnd { left: string[]; asked: string[]; changes: number; mixed: boolean; halted: boolean }

// Undefined when the step is not one of a row. ended is the end of this step where the checkpoint does not
// hold it yet, and facts those that its gate reads.
export function rowEnd(workflow: EffectiveWorkflow, { attempts, results, context }: Pick<WorkflowCheckpointV1, 'attempts' | 'results' | 'context'>, stepId: string, ended?: ConditionResult, facts: Readonly<Record<string, boolean>> = context.facts): RowEnd | undefined {
  const after = readersAfter(workflow);
  const at = after.readers.findIndex(({ step }) => step.id === stepId);
  if (!after.row || at < 0) {
    return undefined;
  }
  const current: Readonly<Record<string, ConditionResult>> = currentResults(workflow, results, attempts);
  const walked = ended === undefined ? current : { ...current, [stepId]: ended };
  const { left, asked } = restOfRow(after, at, { facts, results: walked });
  const byFailure = new Set(after.readers.filter(asksByFailure).map(({ step }) => step.id));
  return {
    left: left.map(({ id }) => id), asked: asked.map(({ id }) => id), changes: asked.reduce((sum, { id }) => sum + (byFailure.has(id) ? 1 : walked[id]!.findings.length), 0),
    mixed: byFailure.size > 0, halted: walked[stepId]?.status === 'fail' && !byFailure.has(stepId),
  };
}

// Where a saved answer leads that was not followed. changes counts those of this step alone.
export function answerNext(stepId: string, changes: number, row?: RowEnd): string {
  if (row === undefined) {
    return nextFrom(stepId, changes);
  }
  const step = row.mixed ? 'step' : 'reader';
  if (row.left.length > 0) {
    return `The answer of the step ${stepId} is saved. Retry review goes on with the next ${step}. A message goes to the Implementer,${row.asked.length > 0 ? ` with what the ${step}s asked for,` : ''} and the reviews follow without the ${step}s that are left.`;
  }
  return row.asked.length === 0 ? nextFrom(stepId, 0)
    : `The changes the ${step}s asked for (${row.changes}) were not sent to the Implementer. Retry review sends them, and so does a message, before your text.`;
}

export async function recoveryOf(ports: WorkflowPorts, job: Job): Promise<Recovery | undefined> {
  return validateRecovery(ports, job).catch((error: unknown) => {
    if (error instanceof FactoryError && error.code === RECOVERY_INVALID) {
      return undefined;
    }
    throw error;
  });
}

// changes stands only on a judgement, and is null when nothing says how many it asks for. gone says
// that its saved result cannot be read, and so its comments cannot.
export interface SavedEnd { error: string | undefined; dropped: number; lines: string; changes?: number | null; gone?: true }

// A person's words are not the last lines of a command.
export const savedEnd = (own: OwnResultDetails): SavedEnd => ({ error: own.error ?? undefined, dropped: own.left_out, lines: own.answer === undefined ? own.summary : '', changes: own.changes_requested });

// The failure, the dropped-comment count and the changes that a judge asks for stand in the bound
// result, or else in the event. Without either, only the visit's mark still tells a judgement.
export async function endOf(jobs: JobStore, job: Job, visit: string, attempt: AttemptRecord): Promise<SavedEnd | undefined> {
  const own = (await boundResult(jobs, job, visit, attempt))?.own;
  if (own !== undefined) {
    return savedEnd(own);
  }
  // A null event attempt means no result was published for that session. Only its time tells whose it is.
  const ends = await endsOf(jobs, job, attempt, attempt.adapterAttempt === undefined ? attempt.startedAt : '').catch((error: unknown) => (console.error(error), []));
  const found = ends.findLast((event) => event.attempt === (attempt.adapterAttempt ?? null));
  if (attempt.judged === true) {
    return { error: undefined, dropped: 0, lines: '', changes: isChangeCount(found?.changes_requested) ? found.changes_requested : null, gone: true };
  }
  return found === undefined ? undefined : { error: typeof found.error === 'string' ? found.error : undefined, dropped: typeof found.left_out === 'number' ? found.left_out : 0, lines: found.answer === undefined && typeof found.summary === 'string' ? found.summary : '' };
}

// The step's events of this iteration, from the given time on.
export async function endsOf(jobs: JobStore, job: Job, { stepId }: AttemptRecord, since = ''): Promise<Array<Record<string, unknown>>> {
  const log = await readFile(jobs.eventsPath(job.workspace, job.ticket), 'utf8');
  return log.split('\n').flatMap((line): Array<Record<string, unknown>> => {
    try {
      return line.includes('"own_step"') ? [JSON.parse(line) as Record<string, unknown>] : [];
    } catch { // Malformed JSON, including a partial write. Skip the line.
      return [];
    }
  }).filter((event) => event.type === 'own_step' && event.step === stepId && event.iteration === job.iteration && event.ignored !== true && typeof event.ts === 'string' && event.ts >= since);
}

export const leftOut = (dropped: number): string => (dropped === 0 ? '' : ` (${dropped} more comment${dropped === 1 ? ' was' : 's were'} left out: at most ${MAX_COMMENTS} are kept)`);
export const leftOutAt = (end: { dropped: number } | undefined): string => (end === undefined ? ` (more may have been left out: at most ${MAX_COMMENTS} are kept)` : leftOut(end.dropped));

export const questionOf = (job: Job, text: string): string => questionLine(text, new Redactor({ cwd: job.worktree ?? '' }));

// The Fix that a stop or a cut left unsent. changes counts those of a reader that stands alone, and row is
// how the row stood at its end.
export interface Unsent { stepId: string; again: boolean; asked: AskedStep[]; changes: number; row: RowEnd | undefined }
// A reader that stands alone is no row, so nothing of its block is cut. A Fix over the limit is refused
// when it is written, and the job stops.
export const unsentText = (iteration: number, { asked, row }: Pick<Unsent, 'asked' | 'row'>): string =>
  (row === undefined ? asked.map((step) => blockOf(iteration, step, Number.POSITIVE_INFINITY)).join('\n\n') : rowFixText(iteration, asked));
export const unsentNext =({ stepId, changes, row }: Pick<Unsent, 'stepId' | 'changes' | 'row'>): string => answerNext(stepId, changes, row && { ...row, left: [] });

// What a command or a question said stands in its bound result alone. Without that no Fix can be made, and
// the recovery stop follows.
async function askedAt(ports: WorkflowPorts, job: Job, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, stepIds: readonly string[]): Promise<AskedStep[]> {
  const { jobs } = ports.store;
  return Promise.all(stepIds.map(async (stepId): Promise<AskedStep> => {
    const { findings, attempt: visit } = checkpoint.results[stepId]!;
    const attempt = checkpoint.attempts[visit]!;
    const handler = stepHandler(workflow, stepId);
    if (handler === OWN_STEP_HANDLER) {
      return { stepId, findings, left: leftOutAt(await endOf(jobs, job, visit, attempt)) };
    }
    const { answer, exit_code: exitCode, summary = '' } = (await boundResult(jobs, job, visit, attempt))?.own ?? {};
    const text = stepOf(workflow, stepId)?.text;
    if (handler === OWN_QUESTION_HANDLER && answer === 'no' && typeof text === 'string') {
      return { stepId, question: questionOf(job, text), words: summary };
    }
    if (handler === OWN_COMMAND_HANDLER && answer === 'no') {
      return { stepId, words: summary };
    }
    if (handler === OWN_COMMAND_HANDLER && typeof exitCode === 'number') {
      return { stepId, exitCode, output: summary };
    }
    throw new FactoryError(RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE);
  }));
}

export async function unsaved(ports: WorkflowPorts, job: Job, { snapshot, checkpoint }: Pick<Recovery, 'snapshot' | 'checkpoint'>): Promise<Unsent | undefined> {
  const { workflow } = snapshot.payload;
  const fix = checkpoint === undefined ? undefined : ownStepFixOf(workflow, checkpoint);
  return fix === undefined ? undefined
    : { ...fix, asked: await askedAt(ports, job, workflow, checkpoint!, fix.asked), changes: checkpoint!.results[fix.stepId]?.findings.length ?? 0, row: rowEnd(workflow, checkpoint!, fix.stepId) };
}

// A message at a step of a row, or at a saved answer with steps left, ends the row: what its steps asked
// for goes to the Implementer in the message's own turn. The entry that the message has staged says at
// which step the job stood.
export async function rowFix(ports: WorkflowPorts, job: Job): Promise<{ content: string; fix: string } | undefined> {
  const key = journalOf(job)?.key;
  const { snapshot, checkpoint } = key === undefined ? {} : await validateRecovery(ports, job);
  const record = checkpoint?.continuations?.[key!];
  if (record?.route !== 'workflow' || !messageEntry(record) || record.intent?.iteration !== job.iteration) {
    return undefined;
  }
  const { workflow } = snapshot!.payload;
  const asked = rowEnd(workflow, checkpoint!, record.decision.source.stepId)?.asked ?? [];
  const fix = readersAfter(workflow).fix?.id;
  return asked.length === 0 || fix === undefined ? undefined : { content: rowFixText(job.iteration, await askedAt(ports, job, workflow, checkpoint!, asked)), fix };
}

const fixApplied = (job: Job): boolean => job.last_applied_fix?.n === job.iteration;

// The recovery stop at a published version whose Fix is still to come. There something that a command or
// a question of the row said can be waiting for its way to the Implementer.
export const atRowRecovery = (job: Job): boolean => job.state === 'needs_human' && job.error?.code === RECOVERY_INVALID && job.iteration > 0 && !fixApplied(job);

// Asked before a command leaves the stop: throws when the Fix of the row could no longer be made whole.
export async function checkRow(ports: WorkflowPorts, job: Job, { payload: { workflow } }: Recovery['snapshot'], checkpoint: WorkflowCheckpointV1): Promise<void> {
  const asked = ownStepFixOf(workflow, checkpoint)?.asked ?? rowEnd(workflow, checkpoint, checkpoint.position.stepId)?.asked ?? [];
  await (fixApplied(job) ? undefined : askedAt(ports, job, workflow, checkpoint, asked));
}

// These findings have no ledger entry. Include them before the user's message. At the recovery stop only
// a row with a command or a question has such a Fix.
export async function unsentFix(ports: WorkflowPorts, job: Job): Promise<string | undefined> {
  const invalidStop = atRowRecovery(job);
  if (!invalidStop && (job.state !== 'needs_human' || job.error?.code !== 'review_failed')) {
    return undefined;
  }
  const recovery = await recoveryOf(ports, job);
  const fix = recovery === undefined ? undefined : await unsaved(ports, job, recovery);
  return fix === undefined || (invalidStop && fix.row?.mixed !== true) ? undefined : unsentText(job.iteration, fix);
}
