// Automatic retries use the command offered at a workflow stop before notifying the user.
// The frozen workflow sets the number of attempts per phase (ADR 0006, Limits).
// The event log keeps retry state across serve restarts. A started row is settled without a replay.
// Identify a stop by its state event time because settlement can change job.json's updated_at.
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Config } from './config.js';
import { FactoryError } from './errors.js';
import type { Execution } from './execution.js';
import { GO_ON_MESSAGE } from './execution/agent-holds.js';
import { LOGIN_EXHAUSTED_MESSAGE } from './execution/implementer-adapter.js';
import { STEP_AUTH_INSTRUCTION, WORKFLOW_AUTH_REFRESH_REQUIRED } from './execution/workflow-agent-launch.js';
import { isNoTestCommand } from './execution/workflow-dispatch-pickup.js';
import { frozenRun } from './execution/workflow-step-model.js';
import { type EventRecord, tailLines } from './job-events.js';
import type { Job, JobStore } from './jobs.js';
import type { stateNotifier } from './notify.js';
import { atJudgement, isJudgementStop, isUnstartedStop } from './own-step-result.js';
import { updateMarked } from './update.js';
import { usageLimit } from './usage-limit.js';
import { technicalRetryText } from './watch.js';
import { technicalRetries } from './workflow-schema.js';

export const RETRY_AFTER_MS = 5 * 60_000;
const RETRY_ANSWER_MS = 2 * 60_000;
export const RETRY_LOOK_EVERY_MS = 30_000;
const CLOSING_ANSWER_MS = 5_000;
const NOT_ALLOWED = 'attempt_not_allowed';

type RetryRow = Extract<EventRecord, { type: 'technical_retry' }>;
export type RetryCommand = RetryRow['command'];
type RetryStep = Omit<RetryRow, 'ts' | 'iteration' | 'type'>;
type Notifier = ReturnType<typeof stateNotifier>;

export const RETRIED_STOPS: Readonly<Record<string, RetryCommand>> = {
  session_failed: 'go_on', turn_failed: 'go_on', workflow_auth_refresh_required: 'go_on',
  tests_unavailable: 'retry', e2e_unavailable: 'retry', fetch_failed: 'retry', last_review_failed: 'retry', dashboard_screenshots_missing: 'retry', workflow_floor_unmet: 'retry',
  own_step_failed: 'retry', review_failed: 'review',
};

type Stopped = Pick<Job, 'state'> & { error: NonNullable<Job['error']> };
const isListed = (job: Pick<Job, 'state' | 'error'>): job is Stopped => job.state === 'needs_human' && job.error !== undefined && Object.hasOwn(RETRIED_STOPS, job.error.code);

// Skip stops that need a user action, such as a new login, a missing test command, a step that asks for
// changes or one whose inputs are lost.
export function retryCommand(job: Pick<Job, 'state' | 'error'>, now: Date): RetryCommand | undefined {
  if (!isListed(job)) {
    return undefined;
  }
  const { code, message } = job.error;
  if (isJudgementStop(job.error) || isUnstartedStop(job.error) || usageLimit(message, now, 'claude') !== undefined || message === LOGIN_EXHAUSTED_MESSAGE || isNoTestCommand(message)) {
    return undefined;
  }
  // A workflow step before the first change takes no message. Only its message tells this sign-in apart.
  if (code === WORKFLOW_AUTH_REFRESH_REQUIRED && message === STEP_AUTH_INSTRUCTION) {
    return 'retry';
  }
  return code === 'workflow_floor_unmet' && !message.includes('sf retry') ? undefined : RETRIED_STOPS[code];
}

type StateRow = { ts: string; from: string | null; to: string; code: string | undefined };
type LogRow = { state: StateRow } | { retry: RetryRow };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const OUTCOMES: readonly unknown[] = ['planned', 'started', 'failed'];
const isTime = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));

// Ignore other record types. Throw on invalid JSON or a malformed state or retry row.
function logRow(line: string): LogRow | undefined {
  const record: unknown = JSON.parse(line);
  if (!isObject(record)) {
    throw new Error('a line of the event log is not a record');
  }
  if (record.type === 'technical_retry') {
    if (!isTime(record.stop) || !isTime(record.at) || !OUTCOMES.includes(record.outcome)) {
      throw new Error('a technical_retry row of the event log is malformed');
    }
    return { retry: record as unknown as RetryRow };
  }
  if (record.type !== undefined || record.state === undefined) {
    return undefined;
  }
  const { state } = record;
  if (!isObject(state) || typeof state.to !== 'string' || !isTime(record.ts)) {
    throw new Error('a state change of the event log is malformed');
  }
  return { state: { ts: record.ts, from: typeof state.from === 'string' ? state.from : null, to: state.to, code: isObject(state.error) ? String(state.error.code) : undefined } };
}

