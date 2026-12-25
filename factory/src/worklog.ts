// The daily worklog: the Worklog service of sf serve (the list, one day, a run, the user's rows,
// approve, dismiss and the settings) over the per-day store (src/worklog-store.ts) and the proposal
// command (src/worklog-run.ts), which the timer (src/worklog-schedule.ts), the dashboard's
// api/worklog routes and the sf worklog commands share. The feature is off unless workspaces.json's
// `worklog` says "on": true; then every action is refused with worklog_off and only the reads answer.
// One run at a time (run_busy); a run answers at once and goes on in the background, and its end
// tells the pages (onChange). Approve writes the day's added rows to Jira (src/worklog-jira.ts):
// the day is logging while the writes run (one at a time per day: day_busy), then logged, or
// partly_logged with each row's reason, and approve answers once they end.
// Below the service, the sf worklog commands of src/commands.ts's table (spread into its COMMANDS)
// and how the CLI prints their answers.
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { Answer, Command, Result } from './commands.js';
import { FactoryError } from './errors.js';
import {
  configDir as defaultConfigDir, ISSUE_SITE_PATTERN, JIRA_ACCOUNT_ID_MESSAGE, JIRA_SITE_MESSAGE, loadRegistry, type Registry, saveRegistry, WORKLOG_DAY_MINUTES, type WorklogSettings, worklogSettings,
} from './registry.js';
import { type RowResult, type WorklogSession, type WriteResult, type WriteRow, writeWorklogs } from './worklog-jira.js';
import { type RunOutcome, runProposal } from './worklog-run.js';
import {
  APPROVE_STATES, applyRowEdits, type Day, type DayState, dateOf, dayView, daysBetween, DISMISS_REASONS, type DismissReason, interruptedWrites, isWorkday, localDate, newDay, OPEN_STATES,
  type DayView, type RowEdit, RUN_STATES, totalMinutes, withProposal, withWriteResults, workdayBefore, WorklogStore, WRITTEN_ACTIONS, type WrittenRow,
} from './worklog-store.js';

// The oldest day a run takes, in days before today; the history the list shows.
export const MAX_RUN_AGE_DAYS = 60;
export const HISTORY_DAYS = 30;

export type RunCommand = (command: string, date: string, options: { stateDir: string; configDir: string; signal: AbortSignal }) => Promise<RunOutcome>;

export interface WorklogOptions {
  stateDir: string;
  configDir?: string;
  now?: () => Date;
  // The Execution's exclusive lock, under which the settings write workspaces.json.
  exclusive?: <T>(work: () => Promise<T>) => Promise<T>;
  // A run started or ended, or a day changed (the dashboard's pages).
  onChange?: () => void;
  // The command's run; runProposal by default.
  run?: RunCommand;
  // Approve's write session (src/worklog-jira.ts): the Claude Code executable and the model
  // (sf serve's review model), and the session itself (runStructuredSession by default; tests give a fake).
  claudePath?: string | undefined;
  model?: string | undefined;
  writeSession?: WorklogSession | undefined;
}

export interface WorklogSettingsView extends WorklogSettings {
  // Whether the command is an executable file, and why not.
  command_ok: boolean;
  command_problem: string | null;
}

export interface DaySummary {
  date: string;
  state: DayState;
  total_minutes: number;
  rows: number;
  dismiss_reason: DismissReason | null;
  failure_reason: string | null;
}

export interface WorklogList {
  settings: WorklogSettingsView;
  open: DaySummary[];
  history: DaySummary[];
  running: { date: string; started_at: string } | null;
}

export interface SettingsInput {
  on?: boolean | undefined;
  command?: string | undefined;
  day_minutes?: number | undefined;
  site?: string | undefined;
  hook?: string | undefined;
  jira_account_id?: string | undefined;
}

const summary = (day: Day): DaySummary => ({
  date: day.date, state: day.state, total_minutes: totalMinutes(day), rows: day.rows.filter((row) => !row.deleted).length,
  dismiss_reason: day.dismiss_reason, failure_reason: day.failure?.reason ?? null,
});

