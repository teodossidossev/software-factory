// Archived jobs keep sums beside events.jsonl to avoid rescanning after restart.
// Match the open log's inode, size and mtime, and the time zone used to group tokens by day.
import { constants } from 'node:fs';
import { type FileHandle, open, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { completionTime } from './job-outcome.js';
import { statesWith } from './jobs.js';
import { SIMPLIFIER } from './ledger.js';
import { localTime } from './local-time.js';
import { REVIEWER } from './review.js';
import type { ClaudeTokens, Role } from './stats.js';
import { codesWith } from './stops.js';

export const EVENT_SUMS_FILE = 'stats-event-sums.json';
// Raise this when the stored shape or the reduction in addLine changes.
export const EVENT_SUMS_VERSION = 3;

export interface EventSums {
  tokens: Map<string, ClaudeTokens>; // Keyed by role, newline and local day.
  runs: Array<{ ts: string; reviewer: string; failed: boolean }>;
  ready: string | null;
  // The first push counts even if landing recovery pushes again.
  // Null or absent means no push was recorded.
  pushed?: string | null;
  // The first completion (completionTime in job-outcome.ts). Null or absent means none was recorded.
  completed?: string | null;
  stops: Array<{ ts: string; code: string }>;
  chosen: Array<{ ts: string; choice: 'simplify' | 'skip' }>;
}

export interface LogIdentity {
  ino: number;
  size: number;
  mtimeMs: number;
}

type LogScan =() => Promise<{ sums: EventSums; read: number }>;

const TOKEN_ROLES: readonly string[] = ['implementer', 'claude_review', 'simplify'];
const STOP_CODES: readonly string[] = codesWith('ledger');
// Reject dates that parse by rolling into the next month.
const isDay = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isTime = (value: unknown): value is string => localTime(value) !== undefined;
const timeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;
const sumsPath = (log: string): string => join(dirname(log), EVENT_SUMS_FILE);
const sameLog = (a: LogIdentity, b: LogIdentity): boolean => a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;

// Cache a full scan only if the path still names the log that was scanned.
// Cache read or write failures do not count as unreadable logs in Stats.
export async function archivedEventSums(log: string, identity: LogIdentity, scan: LogScan): Promise<EventSums> {
  const saved = await readEventSums(log, identity);
  if (saved !== undefined) {
    return saved;
  }
  const { sums, read } = await scan();
  if (read === identity.size) {
    try {
      if (sameLog(await stat(log), identity)) {
        await writeEventSums(log, identity, sums);
      }
    } catch { // stat or cache write failed. Use the scanned sums.
    }
  }
  return sums;
}

async function readEventSums(log: string, identity: LogIdentity): Promise<EventSums | undefined> {
  let text: string;
  try {
    // Skip links and avoid blocking on a FIFO.
    const handle = await open(sumsPath(log), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) {
        return undefined;
      }
      text = await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  } catch { // Missing or unreadable. Treat as a cache miss.
    return undefined;
  }
  let record: unknown;
  try {
    record = JSON.parse(text);
  } catch { // Invalid JSON. Treat as a cache miss.
    return undefined;
  }
  if (!isObject(record) || record.version !== EVENT_SUMS_VERSION || record.zone !== timeZone() || !isObject(record.log)) {
    return undefined;
  }
  const { ino, size, mtime_ms: mtimeMs } = record.log;
  if (!isCount(ino) || !isCount(size) || !isCount(mtimeMs) || !sameLog({ ino, size, mtimeMs }, identity)) {
    return undefined;
  }
  return parseSums(record.sums);
}

export async function writeEventSums(log: string, identity: LogIdentity, sums: EventSums): Promise<void> {
  const record = {
    version: EVENT_SUMS_VERSION,
    zone: timeZone(),
    log: { ino: identity.ino, size: identity.size, mtime_ms: identity.mtimeMs },
    sums: { tokens: [...sums.tokens], runs: sums.runs, ready: sums.ready, pushed: sums.pushed ?? null, completed: sums.completed ?? null, stops: sums.stops, chosen: sums.chosen },
  };
  await writeFileAtomic(sumsPath(log), Buffer.from(`${JSON.stringify(record)}\n`), 0o600);
}

function parseSums(value: unknown): EventSums | undefined {
  if (!isObject(value) || !Array.isArray(value.tokens) || !Array.isArray(value.runs) || !Array.isArray(value.stops) || !Array.isArray(value.chosen)) {
    return undefined;
  }
  if ([value.ready, value.pushed, value.completed].some((time) => time !== null && !isTime(time))) {
    return undefined;
  }
  const tokens = new Map<string, ClaudeTokens>();
  for (const pair of value.tokens as unknown[]) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || !isObject(pair[1])) {
      return undefined;
    }
    const [key, sum] = pair as [string, Record<string, unknown>];
    const parts = key.split('\n');
    if (parts.length !== 2 || !TOKEN_ROLES.includes(parts[0]!) || !isDay(parts[1]!) || tokens.has(key) || !isCount(sum.input) || !isCount(sum.output)) {
      return undefined;
    }
    tokens.set(key, { input: sum.input, output: sum.output });
  }
  const runs: EventSums['runs'] = [];
  for (const run of value.runs as unknown[]) {
    if (!isObject(run) || !isTime(run.ts) || typeof run.reviewer !== 'string' || typeof run.failed !== 'boolean') {
      return undefined;
    }
    runs.push({ ts: run.ts, reviewer: run.reviewer, failed: run.failed });
  }
  const stops: EventSums['stops'] = [];
  for (const stop of value.stops as unknown[]) {
    if (!isObject(stop) || !isTime(stop.ts) || typeof stop.code !== 'string' || !STOP_CODES.includes(stop.code)) {
      return undefined;
    }
    stops.push({ ts: stop.ts, code: stop.code });
  }
  const chosen: EventSums['chosen'] = [];
  for (const one of value.chosen as unknown[]) {
    if (!isObject(one) || !isTime(one.ts) || (one.choice !== 'simplify' && one.choice !== 'skip')) {
      return undefined;
    }
    chosen.push({ ts: one.ts, choice: one.choice });
  }
  return { tokens, runs, ready: value.ready as string | null, pushed: value.pushed as string | null, completed: value.completed as string | null, stops, chosen };
}