// Output written after a stop can push its state change far back in the log.
const TAILS = [256 * 1024, 4 * 1024 * 1024, Number.POSITIVE_INFINITY];

// A broken line after the stop may hide a later state change.
interface LastStop { stop: string; code: string | undefined; row: RetryRow | undefined; broken: boolean }

// Return the last stop even if a later row is malformed so the retry scan can notify the user.
async function lastStop(path: string): Promise<LastStop | undefined> {
  for (const bytes of TAILS) {
    const rows: RetryRow[] = [];
    let broken = false;
    for (const line of (await tailLines(path, bytes)).reverse()) {
      let found: LogRow | undefined;
      try {
        found = line.trim() === '' ? undefined : logRow(line);
      } catch { // A malformed row marks the log broken.
        broken = true;
      }
      if (found !== undefined && 'retry' in found) {
        rows.push(found.retry);
      } else if (found !== undefined) {
        const { ts, to, code } = found.state;
        return to === 'needs_human' ? { stop: ts, code, row: rows.find((row) => row.stop === ts), broken } : undefined;
      }
    }
  }
  return undefined;
}

async function stopOf(jobs: Pick<JobStore, 'eventsPath'>, job: Pick<Job, 'workspace' | 'ticket' | 'state' | 'error'>): Promise<LastStop | undefined> {
  const last = await lastStop(jobs.eventsPath(job.workspace, job.ticket));
  return last !== undefined && job.state === 'needs_human' && job.error?.code === last.code ? last : undefined;
}

// An overdue plan displays as started. If the log cannot be read, log the error and omit the note.
export async function technicalRetryNote(jobs: Pick<JobStore, 'eventsPath'>, job: Job, now = new Date()): Promise<string | undefined> {
  if (retryCommand(job, now) === undefined) {
    return undefined;
  }
  const row = await stopOf(jobs, job).then((last) => last?.row, (error: unknown) => void console.error(error));
  if (row === undefined) {
    return undefined;
  }
  return technicalRetryText(row.outcome === 'planned' && Date.parse(row.at) <= now.getTime() ? { ...row, outcome: 'started' } : row);
}

const PHASES: readonly unknown[] = ['running_step', 'working', 'awaiting_review', 'preparing_mr'];
const STOPPED: readonly string[] = ['needs_human', 'paused', 'waiting_limit'];

interface SeenStop { stop: string; code: string | undefined; phase: string | undefined; first: RetryRow['outcome'] | undefined; last: RetryRow['outcome'] | undefined }

// Only started rows count. Leaving needs_human without one as the last row resets all counts.
// Leaving a phase for a state outside STOPPED resets that phase's count.
// Throw on a malformed row because it could hide an attempt.
async function attemptsOf(path: string): Promise<(SeenStop & { used: number; lastAt: string | undefined }) | undefined> {
  const attempts = new Map<string, { used: number; lastAt: string }>();
  const stops = new Map<string, SeenStop>();
  let at: SeenStop | undefined;
  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Number.POSITIVE_INFINITY })) {
    const found = line.trim() === '' ? undefined : logRow(line);
    if (found === undefined) {
      continue;
    }
    if ('retry' in found) {
      const { stop, outcome, at: time } = found.retry;
      const own = stops.get(stop);
      if (own !== undefined) {
        own.first ??= outcome;
        own.last = outcome;
        if (outcome === 'started' && own.phase !== undefined) {
          attempts.set(own.phase, { used: (attempts.get(own.phase)?.used ?? 0) + 1, lastAt: time });
        }
      }
      continue;
    }
    const { ts, from, to, code } = found.state;
    if (from === 'needs_human') {
      if (at?.last !== 'started') {
        attempts.clear();
      }
    } else if (from !== null && !STOPPED.includes(to)) {
      attempts.delete(from);
    }
    if (to === 'needs_human') {
      at = { stop: ts, code, phase: from === 'needs_human' ? at?.phase : from !== null && PHASES.includes(from) ? from : undefined, first: undefined, last: undefined };
      stops.set(ts, at);
    } else {
      at = undefined;
    }
  }
  const count = at?.phase === undefined ? undefined : attempts.get(at.phase);
  return at === undefined ? undefined : { ...at, used: count?.used ?? 0, lastAt: count?.lastAt };
}

// Old runs, unreadable workflow snapshots and a step that asks for changes get zero attempts.
async function attemptsAllowed(jobs: JobStore, config: Config, job: Job): Promise<number> {
  const run = await frozenRun({ store: { jobs }, settings: { config } }, job, (error) => console.error(`${job.workspace}/${job.ticket}: the workflow run cannot be read, so the factory does not try again by itself:`, error));
  if (run === undefined) {
    return 0;
  }
  return atJudgement(job, run.checkpoint) ? 0 : technicalRetries(run.workflow.limits);
}

