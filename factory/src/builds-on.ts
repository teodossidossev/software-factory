// A split Task can name a prerequisite in the same workspace with builds_on.
// Its base is the eventual merge target. It can prepare on the prerequisite's local commit.
// Submission waits for the prerequisite to merge and the part to move onto its base.
import { createHash } from 'node:crypto';
import { mergedOnTarget } from './digest-jobs.js';
import { FactoryError } from './errors.js';
import { runGit } from './git.js';
import { type Job, type JobState, JobStore } from './jobs.js';
import type { Workspace } from './registry.js';
import { ticketMerged } from './setup.js';
import { ARCHIVE_DIR, isDraft, MAX_SLICES, parseFrontMatter, readTask, TASK_DIR, taskBuildsOn, TICKET_PATTERN } from './task-file.js';

export const BUILDS_ON_STATES: readonly JobState[] = ['ready_for_human_review', 'handed_over', 'pushed'];

export function buildsOnCommit(job: Pick<Job, 'state' | 'prepared_commit'> | undefined): string | null {
  return job !== undefined && BUILDS_ON_STATES.includes(job.state) ? job.prepared_commit : null;
}

export const MOVE_STATES: readonly JobState[] = ['ready_for_human_review', 'handed_over'];

export function sitsOnPart(job: Pick<Job, 'builds_on' | 'builds_on_commit'>): boolean {
  return job.builds_on !== null && job.builds_on_commit !== null;
}

// Use the part's normal base for 'merged'. Undefined means there is no usable prerequisite yet.
export async function buildsOnPoint(jobs: JobStore, workspace: string, checkout: string, ticket: string): Promise<'merged' | { ref: string; commit: string } | undefined> {
  if (await ticketMerged(jobs, { workspace, ticket }, checkout)) {
    return 'merged';
  }
  const job = await jobs.read(workspace, ticket).catch(() => undefined);
  const commit = buildsOnCommit(job);
  return job === undefined || commit === null ? undefined : { ref: job.branch, commit };
}

export async function buildsOnTarget(checkout: string, point: { ref: string; commit: string }): Promise<{ ref: string; commit: string }> {
  if ((await runGit(checkout, ['rev-parse', '--verify', '--quiet', `${point.commit}^{commit}`])).code !== 0) {
    throw new FactoryError('base_not_found', `The prepared commit ${point.commit} (${point.ref}) is not in the checkout.`);
  }
  return point;
}

export interface PreparedPoint { ticket: string; ref: string; commit: string }

// A Task check reads this commit in place of the prerequisite Task texts.
// Return undefined if there is no usable prerequisite commit or the ticket is merged.
// Never throws. A failed lookup also returns undefined.
export async function preparedPoint(stateDir: string, workspace: Workspace, task: string): Promise<PreparedPoint | undefined> {
  const ticket = textBuildsOn(task);
  if (ticket === null || !TICKET_PATTERN.test(ticket)) {
    return undefined;
  }
  const point = await buildsOnPoint(new JobStore(stateDir), workspace.name, workspace.workCheckout, ticket).catch(() => undefined);
  return point === undefined || point === 'merged' ? undefined : { ticket, ref: point.ref, commit: point.commit };
}

// Use the nearest prerequisite's current job. A merge found only in Git counts once recorded.
// Never throws. An unreadable job is treated as absent.
export async function buildsOnHolds(stateDir: string, workspace: string, record: readonly BuildsOnRecord[] | undefined): Promise<boolean> {
  const first = record?.[0];
  if (first === undefined || first.how === 'merged') {
    return true;
  }
  const jobs = new JobStore(stateDir);
  const job = await jobs.read(workspace, first.ticket).catch(() => undefined);
  const commit = buildsOnCommit(job);
  if (first.how !== 'prepared') {
    return commit === null;
  }
  if (job === undefined || commit !== first.commit) {
    return false;
  }
  const merged = job.state === 'pushed' && ((await mergedOnTarget(jobs.eventsPath(workspace, first.ticket))) || job.mr?.state === 'merged');
  return !merged;
}

export function notReadyAtStart(ticket: string, buildsOn: string): FactoryError {
  return new FactoryError('builds_on_not_ready', `${ticket} builds on ${buildsOn}, which has no prepared commit yet: start it once ${buildsOn} is ready, or queue it.`);
}

export function completedAtStart(ticket: string, buildsOn: string): FactoryError {
  return new FactoryError('builds_on_not_ready', `${ticket} builds on ${buildsOn}, which completed without a change: change \`builds_on\`, or run ${buildsOn} again with a workflow that makes a change.`);
}

export function notReadyAtPreparation(ticket: string, buildsOn: string): FactoryError {
  return new FactoryError('builds_on_not_ready', `${ticket} builds on ${buildsOn}, which is being changed: Retry once ${buildsOn} is ready again.`);
}

export function notMerged(ticket: string, buildsOn: string): FactoryError {
  return new FactoryError('builds_on_not_merged', `${ticket} builds on ${buildsOn}, which is not merged yet: submit ${buildsOn} first.`);
}

export function notMoved(ticket: string, buildsOn: string, base: string): FactoryError {
  return new FactoryError('builds_on_not_moved', `${ticket} is still built on ${buildsOn}, which is merged: the factory moves ${ticket} onto ${base} first and tells you when it is ready to submit.`);
}

export interface ChainTask {
  ticket: string;
  // Missing or invalid Tasks have no text or hash. A draft can have both.
  text: string | null;
  // Hash the Task text as UTF-8 and store the hash in hex.
  sha256: string | null;
  archived: boolean;
  problem: 'missing' | 'invalid' | 'draft' | null;
}
export interface TaskChain { tasks: ChainTask[]; problem: 'cycle' | 'too_long' | null }

