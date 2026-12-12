// The user's own actions in a job's events.jsonl, as user_action events without any text (the
// Goals page counts them, src/goals.ts): a Say once its prompt was sent (sf say, a suggestion's or
// the last review's Send, a Resume with a message; a quick fix records quick_fix instead), at the
// time of the state change it made (its decision row's, which matches it to a legacy count of that
// change) or, in the same state, now; and a Settle once the ledger holds it, with the entry's id and
// decision at the settlement's own time (its settled.at, which matches it to the ledger). Never
// throws: a failed append is logged as one fixed line with the job's identity, the action it records
// goes on, and the job's USER_ACTION_GAP_FILE is created so the Goals page counts its actions as
// partial (a second fixed line when even that fails).
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { type JobStore, now } from './jobs.js';
import type { LedgerEntry } from './ledger.js';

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
export function recordSay(jobs: Appender, workspace: string, ticket: string, iteration: number, at?: string): Promise<void> {
  const ts = at ?? now();
  return append(jobs, workspace, ticket, 'say', ts, () => jobs.appendEvent(workspace, ticket, { ts, iteration, type: 'user_action', action: 'say' }));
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
