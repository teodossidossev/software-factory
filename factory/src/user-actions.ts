// Records text-free user_action events for the Goals page. These records only observe actions.
// Record a Say after its prompt is sent and a Settle after the ledger is written.
// Recording never throws on an append failure. Log it and try to mark the counts as partial.
// Journaled events keep a saved record and are deduplicated by their tags on replay.
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { sayScope } from './runner.js';
import { join } from 'node:path';
import { journaledEvent, planEvent } from './execution/continuation-journal.js';
import type { EventRecord } from './job-events.js';
import { type Job, type JobStore, now } from './jobs.js';
import type { LedgerEntry } from './ledger.js';
import { IMPLEMENTER_QUESTION } from './question-stop.js';

type Appender = Pick<JobStore, 'appendEvent' | 'dir'>;

// Each line holds the action and time of a failed append, without user text.
export const USER_ACTION_GAP_FILE = 'user-actions-gap.jsonl';

export const userActionGapLine = (workspace: string, ticket: string, action: 'say' | 'settle'): string =>
  `user actions: ${workspace}/${ticket}: ${action}: the action could not be recorded; it went on all the same`;

export const userActionUnmarkedLine = (workspace: string, ticket: string, action: 'say' | 'settle'): string =>
  `user actions: ${workspace}/${ticket}: ${action}: the gap could not be marked; the Goals page counts this job's actions as complete`;

// Do not follow links when opening the gap file.
async function markGap(jobs: Appender, workspace: string, ticket: string, action: 'say' | 'settle', ts: string): Promise<void> {
  const handle = await open(join(jobs.dir(workspace, ticket), USER_ACTION_GAP_FILE), constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
  try {
    if (!(await handle.stat()).isFile()) {
      throw new Error('the gap file is not a regular file');
    }
    await handle.appendFile(`${JSON.stringify({ ts, action })}\n`);
  } finally {
    await handle.close();
  }
}

async function append(jobs: Appender, workspace: string, ticket: string, action: 'say' | 'settle', ts: string, write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch { // append failed: mark a gap and leave the action in effect
    console.error(userActionGapLine(workspace, ticket, action));
    await markGap(jobs, workspace, ticket, action, ts).catch(() => console.error(userActionUnmarkedLine(workspace, ticket, action)));
  }
}

// Pass the locked job snapshot from before the Say to link the question it answered.
// Use the state change's timestamp, if any, to match the decision row.
// A readable event log lets a held Say deduplicate by queue request ID.
export async function recordSay(jobs: Appender, workspace: string, ticket: string, iteration: number, at?: string, stopped?: Pick<Job, 'state' | 'error' | 'updated_at' | 'iteration'>): Promise<void> {
  const record = sayRecord(iteration, at, stopped);
  if (record.request !== undefined && (await recorded(jobs, workspace, ticket, record.request))) {
    return;
  }
  return append(jobs, workspace, ticket, 'say', record.ts, () => journaledEvent(jobs, { workspace, ticket }, 'user_action/say', () => record));
}

async function recorded(jobs: Appender, workspace: string, ticket: string, request: string): Promise<boolean> {
  return (await readFile(join(jobs.dir(workspace, ticket), 'events.jsonl'), 'utf8').catch(() => '')).split('\n').some((line) => {
    try {
      const event = JSON.parse(line) as { type?: unknown; action?: unknown; request?: unknown };
      return event.type === 'user_action' && event.action === 'say' && event.request === request;
    } catch { // a cut line records nothing
      return false;
    }
  });
}

// Stage the exact Say record before sending the message so recovery can append it after a crash.
// Outside a journal, this is a no-op.
export function planSay(workspace: string, ticket: string, iteration: number, at?: string, stopped?: Pick<Job, 'state' | 'error' | 'updated_at' | 'iteration'>): Promise<void> {
  return planEvent({ workspace, ticket }, 'user_action/say', () => sayRecord(iteration, at, stopped));
}

function sayRecord(iteration: number, at: string | undefined, stopped: Pick<Job, 'state' | 'error' | 'updated_at' | 'iteration'> | undefined): EventRecord & { request?: string } {
  const answered = stopped !== undefined && stopped.state === 'needs_human' && stopped.error?.code === IMPLEMENTER_QUESTION;
  const request = sayScope.getStore();
  return {
    ts: at ?? now(), iteration, type: 'user_action', action: 'say', ...(answered ? { question_stop: { ts: stopped.updated_at, iteration: stopped.iteration } } : {}), ...(request !== undefined ? { request } : {}),
  };
}

// Record from the written ledger and use its settlement time so Goals can match it.
export function recordSettle(jobs: Appender, workspace: string, ticket: string, iteration: number, ledger: readonly LedgerEntry[], id: string): Promise<void> {
  const settled = ledger.find((entry) => entry.id === id)?.settled ?? null;
  if (settled === null) {
    return Promise.resolve();
  }
  return append(jobs, workspace, ticket, 'settle', settled.at, () => journaledEvent(jobs, { workspace, ticket }, `user_action/settle/${id}`, () => ({ ts: settled.at, iteration, type: 'user_action', action: 'settle', id, decision: settled.decision })));
}

function recordedOffers(text: string): Set<string> {
  const offers = new Set<string>();
  for (const line of text.split('\n')) {
    if (!line.includes('"offer_id"')) {
      continue;
    }
    try {
      const record: unknown = JSON.parse(line);
      if (typeof record === 'object' && record !== null && 'type' in record && record.type === 'user_action' && 'action' in record && record.action === 'settle' && 'offer_id' in record && typeof record.offer_id === 'string') {
        offers.add(record.offer_id);
      }
    } catch { // a torn line records nothing
    }
  }
  return offers;
}

// Hold the job lock. Use the written ledger to recover one event per offer after a crash.
// Use the ledger's settlement time so Goals can match it.
// A missing log is empty. On other read errors, mark gaps and skip appends to avoid duplicates.
export async function recordBatchSettles(jobs: Appender & Pick<JobStore, 'eventsPath'>, workspace: string, ticket: string, iteration: number, ledger: readonly LedgerEntry[]): Promise<void> {
  const batches = new Map<string, string>();
  for (const entry of ledger) {
    const offer = entry.settled?.batch?.offer_id;
    if (offer !== undefined && !batches.has(offer)) {
      batches.set(offer, entry.settled!.at);
    }
  }
  if (batches.size === 0) {
    return;
  }
  let recorded: Set<string>;
  try {
    recorded = recordedOffers(await readFile(jobs.eventsPath(workspace, ticket), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      for (const at of batches.values()) {
        await append(jobs, workspace, ticket, 'settle', at, () => Promise.reject(error));
      }
      return;
    }
    recorded = new Set();
  }
  for (const [offerId, at] of batches) {
    if (!recorded.has(offerId)) {
      await append(jobs, workspace, ticket, 'settle', at, () => jobs.appendEvent(workspace, ticket, { ts: at, iteration, type: 'user_action', action: 'settle', offer_id: offerId }));
    }
  }
}
