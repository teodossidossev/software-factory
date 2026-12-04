// An iteration's time from the job's events.jsonl: the working time of every Implementer
// turn of the iteration, also across a usage-limit park, a pause, turn-limit continuations and
// sf say, and when its first prompt was sent.
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

export interface IterationTime {
  // The ts of the first counted prompt recorded with the iteration's number; undefined when none.
  startedAt: string | undefined;
  // The sum of duration_ms of the counted turns' SDK result messages.
  durationMs: number;
}

// The fields of one line that matter here; anything else is ignored.
interface Line {
  ts?: unknown;
  iteration?: unknown;
  type?: unknown;
  prompt?: unknown;
  mr_conflict?: unknown;
  message?: { type?: unknown; duration_ms?: unknown };
  state?: { to?: unknown } | null;
}

// The opening line of MR preparation's conflict prompt (conflictPrompt of src/prompts.ts): it marks
// a conflict turn recorded without mr_conflict.
const CONFLICT_PROMPT = /^The factory's rebase of \S+ onto .+ stopped with conflicts in these files:\n/;

// The time of iteration `number` read line by line from events.jsonl at `path`. A turn counts when
// its prompt (the latest prompt line before its messages) carries the number and was not sent while
// the job was preparing_mr (the state of the latest state change before the prompt, in file order,
// which is the order of their ts), except in a conflict turn: MR preparation's MR text turn and its
// guard re-turns never publish, the conflict turn does. A conflict turn begins with a prompt marked
// mr_conflict or worded as conflictPrompt, and its continuations follow it up to the next state
// change. Only the Implementer's records count ({message} without a type; never review_message or
// gate_event). A line that cannot be parsed is skipped. Undefined when the file is missing or cannot
// be read (a read error other than a missing file is logged), or no counted result is recorded:
// the caller keeps its own values.
export async function iterationTime(path: string, number: number): Promise<IterationTime | undefined> {
  let state: unknown = null;
  // Whether a conflict turn began since the latest state change.
  let conflict = false;
  // Whether the messages that follow belong to a counted turn of the iteration.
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
      } catch { // a cut or broken line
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
