// Recover the first counted prompt time and total Implementer duration from events.jsonl.
// Include turns on either side of a pause or usage-limit park.
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

export interface IterationTime {
  // Undefined when no counted prompt has a timestamp.
  startedAt: string | undefined;
  durationMs: number;
}

interface Line {
  ts?: unknown;
  iteration?: unknown;
  type?: unknown;
  prompt?: unknown;
  mr_conflict?: unknown;
  message?: { type?: unknown; duration_ms?: unknown };
  state?: { to?: unknown } | null;
}

// Recognize conflict prompts in logs without mr_conflict.
const CONFLICT_PROMPT = /^The factory's rebase of \S+ onto .+ stopped with conflicts in these files:\n/;

// In preparing_mr, only conflict resolution can publish an iteration. Count its prompt and
// continuations until the next state change. On read failure or without a counted result,
// return undefined so the caller can use the last turn's values.
export async function iterationTime(path: string, number: number): Promise<IterationTime | undefined> {
  let state: unknown = null;
  let conflict = false;
  let counting = false;
  let startedAt: string | undefined;
  let durationMs = 0;
  let results = 0;
  try {
    const lines = createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity });
    for await (const raw of lines) {
      let record: Line;
      try {
        record = JSON.parse(raw) as Line;
      } catch { // Skip a partial or malformed event.
        continue;
      }
      if (record === null || typeof record !== 'object') {
        continue;
      }
      if (record.state !== undefined && record.state !== null && typeof record.state === 'object') {
        state = record.state.to;
        conflict = false;
        continue;
      }
      if (typeof record.prompt === 'string') {
        conflict ||= record.mr_conflict === true || CONFLICT_PROMPT.test(record.prompt);
        counting = record.iteration === number && (state !== 'preparing_mr' || conflict);
        if (counting && startedAt === undefined && typeof record.ts === 'string') {
          startedAt = record.ts;
        }
        continue;
      }
      const message = record.message;
      // Typed events can carry review or gate results. Count only Implementer messages.
      if (!counting || record.type !== undefined || record.iteration !== number || message === null || typeof message !== 'object' || message.type !== 'result') {
        continue;
      }
      const ms = message.duration_ms;
      if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) {
        durationMs += ms;
        results += 1;
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error(error);
    }
    return undefined;
  }
  return results === 0 ? undefined : { startedAt, durationMs };
}