function textBuildsOn(text: string): string | null {
  const fields = parseFrontMatter(text);
  return fields === undefined ? null : taskBuildsOn(fields);
}

// Try the archive only when the active Task file is missing.
async function chainTask(workspace: Workspace, ticket: string): Promise<ChainTask> {
  const notFound = (error: unknown): boolean => error instanceof FactoryError && error.code === 'task_not_found';
  const unread = (problem: 'missing' | 'invalid'): ChainTask => ({ ticket, text: null, sha256: null, archived: false, problem });
  for (const archived of [false, true]) {
    let text: string;
    try {
      text = await readTask(workspace, ticket, archived);
    } catch (error) {
      if (notFound(error)) {
        continue;
      }
      return unread('invalid');
    }
    const sha256 = createHash('sha256').update(text, 'utf8').digest('hex');
    return { ticket, text, sha256, archived, problem: isDraft(text) ? 'draft' : null };
  }
  return unread('missing');
}

// The nearest prerequisite comes first. An unusable Task ends the walk with its problem recorded.
// Never throws. A failed Task read is recorded on that prerequisite.
export async function buildsOnChain(workspace: Workspace, ticket: string, task: string): Promise<TaskChain> {
  const tasks: ChainTask[] = [];
  let text = task;
  for (;;) {
    const next = textBuildsOn(text);
    if (next === null) {
      return { tasks, problem: null };
    }
    if (next === ticket || tasks.some((item) => item.ticket === next)) {
      return { tasks, problem: 'cycle' };
    }
    if (tasks.length >= MAX_SLICES) {
      return { tasks, problem: 'too_long' };
    }
    const item: ChainTask = TICKET_PATTERN.test(next)
      ? await chainTask(workspace, next).catch((): ChainTask => ({ ticket: next, text: null, sha256: null, archived: false, problem: 'invalid' }))
      : { ticket: next, text: null, sha256: null, archived: false, problem: 'invalid' };
    tasks.push(item);
    if (item.problem !== null || item.text === null) {
      return { tasks, problem: null };
    }
    text = item.text;
  }
}

// These lines are part of the Task check hash input.
export function chainLines(chain: TaskChain): string[] {
  return [
    ...chain.tasks.map((item) => `builds_on ${item.ticket}:${item.sha256 ?? item.problem}`),
    ...(chain.problem === null ? [] : [`builds_on:${chain.problem}`]),
  ];
}

// The cap counts UTF-8 bytes of Task text after trimming trailing whitespace.
export const MAX_BUILDS_ON_BYTES = 128 * 1024;
// Null text means the Task exceeded the remaining prompt budget.
export type CheckChain = Array<{ ticket: string; path: string; text: string | null }>;
export type BuildsOnRecord =
  | { ticket: string; sha256: string | null; how: 'sent' | 'left_out' | 'merged' }
  | { ticket: string; sha256: string | null; how: 'prepared'; commit: string };

// A merged prerequisite covers the rest of the chain because its code is in the base.
// Send whole Task texts and try later ones when a Task exceeds the remaining budget.
// Never throws. Return an error message for an unusable chain.
export async function checkChain(
  stateDir: string, workspace: Workspace, ticket: string, chain: TaskChain, maxBytes = MAX_BUILDS_ON_BYTES,
): Promise<{ chain: CheckChain; record: BuildsOnRecord[] } | { error: string }> {
  const jobs = new JobStore(stateDir);
  const sent: CheckChain = [];
  const record: BuildsOnRecord[] = [];
  let total = 0;
  for (const [index, item] of chain.tasks.entries()) {
    if (await ticketMerged(jobs, { workspace: workspace.name, ticket: item.ticket }, workspace.workCheckout).catch(() => false)) {
      record.push(...chain.tasks.slice(index).map((merged): BuildsOnRecord => ({ ticket: merged.ticket, sha256: merged.sha256, how: 'merged' })));
      return { chain: sent, record };
    }
    if (item.problem === 'missing') {
      return { error: `${ticket} builds on ${item.ticket}, which has no Task file.` };
    }
    if (item.problem === 'invalid' || item.text === null) {
      return { error: `${ticket} builds on ${item.ticket}, whose Task file is not valid.` };
    }
    if (item.problem === 'draft') {
      return { error: `${ticket} builds on ${item.ticket}, whose Task file is still the skeleton.` };
    }
    const path = item.archived ? `${TASK_DIR}/${ARCHIVE_DIR}/${item.ticket}.md` : `${TASK_DIR}/${item.ticket}.md`;
    const bytes = Buffer.byteLength(item.text.trimEnd(), 'utf8');
    if (total + bytes <= maxBytes) {
      total += bytes;
      sent.push({ ticket: item.ticket, path, text: item.text });
      record.push({ ticket: item.ticket, sha256: item.sha256, how: 'sent' });
    } else {
      sent.push({ ticket: item.ticket, path, text: null });
      record.push({ ticket: item.ticket, sha256: item.sha256, how: 'left_out' });
    }
  }
  if (chain.problem === 'cycle') {
    return { error: `The builds_on chain of ${ticket} comes back to a ticket it already holds: ${[ticket, ...chain.tasks.map((item) => item.ticket)].join(' → ')}.` };
  }
  if (chain.problem === 'too_long') {
    return { error: `The builds_on chain of ${ticket} is longer than ${MAX_SLICES} Tasks.` };
  }
  return { chain: sent, record };
}
