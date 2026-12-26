// Runs daily worklog proposals and approves Jira writes for sf serve.
// Proposals run in the background. Approval answers after it saves the write results.
// Recovery marks writes from an interrupted approval as uncertain so a retry checks Jira first.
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

// Age limits in local calendar days.
export const MAX_RUN_AGE_DAYS = 60;
export const HISTORY_DAYS = 30;

export type RunCommand = (command: string, date: string, options: { stateDir: string; configDir: string; signal: AbortSignal }) => Promise<RunOutcome>;

export interface WorklogOptions {
  stateDir: string;
  configDir?: string;
  now?: () => Date;
  // Use the same lock as other workspaces.json writers.
  exclusive?: <T>(work: () => Promise<T>) => Promise<T>;
  // Notify on proposal start and finish, and after saving approval state, edits or settings.
  onChange?: () => void;
  run?: RunCommand;
  claudePath?: string | undefined;
  model?: string | undefined;
  writeSession?: WorklogSession | undefined;
}

export interface WorklogSettingsView extends WorklogSettings {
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

export function checkDate(date: string): string {
  if (dateOf(date) === undefined) {
    throw invalidDate(date, 'is not a date YYYY-MM-DD.');
  }
  return date;
}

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
  // Change only inside the store queue so recovery can tell which writes are active.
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

  get writing(): boolean {
    return this.#writing.size > 0;
  }

  // Waits for the active proposal, if any.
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

  // Call within the store queue. If the caller just claimed the run slot, a saved proposing
  // record for that date belongs to an interrupted run.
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

  // When enabled, recover orphaned proposals as failed and orphaned approvals as uncertain.
  // Return the recovered dates. When off, skip the day store.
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

  // Returns when proposing is saved. The command runs in the background.
  async start(date?: string): Promise<{ date: string; state: 'proposing' }> {
    return (await this.#start(date, false))!;
  }

  // Return null for a recorded day. Check for the record inside the same queue step as the claim.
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

  // Save logging with the eligibility check so a crash during Jira writes leaves a record.
  // Require Jira settings before changing a day with writes. An empty approval needs no session.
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
        // Use saved issue, time and start so retries can find an unconfirmed add or move in Jira.
        // Target existing worklogs with the Jira snapshot's issue and ID.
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
    } catch (error) { // log the exception and save uncertain row results
      console.error(error);
      const failure = 'The writes failed inside the factory; see sf serve\'s log, then approve again.';
      // A failure here leaves it unknown which writes reached Jira.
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

  // Only the local dashboard can set executable paths. Save settings under the registry lock.
  // Saving settings is available even when the worklog is off.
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

  // Signals active work. A later recovery handles any state left on disk.
  close(): void {
    this.#running?.abort.abort();
    for (const stop of this.#writing.values()) {
      stop.abort();
    }
  }
}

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

export const WORKLOG_ANSWERS: ReadonlyArray<[Command, (result: Result) => Answer]> = [
  [WORKLOG_COMMANDS.worklogList, (result) => ({ lines: worklogListLines(result as unknown as WorklogList), failed: false })],
  [WORKLOG_COMMANDS.worklogShow, (result) => ({ lines: worklogDayLines(result as unknown as DayView), failed: false })],
  [WORKLOG_COMMANDS.worklogRun, (result) => ({ lines: [`Started the proposal for ${String(result.date)}.`], failed: false })],
  [WORKLOG_COMMANDS.worklogApprove, (result) => (result.state === 'logged'
    ? { lines: [`Approved ${String(result.date)}: logged in Jira.`], failed: false }
    : { lines: [`Approved ${String(result.date)}, but it is ${String(result.state)}: some rows are not in Jira (sf worklog show ${String(result.date)}).`], failed: true })],
  [WORKLOG_COMMANDS.worklogDismiss, (result) => ({ lines: [`Dismissed ${String(result.date)} (${String(result.dismiss_reason)}).`], failed: false })],
];
