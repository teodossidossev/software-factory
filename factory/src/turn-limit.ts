// Decides whether to continue an Implementer turn after it reaches maxTurns.
import { type Job, TERMINAL_STATES } from './jobs.js';
import { patchDigest } from './patch.js';
import type { ToolCall } from './session.js';

// Sent into the same session.
export const CONTINUE_PROMPT = 'You reached the turn limit of this turn. Continue where you stopped; do not redo finished work.';
export const REPEAT_WINDOW = 20;
export const MAX_REPEATS = 3;
const INPUT_CHARS = 120;

// Hash the full diff, including binaries, so edits beyond the displayed patch count.
export interface WorktreeState {
  paths: string[];
  hash: string;
}

export function worktreeState(cwd: string, baseCommit: string): Promise<WorktreeState> {
  return patchDigest(cwd, baseCommit);
}

// An unreadable worktree gives undefined and cannot justify continuing.
export function worktreeChanged(start: WorktreeState | undefined, end: WorktreeState | undefined): boolean | undefined {
  if (start === undefined || end === undefined) {
    return undefined;
  }
  return start.hash !== end.hash || start.paths.length !== end.paths.length || start.paths.some((path, index) => path !== end.paths[index]);
}

function callKey(call: ToolCall): string {
  return `${call.name} ${JSON.stringify(call.input ?? {})}`;
}

export function repeatedCall(calls: readonly ToolCall[]): string | undefined {
  const counts = new Map<string, number>();
  for (const call of calls.slice(-REPEAT_WINDOW)) {
    const key = callKey(call);
    const count = (counts.get(key) ?? 0) + 1;
    if (count > MAX_REPEATS) {
      return key.length > INPUT_CHARS ? `${key.slice(0, INPUT_CHARS - 1)}…` : key;
    }
    counts.set(key, count);
  }
  return undefined;
}

export interface LimitInput {
  maxTurns: number;
  // True if the job's workflow froze maxTurns at claim time.
  frozen?: boolean;
  // Undefined means the worktree could not be read.
  changed: boolean | undefined;
  calls: readonly ToolCall[];
  continued: number;
  allowed: number;
}

export type LimitDecision = { continue: true } | { continue: false; message: string };

export function limitDecision(turn: LimitInput): LimitDecision {
  const steps = `The Implementer used all ${turn.maxTurns} steps of this turn`;
  const repeating = repeatedCall(turn.calls);
  if (repeating !== undefined || turn.changed !== true) {
    const unchanged = turn.changed === true ? '' : turn.changed === false ? ' without changing files' : ' and its changes to the files could not be read';
    const loop = repeating !== undefined ? ` and was repeating \`${repeating.replace(/`/g, "'")}\`` : '';
    return { continue: false, message: `${steps}${unchanged}${loop}.` };
  }
  if (turn.continued >= turn.allowed) {
    const times = turn.continued + 1;
    const inARow = times === 1 ? '' : times === 2 ? ' twice in a row' : ` ${times} times in a row`;
    const cap = turn.frozen === true ? "implementer_max_turns in the workspace's workflow file" : 'SF_MAX_TURNS';
    return { continue: false, message: `${steps}${inARow}; it may need a smaller task or a higher ${cap}.` };
  }
  return { continue: true };
}

// The max_turns error takes precedence over the continuation notice.
export function turnLimitLine(job: Pick<Job, 'state' | 'turn_limit' | 'error'>): string | undefined {
  if (job.turn_limit === undefined || TERMINAL_STATES.includes(job.state) || job.error?.code === 'max_turns') {
    return undefined;
  }
  const { continued, allowed } = job.turn_limit;
  return `The Implementer reached the turn limit while making progress; the factory went on by itself (${continued} of ${Math.max(continued, allowed)}).`;
}
