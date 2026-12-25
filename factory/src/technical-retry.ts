// The factory's own attempt at a stop of a technical failure of a workflow run. The stop itself is
// published as any other and its runner ends; RETRY_AFTER_MS later sf serve gives the stop's own
// command, the one its button or its message offers, and the user is notified only when that did not
// help. How many attempts a phase of the job gets is limits.technical_failure_retries, as the run's
// snapshot froze it (technicalRetries, src/workflow-schema.ts).
//
// Every step is a technical_retry row of the job's events (src/job-events.ts). retriedNotifier, around
// the state notifier of the runner and of sf serve, appends planned at a stop with an attempt left and
// holds the notification back, or failed at one whose attempts are used up. technicalRetryLook, sf
// serve's, reads the rows: it appends started and gives the command of an attempt that is due, and
// appends failed and notifies when the job is still at that stop afterwards. The rows are the only
// record, so a restart of sf serve loses no attempt: before it exits it waits for the rows and the
// notifications under way (settled, close), and an attempt it did not come to is the next one's.
//
// A stop is named by the time of its state change in the log. updated_at is not that time: a settlement
// may write it anew without a state change.
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Config } from './config.js';
import { FactoryError } from './errors.js';
import type { Execution } from './execution.js';
import { GO_ON_MESSAGE } from './execution/agent-holds.js';
import { LOGIN_EXHAUSTED_MESSAGE } from './execution/implementer-adapter.js';
import { NO_TEST_COMMAND } from './execution/workflow-dispatch-pickup.js';
import { frozenRun } from './execution/workflow-step-model.js';
import { type EventRecord, tailLines } from './job-events.js';
import type { Job, JobStore } from './jobs.js';
import type { stateNotifier } from './notify.js';
import { conflictHold } from './stops.js';
import { updateMarked } from './update.js';
import { usageLimit } from './usage-limit.js';
import { technicalRetryText } from './watch.js';
import { technicalRetries } from './workflow-schema.js';

// How long after the stop the attempt comes, how long its command may take to answer, and how often
// sf serve looks for attempts that are due.
export const RETRY_AFTER_MS = 5 * 60_000;
const RETRY_ANSWER_MS = 2 * 60_000;
export const RETRY_LOOK_EVERY_MS = 30_000;
// How long sf serve's shutdown still waits for the answer of a command it gave.
const CLOSING_ANSWER_MS = 5_000;
// The code of a failed row whose command was not given: since its plan the run left the workflow
// engine or cannot be read any more, the stop's command is another or none, or a line of the log
// behind the stop cannot be read.
const NOT_ALLOWED = 'attempt_not_allowed';

type RetryRow = Extract<EventRecord, { type: 'technical_retry' }>;
export type RetryCommand = RetryRow['command'];
// A row without what appendRow gives it.
type RetryStep = Omit<RetryRow, 'ts' | 'iteration' | 'type'>;
type Notifier = ReturnType<typeof stateNotifier>;

// The stops that get an attempt, by the code job.json holds, each with its own command. Any other
// code gets none.
export const RETRIED_STOPS: Readonly<Record<string, RetryCommand>> = {
  session_failed: 'go_on', turn_failed: 'go_on', workflow_auth_refresh_required: 'go_on',
  tests_unavailable: 'retry', e2e_unavailable: 'retry', fetch_failed: 'retry', last_review_failed: 'retry', dashboard_screenshots_missing: 'retry', workflow_floor_unmet: 'retry',
  review_failed: 'review',
};

type Stopped = Pick<Job, 'state'> & { error: NonNullable<Job['error']> };
const isListed = (job: Pick<Job, 'state' | 'error'>): job is Stopped => job.state === 'needs_human' && job.error !== undefined && Object.hasOwn(RETRIED_STOPS, job.error.code);

// The command of the attempt at the job's stop; undefined when the stop gets none: a code off the
// list, a usage limit, a login that was not renewed, a held rebase conflict, a workspace without a test
// command (only a setting helps there), or a quality floor whose message asks the user for an
// instruction instead of offering sf retry.
export function retryCommand(job: Pick<Job, 'state' | 'error'>, now: Date): RetryCommand | undefined {
  if (!isListed(job)) {
    return undefined;
  }
  const { code, message } = job.error;
  if (usageLimit(message, now, 'claude') !== undefined || message === LOGIN_EXHAUSTED_MESSAGE || message === NO_TEST_COMMAND || conflictHold(job)) {
    return undefined;
  }
  return code === 'workflow_floor_unmet' && !message.includes('sf retry') ? undefined : RETRIED_STOPS[code];
}

// ---------- The log ----------

// A state change of the log, and what a line holds of an attempt.
type StateRow = { ts: string; from: string | null; to: string; code: string | undefined };
type LogRow = { state: StateRow } | { retry: RetryRow };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const OUTCOMES: readonly unknown[] = ['planned', 'started', 'failed'];
const isTime = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));

// A line's state change or attempt row; undefined for any other record. Throws for a line that is no
// record, and for one of the two that is malformed.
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

