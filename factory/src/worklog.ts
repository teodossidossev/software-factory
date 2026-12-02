// The daily worklog: the Worklog service of sf serve (the list, one day, a run, the user's rows,
// approve, dismiss and the settings) over the per-day store (src/worklog-store.ts) and the proposal
// command (src/worklog-run.ts), which the timer (src/worklog-schedule.ts), the dashboard's
// api/worklog routes and the sf worklog commands share. The feature is off unless workspaces.json's
// `worklog` says "on": true; then every action is refused with worklog_off and only the reads answer.
// One run at a time (run_busy); a run answers at once and goes on in the background, and its end
// tells the pages (onChange). Approve only marks the day approved: nothing is written to Jira.
// Below the service, the sf worklog commands of src/commands.ts's table (spread into its COMMANDS)
// and how the CLI prints their answers.
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { Answer, Command, Result } from './commands.js';
import { FactoryError } from './errors.js';
import { configDir as defaultConfigDir, loadRegistry, type Registry, saveRegistry, WORKLOG_DAY_MINUTES, type WorklogSettings, worklogSettings } from './registry.js';
import { type RunOutcome, runProposal } from './worklog-run.js';
import {
  applyRowEdits, type Day, type DayState, dateOf, dayView, daysBetween, DISMISS_REASONS, type DismissReason, isWorkday, localDate, newDay, OPEN_STATES,
  type DayView, type RowEdit, totalMinutes, withProposal, workdayBefore, WorklogStore,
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
  #running: { date: string; started_at: string; abort: AbortController; done: Promise<void> } | null = null;

  constructor(options: WorklogOptions) {
    this.#stateDir = options.stateDir;
    this.#configDir = options.configDir ?? defaultConfigDir();
    this.store = new WorklogStore(options.stateDir);
    this.#now = options.now ?? (() => new Date());
    this.#exclusive = options.exclusive ?? ((work) => work());
    this.#onChange = options.onChange;
    this.#run = options.run ?? ((command, date, runOptions) => runProposal(command, date, runOptions));
  }

  get running(): boolean {
    return this.#running !== null;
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

  // Within the store's queue: the day, refused with day_not_open unless its state is one of states.
  // claimed: the caller holds the run's claim for the date, so a proposing day there is an interrupted run.
  async #openDay(date: string, states: readonly DayState[], what: string, claimed = false): Promise<Day> {
    const day = await this.#day(date);
    if (!states.includes(day.state)) {
      const wait = day.state === 'proposing' && (claimed || this.#running?.date !== date) ? ' Its run was interrupted: within a minute the timer marks it failed, then it can run again.' : '';
      throw new FactoryError('day_not_open', `The worklog of ${date} is ${day.state}; ${what} only a day that is ${states.join(' or ')}.${wait}`);
    }
    return day;
  }

  // With the worklog on, every `proposing` day without its run going becomes failed
  // ("interrupted"); off, nothing is read or written. The dates.
  async recoverInterrupted(): Promise<string[]> {
    if (!(await this.#settings()).on) {
      return [];
    }
    return this.store.serial(async () => {
      const recovered: string[] = [];
      for (const day of await this.store.list()) {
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
          await this.#openDay(target, OPEN_STATES, 'a run takes', true);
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

  // POST api/worklog/<date>/rows: the user's full edited row list on a pending day.
  async rows(date: string, edits: readonly RowEdit[]): Promise<DayView> {
    checkDate(date);
    await this.#requireOn();
    const day = await this.store.serial(async () => {
      const changed = applyRowEdits(await this.#openDay(date, ['pending'], 'the rows change on'), edits, this.#now());
      await this.store.writeDay(changed);
      return changed;
    });
    this.#changed();
    return dayView(day);
  }

  // POST api/worklog/<date>/approve and sf worklog approve: a pending day becomes approved.
  async approve(date: string): Promise<DayView> {
    return this.#close(date, ['pending'], 'approve takes', { state: 'approved' });
  }

  // POST api/worklog/<date>/dismiss and sf worklog dismiss: a pending or failed day is dismissed.
  async dismiss(date: string, reason: string): Promise<DayView> {
    if (!(DISMISS_REASONS as readonly string[]).includes(reason)) {
      throw new FactoryError('invalid_request', `The reason must be ${DISMISS_REASONS.join(', ')}.`);
    }
    return this.#close(date, OPEN_STATES, 'dismiss takes', { state: 'dismissed', dismiss_reason: reason as DismissReason });
  }

  async #close(date: string, states: readonly DayState[], what: string, change: Pick<Day, 'state'> & Partial<Day>): Promise<DayView> {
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
  // Execution's lock. command only from this machine (command_local_only on the remote port);
  // turning it on needs the command to be an executable file (worklog_command_missing).
  async saveSettings(input: SettingsInput, remote = false): Promise<WorklogSettingsView> {
    if (remote && input.command !== undefined) {
      throw new FactoryError('command_local_only', 'The command can only be set on this machine\'s dashboard, not from another device.');
    }
    if (input.command !== undefined && (!isAbsolute(input.command) || input.command.includes('\0'))) {
      throw new FactoryError('invalid_worklog_settings', 'The command must be an absolute path.');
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

  // sf serve's stop: a running command is stopped (its day turns failed).
  close(): void {
    this.#running?.abort.abort();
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
    ...day.rows.map((row) => `  ${row.start ?? '--:--'}  ${row.issue}  ${hours(row.minutes)}  ${row.kind}${row.deleted ? '  deleted' : ''}  ${row.action ?? '-'}  ${flat(row.comment)}`),
    ...day.left_out.map((item) => `  left out: ${flat(item.label)} (${flat(item.reason)})`),
  ];
}

// The commands of the table in src/commands.ts (spread into its COMMANDS): sf serve runs them.
export const WORKLOG_COMMANDS = {
  worklogList: {
    name: 'worklog list', args: [], openWhileUpdating: true,
    description: `The daily worklog: on or off, the open days (pending or failed) oldest first with their totals, then the other days of the last ${HISTORY_DAYS} days`,
    run: (s) => s.worklog.list(),
  },
  worklogShow: {
    name: 'worklog show', args: ['<date>'], openWhileUpdating: true,
    description: 'One day of the worklog (YYYY-MM-DD): its state, each row with its start, time, kind and action at approval, and the items left out',
    run: (s, [date = '']) => s.worklog.show(date),
  },
  worklogRun: {
    name: 'worklog run', args: ['[date]'],
    description: 'Generate now: run the proposal command for the day (default: the previous working day); the rows you edited or added and those in Jira stay',
    run: (s, [date]) => s.worklog.start(date),
  },
  worklogApprove: {
    name: 'worklog approve', args: ['<date>'],
    description: 'Approve a pending day of the worklog',
    run: (s, [date = '']) => s.worklog.approve(date),
  },
  worklogDismiss: {
    name: 'worklog dismiss', args: ['<date>', DISMISS_REASONS.join('|')],
    description: 'Dismiss a pending or failed day of the worklog: on vacation, logged by hand, or another reason',
    run: (s, [date = '', reason = '']) => s.worklog.dismiss(date, reason),
  },
} satisfies Record<string, Command>;

// How the CLI prints their answers.
export const WORKLOG_ANSWERS: ReadonlyArray<[Command, (result: Result) => Answer]> = [
  [WORKLOG_COMMANDS.worklogList, (result) => ({ lines: worklogListLines(result as unknown as WorklogList), failed: false })],
  [WORKLOG_COMMANDS.worklogShow, (result) => ({ lines: worklogDayLines(result as unknown as DayView), failed: false })],
  [WORKLOG_COMMANDS.worklogRun, (result) => ({ lines: [`Started the proposal for ${String(result.date)}.`], failed: false })],
  [WORKLOG_COMMANDS.worklogApprove, (result) => ({ lines: [`Approved ${String(result.date)}.`], failed: false })],
  [WORKLOG_COMMANDS.worklogDismiss, (result) => ({ lines: [`Dismissed ${String(result.date)} (${String(result.dismiss_reason)}).`], failed: false })],
];