// Why the path is no executable file, or null.
async function commandProblem(path: string): Promise<string | null> {
  try {
    if (!(await stat(path)).isFile()) {
      return 'The command is not a file.';
    }
    await access(path, constants.X_OK);
    return null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? 'The command does not exist.' : code === 'EACCES' ? 'The command is not executable (chmod +x).' : `The command cannot be used (${code ?? 'unknown error'}).`;
  }
}

const invalidDate = (date: string, why: string): FactoryError =>
  new FactoryError('invalid_date', `"${date.slice(0, 20)}" ${why}`);

// A date as typed: YYYY-MM-DD, a real day; else invalid_date.
export function checkDate(date: string): string {
  if (dateOf(date) === undefined) {
    throw invalidDate(date, 'is not a date YYYY-MM-DD.');
  }
  return date;
}

// The date of a run: a Monday to Friday before today, at most MAX_RUN_AGE_DAYS days ago.
export function checkRunDate(date: string, now: Date): string {
  const day = dateOf(checkDate(date))!;
  if (!isWorkday(day)) {
    throw invalidDate(date, 'is a Saturday or a Sunday; only Monday to Friday is proposed.');
  }
  const age = daysBetween(day, now);
  if (age < 1) {
    throw invalidDate(date, 'is today or later; only a day before today is proposed.');
  }
  if (age > MAX_RUN_AGE_DAYS) {
    throw invalidDate(date, `is more than ${MAX_RUN_AGE_DAYS} days ago.`);
  }
  return date;
}

export class Worklog {
  readonly store: WorklogStore;
  readonly #stateDir: string;
  readonly #configDir: string;
  readonly #now: () => Date;
  readonly #exclusive: <T>(work: () => Promise<T>) => Promise<T>;
  readonly #onChange: (() => void) | undefined;
  readonly #run: RunCommand;
  readonly #write: Pick<WorklogOptions, 'claudePath' | 'model' | 'writeSession'>;
  #running: { date: string; started_at: string; abort: AbortController; done: Promise<void> } | null = null;
  // The days whose writes to Jira run, each with its stop; set and cleared within the store's queue.
  readonly #writing = new Map<string, AbortController>();

  constructor(options: WorklogOptions) {
    this.#stateDir = options.stateDir;
    this.#configDir = options.configDir ?? defaultConfigDir();
    this.store = new WorklogStore(options.stateDir);
    this.#now = options.now ?? (() => new Date());
    this.#exclusive = options.exclusive ?? ((work) => work());
    this.#onChange = options.onChange;
    this.#run = options.run ?? ((command, date, runOptions) => runProposal(command, date, runOptions));
    this.#write = { claudePath: options.claudePath, model: options.model, writeSession: options.writeSession };
  }

  get running(): boolean {
    return this.#running !== null;
  }

  // Whether the worklogs of a day are being written to Jira.
  get writing(): boolean {
    return this.#writing.size > 0;
  }

  // The running run's end (tests and sf serve's stop), at once when none runs.
  async settled(): Promise<void> {
    await this.#running?.done;
  }

