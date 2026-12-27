// What a visit of an own step left, read from the saved result that its attempt is bound to.
import type { Job, JobStore } from '../jobs.js';
import { readBoundResult } from '../review-result-store.js';
import type { ReviewResult } from '../review-results.js';
import type { AttemptRecord, WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { own } from '../workflow-conditions.js';
import { answersVisit } from './workflow-gate-reads.js';

// A binding proves an answer only as far as the same result would answer the visit unbound.
export async function boundResult(jobs: JobStore, job: Job, visit: string, attempt: AttemptRecord): Promise<ReviewResult | undefined> {
  const { stepId, adapterAttempt, resultRef, own_launch: launch } = attempt;
  const result = resultRef === undefined ? undefined : await readBoundResult(jobs.dir(job.workspace, job.ticket), resultRef);
  return result?.step === 'skill' && result.step_id === stepId && result.iteration === (launch?.iteration ?? job.iteration) && result.attempt === adapterAttempt
    && answersVisit(result, attempt, visit) ? result : undefined;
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
// or its file cannot be read any more, the step's name and status are left.
export interface StepLeft { step: string; status: ReviewResult['status']; saved: ReviewResult | undefined }

interface Comment { path: string | null; line: number | null; text: string }
interface EarlierStep {
  step: string;
  status: ReviewResult['status'];
  exit_code?: number | null;
  answer?: 'yes' | 'no';
  error?: string;
  // null when it found no place, or is lost.
  summary: string | null;
  comments: Comment[];
  comments_left_out?: number;
}

// Without a "<", no saved word can end the block of the prompt that holds this text.
const json = (value: unknown): string => JSON.stringify(value).replaceAll('<', '\\u003c');

// The entry without its texts, with every comment left out.
function bare({ step, status, saved }: StepLeft): EarlierStep {
  const { exit_code: code, answer, left_out: dropped = 0 } = saved?.own ?? {};
  const all = dropped + (saved?.findings.length ?? 0);
  return { step, status, ...(code === undefined ? {} : { exit_code: code }), ...(answer === undefined ? {} : { answer }), summary: null, comments: [], ...(all === 0 ? {} : { comments_left_out: all }) };
}

// The steps come oldest first. The newest ones take the room first, all for their entries and then
// each for its texts.
export function stepResultsText(steps: readonly StepLeft[]): string {
  let room = MAX_STEP_RESULTS_BYTES - 2;
  const fits = (value: unknown): boolean => {
    const size = Buffer.byteLength(json(value)) + 1;
    if (size > room) {
      return false;
    }
    room -= size;
    return true;
  };
  const newest = steps.toReversed();
  const over = newest.findIndex((step) => !fits(bare(step)));
  return json(newest.slice(0, over === -1 ? newest.length : over).map((step): EarlierStep => {
    const { comments_left_out: all = 0, ...entry } = bare(step);
    const { error = null, summary: text } = step.saved?.own ?? {};
    const failure = error !== null && fits({ error }) ? { error } : {};
    const summary = text !== undefined && fits(text) ? text : null;
    // The first comment without room ends them, so none is missing in between.
    const written = (step.saved?.findings ?? []).map(({ path, line, text: said }): Comment => ({ path, line, text: said }));
    const end = written.findIndex((comment) => !fits(comment));
    const comments = written.slice(0, end === -1 ? written.length : end);
    return { ...entry, ...failure, summary, comments, ...(all === comments.length ? {} : { comments_left_out: all - comments.length }) };
  }).toReversed());
}
