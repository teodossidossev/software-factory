// What a workspace's message after the merge is made of: its text with the job's words in it (finishedText)
// and the address that the environment file has under its name (readAddress, messageAddress). The sender
// (src/landing-messages.ts) and the Workflow page's data (src/dashboard-workflow.ts) both go by them. A
// module of its own: the sender's imports lead to src/dashboard-screenshots.ts, which reads the capture's
// fixture (src/dashboard-fixtures.ts) as it loads, and that fixture is made of the page's data. With the
// sender among the page's imports the fixture could not be loaded first, as the capture loads it.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { envFilePath, parseEnvFile } from './config.js';
import { MESSAGE_WORD } from './workflow-places.js';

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

// An address with its value in the environment file as it is written there, which URL normalizes.
export interface Address { url: URL; written: string }

export async function readAddress(name: string): Promise<Address | undefined> {
  try {
    const path = envFilePath();
    const text = path === undefined ? undefined : await regularFile(path);
    const written = text === undefined ? undefined : parseEnvFile(text)[name];
    const url = written === undefined ? null : URL.parse(written);
    return url?.protocol === 'https:' ? { url, written: written! } : undefined;
  } catch { // no file, one that cannot be read or one with a malformed line: there is no address
    return undefined;
  }
}

// The https address under a name in the environment file (envFilePath), read each time, so a new line
// counts at once; a variable that only the environment has does not count. undefined for a file that is
// missing, turned off, unreadable or holds a line that is no KEY=VALUE, and for a value that is no https
// address.
export const messageAddress = async (name: string): Promise<URL | undefined> => (await readAddress(name))?.url;

// The text with each {word} replaced by its value, the three characters that Slack reads as a link or a
// call escaped in the values alone, and without the spaces at its end.
export function finishedText(text: string, values: Readonly<Record<string, string>>): string {
  const escaped = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return text.replace(MESSAGE_WORD, (_word, name: string) => escaped(values[name] ?? '')).trimEnd();
}
