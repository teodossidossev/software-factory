// The factory installs by itself what it has landed (auto_land_update in workspaces.json, read at each look). sf serve looks after the
// passes of its automatic landing (AutoUpdate, made in src/auto-land-serve.ts): what landed and is not in the installed clone yet, whether
// the moment is calm, then `sf update --auto` in a process of its own, which outlives the restart it makes. The updater's side is
// runAutoUpdate: sf update as src/update.ts runs it with auto, and what a failure leaves: the held run queue and a notification.
// What is due: the finished landings with an archive that are newer than the newest one whose commit the clone's HEAD contains. Each look
// asks Git for it, and nothing writes it down; while an update runs, which moves HEAD and may move it back, the last answer stays.
// The moment: nothing is in the way (#inTheWay) and no job is at work; or an hour after the oldest landing that is due, with no job in MR
// preparation, or, right after a landing, with only jobs there whose whole test is still ahead (testAhead): they are paused and resumed.
// The start runs under the operation lock, as a landing's claim does, which asks moving() there: a start and a claim never cross.
import { spawn } from 'node:child_process';
import { closeSync, constants, fchmodSync, fstatSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { FactoryError } from './errors.js';
import { type LandingRecord, listLandings, scrubDetail } from './execution/auto-land.js';
import { hhmm } from './execution/mr-step-helpers.js';
import { runGit } from './git.js';
import type { IpcResponse } from './ipc.js';
import { type JobStore, statesWith } from './jobs.js';
import { type ChannelResult, type Notification, notifyConfig, sendNotification } from './notify.js';
import { landingUpdates, type Registry } from './registry.js';
import { markerHelp, runUpdate, testAhead, updateMarked, updateOwner, type UpdateOptions } from './update.js';

export const UPDATE_AUTO_LOG_FILE = 'update-auto.log'; // the updaters' output, in the state folder
// sf serve looks at most this often; a landing waits this long for an idle factory; how long after a landing jobs in MR preparation may be
// paused; the wait after a try that installed nothing, and the tries in a row that are told; the quiet planner minutes.
export const LOOK_EVERY_MS = 30_000, PAUSE_AFTER_MS = 60 * 60_000, AFTER_LANDING_MS = 5 * 60_000, RETRY_AFTER_MS = 30 * 60_000, TRIES_TOLD = 3, PLANNER_QUIET_MS = 10 * 60_000;
const GIT_ANSWER_MS = 60_000, HOLD_ANSWER_MS = 60_000;
// Git's environment for a look, beside git.ts's minimal one: a commit that a partial clone lacks is not fetched (a Git that does not know the
// first name still may use no protocol), and its messages are not translated (installedClone reads one).
const OFFLINE: Record<string, string> = { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', LC_ALL: 'C' };
const BUSY_STATES = statesWith('busy');

// What is not installed yet, as sf queue list shows it: the tickets, the oldest landing first, that landing's time (ISO 8601), and what the
// installation waits for (null: nothing, it starts at the next look).
export interface ToInstall { tickets: string[]; since: string; waits_for: string | null }

export interface AutoUpdatePorts {
  stateDir: string;
  // The clone of this package (installedClone; undefined: in none, so nothing is ever due), and the cli.js the updater runs with its environment.
  clone(): Promise<string | undefined>; cli: string; env: NodeJS.ProcessEnv;
  registry(): Promise<Registry>;
  // What must not be at work in sf serve: a plan check or a plan revision; a hand-over; a merge check; a digest, a worklog day or its writes to Jira.
  queueHeld(): Promise<boolean>; planning(): boolean; handingOver(): boolean; mergeChecking(): boolean; reporting(): boolean;
  // The newest planner activity (ms), and the jobs of every workspace with their test records.
  plannerActivity(): Promise<number | undefined>; jobs: Pick<JobStore, 'list' | 'readTests'>;
  exclusive<T>(work: () => Promise<T>): Promise<T>; // the operation lock (Execution.exclusive)
  notify(notification: Notification): Promise<unknown>;
  // The updater started, ended called once with its exit code (null: none); Git; the clock (ms); the log.
  start?: typeof startUpdater; git?: typeof runGit; clock?: () => number; log?: (line: string) => void;
}

// A landing that is due: its record's id, its ticket and when it was archived (ms).
interface Landing { id: string; ticket: string; at: number; commit: string }
// One look: what is due, newest first; whether Git was asked for it now; what a person must do about the marker; what is in the way.
interface Look { due: Landing[]; asked: boolean; help: string | undefined; waitsFor: string | null }

const clockTime = (ms: number): string => hhmm(new Date(ms).toISOString());
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// The finished landings with an archive, newest first by the time their archive's name ends with (else by when the revision was ready).
function landings(records: Array<{ id: string; record: LandingRecord }>): Landing[] {
  return records.flatMap(({ id, record }): Landing[] => {
    if (record.status !== 'finished' || record.archive_dir === null) {
      return [];
    }
    const stamp = /\.(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/u.exec(record.archive_dir);
    const at = stamp === null ? Number.NaN : Date.parse(`${stamp[1]}-${stamp[2]}-${stamp[3]}T${stamp[4]}:${stamp[5]}:${stamp[6]}Z`);
    return [{ id, ticket: record.key.ticket, at: Number.isNaN(at) ? Date.parse(record.ready_at) : at, commit: record.merge_commit ?? record.key.sha }];
  }).sort((a, b) => b.at - a.at);
}

// The Git clone that holds this package (packageRoot); undefined only when Git says that it is in none. A Git that does not start, gives no
// answer or fails otherwise rejects: whether anything is due is not known then.
export async function installedClone(packageRoot: string): Promise<string | undefined> {
  const { code, stdout, stderr } = await runGit(packageRoot, ['rev-parse', '--show-toplevel'], undefined, GIT_ANSWER_MS, OFFLINE);
  const top = stdout.toString('utf8').trim();
  if (code === 0 && top !== '') {
    return top;
  }
  if (code === 128 && /^fatal: not a git repository \(or any /mu.test(stderr)) { // without it: a .git that points nowhere
    return undefined;
  }
  throw new Error(`Git did not say which clone the factory runs from (exit ${code ?? 'none'}): ${stderr.trim().split('\n')[0]!}`);
}

const ticketsOf = (due: Landing[]): string[] => [...new Set(due.toReversed().map(({ ticket }) => ticket))];

export class AutoUpdate {
  readonly #ports: AutoUpdatePorts;
  #passing: Promise<void> | undefined;
  #lookedAt: number | undefined;
  #due: Landing[] = [];
  readonly #installed = new Set<string>(); // the landings an updater found installed (it had nothing to pull)
  #updating = false; // an updater that this sf serve started still lives
  #failures = 0;
  #retryAt: number | undefined;
  #failed: string | undefined; // the last look's failure, logged once
  #helpTold = false;
  #closed = false;

  constructor(ports: AutoUpdatePorts) {
    this.#ports = ports;
  }

  #now = (): number => (this.#ports.clock ?? Date.now)();
  #log = (line: string): void => (this.#ports.log ?? console.log)(line);

  // Whether an updater that this sf serve started still lives.
  starting = (): boolean => this.#updating;

  // No look after close; an updater under way goes on.
  close = (): void => void (this.#closed = true);

  // A look, then the start when it is time; at most one every LOOK_EVERY_MS, never two at once. Never rejects.
  pass(): Promise<void> {
    if (this.#passing !== undefined) {
      return this.#passing;
    }
    const now = this.#now();
    if (this.#closed || (this.#lookedAt !== undefined && now >= this.#lookedAt && now - this.#lookedAt < LOOK_EVERY_MS)) {
      return Promise.resolve();
    }
    this.#lookedAt = now;
    this.#passing = this.#once().then(() => void (this.#failed = undefined), (error: unknown) => {
      if (this.#failed !== errorText(error)) {
        this.#failed = errorText(error);
        this.#log(`The factory's own update starts nothing: ${this.#failed}`);
      }
    }).finally(() => void (this.#passing = undefined));
    return this.#passing;
  }

  // What is due and what it waits for, now; undefined: nothing is due, or the setting is not on. Starts and tells nothing; rejects when the look fails.
  async waiting(): Promise<ToInstall | undefined> {
    if (!(await this.#on())) {
      return undefined;
    }
    const { due, waitsFor } = await this.#look();
    return due.length === 0 ? undefined : { tickets: ticketsOf(due), since: new Date(due.at(-1)!.at).toISOString(), waits_for: waitsFor };
  }

  #on = async (): Promise<boolean> => landingUpdates(await this.#ports.registry()) === 'on';

  async #once(): Promise<void> {
    if (!(await this.#on())) {
      return;
    }
    const look = await this.#look();
    if (look.help !== undefined && !this.#helpTold) {
      this.#helpTold = true;
      this.#notify('Factory update interrupted', look.help);
    }
    if (look.asked && look.due.length === 0) {
      this.#failures = 0;
    }
    if (look.due.length === 0 || look.waitsFor !== null) {
      return;
    }
    // Everything once more under the operation lock, which may have been waited for: a landing claimed meanwhile, a marker, a hold.
    await this.#ports.exclusive(async () => {
      const again = (await this.#on()) ? await this.#look() : undefined;
      if (again !== undefined && again.due.length > 0 && again.waitsFor === null && !this.#closed) {
        this.#start(again.due);
      }
    });
  }

  // Whether an update may be moving HEAD or has not ended yet: a marker, a started updater, or a running sf update, which holds
  // update.lock through its smoke test. The landing claims nothing while it is true.
  moving = async (): Promise<boolean> => updateMarked(this.#ports.stateDir) || this.#updating || (await updateOwner(this.#ports.stateDir)) !== undefined;

  async #look(): Promise<Look> {
    const { stateDir } = this.#ports;
    const { marker, help } = await markerHelp(stateDir);
    let moving = marker !== undefined || help !== undefined || (await this.moving());
    const listed = await listLandings(stateDir);
    let asked = false;
    if (!moving) {
      const due = await this.#notContained(landings(listed.records));
      moving = await this.moving(); // an update that began meanwhile: Git may have answered of its HEAD
      asked = !moving;
      this.#due = asked ? due : this.#due;
    }
    const due = this.#due;
    const open = listed.unreadable.length > 0 || listed.records.some(({ record }) => record.status !== 'finished');
    return { due, asked, help, waitsFor: due.length === 0 ? null : await this.#inTheWay(due, { help, moving, open }) };
  }

  // The landings up to the first one that the clone's HEAD contains. A commit the clone does not know (128) is not contained; any other
  // answer than yes and no, or a Git that does not start, fails the look.
  async #notContained(found: Landing[]): Promise<Landing[]> {
    const clone = found.length === 0 ? undefined : await this.#ports.clone();
    if (clone === undefined) {
      return [];
    }
    const due: Landing[] = [];
    for (const landing of found) {
      if (this.#installed.has(landing.id)) {
        break;
      }
      const { code } = await (this.#ports.git ?? runGit)(clone, ['merge-base', '--is-ancestor', landing.commit, 'HEAD'], undefined, GIT_ANSWER_MS, OFFLINE);
      if (code === 0) {
        break;
      }
      if (code !== 1 && code !== 128) {
        throw new Error(`Git did not say whether the landing of ${landing.ticket} is installed (exit ${code ?? 'none'}).`);
      }
      due.push(landing);
    }
    return due;
  }

  // What the installation waits for, the first that holds; null: it is time.
  async #inTheWay(due: Landing[], { help, moving, open }: { help: string | undefined; moving: boolean; open: boolean }): Promise<string | null> {
    const ports = this.#ports;
    if (await ports.queueHeld()) return 'the run queue is held';
    if (help !== undefined) return 'the last update was interrupted';
    if (moving) return 'an update runs';
    if (this.#retryAt !== undefined && this.#now() < this.#retryAt) return `the last try did not go through; the next one is at ${clockTime(this.#retryAt)}`;
    if (open) return 'a landing is not finished';
    if (ports.planning()) return 'a plan is checked or revised';
    if (ports.handingOver()) return 'a job is handed over';
    if (ports.mergeChecking()) return 'a merge request is checked';
    if (ports.reporting()) return 'a digest or a worklog is written';
    const activity = await ports.plannerActivity();
    if (activity !== undefined && this.#now() - activity < PLANNER_QUIET_MS) return 'a planner was at work in the last ten minutes';
    const busy = (await ports.jobs.list()).filter((job) => BUSY_STATES.includes(job.state));
    if (busy.length === 0) return null;
    const pausedFrom = due.at(-1)!.at + PAUSE_AFTER_MS;
    if (this.#now() < pausedFrom) return `jobs are at work; from ${clockTime(pausedFrom)} on they are paused for it`;
    const preparing = busy.filter((job) => job.state === 'preparing_mr');
    if (preparing.length === 0) return null;
    // A landing makes the other runs stale: right after it a pause costs those with their whole test ahead the least.
    if (this.#now() - due[0]!.at <= AFTER_LANDING_MS && (await Promise.all(preparing.map((job) => testAhead(ports.jobs, job)))).every(Boolean)) return null;
    return `${preparing[0]!.workspace}/${preparing[0]!.ticket} prepares its merge request`;
  }

  // Under the operation lock: the updater, which counts from here on (starting).
  #start(due: Landing[]): void {
    this.#updating = true;
    this.#log(`The factory updates itself (sf update --auto, ${UPDATE_AUTO_LOG_FILE}): not installed yet: ${ticketsOf(due).join(', ')}.`);
    let ended = false;
    const end = (code: number | null): void => {
      if (!ended) {
        ended = true;
        this.#updating = false;
        this.#ended(code, due);
      }
    };
    try {
      (this.#ports.start ?? startUpdater)(this.#ports.stateDir, this.#ports.cli, end, this.#ports.env);
    } catch (error) {
      this.#log(`The updater could not start: ${errorText(error)}`);
      end(null);
    }
  }

  // An updater that ended while this sf serve still lives installed nothing: 0, the clone was up to date, so what was due counts as
  // installed; anything else is a failed try, the third in a row told.
  #ended(code: number | null, due: Landing[]): void {
    if (code === 0) {
      due.forEach(({ id }) => this.#installed.add(id));
      this.#failures = 0;
      this.#log(`The factory's update ended with exit code 0: the install was up to date.`);
      return;
    }
    this.#failures += 1;
    this.#retryAt = this.#now() + RETRY_AFTER_MS;
    this.#log(`The factory's update ended with ${code === null ? 'no exit code' : `exit code ${code}`} and installed nothing; the next try is at ${clockTime(this.#retryAt)} at the earliest.`);
    if (this.#failures === TRIES_TOLD) {
      this.#notify('Factory update does not go through', `Three tries in a row installed nothing. The reasons are in ${UPDATE_AUTO_LOG_FILE} in the state directory.`);
    }
  }

  #notify(title: string, body: string): void {
    this.#ports.notify(warning(title, body)).catch((error: unknown) => this.#log(`The notification "${title}" could not be sent: ${errorText(error)}`));
  }
}

const warning = (title: string, body: string): Notification => ({ title, body, priority: 'high', tags: 'warning' });

// The notification sent on its channels, each one that failed logged.
export async function notifyUpdate(notification: Notification): Promise<ChannelResult[]> {
  const results = await sendNotification(notification, notifyConfig());
  results.filter(({ status }) => status === 'failed').forEach(({ channel, message }) => console.error(`${notification.title}: the notification via ${channel} failed: ${message}`));
  return results;
}

// update-auto.log in the state folder, open for appending, for the user alone also when it was there with wider rights. Never through a
// symbolic or a hard link, and never a FIFO, which without O_NONBLOCK would hold sf serve in the open: each of them throws.
function openLog(stateDir: string): number {
  const out = openSync(join(stateDir, UPDATE_AUTO_LOG_FILE), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const found = fstatSync(out);
    if (!found.isFile() || found.nlink !== 1) {
      throw new Error(`${UPDATE_AUTO_LOG_FILE} in the state directory is not a regular file with one link`);
    }
    fchmodSync(out, 0o600);
    return out;
  } catch (error) {
    closeSync(out);
    throw error;
  }
}

// sf update --auto (cli: the sf entry point), detached in a process group of its own, its output appended to update-auto.log (openLog);
// ended: its exit code, null when it did not start or a signal ended it.
export function startUpdater(stateDir: string, cli: string, ended: (code: number | null) => void, env: NodeJS.ProcessEnv): void {
  const out = openLog(stateDir);
  try {
    const child = spawn(process.execPath, [cli, 'update', '--auto'], { env, detached: true, stdio: ['ignore', out, out] });
    child.once('error', (error) => {
      console.error(`the factory's updater could not start: ${error.message}`);
      ended(null);
    });
    child.once('exit', (code) => ended(code));
    child.unref();
  } finally {
    closeSync(out);
  }
}

// The ends that neither hold the run queue nor are told here: nothing was changed and a later try may go through, or the marker stays, which
// sf serve tells (rollback_failed, update_interrupted).
const QUIET_CODES: readonly string[] = ['drain_timeout', 'fetch_failed', 'update_in_progress', 'update_interrupted', 'rollback_failed', 'service_not_active'];

// sf update --auto: the update with auto; a failure that is not one of QUIET_CODES holds the run queue, when it is free, and tells the user.
// The failure is thrown on either way.
export async function runAutoUpdate(options: UpdateOptions, seams: { run?: typeof runUpdate; notify?: (notification: Notification) => Promise<unknown> } = {}): Promise<number> {
  try {
    const code = await (seams.run ?? runUpdate)({ ...options, mode: 'update', auto: true });
    if (code !== 0) {
      throw new FactoryError('update_failed', `update_failed: sf update ended with exit code ${code}.`);
    }
    return code;
  } catch (error) {
    return failedAutoUpdate(error, options, seams.notify);
  }
}

// What a failed sf update --auto leaves, one that failed before runUpdate began too (src/update-command.ts), and the failure thrown on.
export async function failedAutoUpdate(
  error: unknown, options: Pick<UpdateOptions, 'stateDir' | 'server' | 'print'>, notify: (notification: Notification) => Promise<unknown> = notifyUpdate,
): Promise<never> {
  if (!(error instanceof FactoryError && QUIET_CODES.includes(error.code))) {
    const line = scrubDetail(errorText(error).split('\n')[0]!, options.stateDir);
    const held = await holdQueue(options, `auto_land: the update failed: ${line}`);
    await notify(warning('Factory update failed', held ? `${line}\nThe run queue is held; release it to go on.` : line))
      .catch((problem: unknown) => options.print(`the notification could not be sent: ${errorText(problem)}`));
  }
  throw error;
}

// The run queue held with the reason, unless it is held already (that hold stays): whether it is held now. sf serve that does not answer,
// refuses (the marker's gates) or takes too long: logged, false.
async function holdQueue({ server, print }: Pick<UpdateOptions, 'server' | 'print'>, reason: string): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('sf serve did not answer in time.')), HOLD_ANSWER_MS);
    });
    const response: IpcResponse = await Promise.race([server.request('queue-hold-free', [reason]), late]);
    if (!response.ok) {
      throw new Error(`${response.error.code}: ${response.error.message}`);
    }
    const { held, hold_reason } = response.result as { held?: unknown; hold_reason?: unknown };
    print(`the run queue is held: ${String(hold_reason)}`);
    return held === true;
  } catch (error) {
    print(`the run queue could not be held: ${errorText(error)}`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}