// The parts of the log's end the last stop is looked for in, one after the other: what a reviewer
// still writes after a stop may push its state change far up.
const TAILS = [256 * 1024, 4 * 1024 * 1024, Number.POSITIVE_INFINITY];

// The stop the log ends in: its time, its code and its last attempt row. broken: a line behind it
// could not be read, which may have been a state change, so the job may have left the stop.
interface LastStop { stop: string; code: string | undefined; row: RetryRow | undefined; broken: boolean }

// The log's last state change that can be read, when it leads into needs_human, read from the log's
// end; undefined otherwise. A torn or malformed line behind it does not throw: the notification held
// back at the stop would never go out.
async function lastStop(path: string): Promise<LastStop | undefined> {
  for (const bytes of TAILS) {
    const rows: RetryRow[] = [];
    let broken = false;
    for (const line of (await tailLines(path, bytes)).reverse()) {
      let found: LogRow | undefined;
      try {
        found = line.trim() === '' ? undefined : logRow(line);
      } catch { // a torn or malformed line: told by broken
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

// The stop the job is at, with its last attempt row; undefined when the job is not at the log's last
// stop: its state or its error code is another.
async function stopOf(jobs: Pick<JobStore, 'eventsPath'>, job: Pick<Job, 'workspace' | 'ticket' | 'state' | 'error'>): Promise<LastStop | undefined> {
  const last = await lastStop(jobs.eventsPath(job.workspace, job.ticket));
  return last !== undefined && job.state === 'needs_human' && job.error?.code === last.code ? last : undefined;
}

// The card's line on the attempt at the job's stop; undefined at a stop that gets none, at one
// without a row and for a log that cannot be read, which is logged: the board shows the job anyway.
// An attempt whose time has passed reads as started.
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

// ---------- The count ----------

// The phases of a job, by its state, that count their attempts, and the states a phase may end in
// without having ended well.
const PHASES: readonly unknown[] = ['working', 'awaiting_review', 'preparing_mr'];
const STOPPED: readonly string[] = ['needs_human', 'paused', 'waiting_limit'];

// A stop of the log: the phase it came from (undefined: none that counts), and its attempt rows'
// first and last outcome.
interface SeenStop { stop: string; code: string | undefined; phase: string | undefined; first: RetryRow['outcome'] | undefined; last: RetryRow['outcome'] | undefined }

// The stop a log ends in, with the attempts its phase has used and when the last of them started.
// One pass over the whole log. A phase that ends well starts its own count again; a stop that somebody
// else than the factory moved the job on from starts all of them again. A log that cannot be read to
// its end, or holds a line that cannot, throws: the line may have been an attempt.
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

// ---------- Who plans ----------

// How many attempts a phase of the job gets: 0 when its run is not on the workflow engine or cannot be
// read, which is logged.
async function attemptsAllowed(jobs: JobStore, config: Config, job: Job): Promise<number> {
  const run = await frozenRun({ store: { jobs }, settings: { config } }, job, (error) => console.error(`${job.workspace}/${job.ticket}: the workflow run cannot be read, so the factory does not try again by itself:`, error));
  return run === undefined ? 0 : technicalRetries(run.workflow.limits);
}

// The row as a line of its own: a log whose last line has no end (its writer died) gets that end first,
// or the row would be lost in that line. The tail of one byte holds no line unless the byte is a line's end.
async function appendRow(jobs: JobStore, job: Job, now: Date, row: RetryStep): Promise<void> {
  const path = jobs.eventsPath(job.workspace, job.ticket);
  if ((await tailLines(path, 1)).length === 0) {
    await appendFile(path, '\n', { mode: 0o600 });
  }
  await jobs.appendEvent(job.workspace, job.ticket, { ts: now.toISOString(), iteration: job.iteration, type: 'technical_retry', ...row });
}

// What a call of retriedNotifier decided: whether the notification is held back, and the stop it
// decided on (undefined: none that could be told, or none that gets an attempt).
interface Decision { stop: string | undefined; held: boolean }

const SENT: Decision = { stop: undefined, held: false };

// The decision at a stop whose code is listed, and its row. command: undefined when its message gives
// none. before: the last decision on the job here; a stop decided before, here or by a row of the log,
// gets no other row.
async function decide(jobs: JobStore, config: Config, job: Job, command: RetryCommand | undefined, now: Date, before: Decision): Promise<Decision> {
  // An attempt planned or started is ended by the look, which tells the user: also when the stop, its
  // run or its log would allow none now.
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
  const left = used < allowed || lastAt === undefined; // lastAt is there whenever used is above 0
  try {
    await appendRow(jobs, job, now, { stop, command, ...(left ? { outcome: 'planned', at: new Date(Date.parse(stop) + RETRY_AFTER_MS).toISOString() } : { outcome: 'failed', at: lastAt }) });
  } catch (error) {
    console.error(`${job.workspace}/${job.ticket}: the factory's own attempt could not be recorded, so there is none:`, error);
    return { stop, held: false };
  }
  return { stop, held: left };
}

// The state notifier with the factory's own attempts before the user is told: at a stop with an
// attempt left the attempt is planned and the notification held back, as it is while an attempt at the
// stop is planned or started; at every other state change, at a run or a log that cannot be read and at
// a row that cannot be written, notify is called as given.
// The promise covers the row and the notification, and never rejects. settled waits, for sf serve's
// shutdown, until no call at a stop of the list is under way, one that comes meanwhile too.
export function retriedNotifier(notify: Notifier, jobs: JobStore, config: Config, clock: () => Date = () => new Date()): { notify: Notifier; settled: () => Promise<void> } {
  // The last decision on each job, which the next call for it waits for.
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

// ---------- Who acts ----------

interface RetryLookOptions {
  jobs: JobStore;
  // The commands as the buttons give them.
  execution: Pick<Execution, 'say' | 'retryMr' | 'retryReview'>;
  // Its stateDir holds the updating marker: no attempt while that is set.
  config: Config;
  // The state notifier, not wrapped.
  notify: Notifier;
  // The board, after each row written and after a look that found a new one.
  refresh: () => void;
  clock?: () => Date;
  answerMs?: number;
}

// One look at the jobs' stops, for sf serve to take at its start and every RETRY_LOOK_EVERY_MS: gives
// the commands of the attempts that are due, side by side, and settles each. A call while a look still
// runs joins it. Never rejects: a look, or one job of it, that fails is logged. close, for sf serve's
// shutdown: from then on no attempt starts, and it waits for the rows and the notifications of the look
// under way. A command without an answer CLOSING_ANSWER_MS later keeps its started row, which the next
// sf serve settles.
export function technicalRetryLook({ jobs, config, execution, notify, refresh, clock = () => new Date(), answerMs = RETRY_ANSWER_MS }: RetryLookOptions): { look: () => Promise<void>; close: () => Promise<void> } {
  const closing = new AbortController();

  const append = async (job: Job, row: RetryStep): Promise<void> => {
    await appendRow(jobs, job, clock(), row);
    refresh();
  };

  // The job while it is still at the stop and the stop's last row has the outcome given. The log is
  // read before job.json, which a state change writes first: one under way shows in one of the two.
  // broken: as lastStop tells it.
  const still = async (job: Job, stop: string, outcome: RetryRow['outcome']): Promise<{ current: Job; broken: boolean } | undefined> => {
    const last = await lastStop(jobs.eventsPath(job.workspace, job.ticket));
    const current = await jobs.read(job.workspace, job.ticket);
    return last?.stop === stop && last.row?.outcome === outcome && current?.created_at === job.created_at && current.state === 'needs_human' && current.error?.code === last.code ? { current, broken: last.broken } : undefined;
  };

  // The end of an attempt that began at at: nothing when the job left the stop; else its failed row,
  // with the refusal's code, and the usual notification of the stop, without the extra lines the
  // stop's own call may have had.
  const settle = async (job: Job, { stop, command }: RetryRow, at: string, code?: string): Promise<void> => {
    const found = await still(job, stop, 'started');
    if (found !== undefined) {
      await append(found.current, { stop, command, outcome: 'failed', at, ...(code !== undefined ? { code } : {}) });
      await notify(found.current, 'needs_human');
    }
  };

  const give = ({ workspace, ticket }: Job, command: RetryCommand): Promise<unknown> => (
    command === 'go_on' ? execution.say(workspace, ticket, GO_ON_MESSAGE) : command === 'retry' ? execution.retryMr(workspace, ticket) : execution.retryReview(workspace, ticket)
  );

  // The command's end: {} once it answered or broke, or answerMs later without an answer (the runner's
  // own time limit is one too); a refusal's code; undefined when none of them came until
  // CLOSING_ANSWER_MS after close.
  const answerOf = async (job: Job, command: RetryCommand): Promise<{ code?: string } | undefined> => {
    const ended = new AbortController();
    const { signal } = ended; // aborted: the command ended first, and nobody waits for the others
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

  // An attempt that is due. Whether it is still allowed is asked again, as at its plan: one that is not
  // ends like a refused one, so the notification held back goes out. A log with a broken line behind the
  // stop allows none: the line may say that the job moved on.
  const attempt = async (job: Job, row: RetryRow): Promise<void> => {
    const allowed = await attemptsAllowed(jobs, config, job);
    const found = await still(job, row.stop, 'planned');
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

  // Every current job whose job.json can be read and is its directory's own, as list() has them: one
  // that cannot must not keep the others at a stop whose notification is held back, and a copy of
  // another job's must not give that job twice.
  const currentJobs = async (): Promise<Job[]> => {
    try {
      return await jobs.list();
    } catch (error) {
      console.error(error);
      return (await jobs.listAll()).flatMap(({ workspace, name, job }) => (job?.workspace === workspace && job.ticket === name ? [job] : []));
    }
  };

  // The last rows the look before saw, by job, stop and outcome.
  let known: ReadonlySet<string> = new Set();
  const look = async (): Promise<void> => {
    const time = clock();
    const seen = new Set<string>();
    const work: Array<() => Promise<void>> = [];
    // By the code alone: a stop whose message changed since the plan still has a notification held back.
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
        // Its command's answer never reached this process: sf serve ended meanwhile.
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
