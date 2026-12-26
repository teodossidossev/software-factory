// Read a job's result for the planner. Mask the supplied checkout and known worktree paths.
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { FactoryError } from './errors.js';
import { MAX_REPORT_BYTES } from './execution/shared.js';
import { type GateRecord, type Job, type JobState, type JobStore, type ReviewRecord, statesWith } from './jobs.js';
import { cutBuffer, type Severity } from './review.js';

export { MAX_REPORT_BYTES };

export const WAITING_STATES: readonly JobState[] = statesWith('waiting');

export function noteSha256(note: string): string {
  return createHash('sha256').update(note, 'utf8').digest('hex');
}

export const waits = (state: JobState): boolean => WAITING_STATES.includes(state);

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

// Use the configured worktree path too because Clean clears the recorded path.
// Replace longer paths first so a nested path is masked whole.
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

// An omitted iteration selects the latest, or zero before the first iteration.
// Mask paths before capping the Report on a UTF-8 character boundary.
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
