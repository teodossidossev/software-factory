// Read archived message results for the dashboard, including text that may still be pending.
// The record stores the address setting name. Omit it from fields and redact it in failure reasons.
// The delivery address itself is never stored in the message record.
import { constants, type Stats } from 'node:fs';
import { access, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { jobKey } from './dashboard-context.js';
import { jobSchema, type JobStore } from './jobs.js';
import { ARCHIVED_NAME, folders, type Message, messageNextAt, type MessagesRecord, noAddressReason, readJson, readMessages } from './landing-message-parts.js';
import { isIsoUtc } from './review-results.js';

export type MessageView = {
  step: string;
  status: 'pending' | 'sent' | 'failed';
  attempts: number;
  attempted_at: string | null;
  // ISO UTC if a retry is scheduled.
  next_at: string | null;
  reason: string | null;
  text: string;
};
// Use job.json's exact created_at to link to the archived run.
export type MessageHistoryItem = { ticket: string; run: string } & Omit<MessageView, 'text'>;

const NO_ADDRESS = 'No https address is set in secrets.env or machine.env.';
const REDACTED = '[redacted]';
const LAST_RESULTS = 3;
// Either file may be missing when the archived Merge request page opens.
const PAGE_FILES = ['mr.md', 'events.jsonl'];

// Compare fractional digits separately because Date.parse loses sub-millisecond precision.
function instantOf(time: string): { seconds: number; fraction: string } {
  const fraction = /(?<=:\d{2})\.(\d+)/.exec(time);
  return { seconds: Date.parse(fraction === null ? time : time.replace(fraction[0], '')), fraction: (fraction?.[1] ?? '').replace(/0+$/, '') };
}

function sameInstant(a: string, b: string): boolean {
  const [one, other] = [instantOf(a), instantOf(b)];
  return one.seconds === other.seconds && one.fraction === other.fraction;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function byInstant(a: string, b: string): number {
  const [one, other] = [instantOf(a), instantOf(b)];
  return one.seconds - other.seconds || byText(one.fraction, other.fraction);
}

// Retry time in epoch milliseconds, or null when no retry is scheduled.
// The first try is due at once, even though its retry time is null.
const nextOf = ({ status, attempts, attempted_at: at }: Message): number | null => (status === 'pending' ? messageNextAt(attempts, at) : null);

// Treat a retry outside the range of an ISO date as a broken record.
async function readRecord(dir: string): Promise<MessagesRecord | 'broken' | undefined> {
  const record = await readMessages(dir);
  return typeof record === 'object' && record.messages.some((message) => Number.isNaN(new Date(nextOf(message) ?? 0).getTime())) ? 'broken' : record;
}

// Redact longer setting names first in case they contain shorter ones.
const namesOf = ({ messages }: MessagesRecord): string[] => [...new Set(messages.map(({ to }) => to))].sort((a, b) => b.length - a.length);

// Redact names from the whole record because a failure can repeat another message's setting.
function resultOf(message: Message, names: readonly string[]): Omit<MessageView, 'text'> {
  const { step, to, status, attempts, attempted_at, reason } = message;
  const next = nextOf(message);
  return {
    step, status, attempts, attempted_at, next_at: next === null ? null : new Date(next).toISOString(),
    reason: reason === null ? null : reason === noAddressReason(to) ? NO_ADDRESS : names.reduce((text, name) => text.replaceAll(name, REDACTED), reason),
  };
}

// Returns undefined for an absent, empty or mismatched record.
// Returns 'broken' for an invalid or unreadable record.
export async function readMessageViews(dir: string, run: string): Promise<MessageView[] | 'broken' | undefined> {
  let record: MessagesRecord | 'broken' | undefined;
  try {
    record = await readRecord(dir);
  } catch { // A record read failed. Show it as broken.
    return 'broken';
  }
  if (record === 'broken') {
    return record;
  }
  if (record === undefined || record.messages.length === 0 || !sameInstant(record.created_at, run)) {
    return undefined;
  }
  const names = namesOf(record);
  return record.messages.map((message) => ({ ...resultOf(message, names), text: message.text }));
}

const infoOf = (path: string): Promise<Stats | undefined> => lstat(path).catch((error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') {
    return undefined;
  }
  throw error;
});

// Check the saved identity and page files before offering an archived Merge request link.
// Match the message timestamp by instant and link with the exact spelling from job.json.
async function runOf(dir: string, workspace: string, ticket: string): Promise<{ run: string; record: MessagesRecord } | undefined> {
  if (jobKey(workspace, ticket) === undefined) {
    return undefined;
  }
  try {
    const record = await readRecord(dir);
    if (typeof record !== 'object') {
      return undefined;
    }
    const job = await readJson(join(dir, 'job.json'), jobSchema);
    for (const file of PAGE_FILES) {
      const info = await infoOf(join(dir, file));
      if (info?.isFile() === false) {
        return undefined;
      }
      if (info !== undefined) {
        await access(join(dir, file), constants.R_OK);
      }
    }
    return typeof job === 'object' && job.workspace === workspace && job.ticket === ticket && isIsoUtc(job.created_at) && sameInstant(job.created_at, record.created_at) ? { run: job.created_at, record } : undefined;
  } catch { // A file is inaccessible. Omit the run.
    return undefined;
  }
}

// A missing workspace is empty. A linked or unreadable workspace directory throws.
// Following workspace links would produce history links that the job store cannot open.
async function archivedFolders(root: string): Promise<string[]> {
  if ((await infoOf(root))?.isDirectory() === false) {
    throw Object.assign(new Error('The workspace\'s folder of jobs is no plain folder.'), { code: 'ENOTDIR' });
  }
  return (await folders(root)).filter((name) => ARCHIVED_NAME.test(name));
}

// Only attempted messages count. Ties in run time sort by archive folder name.
// Each requested step gets an empty list if it has no results. Workspace listing errors propagate.
export async function lastMessagesOf(jobs: JobStore, workspace: string, ids: readonly string[]): Promise<Record<string, MessageHistoryItem[]>> {
  const root = join(jobs.root, workspace);
  const found: Array<{ name: string; item: MessageHistoryItem }> = [];
  for (const name of await archivedFolders(root)) {
    const ticket = name.replace(ARCHIVED_NAME, '');
    const read = await runOf(join(root, name), workspace, ticket);
    if (read === undefined) {
      continue;
    }
    const names = namesOf(read.record);
    for (const message of read.record.messages) {
      if (message.attempts > 0 && ids.includes(message.step)) {
        found.push({ name, item: { ticket, run: read.run, ...resultOf(message, names) } });
      }
    }
  }
  found.sort((a, b) => byInstant(b.item.run, a.item.run) || byText(a.name, b.name));
  return Object.fromEntries(ids.map((id) => [id, found.flatMap(({ item }) => (item.step === id ? [item] : [])).slice(0, LAST_RESULTS)]));
}
