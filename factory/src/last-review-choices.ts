// Show advisory review comments and save the user's choices in each iteration directory.
// Send and Dismiss share a per-job lock within the service.
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import * as z from 'zod/v4';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';
import type { Job, JobStore } from './jobs.js';
import type { CommentKind, LastReviewComment, LastReviewRecord } from './last-review.js';
import { noteSha256, waits } from './planner.js';
import { MAX_USER_MESSAGE_CHARS } from './prompts.js';
import { oneLine } from './review.js';
import { orderedSubset } from './workflow-decision-policy.js';
import { DECISION_REQUESTED } from './stops.js';

export const CHOICES_FILE = 'last-review-choices.json';
// The runner reads this marker during Send to catch a changed state or iteration.
export const SENDING_FILE = 'last-review-send.json';

export interface LastReviewView {
  iteration: number;
  summary: string | null;
  comments: LastReviewComment[];
  sent: number;
  dismissed: number;
  error: string | null;
  timed_out: boolean;
  ended_at: string;
}

type ChoicesJobs = Pick<JobStore, 'dir' | 'iterationDir' | 'readLastReview'>;

const SHA256 = /^[0-9a-f]{64}$/;
const choice = z.strictObject({ id: z.string(), at: z.iso.datetime() });
const choicesSchema = z.strictObject({ sent: z.array(choice), dismissed: z.array(choice) });
type Choices = z.output<typeof choicesSchema>;
const sendingSchema = z.strictObject({ sha256: z.string().regex(SHA256), iteration: z.number().int().min(1) });
type SendingRecord = z.output<typeof sendingSchema>;

const choicesPath = (jobs: Pick<JobStore, 'iterationDir'>, workspace: string, ticket: string, iteration: number): string =>
  join(jobs.iterationDir(workspace, ticket, iteration), CHOICES_FILE);
const sendingPath = (jobs: Pick<JobStore, 'dir'>, workspace: string, ticket: string): string => join(jobs.dir(workspace, ticket), SENDING_FILE);

const pending = new Map<string, Promise<unknown>>();

function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
  const result = (pending.get(key) ?? Promise.resolve()).then(work, work);
  const tail = result.catch(() => undefined);
  pending.set(key, tail);
  void tail.then(() => {
    if (pending.get(key) === tail) {
      pending.delete(key);
    }
  });
  return result;
}

async function readJson(path: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch { // Invalid JSON counts as an absent record.
    return undefined;
  }
}

// Missing, unreadable or invalid choices count as empty so the review can still be shown.
async function readChoices(jobs: Pick<JobStore, 'iterationDir'>, workspace: string, ticket: string, iteration: number): Promise<Choices> {
  let data: unknown;
  try {
    data = await readJson(choicesPath(jobs, workspace, ticket, iteration));
  } catch (error) {
    console.error(`The last review's choices of ${workspace}/${ticket} at iteration ${iteration} cannot be read: ${(error as Error).message}`);
  }
  const parsed = choicesSchema.safeParse(data);
  return parsed.success ? parsed.data : { sent: [], dismissed: [] };
}

// An unreadable or malformed review is logged and hidden.
async function readRecord(jobs: Pick<JobStore, 'readLastReview'>, job: Job): Promise<LastReviewRecord | undefined> {
  let record: LastReviewRecord | undefined;
  try {
    record = await jobs.readLastReview(job.workspace, job.ticket, job.iteration);
  } catch (error) {
    console.error(`The last review of ${job.workspace}/${job.ticket} at iteration ${job.iteration} cannot be read: ${(error as Error).message}`);
    return undefined;
  }
  if (record === undefined) {
    return undefined;
  }
  const shaped = typeof record === 'object' && record !== null && typeof record.ended_at === 'string'
    && ('error' in record ? typeof record.error === 'string' : Array.isArray(record.comments) && typeof record.summary === 'string');
  if (!shaped) {
    console.error(`The last review of ${job.workspace}/${job.ticket} at iteration ${job.iteration} is not a last review's record.`);
    return undefined;
  }
  return record;
}

