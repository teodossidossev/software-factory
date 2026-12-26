// What became of the messages after the merge, for the dashboard: those of one archived run, with the text
// that went out (readMessageViews, on the run's Merge request screen), and the last results of each message
// of a workspace (lastMessagesOf, on the Workflow page). Both come from the record in the archived job's
// folder, by the reader that the sender goes by (src/landing-message-parts.ts), and are only read here.
//
// The projection is an allowlist: no result has the name of the line in auth.env that has the address. In a
// reason "[redacted]" stands in its place, and one sentence without it where there was no address. The
// address itself is not in the record.
import { constants, type Stats } from 'node:fs';
import { access, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { jobKey } from './dashboard-context.js';
import { jobSchema, type JobStore } from './jobs.js';
import { ARCHIVED_NAME, folders, type Message, messageNextAt, type MessagesRecord, noAddressReason, readJson, readMessages } from './landing-message-parts.js';
import { isIsoUtc } from './review-results.js';

// A message of an archived run. attempts: the tries made; attempted_at: the last one's time; next_at: the
// time of the next one, of a message that is tried again (ISO UTC), else null; reason: why the last one
// failed; text: the text that is sent.
export type MessageView = {
  step: string;
  status: 'pending' | 'sent' | 'failed';
  attempts: number;
  attempted_at: string | null;
  next_at: string | null;
  reason: string | null;
  text: string;
};
// One of a message's last results: run is the created_at of its run as job.json has it, by which the page
// links the archived run.
export type MessageHistoryItem = { ticket: string; run: string } & Omit<MessageView, 'text'>;

const NO_ADDRESS = 'No https address is set in auth.env.';
const REDACTED = '[redacted]';
// How many results of a message its history has.
const LAST_RESULTS = 3;
// The two files that archivedMrView itself reads beside job.json; a run may be without either.
const PAGE_FILES = ['mr.md', 'events.jsonl'];

// A time as its whole seconds (ms since the epoch) and the digits of its fraction, without the zeros at
// their end: Date.parse drops what is finer than a millisecond, and misreads a long fraction that begins
// with zeros, so two runs could have one time.
function instantOf(time: string): { seconds: number; fraction: string } {
  const fraction = /(?<=:\d{2})\.(\d+)/.exec(time);
  return { seconds: Date.parse(fraction === null ? time : time.replace(fraction[0], '')), fraction: (fraction?.[1] ?? '').replace(/0+$/, '') };
}

function sameInstant(a: string, b: string): boolean {
  const [one, other] = [instantOf(a), instantOf(b)];
  return one.seconds === other.seconds && one.fraction === other.fraction;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// Which of two times is the earlier one, as sort asks. Fractions compare as text, digit by digit.
function byInstant(a: string, b: string): number {
  const [one, other] = [instantOf(a), instantOf(b)];
  return one.seconds - other.seconds || byText(one.fraction, other.fraction);
}

// When a message is tried again, in epoch milliseconds; null for one that is not.
const nextOf = ({ status, attempts, attempted_at: at }: Message): number | null => (status === 'pending' ? messageNextAt(attempts, at) : null);

// The record of a job folder as readMessages gives it, and 'broken' also for one with a next try later than
// a date can be, which has no ISO form.
async function readRecord(dir: string): Promise<MessagesRecord | 'broken' | undefined> {
  const record = await readMessages(dir);
  return typeof record === 'object' && record.messages.some((message) => Number.isNaN(new Date(nextOf(message) ?? 0).getTime())) ? 'broken' : record;
}

// The names that a record's messages give for their addresses, a longer one before one that it contains.
const namesOf = ({ messages }: MessagesRecord): string[] => [...new Set(messages.map(({ to }) => to))].sort((a, b) => b.length - a.length);

// A message as its record has it, but its text and the name of its address. names: those of the whole
// record, as an answer that failed may repeat another message's.
function resultOf(message: Message, names: readonly string[]): Omit<MessageView, 'text'> {
  const { step, to, status, attempts, attempted_at, reason } = message;
  const next = nextOf(message);
  return {
    step, status, attempts, attempted_at, next_at: next === null ? null : new Date(next).toISOString(),
    reason: reason === null ? null : reason === noAddressReason(to) ? NO_ADDRESS : names.reduce((text, name) => text.replaceAll(name, REDACTED), reason),
  };
}

// The messages of the archived run in dir, created at run: undefined without a record, for one without a
// message and for one of another run; 'broken' for a record that readRecord does not take or that could not
// be read.
export async function readMessageViews(dir: string, run: string): Promise<MessageView[] | 'broken' | undefined> {
  let record: MessagesRecord | 'broken' | undefined;
  try {
    record = await readRecord(dir);
  } catch { // it is there and could not be read (its mode, the disk): the page says so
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

// What stands at a path, a symbolic link as itself; undefined when nothing does.
const infoOf = (path: string): Promise<Stats | undefined> => lstat(path).catch((error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') {
    return undefined;
  }
  throw error;
});

// The record of an archived folder with its run's created_at as job.json writes it; undefined where there is
// no record, one of the two files is not usable, or job.json is not of that ticket and that run. The page
// links the run, so it must be one that its Merge request screen opens (src/dashboard-reads.ts
// archivedMrRead and archivedMrView): a ticket that jobKey takes, in job.json a job by jobSchema, with an
// ISO UTC created_at, and each of PAGE_FILES a regular file that can be read, or missing.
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
  } catch { // one of the files could not be read or looked at: the history goes without this run
    return undefined;
  }
}

// The names of a workspace's archived folders, none of them a symbolic link; none when it has no folder yet.
// Throws when its folder could not be listed or is itself a link: the job store reads no such workspace
// (JobStore.listAll), so no page could open its runs.
async function archivedFolders(root: string): Promise<string[]> {
  if ((await infoOf(root))?.isDirectory() === false) {
    throw Object.assign(new Error('The workspace\'s folder of jobs is no plain folder.'), { code: 'ENOTDIR' });
  }
  return (await folders(root)).filter((name) => ARCHIVED_NAME.test(name));
}

// The last results of each of these messages of a workspace, from its archived folders: at most
// LAST_RESULTS, the run created last first, those of one time by the folder's name; [] for a message
// without one. Only a message that was tried counts, which the sender does for a merged run alone. Throws
// what archivedFolders throws.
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
