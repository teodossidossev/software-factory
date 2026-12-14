// Back to the planner while a job waits for the User (the waiting trait of src/jobs.ts): the
// planner's read of the job's result.
// - read_job: the job's state, its stop, and one iteration's Report and reviews, each text with the
//   job's worktree and the workspace's checkout paths replaced: a real path never reaches a client.
// The planner proposes no change to a job any more (suggest_changes is gone): a
// planner-suggestion.json or planner-send.json an older factory left in a job directory is never read.
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { FactoryError } from './errors.js';
import { MAX_REPORT_BYTES } from './execution/shared.js';
import { type GateRecord, type Job, type JobState, type JobStore, type ReviewRecord, statesWith } from './jobs.js';
import { cutBuffer, type Severity } from './review.js';

export { MAX_REPORT_BYTES };

// The states in which a job waits for the User: needs_human, ready_for_human_review, handed_over.
export const WAITING_STATES: readonly JobState[] = statesWith('waiting');

// The hex SHA-256 of a message's UTF-8 bytes (the last review's Send checks the message with it).
export function noteSha256(note: string): string {
  return createHash('sha256').update(note, 'utf8').digest('hex');
}

export const waits = (state: JobState): boolean => WAITING_STATES.includes(state);

// A review or gate as read_job gives it: the verdict, the summary and the items, or the error of a
// failed run.
export type ReviewView =
  | { verdict: 'clean' | 'fix'; summary: string; items: Array<{ path: string; problem: string; expected: string; severity: Severity }> }
  | { error: string };

export interface ReadJobAnswer {
  state: JobState;
  iteration: number;
  shown_iteration: number;
  stop: { code: string; message: string } | null;
  report: string | null;
  report_truncated: boolean;
  review: ReviewView | null;
  gate: ReviewView | null;
}

// The real paths read_job hides: the job's worktree as <worktree> (as recorded, and where the
// factory puts it, worktreeDir: the record is null after Clean; each also resolved), the
// workspace's checkout as <checkout>; the longest first, so a path inside another is replaced whole.
async function pathHider(job: Job, checkout: string, worktreeDir: string | undefined): Promise<(text: string) => string> {
  const pairs: Array<[string, string]> = [[checkout, '<checkout>']];
  for (const worktree of [job.worktree, worktreeDir]) {
    if (worktree === null || worktree === undefined) {
      continue;
    }
    pairs.push([worktree, '<worktree>']);
    const real = await realpath(worktree).catch(() => undefined);
    if (real !== undefined) {
      pairs.push([real, '<worktree>']);
    }
  }
  const sorted = pairs.filter(([path]) => path !== '').sort(([a], [b]) => b.length - a.length);
  return (text) => sorted.reduce((result, [path, label]) => result.split(path).join(label), text);
}

function reviewView(record: ReviewRecord | GateRecord | undefined, hide: (text: string) => string): ReviewView | null {
  if (record === undefined) {
    return null;
  }
  if (!('verdict' in record)) {
    return { error: hide(record.error) };
  }
  return {
    verdict: record.verdict,
    summary: hide(record.summary),
    items: record.items.map((item) => ({ path: hide(item.path), problem: hide(item.problem), expected: hide(item.expected), severity: item.severity ?? 'major' })),
  };
}

// read_job: the job's state and iteration, its stop while needs_human, and one iteration's Report
// (at most MAX_REPORT_BYTES, cut on a character boundary after the paths are replaced) and reviews,
// read only from the job's directory. iteration: 1..the job's iteration, default its last; 0 when it
// has none yet. Refused: no job (job_not_found), an iteration outside the range (invalid_iteration).
// worktreeRoot: where the factory puts the jobs' worktrees (Config.worktreeRoot).
export async function readJob(
  jobs: JobStore, workspace: { name: string; readCheckout: string }, ticket: string, iteration: number | undefined, worktreeRoot: string | undefined,
): Promise<ReadJobAnswer> {
  const job = await jobs.read(workspace.name, ticket);
  if (job === undefined) {
    throw new FactoryError('job_not_found', `There is no job for ${workspace.name}/${ticket}.`);
  }
  if (iteration !== undefined && (!Number.isInteger(iteration) || iteration < 1 || iteration > job.iteration)) {
    throw new FactoryError('invalid_iteration', job.iteration === 0
      ? `The job for ${workspace.name}/${ticket} has no iteration yet.`
      : `iteration must be 1 to ${job.iteration} for ${workspace.name}/${ticket}.`);
  }
  const hide = await pathHider(job, workspace.readCheckout, worktreeRoot === undefined ? undefined : join(worktreeRoot, workspace.name, ticket));
  const shown = iteration ?? job.iteration;
  const stop = job.state === 'needs_human' && job.error !== undefined ? { code: job.error.code, message: hide(job.error.message) } : null;
  const answer: ReadJobAnswer = { state: job.state, iteration: job.iteration, shown_iteration: shown, stop, report: null, report_truncated: false, review: null, gate: null };
  if (shown === 0) {
    return answer;
  }
  let text: string | undefined;
  try {
    text = await readFile(join(jobs.iterationDir(workspace.name, ticket, shown), 'report.md'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  if (text !== undefined) {
    const bytes = Buffer.from(hide(text), 'utf8');
    answer.report_truncated = bytes.length > MAX_REPORT_BYTES;
    answer.report = answer.report_truncated ? cutBuffer(bytes, MAX_REPORT_BYTES) : bytes.toString('utf8');
  }
  answer.review = reviewView(await jobs.readReview(workspace.name, ticket, shown), hide);
  answer.gate = reviewView(await jobs.readGate(workspace.name, ticket, shown), hide);
  return answer;
}
