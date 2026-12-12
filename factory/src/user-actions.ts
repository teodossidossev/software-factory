// The user's own actions in a job's events.jsonl, as user_action events without any text (the
// Goals page counts them, src/goals.ts): a Say once its prompt was sent (sf say, a suggestion's or
// the last review's Send, a Resume with a message; a quick fix records quick_fix instead), at the
// time of the state change it made (its decision row's, which matches it to a legacy count of that
// change) or, in the same state, now, linked to the Implementer's question it answered
// (question_stop); and a Settle once the ledger holds it, with the entry's id and
// decision at the settlement's own time (its settled.at, which matches it to the ledger). Never
// throws: a failed append is logged as one fixed line with the job's identity, the action it records
// goes on, and the job's USER_ACTION_GAP_FILE is created so the Goals page counts its actions as
// partial (a second fixed line when even that fails).
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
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
// stop's identity, its state change's time (the job's updated_at) and its iteration.
export function recordSay(jobs: Appender, workspace: string, ticket: string, iteration: number, at?: string, stopped?: Pick<Job, 'state' | 'error' | 'updated_at' | 'iteration'>): Promise<void> {
  const ts = at ?? now();
  const answered = stopped !== undefined && stopped.state === 'needs_human' && stopped.error?.code === IMPLEMENTER_QUESTION;
  const link = answered ? { question_stop: { ts: stopped.updated_at, iteration: stopped.iteration } } : {};
  return append(jobs, workspace, ticket, 'say', ts, () => jobs.appendEvent(workspace, ticket, { ts, iteration, type: 'user_action', action: 'say', ...link }));
}

// The Settle of entry id as ledger (the ledger just written) holds it; nothing when it holds no
// settlement of it.
export function recordSettle(jobs: Appender, workspace: string, ticket: string, iteration: number, ledger: readonly LedgerEntry[], id: string): Promise<void> {
  const settled = ledger.find((entry) => entry.id === id)?.settled ?? null;
  if (settled === null) {
    return Promise.resolve();
  }
  return append(jobs, workspace, ticket, 'settle', settled.at, () => jobs.appendEvent(workspace, ticket, { ts: settled.at, iteration, type: 'user_action', action: 'settle', id, decision: settled.decision }));
}
