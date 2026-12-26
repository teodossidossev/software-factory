// Measure lead time from job events against the workspace's target for the Task size.
import { norms } from './norms.js';
import { type JobState, type JobStore, statesWith, TERMINAL_STATES } from './jobs.js';
import { parseFrontMatter, type TaskSize, taskSize } from './task-file.js';

export type LeadPart = 'working' | 'waiting_for_user' | 'in_user_hands' | 'parked';

// Handed-over time belongs to the user's checkout, even though the job awaits the user.
export const LEAD_PARTS: Readonly<Record<LeadPart, readonly JobState[]>> = Object.freeze({
  working: ['starting', 'working', 'running_step', 'awaiting_review', 'preparing_mr'],
  waiting_for_user: ['needs_human', 'ready_for_human_review'],
  in_user_hands: ['handed_over'],
  parked: ['paused', 'waiting_limit'],
});

const PART_OF: ReadonlyMap<string, LeadPart> = new Map(
  (Object.entries(LEAD_PARTS) as Array<[LeadPart, readonly JobState[]]>).flatMap(([part, states]) => states.map((state) => [state, part] as const)),
);
// Job history can contain state strings outside JobState.
const READY_STATES: readonly string[] = statesWith('ready');
const ENDING_STATES: readonly string[] = TERMINAL_STATES;
const PARTS = Object.keys(LEAD_PARTS) as LeadPart[];

// The dashboard history uses to for state changes and state for the request's mr_state.
export interface LeadEvent { ts: string; to?: string; event?: string; state?: string }

export interface LeadClock {
  started_at: string | null;
  ready_at: string | null;
  // Aborts and failures stop the clock without setting done_at.
  done_at: string | null;
  // Total adds the four rounded parts in whole seconds.
  seconds: Record<LeadPart | 'total', number>;
  // Direct transitions back to working from a ready state.
  returns: number;
  over_target: boolean;
}

// Read in log order and stop at the first terminal state or merged request with a valid date.
// A backward timestamp adds zero for that interval. Use now for an open clock.
export function leadTime(events: readonly LeadEvent[], now: Date, targetHours: number): LeadClock {
  const millis: Record<LeadPart, number> = { working: 0, waiting_for_user: 0, in_user_hands: 0, parked: 0 };
  let startedAt: string | null = null;
  let readyAt: string | null = null;
  let doneAt: string | null = null;
  let returns = 0;
  let current: string | undefined;
  let since = 0;
  let ended = false;
  const close = (at: number): void => {
    const part = current === undefined ? undefined : PART_OF.get(current);
    if (part !== undefined) {
      millis[part] += Math.max(0, at - since);
    }
  };
  for (const event of events) {
    const at = typeof event.ts === 'string' ? Date.parse(event.ts) : Number.NaN;
    if (Number.isNaN(at)) {
      continue;
    }
    if (typeof event.to === 'string') {
      if (startedAt === null) {
        startedAt = event.ts;
      } else {
        close(at);
      }
      if (event.to === 'working' && current !== undefined && READY_STATES.includes(current)) {
        returns += 1;
      }
      if (readyAt === null && READY_STATES.includes(event.to)) {
        readyAt = event.ts;
      }
      current = event.to;
      since = at;
      if (ENDING_STATES.includes(event.to)) {
        doneAt = event.to === 'pushed' ? event.ts : null;
        ended = true;
        break;
      }
    } else if (event.event === 'merge_request' && event.state === 'merged') {
      // A merge before the first state change leaves the clock empty.
      if (startedAt !== null) {
        close(at);
        doneAt = event.ts;
      }
      ended = true;
      break;
    }
  }
  if (!ended && startedAt !== null) {
    close(now.getTime());
  }
  const seconds = { working: 0, waiting_for_user: 0, in_user_hands: 0, parked: 0, total: 0 };
  for (const part of PARTS) {
    seconds[part] = Math.round(millis[part] / 1000);
    seconds.total += seconds[part];
  }
  return { started_at: startedAt, ready_at: readyAt, done_at: doneAt, seconds, returns, over_target: seconds.total > targetHours * 3600 };
}

export type JobLead = { size: TaskSize; target_hours: number } & LeadClock;

// name is the job directory name and normsDir is the configuration directory.
// Never throws. Missing or unreadable Task copies count as medium and bad norms use defaults.
export async function jobLead(jobs: JobStore, workspace: string, name: string, events: readonly LeadEvent[], normsDir: string, now = new Date()): Promise<JobLead> {
  let size: TaskSize = 'medium';
  try {
    const copy = await jobs.readTaskCopy(workspace, name);
    const fields = copy === undefined ? undefined : parseFrontMatter(copy);
    if (fields !== undefined) {
      size = taskSize(fields);
    }
  } catch { // A failed Task read or parse leaves the size at medium.
  }
  const targetHours = (await norms(workspace, normsDir)).norms.lead_time_hours[size];
  return { size, target_hours: targetHours, ...leadTime(events, now, targetHours) };
}
