// The user's own actions in a job's events.jsonl, as user_action events without any text (the
// Goals page counts them, src/goals.ts): a Say once its prompt was sent (sf say, a suggestion's or
// the last review's Send, a Resume with a message; a quick fix records quick_fix instead), at the
// time of the state change it made (its decision row's, which matches it to a legacy count of that
// change) or, in the same state, now, linked to the Implementer's question it answered
// (question_stop); and a Settle once the ledger holds it, with the entry's id and
// decision at the settlement's own time (its settled.at, which matches it to the ledger), or for a
// batch of a stop's findings one Settle with the batch's offer instead of the entries' ids, once
// across the batch's recovery (recordBatchSettles). Never
// throws: a failed append is logged as one fixed line with the job's identity, the action it records
// goes on, and the job's USER_ACTION_GAP_FILE is created so the Goals page counts its actions as
// partial (a second fixed line when even that fails). Written by a journaled workflow continuation's
// handler (src/execution/continuation-journal.ts), each is its effect (event user_action/say,
// user_action/settle/<id>): saved, tagged and appended once, a replay's skipped.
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

// The file in the job's directory that says an action of the job could not be recorded: one
// text-free line per failure, the action and its time.
export const USER_ACTION_GAP_FILE = 'user-actions-gap.jsonl';

// The one line a failed append logs.
export const userActionGapLine = (workspace: string, ticket: string, action: 'say' | 'settle'): string =>
  `user actions: ${workspace}/${ticket}: ${action}: the action could not be recorded; it went on all the same`;

// The line logged when the gap could not be marked either.
export const userActionUnmarkedLine = (workspace: string, ticket: string, action: 'say' | 'settle'): string =>
  `user actions: ${workspace}/${ticket}: ${action}: the gap could not be marked; the Goals page counts this job's actions as complete`;

// Adds the gap's line to the job's gap file, created when missing, never through a symbolic link.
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
  } catch { // the record only: the gap is logged and marked, the user's action stands
    console.error(userActionGapLine(workspace, ticket, action));
    await markGap(jobs, workspace, ticket, action, ts).catch(() => console.error(userActionUnmarkedLine(workspace, ticket, action)));
  }
}

// A Say of the job at iteration; at: the time of the state change the Say made, if it made one.
// stopped: the job as the Say found it, under the job's lock, before the Say changed it: when it
// waited in needs_human with implementer_question, the Say answers that question and carries the
// stop's identity, its state change's time (the job's updated_at) and its iteration. A held Say
// (runner.ts's sayScope: its queue request) carries the request's ID and is recorded once per
// request: its redelivery after a cut adds none.
export async function recordSay(jobs: Appender, workspace: string, ticket: string, iteration: number, at?: string, stopped?: Pick<Job, 'state' | 'error' | 'updated_at' | 'iteration'>): Promise<void> {
  const record = sayRecord(iteration, at, stopped);
  if (record.request !== undefined && (await recorded(jobs, workspace, ticket, record.request))) {
    return;
  }
  return append(jobs, workspace, ticket, 'say', record.ts, () => journaledEvent(jobs, { workspace, ticket }, 'user_action/say', () => record));
}

// Whether the job's log holds the Say of the request already (a line cut off by a crash proves nothing).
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

// A Say's record staged in a journaled continuation before its message goes (planEvent): recordSay
// appends it as staged. Outside a journal, nothing.
export function planSay(workspace: string, ticket: string, iteration: number, at?: string, stopped?: Pick<Job, 'state' | 'error' | 'updated_at' | 'iteration'>): Promise<void> {
  return planEvent({ workspace, ticket }, 'user_action/say', () => sayRecord(iteration, at, stopped));
}

// A Say's user_action record (recordSay's rules), with its held request's ID when it has one.
function sayRecord(iteration: number, at: string | undefined, stopped: Pick<Job, 'state' | 'error' | 'updated_at' | 'iteration'> | undefined): EventRecord & { request?: string } {
  const answered = stopped !== undefined && stopped.state === 'needs_human' && stopped.error?.code === IMPLEMENTER_QUESTION;
  const request = sayScope.getStore();
  return {
    ts: at ?? now(), iteration, type: 'user_action', action: 'say', ...(answered ? { question_stop: { ts: stopped.updated_at, iteration: stopped.iteration } } : {}), ...(request !== undefined ? { request } : {}),
  };
}

// The Settle of entry id as ledger (the ledger just written) holds it; nothing when it holds no
// settlement of it.
export function recordSettle(jobs: Appender, workspace: string, ticket: string, iteration: number, ledger: readonly LedgerEntry[], id: string): Promise<void> {
  const settled = ledger.find((entry) => entry.id === id)?.settled ?? null;
  if (settled === null) {
    return Promise.resolve();
  }
  return append(jobs, workspace, ticket, 'settle', settled.at, () => journaledEvent(jobs, { workspace, ticket }, `user_action/settle/${id}`, () => ({ ts: settled.at, iteration, type: 'user_action', action: 'settle', id, decision: settled.decision })));
}

// The offers whose one Settle the job's log holds (user_action settle with offer_id).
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

// The one Settle of each batch (src/stop-findings.ts) ledger (the ledger as written) holds whose
// Settle the job's log does not hold yet, at its settlement's time (its entries share that time and
// offer, settled.batch, so the Goals page counts them as this one Settle), with the offer it settled.
// Derived from the written ledger, so a batch whose runner ended after its ledger or staged Fix was
// written and before its Settle is recorded once when the batch, the Fix or the going on is picked
// up again, and never twice. Only under the job's lock. A log that cannot be read records nothing
// (a second Settle would count twice): the gap is logged and marked as for a failed append.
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