async function appendRow(jobs: JobStore, job: Job, now: Date, row: RetryStep): Promise<void> {
  await jobs.endTornEvent(job.workspace, job.ticket);
  await jobs.appendEvent(job.workspace, job.ticket, { ts: now.toISOString(), iteration: job.iteration, type: 'technical_retry', ...row });
}

interface Decision { stop: string | undefined; held: boolean }

const SENT: Decision = { stop: undefined, held: false };

// Reuse a decision for the same stop so notifications do not append duplicate rows.
async function decide(jobs: JobStore, config: Config, job: Job, command: RetryCommand | undefined, now: Date, before: Decision): Promise<Decision> {
  // Once a retry is planned or started, let the retry scan decide when to notify the user.
  const last = await stopOf(jobs, job);
  if (last?.row?.outcome === 'planned' || last?.row?.outcome === 'started') {
    return { stop: last.stop, held: true };
  }
  const allowed = command === undefined ? 0 : await attemptsAllowed(jobs, config, job);
  if (command === undefined || allowed === 0) {
    return SENT;
  }
  const seen = await attemptsOf(jobs.eventsPath(job.workspace, job.ticket));
  if (seen === undefined || seen.phase === undefined || seen.code !== job.error?.code) {
    return SENT;
  }
  const { stop, first, used, lastAt } = seen;
  if (before.stop === stop) {
    return before;
  }
  if (first !== undefined) {
    return { stop, held: first === 'planned' };
  }
  const left = used < allowed || lastAt === undefined;
  try {
    await appendRow(jobs, job, now, { stop, command, ...(left ? { outcome: 'planned', at: new Date(Date.parse(stop) + RETRY_AFTER_MS).toISOString() } : { outcome: 'failed', at: lastAt }) });
  } catch (error) {
    console.error(`${job.workspace}/${job.ticket}: the factory's own attempt could not be recorded, so there is none:`, error);
    return { stop, held: false };
  }
  return { stop, held: left };
}

// If planning fails, send the original notification. With stateNotifier this promise never rejects.
// settled waits for pending listed stops, including ones added while it waits.
export function retriedNotifier(notify: Notifier, jobs: JobStore, config: Config, clock: () => Date = () => new Date()): { notify: Notifier; settled: () => Promise<void> } {
  const decided = new Map<string, Promise<Decision>>();
  const pending = new Set<Promise<void>>();
  return {
    notify: (job, from, lines) => {
      if (!isListed(job)) {
        return notify(job, from, lines);
      }
      const command = retryCommand(job, clock());
      const key = `${job.workspace}/${job.ticket}`;
      const next = (decided.get(key) ?? Promise.resolve(SENT)).then((before) => decide(jobs, config, job, command, clock(), before)).catch((error: unknown) => {
        console.error(`${key}: the event log cannot be read, so the factory does not try again by itself:`, error);
        return SENT;
      });
      decided.set(key, next);
      const told = next.then(({ held }) => (held ? undefined : notify(job, from, lines))).finally(() => pending.delete(told));
      pending.add(told);
      return told;
    },
    settled: async () => {
      while (pending.size > 0) {
        await Promise.allSettled(pending);
      }
    },
  };
}

interface RetryLookOptions {
  jobs: JobStore;
  execution: Pick<Execution, 'say' | 'retryMr' | 'retryReview'>;
  config: Config;
  // Use the underlying notifier so settlement cannot plan a retry.
  notify: Notifier;
  refresh: () => void;
  clock?: () => Date;
  answerMs?: number;
}

