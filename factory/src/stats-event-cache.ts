// The event sums of an archived job, kept beside its events.jsonl in
// stats-event-sums.json, so the first Stats computation after a restart need not read the log
// again. A record is used only while the log is the same file (inode, size and mtimeMs as the
// open log shows them), the reduction the same (EVENT_SUMS_VERSION) and the process's time zone
// the same (the token sums are by local day). A record that is missing, cannot be read, does not
// validate or does not match is a miss: the log is read from byte zero and the record written
// again. A failed write leaves the computed sums in use. Nothing here counts in the Stats notes.
import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { localTime } from './local-time.js';
import type { ClaudeTokens } from './stats.js';
import { codesWith } from './stops.js';

export const EVENT_SUMS_FILE = 'stats-event-sums.json';
// Raise it whenever the stored shape or the reduction of the lines (stats.ts addLine) changes:
// every record of another version is a miss.
export const EVENT_SUMS_VERSION = 2;

// What the event log adds: tokens by role and day, the reviewers' runs, the first ready line, the
// first push (a job the automatic landing recovers is pushed again later), the ledger stops and the
// user's simplification choices.
export interface EventSums {
  // By `${role}\n${day}`.
  tokens: Map<string, ClaudeTokens>;
  runs: Array<{ ts: string; reviewer: string; failed: boolean }>;
  ready: string | null;
  // The first state change to pushed; absent or null: none.
  pushed?: string | null;
  stops: Array<{ ts: string; code: string }>;
  chosen: Array<{ ts: string; choice: 'simplify' | 'skip' }>;
}

// The open log the sums are of (a stat result will do).
export interface LogIdentity {
  ino: number;
  size: number;
  mtimeMs: number;
}

// A whole read of the log: its sums and how many bytes it read.
type LogScan =() => Promise<{ sums: EventSums; read: number }>;

const TOKEN_ROLES: readonly string[] = ['implementer', 'claude_review', 'simplify'];
const STOP_CODES: readonly string[] = codesWith('ledger');
// A real calendar day as addLine keys it ("YYYY-MM-DD"): the shape, and a date that reads back the
// same, so 2026-99-99 or 2026-02-30 is not one.
const isDay = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
// A stored time that addLine would have taken: one with a local day.
const isTime = (value: unknown): value is string => localTime(value) !== undefined;
const timeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;
const sumsPath = (log: string): string => join(dirname(log), EVENT_SUMS_FILE);
const sameLog = (a: LogIdentity, b: LogIdentity): boolean => a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;

// The sums of an archived job's log: the saved ones while they match the log, else scan's. These
// are saved when the scan read the whole stated size and the path still names the same log.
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
    } catch { // a log gone or a record not written: the next computation reads the log again
    }
  }
  return sums;
}

// The saved sums of the log, or undefined when there are none that match it.
async function readEventSums(log: string, identity: LogIdentity): Promise<EventSums | undefined> {
  let text: string;
  try {
    // Never through a link, never waiting on a FIFO, only a regular file.
    const handle = await open(sumsPath(log), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) {
        return undefined;
      }
      text = await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  } catch { // missing or unreadable: a miss
    return undefined;
  }
  let record: unknown;
  try {
    record = JSON.parse(text);
  } catch { // not JSON: a miss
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

// Writes the record of the log's sums (mode 0600, replaced atomically).
export async function writeEventSums(log: string, identity: LogIdentity, sums: EventSums): Promise<void> {
  const record = {
    version: EVENT_SUMS_VERSION,
    zone: timeZone(),
    log: { ino: identity.ino, size: identity.size, mtime_ms: identity.mtimeMs },
    sums: { tokens: [...sums.tokens], runs: sums.runs, ready: sums.ready, pushed: sums.pushed ?? null, stops: sums.stops, chosen: sums.chosen },
  };
  await writeFileAtomic(sumsPath(log), Buffer.from(`${JSON.stringify(record)}\n`), 0o600);
}

// The stored sums, each field checked and copied; undefined when any is not as written.
function parseSums(value: unknown): EventSums | undefined {
  if (!isObject(value) || !Array.isArray(value.tokens) || !Array.isArray(value.runs) || !Array.isArray(value.stops) || !Array.isArray(value.chosen)) {
    return undefined;
  }
  if ((value.ready !== null && !isTime(value.ready)) || (value.pushed !== null && !isTime(value.pushed))) {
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
  return { tokens, runs, ready: value.ready as string | null, pushed: value.pushed as string | null, stops, chosen };
}
