// Shared address, text and record helpers for post-merge messages. Keep the sender out of the
// dashboard's imports so the capture fixture can load without an import cycle.
import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { envFilePaths, parseEnvFile } from './env-file.js';
import { ADDRESS_NAME, MESSAGE_WORD } from './workflow-places.js';

export const MESSAGES_FILE = 'landing-messages.json';
const MINUTE_MS = 60_000;
const WAITS_MS = [0, 5 * MINUTE_MS, 15 * MINUTE_MS];
export const MAX_TRIES = WAITS_MS.length;
// JobStore.archive names folders <ticket>.<UTC timestamp>.
export const ARCHIVED_NAME = /\.\d{8}T\d{6}Z$/;

const time = z.string().refine((value) => Number.isFinite(Date.parse(value)));
const messageSchema = z.object({
  step: z.string().min(1), to: z.string().regex(ADDRESS_NAME), text: z.string(), attempts: z.int().min(0).max(MAX_TRIES), attempted_at: time.nullable(),
  status: z.enum(['pending', 'sent', 'failed']), reason: z.string().nullable(),
}).refine(({ attempts, attempted_at: at }) => (attempts === 0) === (at === null));
// The sender checks created_at against job.json to bind messages to the right run.
// Keep one entry per step because each entry has its own retry limit.
const recordSchema = z.object({
  version: z.literal(1), created_at: time, messages: z.array(messageSchema).refine((messages) => new Set(messages.map(({ step }) => step)).size === messages.length),
});
export const runSchema = z.object({ workspace: z.string(), ticket: z.string(), created_at: time });
export type Message = z.output<typeof messageSchema>;
export type MessagesRecord = z.output<typeof recordSchema>;

// Add the retry delay to the last attempt's timestamp. Return epoch milliseconds.
// Null means the first attempt is due immediately or all attempts are used.
export const messageNextAt = (attempts: number, attemptedAt: string | null): number | null => (
  attemptedAt === null || attempts < 1 || attempts >= MAX_TRIES ? null : Date.parse(attemptedAt) + WAITS_MS[attempts]!);

export const noAddressReason = (name: string): string => `${name} has no https address in secrets.env or machine.env.`;

// A missing directory gives an empty list. Symbolic links are excluded.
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

// Missing files give undefined. Links, sockets, nonregular files and invalid records give 'broken'.
// Other read errors propagate.
export async function readJson<T>(path: string, schema: z.ZodType<T>): Promise<T | 'broken' | undefined> {
  let text: string | undefined;
  try {
    text = await regularFile(path, constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return undefined;
    }
    if (code === 'ELOOP' || code === 'ENXIO') { // A symbolic link or socket.
      return 'broken';
    }
    throw error;
  }
  try {
    return text === undefined ? 'broken' : schema.parse(JSON.parse(text));
  } catch { // Invalid JSON or record shape means 'broken'.
    return 'broken';
  }
}

export const readMessages = (dir: string): Promise<MessagesRecord | 'broken' | undefined> => readJson(join(dir, MESSAGES_FILE), recordSchema);

// Open without waiting for a FIFO writer. Nonregular files that open give undefined.
// Open and read errors propagate.
export async function regularFile(path: string, flags = 0): Promise<string | undefined> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | flags);
  try {
    return (await file.stat()).isFile() ? await file.readFile('utf8') : undefined;
  } finally {
    await file.close();
  }
}

// Keep the original URL text so redaction can catch secrets in their original spelling.
export interface Address { url: URL; written: string }

// Missing files contribute no values. Invalid or unreadable files throw.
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

// The first file containing the name wins even if its value is unusable.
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
  } catch { // Invalid or unreadable settings files give no address.
    return undefined;
  }
}

// Reread the settings files on each call. Values in the process environment do not count.
// Undefined means missing, unreadable, invalid or not HTTPS.
export const messageAddress = async (name: string): Promise<URL | undefined> => (await readAddress(name))?.url;

// Escape only substituted values so they cannot inject Slack link or mention markup.
export function finishedText(text: string, values: Readonly<Record<string, string>>): string {
  const escaped = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return text.replace(MESSAGE_WORD, (_word, name: string) => escaped(values[name] ?? '')).trimEnd();
}