const READY_STATES: readonly string[] = statesWith('ready');
const CHURN_CODES: readonly string[] = codesWith('ledger');
// Only a line with one of these is parsed. "state" stands alone, as in the Digest's scan, so whitespace
// after it hides no change of state.
const EVENT_MARKS = ['"type":"result"', '"type":"review"', '"type":"review_failed"', '"type":"simplify_chosen"', '"state"'];
const READ_CHUNK = 1024 * 1024;

export const dayOf = (ts: unknown): string | undefined => localTime(ts)?.slice(0, 10);

export const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
export const noClaudeTokens = (): ClaudeTokens => ({ input: 0, output: 0 });

export interface EventsCache {
  size: number;
  // Byte offset after the last complete line.
  offset: number;
  sums: EventSums;
}

export const emptySums = (): EventSums => ({ tokens: new Map(), runs: [], ready: null, pushed: null, completed: null, stops: [], chosen: [] });
const copySums = (sums: EventSums): EventSums => ({
  tokens: new Map([...sums.tokens].map(([key, value]) => [key, { ...value }])), runs: [...sums.runs], ready: sums.ready, pushed: sums.pushed ?? null,
  completed: sums.completed ?? null, stops: [...sums.stops], chosen: [...sums.chosen],
});
const tokenKey = (role: string, day: string): string => `${role}\n${day}`;

function resultTokens(message: unknown): ClaudeTokens | undefined {
  if (!isObject(message) || message.type !== 'result') {
    return undefined;
  }
  const usage = isObject(message.usage) ? message.usage : {};
  return {
    input: count(usage.input_tokens) + count(usage.cache_read_input_tokens) + count(usage.cache_creation_input_tokens),
    output: count(usage.output_tokens),
  };
}

// Copy cached sums so a failed scan cannot change them. Leave partial lines for the next scan.
export async function readOn(handle: FileHandle, size: number, from: number, kept: EventSums): Promise<{ offset: number; sums: EventSums; read: number }> {
  const sums = copySums(kept);
  let offset = from;
  let carry = Buffer.alloc(0);
  let position = from;
  while (position < size) {
    const chunk = Buffer.alloc(Math.min(READ_CHUNK, size - position));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
    if (bytesRead === 0) {
      break;
    }
    position += bytesRead;
    const data = carry.length === 0 ? chunk.subarray(0, bytesRead) : Buffer.concat([carry, chunk.subarray(0, bytesRead)]);
    let start = 0;
    for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, start)) {
      addLine(sums, data.toString('utf8', start, end));
      start = end + 1;
    }
    offset += start;
    carry = data.subarray(start);
  }
  return { offset, sums, read: position };
}

// Bump EVENT_SUMS_VERSION in stats-event-cache.ts when this reduction changes.
function addLine(sums: EventSums, line: string): void {
  if (!EVENT_MARKS.some((mark) => line.includes(mark))) {
    return;
  }
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch { // Invalid JSON. Skip the line.
    return;
  }
  if (!isObject(record) || typeof record.ts !== 'string' || typeof record.iteration !== 'number') {
    return;
  }
  const { ts } = record;
  const day = dayOf(ts);
  if (day === undefined) {
    return;
  }
  sums.completed ??= completionTime(record) ?? null;
  const add = (role: Role, tokens: ClaudeTokens): void => {
    const key = tokenKey(role, day);
    const sum = sums.tokens.get(key) ?? noClaudeTokens();
    sums.tokens.set(key, { input: sum.input + tokens.input, output: sum.output + tokens.output });
  };
  if (record.type === undefined && 'message' in record) {
    const tokens = resultTokens(record.message);
    if (tokens !== undefined) {
      add('implementer', tokens);
    }
    return;
  }
  if (record.type === 'review_message') {
    const tokens = resultTokens(record.message);
    const role = record.reviewer === REVIEWER ? 'claude_review' : record.reviewer === SIMPLIFIER ? 'simplify' : undefined;
    if (tokens !== undefined && role !== undefined) {
      add(role, tokens);
    }
    return;
  }
  if ((record.type === 'review' || record.type === 'review_failed') && typeof record.reviewer === 'string' && record.ignored !== true) {
    sums.runs.push({ ts, reviewer: record.reviewer, failed: record.type === 'review_failed' });
    return;
  }
  if (record.type === 'simplify_chosen') {
    if (record.choice === 'simplify' || record.choice === 'skip') {
      sums.chosen.push({ ts, choice: record.choice });
    }
    return;
  }
  if (record.type === undefined && isObject(record.state) && typeof record.state.to === 'string') {
    if (sums.ready === null && READY_STATES.includes(record.state.to)) {
      sums.ready = ts;
    }
    if ((sums.pushed ?? null) === null && record.state.to === 'pushed') {
      sums.pushed = ts;
    }
    const error = record.state.error;
    if (isObject(error) && typeof error.code === 'string' && CHURN_CODES.includes(error.code)) {
      sums.stops.push({ ts, code: error.code });
    }
  }
}