// Concurrent calls join the active look. Errors are logged and the look resolves.
// close stops new attempts and waits for pending work. A command that misses the shutdown
// grace period leaves its started row for the next serve to settle.
export function technicalRetryLook({ jobs, config, execution, notify, refresh, clock = () => new Date(), answerMs = RETRY_ANSWER_MS }: RetryLookOptions): { look: () => Promise<void>; close: () => Promise<void> } {
  const closing = new AbortController();

  const append = async (job: Job, row: RetryStep): Promise<void> => {
    await appendRow(jobs, job, clock(), row);
    refresh();
  };

  // A transition saves job.json before its state event. Read the log first so a transition
  // without a state event yet can still be caught by the job.json check.
  const still = async (job: Job, stop: string, outcome: RetryRow['outcome']): Promise<{ current: Job; broken: boolean } | undefined> => {
    const last = await lastStop(jobs.eventsPath(job.workspace, job.ticket));
    const current = await jobs.read(job.workspace, job.ticket);
    return last?.stop === stop && last.row?.outcome === outcome && current?.created_at === job.created_at && current.state === 'needs_human' && current.error?.code === last.code ? { current, broken: last.broken } : undefined;
  };

  // Notify only if the job is at the same stop after the attempt.
  const settle = async (job: Job, { stop, command }: RetryRow, at: string, code?: string): Promise<void> => {
    const found = await still(job, stop, 'started');
    if (found !== undefined) {
      await append(found.current, { stop, command, outcome: 'failed', at, ...(code !== undefined ? { code } : {}) });
      // Rebuild the stop notification from the saved job. The original extra lines are unavailable.
      await notify(found.current, 'needs_human');
    }
  };

  // The job can stop anew before the command arrives, so a Retry says that the factory gives it.
  const give = ({ workspace, ticket }: Job, command: RetryCommand): Promise<unknown> => (
    command === 'go_on' ? execution.say(workspace, ticket, GO_ON_MESSAGE) : command === 'retry' ? execution.retryMr(workspace, ticket, true) : execution.retryReview(workspace, ticket)
  );

  // Undefined leaves the attempt unsettled for the next serve.
  // A runner timeout waits out the answer window so a late transition can take effect.
  const answerOf = async (job: Job, command: RetryCommand): Promise<{ code?: string } | undefined> => {
    const ended = new AbortController();
    const { signal } = ended;
    const late = sleep(answerMs, {}, { signal }).catch(() => ({}));
    const closed = (closing.signal.aborted ? Promise.resolve() : once(closing.signal, 'abort', { signal })).then(() => sleep(CLOSING_ANSWER_MS, undefined, { signal })).catch(() => undefined);
    const answer = give(job, command).then(() => ({}), (error: unknown) => {
      console.error(`${job.workspace}/${job.ticket}: the factory's own ${command} was not carried out:`, error);
      return !(error instanceof FactoryError) ? {} : error.code === 'runner_timeout' ? late : { code: error.code };
    });
    try {
      return await Promise.race([answer, late, closed]);
    } finally {
      ended.abort();
    }
  };

  // Recheck the command before issuing it. A broken log may hide a state change.
  // If that command is disallowed, settle so the held notification goes out.
  const attempt = async (job: Job, row: RetryRow): Promise<void> => {
    const allowed = await attemptsAllowed(jobs, config, job);
    const found = await still(job, row.stop, 'planned');
    // Leave the retry planned during an update so a later scan can try it.
    if (found === undefined || closing.signal.aborted || updateMarked(config.stateDir)) {
      return;
    }
    const { current, broken } = found;
    const now = clock();
    const at = now.toISOString();
    const command = allowed > 0 && !broken ? retryCommand(current, now) : undefined;
    await append(current, { stop: row.stop, command: row.command, outcome: 'started', at });
    const end = command === undefined || command !== row.command ? { code: NOT_ALLOWED } : await answerOf(current, command);
    if (end !== undefined) {
      await settle(current, row, at, end.code);
    }
  };

  // Skip unreadable jobs so others can settle. Match directory names to avoid retrying a copy.
  const currentJobs = async (): Promise<Job[]> => {
    try {
      return await jobs.list();
    } catch (error) {
      console.error(error);
      return (await jobs.listAll()).flatMap(({ workspace, name, job }) => (job?.workspace === workspace && job.ticket === name ? [job] : []));
    }
  };

  let known: ReadonlySet<string> = new Set();
  const look = async (): Promise<void> => {
    const time = clock();
    const seen = new Set<string>();
    const work: Array<() => Promise<void>> = [];
    // Filter by code so a changed message cannot strand a held notification.
    for (const job of (await currentJobs()).filter(isListed)) {
      const row = await stopOf(jobs, job).then((stop) => stop?.row, (error: unknown) => void console.error(error));
      if (row === undefined) {
        continue;
      }
      seen.add(`${job.workspace}/${job.ticket} ${row.stop} ${row.outcome}`);
      const age = time.getTime() - Date.parse(row.at);
      if (row.outcome === 'planned' && age >= 0) {
        work.push(() => attempt(job, row));
      } else if (row.outcome === 'started' && age >= answerMs) {
        // Settle a started row left by an earlier serve without issuing the command again.
        work.push(() => settle(job, row, row.at));
      }
    }
    if ([...seen].some((row) => !known.has(row))) {
      refresh();
    }
    known = seen;
    await Promise.all(work.map((step) => step().catch((error: unknown) => console.error(error))));
  };

  let running: Promise<void> | undefined;
  return {
    look: () => {
      if (running === undefined && closing.signal.aborted) {
        return Promise.resolve();
      }
      running ??= look().catch((error: unknown) => console.error(error)).finally(() => {
        running = undefined;
      });
      return running;
    },
    close: () => {
      closing.abort();
      return running ?? Promise.resolve();
    },
  };
}