  #changed(): void {
    try {
      this.#onChange?.();
    } catch (error) {
      console.error(error);
    }
  }

  async #settings(): Promise<WorklogSettings> {
    return worklogSettings(await loadRegistry(this.#configDir));
  }

  async #requireOn(): Promise<WorklogSettings> {
    const settings = await this.#settings();
    if (!settings.on) {
      throw new FactoryError('worklog_off', 'The daily worklog is off. Turn it on in the settings ("worklog": {"on": true} in workspaces.json) first.');
    }
    return settings;
  }

  async settings(): Promise<WorklogSettingsView> {
    const settings = await this.#settings();
    const problem = await commandProblem(settings.command);
    return { ...settings, command_ok: problem === null, command_problem: problem };
  }

  // GET api/worklog and sf worklog list: the settings, the open days oldest first, the other days
  // of the last HISTORY_DAYS days newest first, and the run going.
  async list(): Promise<WorklogList> {
    const now = this.#now();
    const days = await this.store.list();
    const running = this.#running;
    return {
      settings: await this.settings(),
      open: days.filter((day) => OPEN_STATES.includes(day.state)).map(summary),
      history: days.filter((day) => !OPEN_STATES.includes(day.state) && day.state !== 'proposing' && daysBetween(dateOf(day.date)!, now) <= HISTORY_DAYS).reverse().map(summary),
      running: running === null ? null : { date: running.date, started_at: running.started_at },
    };
  }

  // GET api/worklog/<date> and sf worklog show: the day with each row's action and start.
  async show(date: string): Promise<DayView> {
    return dayView(await this.#day(checkDate(date)));
  }

  async #day(date: string): Promise<Day> {
    const day = await this.store.read(date);
    if (day === undefined) {
      throw new FactoryError('day_not_found', `There is no worklog for ${date}. Run it first (sf worklog run ${date}).`);
    }
    return day;
  }

  // Within the store's queue: the day, refused with day_busy while its writes to Jira run, and with
  // day_not_open unless its state is one of states.
  // claimed: the caller holds the run's claim for the date, so a proposing day there is an interrupted run.
  async #openDay(date: string, states: readonly DayState[], what: string, claimed = false): Promise<Day> {
    const day = await this.#day(date);
    if (day.state === 'logging') {
      const wait = this.#writing.has(date) ? 'Wait for them to end.' : 'They were interrupted: once sf serve restarts, the day is partly_logged and can be approved again.';
      throw new FactoryError('day_busy', `The worklogs of ${date} are being written to Jira; one write at a time. ${wait}`);
    }
    if (!states.includes(day.state)) {
      const wait = day.state === 'proposing' && (claimed || this.#running?.date !== date) ? ' Its run was interrupted: within a minute the timer marks it failed, then it can run again.' : '';
      throw new FactoryError('day_not_open', `The worklog of ${date} is ${day.state}; ${what} only a day that is ${states.join(' or ')}.${wait}`);
    }
    return day;
  }

  // With the worklog on, every `proposing` day without its run going becomes failed
  // ("interrupted"), and every `logging` day without its writes going becomes partly_logged, each
  // add and update still to write failed as interrupted (a retry checks Jira for them first); off,
  // nothing is read or written. The dates.
  async recoverInterrupted(): Promise<string[]> {
    if (!(await this.#settings()).on) {
      return [];
    }
    return this.store.serial(async () => {
      const recovered: string[] = [];
      for (const day of await this.store.list()) {
        if (day.state === 'logging' && !this.#writing.has(day.date)) {
          await this.store.writeDay(interruptedWrites(day, this.#now()));
          recovered.push(day.date);
        }
        if (day.state === 'proposing' && this.#running?.date !== day.date) {
          await this.store.writeDay({
            ...day, state: 'failed', run_started_at: null, updated_at: this.#now().toISOString(),
            failure: { reason: 'interrupted', log: 'The run did not end: sf serve stopped or restarted while the command ran. Run the day again.\n' },
          });
          recovered.push(day.date);
        }
      }
      return recovered;
    });
  }

  // POST api/worklog/run and sf worklog run: Generate now for the date (default: the previous
  // working day), a day that is pending, failed or has no record. Answers once the day is
  // proposing; the command runs on in the background.
  async start(date?: string): Promise<{ date: string; state: 'proposing' }> {
    return (await this.#start(date, false))!;
  }

  // The timer's start: the date only while it still has no record, checked in the same step of the
  // store's queue that writes its proposing record; null (nothing started) once it has one.
  startNew(date: string): Promise<{ date: string; state: 'proposing' } | null> {
    return this.#start(date, true);
  }

  async #start(date: string | undefined, newOnly: boolean): Promise<{ date: string; state: 'proposing' } | null> {
    if (this.#running !== null) {
      throw new FactoryError('run_busy', `The worklog of ${this.#running.date} is being proposed; one run at a time. Wait for it to end.`);
    }
    const now = this.#now();
    const target = date ?? localDate(workdayBefore(now));
    const abort = new AbortController();
    let finish!: () => void;
    const claim = { date: target, started_at: now.toISOString(), abort, done: new Promise<void>((resolve) => { finish = resolve; }) };
    this.#running = claim;
    let command: string;
    try {
      checkRunDate(target, now);
      command = (await this.#requireOn()).command;
      const claimed = await this.store.serial(async () => {
        const day = await this.store.read(target);
        if (newOnly && day !== undefined) {
          return false;
        }
        // A day still proposing (its run interrupted, not recovered yet) is day_not_open too.
        if (day !== undefined) {
          await this.#openDay(target, RUN_STATES, 'a run takes', true);
        }
        await this.store.writeDay(day === undefined ? newDay(target, now) : { ...day, state: 'proposing', run_started_at: now.toISOString(), updated_at: now.toISOString() });
        return true;
      });
      if (!claimed) {
        this.#running = null;
        finish();
        return null;
      }
    } catch (error) {
      this.#running = null;
      finish();
      throw error;
    }
    this.#changed();
    void this.#propose(command, target, abort.signal).catch((error: unknown) => console.error(error)).finally(() => {
      this.#running = null;
      finish();
      this.#changed();
    });
    return { date: target, state: 'proposing' };
  }

  async #propose(command: string, date: string, signal: AbortSignal): Promise<void> {
    let outcome: RunOutcome;
    try {
      outcome = await this.#run(command, date, { stateDir: this.#stateDir, configDir: this.#configDir, signal });
    } catch (error) {
      outcome = { ok: false, reason: `The run failed inside the factory: ${error instanceof Error ? error.message : String(error)}`, log: '' };
    }
    await this.store.serial(async () => {
      const now = this.#now();
      const day = (await this.store.read(date)) ?? newDay(date, now);
      await this.store.writeDay(outcome.ok
        ? { ...withProposal(day, outcome.proposal, now), run_log: outcome.log }
        : { ...day, state: 'failed', run_started_at: null, failure: { reason: outcome.reason, log: outcome.log }, run_log: outcome.log, updated_at: now.toISOString() });
    });
  }

  // POST api/worklog/<date>/rows: the user's full edited row list on a pending or partly_logged day.
  async rows(date: string, edits: readonly RowEdit[]): Promise<DayView> {
    checkDate(date);
    await this.#requireOn();
    const day = await this.store.serial(async () => {
      const changed = applyRowEdits(await this.#openDay(date, APPROVE_STATES, 'the rows change on'), edits, this.#now());
      await this.store.writeDay(changed);
      return changed;
    });
    this.#changed();
    return dayView(day);
  }

  // POST api/worklog/<date>/approve and sf worklog approve, on a pending or partly_logged day (a
  // retry writes the rows still to write). With a row to write (an add, update, delete or move),
  // the settings' site, hook and jira_account_id are needed (worklog_jira_unset, checked before
  // the day changes or a session starts); the day becomes logging in the
  // same step of the store's queue that checks it, the rows are written (src/worklog-jira.ts), and
  // the day ends logged or partly_logged with each row's result. A day with no row to write closes
  // at once, logged. Answers with the day, whatever the writes' outcome.
  async approve(date: string): Promise<DayView> {
    checkDate(date);
    const settings = await this.#requireOn();
    const stop = new AbortController();
    const claimed = await this.store.serial(async () => {
      const day = await this.#openDay(date, APPROVE_STATES, 'approve takes');
      const view = dayView(day);
      const writes = view.rows.filter((row) => WRITTEN_ACTIONS.includes(row.action));
      if (writes.length === 0) {
        const closed = withWriteResults(day, [], this.#now());
        await this.store.writeDay(closed);
        return { day: closed, writes, write: undefined };
      }
      if (settings.site === null || settings.hook === null || settings.jira_account_id === null) {
        throw new FactoryError('worklog_jira_unset', `Approve writes ${writes.length} worklog${writes.length === 1 ? '' : 's'} to Jira and needs the worklog settings "site" (the Jira site's host), "hook" (the absolute path of your allowlist hook) and "jira_account_id" (your Jira accountId). Set all three first.`);
      }
      const logging: Day = { ...day, state: 'logging', updated_at: this.#now().toISOString() };
      await this.store.writeDay(logging);
      this.#writing.set(date, stop);
      const held = day.rows.flatMap((row) => (row.jira !== null ? [row.jira.worklog_id] : []));
      return { day: logging, writes, write: { held, site: settings.site, hook: settings.hook, accountId: settings.jira_account_id } };
    });
    this.#changed();
    if (claimed.write === undefined) {
      return dayView(claimed.day);
    }
    let result: WriteResult;
    try {
      result = await writeWorklogs({
        date, ...claimed.write, signal: stop.signal,
        // An add (or a move) is never deleted, so it has a start; an empty one would fail every row,
        // not write it. An unconfirmed add or move goes with the issue, time and start its write was
        // sent with (the rows keep them equal; these are what the retry's read must find). An
        // update, a delete and a move go with their snapshot's worklog id and issue; an update or a
        // delete is unconfirmed when the snapshot is unsure, a move when the row is unconfirmed.
        rows: claimed.writes.map((row): WriteRow => {
          const added = { comment: row.comment, ...(row.unconfirmed ?? { issue: row.issue, minutes: row.minutes, start: row.start ?? '' }) };
          if (row.jira === null || row.action === 'add') {
            return { id: row.id, action: 'add', ...added, unconfirmed: row.unconfirmed !== undefined };
          }
          const inJira = { id: row.id, issue: row.issue, minutes: row.minutes, comment: row.comment, worklogId: row.jira.worklog_id, jiraIssue: row.jira.issue, unconfirmed: row.jira.unsure === true };
          return row.action === 'move'
            ? { ...inJira, action: 'move', ...added, unconfirmed: row.unconfirmed !== undefined }
            : { ...inJira, action: row.action === 'delete' ? 'delete' : 'update' };
        }),
        claudePath: this.#write.claudePath, model: this.#write.model, session: this.#write.writeSession,
      });
    } catch (error) { // writeWorklogs answers every failure itself; anything else is logged, not stored
      console.error(error);
      const failure = 'The writes failed inside the factory; see sf serve\'s log, then approve again.';
      // Whether a write was sent is unknown: every row sent may be in Jira (an add keeps its issue,
      // time and start; an update's, delete's or move's snapshot becomes unsure, and a move keeps
      // its issue, time and start too).
      result = { rows: claimed.writes.map((row): RowResult => ({ row: row.id, result: 'failed', reason: failure, unconfirmed: true })), failure };
    }
    const written = (row: RowResult): WrittenRow => {
      switch (row.result) {
        case 'failed': return { row: row.row, reason: row.reason, unconfirmed: row.unconfirmed, ...(row.deleted === true ? { deleted: true as const } : {}) };
        case 'deleted': return { row: row.row, deleted: true };
        case 'skipped_duplicate': return { row: row.row, worklog_id: row.worklog_id, comment: row.comment };
        default: return { row: row.row, worklog_id: row.worklog_id };
      }
    };
    const day = await this.store.serial(async () => {
      try {
        const ended = withWriteResults(await this.#day(date), result.rows.map(written), this.#now());
        await this.store.writeDay(ended);
        return ended;
      } finally {
        this.#writing.delete(date);
      }
    });
    this.#changed();
    return dayView(day);
  }

  // POST api/worklog/<date>/dismiss and sf worklog dismiss: a pending, failed or partly_logged day is dismissed.
  async dismiss(date: string, reason: string): Promise<DayView> {
    if (!(DISMISS_REASONS as readonly string[]).includes(reason)) {
      throw new FactoryError('invalid_request', `The reason must be ${DISMISS_REASONS.join(', ')}.`);
    }
    return this.#close(date, OPEN_STATES, 'dismiss takes', { state: 'dismissed', dismiss_reason: reason as DismissReason });
  }

  async #close(date: string, states: readonly DayState[], what: string, change: Pick<Day, 'state' | 'dismiss_reason'>): Promise<DayView> {
    checkDate(date);
    await this.#requireOn();
    const day = await this.store.serial(async () => {
      const closed: Day = { ...(await this.#openDay(date, states, what)), ...change, updated_at: this.#now().toISOString() };
      await this.store.writeDay(closed);
      return closed;
    });
    this.#changed();
    return dayView(day);
  }

  // POST api/worklog/settings: the keys given change workspaces.json's worklog block, under the
  // Execution's lock. command and hook only from this machine (command_local_only on the remote
  // port); site and jira_account_id (a non-empty string, kept exactly) from anywhere; turning it
  // on needs the command to be an executable file (worklog_command_missing).
  async saveSettings(input: SettingsInput, remote = false): Promise<WorklogSettingsView> {
    if (remote && (input.command !== undefined || input.hook !== undefined)) {
      throw new FactoryError('command_local_only', `The ${input.command !== undefined ? 'command' : 'hook'} can only be set on this machine's dashboard, not from another device.`);
    }
    for (const [key, path] of [['command', input.command], ['hook', input.hook]] as const) {
      if (path !== undefined && (!isAbsolute(path) || path.includes('\0'))) {
        throw new FactoryError('invalid_worklog_settings', `The ${key} must be an absolute path.`);
      }
    }
    if (input.site !== undefined && !ISSUE_SITE_PATTERN.test(input.site)) {
      throw new FactoryError('invalid_worklog_settings', `The site ${JIRA_SITE_MESSAGE}.`);
    }
    if (input.jira_account_id === '') {
      throw new FactoryError('invalid_worklog_settings', `The jira_account_id ${JIRA_ACCOUNT_ID_MESSAGE}.`);
    }
    const minutes = input.day_minutes;
    if (minutes !== undefined && (!Number.isInteger(minutes) || minutes < WORKLOG_DAY_MINUTES.min || minutes > WORKLOG_DAY_MINUTES.max)) {
      throw new FactoryError('invalid_worklog_settings', `The daily target must be a whole number of minutes from ${WORKLOG_DAY_MINUTES.min} to ${WORKLOG_DAY_MINUTES.max}.`);
    }
    return this.#exclusive(async () => {
      const registry: Registry = await loadRegistry(this.#configDir);
      registry.worklog = {
        ...registry.worklog,
        ...(input.on !== undefined ? { on: input.on } : {}),
        ...(input.command !== undefined ? { command: input.command } : {}),
        ...(minutes !== undefined ? { day_minutes: minutes } : {}),
        ...(input.site !== undefined ? { site: input.site } : {}),
        ...(input.hook !== undefined ? { hook: input.hook } : {}),
        ...(input.jira_account_id !== undefined ? { jira_account_id: input.jira_account_id } : {}),
      };
      const settings = worklogSettings(registry);
      const problem = await commandProblem(settings.command);
      if (input.on === true && problem !== null) {
        throw new FactoryError('worklog_command_missing', `${problem} Set "command" to an executable file${settings.command_default ? ' (the default is scripts/worklog/propose.sh of the factory\'s repository)' : ''} before turning the worklog on.`);
      }
      await saveRegistry(registry, this.#configDir);
      return { ...settings, command_ok: problem === null, command_problem: problem };
    }).then((view) => {
      this.#changed();
      return view;
    });
  }

  // sf serve's stop: a running command is stopped (its day turns failed), and so is every running
  // write session (its day ends partly_logged, or is recovered so at the next start).
  close(): void {
    this.#running?.abort.abort();
    for (const stop of this.#writing.values()) {
      stop.abort();
    }
  }
}

// ------------------------------------------------------------------ sf worklog

const hours = (minutes: number): string => `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
const summaryLine = (day: DaySummary): string => `  ${day.date}  ${day.state.padEnd(13)}  ${hours(day.total_minutes)}  ${day.rows} row${day.rows === 1 ? '' : 's'}`
  + `${day.dismiss_reason !== null ? `  (${day.dismiss_reason})` : ''}${day.failure_reason !== null && day.state === 'failed' ? `  ${day.failure_reason}` : ''}`;

export function worklogListLines(list: WorklogList): string[] {
  return [
    `worklog: ${list.settings.on ? 'on' : 'off'}, ${hours(list.settings.day_minutes)} a day${list.settings.command_ok ? '' : `; ${list.settings.command_problem}`}`,
    ...(list.running !== null ? [`running: ${list.running.date}`] : []),
    list.open.length === 0 ? 'open: none' : 'open:', ...list.open.map(summaryLine),
    list.history.length === 0 ? 'history: none' : 'history:', ...list.history.map(summaryLine),
  ];
}

export function worklogDayLines(day: DayView): string[] {
  const flat = (text: string): string => text.replace(/[\n\t]/g, ' ');
  return [
    `${day.date}  ${day.state}  ${hours(day.total_minutes)}${day.dismiss_reason !== null ? `  (${day.dismiss_reason})` : ''}`,
    ...(day.failure !== null ? [`failed: ${day.failure.reason}`, ...day.failure.log.trimEnd().split('\n').map((line) => `  ${line}`)] : []),
    ...day.rows.flatMap((row) => [
      `  ${row.start ?? '--:--'}  ${row.issue}  ${hours(row.minutes)}  ${row.kind}${row.deleted ? '  deleted' : ''}  ${row.action ?? '-'}${row.result !== null ? `  ${row.result}` : ''}  ${flat(row.comment)}`,
      ...(row.reason !== null ? [`    not in Jira: ${flat(row.reason)}`] : []),
    ]),
    ...day.left_out.map((item) => `  left out: ${flat(item.label)} (${flat(item.reason)})`),
  ];
}

// The commands of the table in src/commands.ts (spread into its COMMANDS): sf serve runs them.
export const WORKLOG_COMMANDS = {
  worklogList: {
    name: 'worklog list', args: [], openWhileUpdating: true,
    description: `The daily worklog: on or off, the open days (pending, failed or partly_logged) oldest first with their totals, then the other days of the last ${HISTORY_DAYS} days`,
    run: (s) => s.worklog.list(),
  },
  worklogShow: {
    name: 'worklog show', args: ['<date>'], openWhileUpdating: true,
    description: 'One day of the worklog (YYYY-MM-DD): its state, each row with its start, time, kind, action at approval, result in Jira and why it is not in Jira, and the items left out',
    run: (s, [date = '']) => s.worklog.show(date),
  },
  worklogRun: {
    name: 'worklog run', args: ['[date]'],
    description: 'Generate now: run the proposal command for the day (default: the previous working day); the rows you edited or added and those in Jira stay',
    run: (s, [date]) => s.worklog.start(date),
  },
  worklogApprove: {
    name: 'worklog approve', args: ['<date>'],
    description: 'Approve a pending or partly_logged day of the worklog: its added rows are written to Jira as new worklogs (again, those still to write)',
    run: (s, [date = '']) => s.worklog.approve(date),
  },
  worklogDismiss: {
    name: 'worklog dismiss', args: ['<date>', DISMISS_REASONS.join('|')],
    description: 'Dismiss a pending, failed or partly_logged day of the worklog: on vacation, logged by hand, or another reason',
    run: (s, [date = '', reason = '']) => s.worklog.dismiss(date, reason),
  },
} satisfies Record<string, Command>;

// How the CLI prints their answers.
export const WORKLOG_ANSWERS: ReadonlyArray<[Command, (result: Result) => Answer]> = [
  [WORKLOG_COMMANDS.worklogList, (result) => ({ lines: worklogListLines(result as unknown as WorklogList), failed: false })],
  [WORKLOG_COMMANDS.worklogShow, (result) => ({ lines: worklogDayLines(result as unknown as DayView), failed: false })],
  [WORKLOG_COMMANDS.worklogRun, (result) => ({ lines: [`Started the proposal for ${String(result.date)}.`], failed: false })],
  [WORKLOG_COMMANDS.worklogApprove, (result) => (result.state === 'logged'
    ? { lines: [`Approved ${String(result.date)}: logged in Jira.`], failed: false }
    : { lines: [`Approved ${String(result.date)}, but it is ${String(result.state)}: some rows are not in Jira (sf worklog show ${String(result.date)}).`], failed: true })],
  [WORKLOG_COMMANDS.worklogDismiss, (result) => ({ lines: [`Dismissed ${String(result.date)} (${String(result.dismiss_reason)}).`], failed: false })],
];
