// What a visit of an own step left, read from the saved result that its attempt is bound to.
import { dirname } from 'node:path';
import type { Job, JobStore } from '../jobs.js';
import { fileNames, OwnFileInputError, type OwnFileName, type OwnFileSource } from '../own-files.js';
import { Redactor } from '../redact.js';
import { readBoundResult } from '../review-result-store.js';
import type { ReviewResult } from '../review-results.js';
import type { AttemptRecord, CapAnswer, WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { own } from '../workflow-conditions.js';
import { questionLine } from '../workflow-own.js';
import { OWN_QUESTION_HANDLER } from '../workflow-schema.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { stepHandler } from './workflow-dispatch-adapters.js';
import { answersVisit, type Declaration, ownEndFits } from './workflow-gate-reads.js';
import { stepOf } from './workflow-hooks.js';

// A binding proves an answer only as far as the same result would answer the visit unbound. Whether
// it is a judgement, the binding's mark and the saved count must both say. The folder is another one
// for an archived run.
export async function boundResult(jobs: JobStore, job: Job, visit: string, attempt: AttemptRecord, folder: string = jobs.dir(job.workspace, job.ticket)): Promise<ReviewResult | undefined> {
  const { stepId, adapterAttempt, resultRef, own_launch: launch } = attempt;
  const result = resultRef === undefined ? undefined : await readBoundResult(folder, resultRef);
  return result?.step === 'skill' && result.step_id === stepId && result.iteration === (launch?.iteration ?? job.iteration) && result.attempt === adapterAttempt
    && (result.own?.changes_requested !== undefined) === (attempt.judged === true) && answersVisit(result, attempt, visit) ? result : undefined;
}

// The latest result of each step, by the step's ID. One that cannot be read is left out.
export async function latestResults(jobs: JobStore, job: Job, { attempts, results }: Pick<WorkflowCheckpointV1, 'attempts' | 'results'>): Promise<ReadonlyMap<string, ReviewResult>> {
  const latest = new Map<string, ReviewResult>();
  for (const [visit, attempt] of Object.entries(attempts)) {
    const saved = own(results, attempt.stepId)?.attempt === visit ? await boundResult(jobs, job, visit, attempt) : undefined;
    if (saved !== undefined) {
      latest.set(attempt.stepId, saved);
    }
  }
  return latest;
}

// What the steps of a workspace's own workflow left for the one that runs next: the latest result of
// each, oldest first, as the JSON text that a skill reads in its prompt and a command in
// SF_STEP_RESULTS. The saved texts are redacted already.
export const STEP_RESULTS_ENV = 'SF_STEP_RESULTS';
// One variable of the environment can hold 128 KiB.
export const MAX_STEP_RESULTS_BYTES = 64 * 1024;

// The latest result of a step in the checkpoint, with what its visit saved. Where nothing was saved,
// or its file cannot be read any more, the step's name and status are left. writes says that the
// workflow names files for the step, and judged that its visit asked for changes. capAnswer is what a
// person answered when that visit had used up its failure edge. It changes nothing of the result.
// question is what a person was asked, as the stop shows it, where their answer was saved.
export interface StepLeft { step: string; status: ReviewResult['status']; saved: ReviewResult | undefined; question?: string; resultPath?: string; writes?: boolean; judged?: boolean; capAnswer?: CapAnswer }

// Retry takes away the result of the step that runs again. A visit that was skipped leaves it.
export async function earlierSteps(jobs: JobStore, job: Job, workflow: EffectiveWorkflow, { attempts, results }: Pick<WorkflowCheckpointV1, 'attempts' | 'results'>): Promise<StepLeft[]> {
  const left: StepLeft[] = [];
  for (const [visit, attempt] of Object.entries(attempts)) {
    const step = attempt.stepId;
    const result = results[step];
    if (result?.attempt !== visit || result.status === 'skipped') continue;
    const node = stepOf(workflow, step);
    const declaration: Declaration = node ?? {};
    const handler = stepHandler(workflow, step);
    const read = await boundResult(jobs, job, visit, attempt);
    const saved = ownEndFits(handler, declaration, read?.own) ? read : undefined;
    const asked = handler === OWN_QUESTION_HANDLER && saved !== undefined && typeof node?.text === 'string' ? questionLine(node.text, new Redactor({ cwd: job.worktree ?? '' })) : undefined;
    left.push({ step, status: result.status, saved, ...(asked === undefined ? {} : { question: asked }), resultPath: attempt.resultRef?.path, writes: declaration.files !== undefined, judged: attempt.judged === true, ...(attempt.cap_answer === undefined ? {} : { capAnswer: attempt.cap_answer }) });
  }
  return left;
}

// Only a saved result knows the files of its step. A pass or a judgement that lost it may have left
// some, so a later step is not started without them.
export function earlierFileSources(steps: readonly StepLeft[]): OwnFileSource[] {
  return steps.flatMap(({ step, status, saved, resultPath, writes, judged }) => {
    if (saved === undefined && writes === true && (status === 'pass' || judged === true)) {
      throw new OwnFileInputError(`The result of the step ${step}, which lists its files, is missing or was changed.`);
    }
    if (saved?.own?.files === undefined || resultPath === undefined) return [];
    return [{ step, folder: dirname(resultPath), session: saved.attempt, files: saved.own.files }];
  });
}

interface Comment { path: string | null; line: number | null; text: string }
interface EarlierStep {
  step: string;
  status: ReviewResult['status'];
  exit_code?: number | null;
  question?: string;
  answer?: 'yes' | 'no';
  error?: string;
  files?: OwnFileName[];
  // null when it found no place, or is lost.
  summary: string | null;
  // The text is absent when it found no place.
  cap_answer?: { answer: CapAnswer['answer']; text?: string };
  comments: Comment[];
  comments_left_out?: number;
}

// Without a "<", no saved word can end the block of the prompt that holds this text.
export const json = (value: unknown): string => JSON.stringify(value).replaceAll('<', '\\u003c');

const bytes = (value: unknown): number => Buffer.byteLength(json(value));

type Texts = Pick<EarlierStep, 'error' | 'summary' | 'cap_answer' | 'comments'>;

// The entry with these of its texts; the comments that are not among them are counted.
function entryOf({ step, status, saved, question }: StepLeft, { error, summary, cap_answer: capAnswer, comments }: Texts): EarlierStep {
  const { exit_code: code, answer, files, left_out: dropped = 0 } = saved?.own ?? {};
  const out = dropped + (saved?.findings.length ?? 0) - comments.length;
  return {
    step, status, ...(code === undefined ? {} : { exit_code: code }), ...(question === undefined ? {} : { question }), ...(answer === undefined ? {} : { answer }),
    ...(files === undefined ? {} : { files: fileNames(files) }), ...(error === undefined ? {} : { error }), summary, ...(capAnswer === undefined ? {} : { cap_answer: capAnswer }), comments, ...(out === 0 ? {} : { comments_left_out: out }),
  };
}

// The entry before its texts. A summary that is no longer than the null in its place, such as an
// empty one, needs no room and stands from the start. So does what a person chose at the step's cap. A
// question and its answer belong to the entry, so neither is ever left out alone.
function bare(left: StepLeft): EarlierStep {
  const summary = left.saved?.own?.summary ?? null;
  return entryOf(left, { summary: bytes(summary) <= bytes(null) ? summary : null, ...(left.capAnswer === undefined ? {} : { cap_answer: { answer: left.capAnswer.answer } }), comments: [] });
}

// The steps come oldest first. The newest ones take the room first, all for their entries and then
// each for its texts. A text takes the bytes by which its entry grows.
export function stepResultsText(steps: readonly StepLeft[]): string {
  // Two brackets, and a comma for each entry but one.
  let room = MAX_STEP_RESULTS_BYTES - 1;
  const fits = (size: number): boolean => {
    if (size > room) {
      return false;
    }
    room -= size;
    return true;
  };
  const newest = steps.toReversed();
  const over = newest.findIndex((left) => !fits(bytes(bare(left)) + 1));
  return json(newest.slice(0, over === -1 ? newest.length : over).map((left): EarlierStep => {
    let entry = bare(left);
    const add = (text: Partial<Texts>): boolean => {
      const grown = entryOf(left, { ...entry, ...text });
      if (!fits(bytes(grown) - bytes(entry))) {
        return false;
      }
      entry = grown;
      return true;
    };
    const { error = null, summary = null } = left.saved?.own ?? {};
    if (error !== null) {
      add({ error });
    }
    add({ summary });
    if (left.capAnswer !== undefined) {
      add({ cap_answer: { answer: left.capAnswer.answer, text: left.capAnswer.text } });
    }
    // The first comment without room ends them, so none is missing in between.
    for (const { path, line, text } of left.saved?.findings ?? []) {
      if (!add({ comments: [...entry.comments, { path, line, text }] })) {
        break;
      }
    }
    return entry;
  }).toReversed());
}
