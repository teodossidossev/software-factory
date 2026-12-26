// What a workspace's message after the merge is made of: its text with the job's words in it (finishedText)
// and the address that an environment file has under its name (readAddress, messageAddress); and what is
// kept of it: the record in the archived job's folder (readMessages, with the reads of a job's folders and
// JSON files that it stands on: folders, readJson) and the time of its next try (messageNextAt). The sender
// (src/landing-messages.ts) and the pages' data (src/dashboard-workflow.ts, src/dashboard-messages.ts) both
// go by them. A module of its own: the sender's imports lead to src/dashboard-screenshots.ts, which reads
// the capture's fixture (src/dashboard-fixtures.ts) as it loads, and that fixture is made of the page's
// data. With the sender among the page's imports the fixture could not be loaded first, as the capture
// loads it.
import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { envFilePaths, parseEnvFile } from './env-file.js';
import { ADDRESS_NAME, MESSAGE_WORD } from './workflow-places.js';

export const MESSAGES_FILE = 'landing-messages.json';
const MINUTE_MS = 60_000;
// The wait before the next try, by the tries made: from the last one's time.
const WAITS_MS = [0, 5 * MINUTE_MS, 15 * MINUTE_MS];
export const MAX_TRIES = WAITS_MS.length;
// The name of an archived job folder (JobStore.archive): <ticket>.<stamp>.
export const ARCHIVED_NAME = /\.\d{8}T\d{6}Z$/;

const time = z.string().refine((value) => Number.isFinite(Date.parse(value)));
const messageSchema = z.object({
  step: z.string().min(1), to: z.string().regex(ADDRESS_NAME), text: z.string(), attempts: z.int().min(0).max(MAX_TRIES), attempted_at: time.nullable(),
  status: z.enum(['pending', 'sent', 'failed']), reason: z.string().nullable(),
}).refine(({ attempts, attempted_at: at }) => (attempts === 0) === (at === null));
// created_at: the run's (job.json). Each step stands once, as in the workflow file (messageProblems): the
// tries are counted by entry, so a step with two entries would be sent more than MAX_TRIES times.
const recordSchema = z.object({
  version: z.literal(1), created_at: time, messages: z.array(messageSchema).refine((messages) => new Set(messages.map(({ step }) => step)).size === messages.length),
});
// What binds a record to its run, of the run's job.json.
export const runSchema = z.object({ workspace: z.string(), ticket: z.string(), created_at: time });
export type Message = z.output<typeof messageSchema>;
export type MessagesRecord = z.output<typeof recordSchema>;

// When a message is tried again, in epoch milliseconds: after the first and the second try, from the last
// one's time. null before the first, which is due at once, and after the last.
export const messageNextAt = (attempts: number, attemptedAt: string | null): number | null => (
  attemptedAt === null || attempts < 1 || attempts >= MAX_TRIES ? null : Date.parse(attemptedAt) + WAITS_MS[attempts]!);

// The reason of a try that found no address under the message's name.
export const noAddressReason = (name: string): string => `${name} has no https address in secrets.env or machine.env.`;

// The folders in a folder, by name, none of them a symbolic link; none when it does not exist.
export async function folders(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

// A JSON file of a job folder: undefined without one, 'broken' for a symbolic link, for anything else that
// is no regular file and for a file of another shape. Throws when the file could not be read.
export async function readJson<T>(path: string, schema: z.ZodType<T>): Promise<T | 'broken' | undefined> {
  let text: string | undefined;
  try {
    text = await regularFile(path, constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return undefined;
    }
    if (code === 'ELOOP' || code === 'ENXIO') { // a symbolic link, a socket
      return 'broken';
    }
    throw error;
  }
  try {
    return text === undefined ? 'broken' : schema.parse(JSON.parse(text));
  } catch { // not JSON, or JSON of another shape: broken
    return 'broken';
  }
}

// The record of a job folder, as readJson gives it.
export const readMessages = (dir: string): Promise<MessagesRecord | 'broken' | undefined> => readJson(join(dir, MESSAGES_FILE), recordSchema);

// The text of a regular file, opened without waiting for a writer; undefined for anything that is no
// regular file. Throws what the opening or the reading throws.
export async function regularFile(path: string, flags = 0): Promise<string | undefined> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | flags);
  try {
    return (await file.stat()).isFile() ? await file.readFile('utf8') : undefined;
  } finally {
    await file.close();
  }
}

// An address with its value in its environment file as it is written there, which URL normalizes.
export interface Address { url: URL; written: string }

// The values of an environment file, none when it is missing. Throws for one that is no regular file,
// cannot be read or has a malformed line.
async function fileValues(path: string): Promise<Record<string, string>> {
  let text: string | undefined;
  try {
    text = await regularFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw error;
  }
  if (text === undefined) {
    throw new Error('not a regular file');
  }
  return parseEnvFile(text);
}

// The value under a name in the first environment file that has the name, whatever the value is; the
// files after it are not read. undefined when no file has the name; throws what fileValues throws.
async function writtenAddress(name: string): Promise<string | undefined> {
  for (const path of envFilePaths()) {
    const values = await fileValues(path);
    if (Object.hasOwn(values, name)) {
      return values[name];
    }
  }
  return undefined;
}

export async function readAddress(name: string): Promise<Address | undefined> {
  try {
    const written = await writtenAddress(name);
    const url = written === undefined ? null : URL.parse(written);
    return url?.protocol === 'https:' ? { url, written: written! } : undefined;
  } catch { // a file that is no regular one, cannot be read or has a malformed line: there is no address
    return undefined;
  }
}

// The https address under a name in the first environment file that has it (envFilePaths), read each
// time, so a new line counts at once; a variable that only the environment has does not count.
// undefined when no file has the name, when a file up to it is unreadable, no regular file or holds a
// line that is no KEY=VALUE, and for a value that is no https address.
export const messageAddress = async (name: string): Promise<URL | undefined> => (await readAddress(name))?.url;

// The text with each {word} replaced by its value, the three characters that Slack reads as a link or a
// call escaped in the values alone, and without the spaces at its end.
export function finishedText(text: string, values: Readonly<Record<string, string>>): string {
  const escaped = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return text.replace(MESSAGE_WORD, (_word, name: string) => escaped(values[name] ?? '')).trimEnd();
}
