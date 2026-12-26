// Notify the user from Claude Code's Stop and permission hooks. Stay silent on Stop if the user
// just sent a prompt or a sub-agent or cron is running. Permission prompts bypass that filter.
// Mark the session waiting before applying notification settings so the board can show it.
import { open } from 'node:fs/promises';
import { notifyConfig, plannerNotification, sendNotification, withNotifyMode } from './notify.js';
import { workspaceNotifyMode } from './registry.js';
import { TICKET_PATTERN } from './task-file.js';

export const QUICK_SECONDS = 45;
// Search only the transcript tail for the user's last message.
const TAIL_BYTES = 400_000;
const STDIN_BYTES = 1024 * 1024;

async function tail(path: string, bytes: number): Promise<Buffer> {
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, size - length);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

// Transcript user entries can also hold tool results. Look for actual prompt text.
function isOwnPrompt(entry: Record<string, unknown>): boolean {
  if (entry.type !== 'user' || entry.isMeta === true || entry.isSidechain === true || !isObject(entry.message)) {
    return false;
  }
  const content = entry.message.content;
  return typeof content === 'string' || (Array.isArray(content) && content.some((part) => isObject(part) && part.type === 'text'));
}

// Return the latest user prompt's age in seconds, or undefined if its time is unknown.
export async function lastPromptAge(transcriptPath: string, now: Date): Promise<number | undefined> {
  let text: string;
  try {
    text = (await tail(transcriptPath, TAIL_BYTES)).toString('utf8');
  } catch { // Missing or unreadable transcript: skip the quick-reply filter.
    return undefined;
  }
  const lines = text.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    let entry: unknown;
    try {
      entry = JSON.parse(lines[index]!);
    } catch { // A partial or invalid JSON line: try the preceding line.
      continue;
    }
    if (isObject(entry) && isOwnPrompt(entry)) {
      const at = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : Number.NaN;
      return Number.isNaN(at) ? undefined : (now.getTime() - at) / 1000;
    }
  }
  return undefined;
}

const nonEmptyArray = (value: unknown): boolean => Array.isArray(value) && value.length > 0;

export function silence(event: Record<string, unknown>, age: number | undefined): 'background' | 'live' | undefined {
  if (nonEmptyArray(event.background_tasks) || nonEmptyArray(event.session_crons)) {
    return 'background';
  }
  return age !== undefined && age < QUICK_SECONDS ? 'live' : undefined;
}

// Treat oversized or malformed hook input as an empty event.
async function readEvent(stdin: AsyncIterable<Buffer>): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stdin) {
    chunks.push(chunk);
    size += chunk.length;
    if (size > STDIN_BYTES) {
      return {};
    }
  }
  try {
    const event: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return isObject(event) ? event : {};
  } catch { // Invalid JSON: treat the event as empty.
    return {};
  }
}

const say = (message: string): void => console.error(`sf planner waiting: ${message}`.replace(/\s+/g, ' ').trim());

// Report hook failures on stderr without rejecting, so the planner session can continue.
export async function plannerWaiting(
  name: string, permission: boolean,
  deps: {
    env: NodeJS.ProcessEnv; configDir: string; stdin: AsyncIterable<Buffer>; now?: () => Date; send?: typeof sendNotification;
    markWaiting?: () => Promise<void>;
  },
): Promise<void> {
  try {
    const event = await readEvent(deps.stdin);
    if (!permission) {
      const path = String(event.transcript_path ?? '');
      const age = path === '' ? undefined : await lastPromptAge(path, (deps.now ?? (() => new Date()))());
      if (silence(event, age) !== undefined) {
        return;
      }
    }
    await deps.markWaiting?.();
    const mode = await workspaceNotifyMode(name, deps.configDir);
    const ticket = deps.env.SF_PLANNER_TICKET;
    const notification = withNotifyMode(
      plannerNotification(name, permission, deps.env.CLAUDE_CODE_BRIDGE_SESSION_ID, ticket !== undefined && TICKET_PATTERN.test(ticket) ? ticket : undefined),
      mode, name);
    if (notification === undefined) {
      return;
    }
    for (const result of await (deps.send ?? sendNotification)(notification, notifyConfig(deps.env))) {
      if (result.status === 'failed') {
        say(`${result.channel} failed: ${result.message}`);
      }
    }
  } catch (error) {
    say(error instanceof Error ? error.message : String(error));
  }
}