// A pending workflow decision hides the review and prevents actions on its comments.
export async function shownLastReview(jobs: Pick<JobStore, 'iterationDir' | 'readLastReview'>, job: Job): Promise<LastReviewView | null> {
  if (!waits(job.state) || job.iteration < 1 || job.error?.code === DECISION_REQUESTED) {
    return null;
  }
  const record = await readRecord(jobs, job);
  if (record === undefined) {
    return null;
  }
  if ('error' in record) {
    return { iteration: job.iteration, summary: null, comments: [], sent: 0, dismissed: 0, error: record.error, timed_out: record.timed_out === true, ended_at: record.ended_at };
  }
  const choices = await readChoices(jobs, job.workspace, job.ticket, job.iteration);
  const sent = new Set(choices.sent.map((item) => item.id));
  const dismissed = new Set(choices.dismissed.map((item) => item.id));
  return {
    iteration: job.iteration,
    summary: record.summary,
    comments: record.comments.filter((item) => !sent.has(item.id) && !dismissed.has(item.id)),
    sent: record.comments.filter((item) => sent.has(item.id)).length,
    dismissed: record.comments.filter((item) => !sent.has(item.id) && dismissed.has(item.id)).length,
    error: null,
    timed_out: false,
    ended_at: record.ended_at,
  };
}

export function lastReviewCount(view: LastReviewView | null): { comments: number } | null {
  return view === null ? null : { comments: view.comments.length };
}

// Count pending comments even when the job has moved past a state that shows the review.
// These comments are for factory users only and stay out of the merge request.
export async function pendingReviewComments(jobs: Pick<JobStore, 'iterationDir' | 'readLastReview'>, job: Job): Promise<number> {
  if (job.iteration < 1) {
    return 0;
  }
  const record = await readRecord(jobs, job);
  if (record === undefined || 'error' in record) {
    return 0;
  }
  const choices = await readChoices(jobs, job.workspace, job.ticket, job.iteration);
  const chosenIds = new Set([...choices.sent, ...choices.dismissed].map((item) => item.id));
  return record.comments.filter((item) => !chosenIds.has(item.id)).length;
}

const KIND_WORDS: Record<CommentKind, string> = { change: 'change', question: 'question', follow_up: 'follow-up' };

export function lastReviewMessage(iteration: number, comments: LastReviewComment[]): string {
  const lines = comments.map((item) => `- \`${oneLine(item.path)}:${item.line}\` (${KIND_WORDS[item.kind]}): ${oneLine(item.text)}`);
  return [`From the last review of iteration ${iteration}:`, ...lines].join('\n');
}

// The published result carries redacted text. A missing or withheld location is null.
export interface TriageComment {
  id: string;
  text: string;
  path: string | null;
  line: number | null;
}

export const commentKind = (text: string): CommentKind | null => (/^\[(change|question|follow_up)\] /u.exec(text)?.[1] as CommentKind | undefined) ?? null;

export function formatLastReviewTriageFix(iteration: number, comments: readonly TriageComment[]): string {
  const place = (item: TriageComment): string => (item.path === null ? '' : ` \`${oneLine(item.path)}${item.line === null ? '' : `:${item.line}`}\``);
  return [`From the last review of iteration ${iteration}:`, ...comments.map((item) => `- ${item.id}${place(item)}: ${oneLine(item.text)}`)].join('\n');
}

// The user-message limit is measured in UTF-16 code units.
export function triageFixText(iteration: number, comments: readonly TriageComment[]): { ok: true; text: string } | { ok: false; length: number } {
  const text = formatLastReviewTriageFix(iteration, comments);
  return text.length > MAX_USER_MESSAGE_CHARS ? { ok: false, length: text.length } : { ok: true, text };
}

export const LAST_REVIEW_STATUS: Readonly<Record<string, number>> = { review_changed: 409 };

// Send supplies the complete set of shown IDs so it cannot dismiss comments the page never saw.
async function chosen(jobs: ChoicesJobs, workspace: string, ticket: string, iteration: number, ids: string[], job: Job, pageIds?: readonly string[]): Promise<LastReviewComment[]> {
  const view = await shownLastReview(jobs, job);
  if (view === null || view.iteration !== iteration) {
    throw new FactoryError('review_changed', `The job for ${workspace}/${ticket} shows no comments of a last review at iteration ${iteration}: reload the page.`);
  }
  const page = new Set(pageIds);
  if (pageIds !== undefined && (page.size !== pageIds.length || ids.some((id) => !page.has(id)) || page.size !== view.comments.length || view.comments.some((item) => !page.has(item.id)))) {
    throw new FactoryError('review_changed', `The last review of ${workspace}/${ticket} at iteration ${iteration} shows other comments than the page did: reload the page.`);
  }
  const picked = orderedSubset(view.comments.map((item) => item.id), ids);
  if (!picked.ok) {
    throw new FactoryError('invalid_content', picked.reason === 'empty' ? 'Choose at least one comment.' : `${picked.id ?? 'A comment'} is not a comment the page can send: it was sent, dismissed or is not of this review.`);
  }
  return view.comments.filter((item) => picked.ids.includes(item.id));
}

async function recordChoices(jobs: ChoicesJobs, workspace: string, ticket: string, iteration: number, added: Partial<Record<keyof Choices, string[]>>): Promise<void> {
  const choices = await readChoices(jobs, workspace, ticket, iteration);
  const at = new Date().toISOString();
  for (const choice of ['sent', 'dismissed'] as const) {
    choices[choice] = [...choices[choice], ...(added[choice] ?? []).map((id) => ({ id, at }))];
  }
  await writeFileAtomic(choicesPath(jobs, workspace, ticket, iteration), Buffer.from(`${JSON.stringify(choices, null, 2)}\n`, 'utf8'));
}

// After Send succeeds, mark selected comments sent and the other shown comments dismissed.
// Save both choices in one write while Dismiss waits for the job lock.
export function sendShownComments<T>(
  jobs: ChoicesJobs, workspace: string, ticket: string, iteration: number, picked: { ids: string[]; shownIds: string[] }, job: () => Promise<Job>, send: (message: string) => Promise<T>,
): Promise<T> {
  return serialized(jobs.dir(workspace, ticket), async () => {
    const now = await job();
    const { ids, shownIds } = picked;
    const comments = await chosen(jobs, workspace, ticket, iteration, ids, now, shownIds);
    const message = lastReviewMessage(iteration, comments);
    if (message.length > MAX_USER_MESSAGE_CHARS) {
      throw new FactoryError('invalid_content', `The chosen comments make a message of ${message.length} characters, at most ${MAX_USER_MESSAGE_CHARS}: send fewer at once.`);
    }
    // The runner rechecks the job when it receives this message (checkLastReviewSend).
    const sending = sendingPath(jobs, workspace, ticket);
    const sendingRecord: SendingRecord = { sha256: noteSha256(message), iteration };
    await writeFileAtomic(sending, Buffer.from(`${JSON.stringify(sendingRecord)}\n`, 'utf8'));
    let answer: T;
    try {
      answer = await send(message);
    } finally {
      await rm(sending, { force: true });
    }
    await recordChoices(jobs, workspace, ticket, iteration, { sent: comments.map((item) => item.id), dismissed: shownIds.filter((id) => !ids.includes(id)) });
    return answer;
  });
}

// The pending-decision check runs before removing a marker left by an interrupted Send.
export function dismissShownComments(
  jobs: ChoicesJobs, workspace: string, ticket: string, iteration: number, ids: string[], job: () => Promise<Job>, check: () => Promise<void> = async () => undefined,
): Promise<{ dismissed: number }> {
  return serialized(jobs.dir(workspace, ticket), async () => {
    await check();
    await rm(sendingPath(jobs, workspace, ticket), { force: true });
    const comments = await chosen(jobs, workspace, ticket, iteration, ids, await job());
    await recordChoices(jobs, workspace, ticket, iteration, { dismissed: comments.map((item) => item.id) });
    return { dismissed: comments.length };
  });
}

// Apply the iteration and waiting-state check only to the message identified by the marker.
export async function checkLastReviewSend(jobs: Pick<JobStore, 'dir'>, job: Job, message: string): Promise<void> {
  const sending = sendingSchema.safeParse(await readJson(sendingPath(jobs, job.workspace, job.ticket)));
  if (!sending.success || sending.data.sha256 !== noteSha256(message)) {
    return;
  }
  if (!waits(job.state) || job.iteration !== sending.data.iteration) {
    throw new FactoryError('invalid_state', `The job for ${job.workspace}/${job.ticket} is ${job.state} at iteration ${job.iteration}: it no longer waits for you at the iteration of the last review; the comments were not sent.`);
  }
}
