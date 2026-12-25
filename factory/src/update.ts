// sf update: updates the Git install the running sf comes from, draining first. The
// install is pulled and built only once no job runs: the running jobs are paused (each recorded in
// the updating marker before its pause is sent), the build and typecheck run, a failed step rolls
// the install back to the commit it started from and resumes the recorded jobs on the old code, a
// good build restarts the service and the new sf serve resumes them. Without a running sf serve it
// updates directly, unless a job's runner still runs (jobs_running).
// The updating marker (<state dir>/updating, JSON, always written atomically) holds the phase, the
// pid of sf update, the start commit and the jobs the update paused. While it exists the gates of sf serve refuse the commands that
// change something (update_in_progress) and the background work skips (the run queue's pass, the automatic Task checks, the plan
// revisions, the hand-over after config_locked); the skipped automatic checks are recorded in update-skipped-checks.json for the
// catch-up. sf serve resumes the recorded jobs under the marker (phase resuming), each taken off it once asked, and removes it after
// the last; sf update itself (a give-up, a rollback, --abandon) removes the marker, then resumes them.
// One update runs at a time: it holds <state dir>/update.lock from before its first look to its end,
// the smoke included, so only the lock's holder writes a marker where there is none (updateOwner: who it is).
// sf update --auto (auto) is the update sf serve starts by itself (src/auto-update.ts): only with sf serve as
// the active service, no pause to a job that may be at its commit (testAhead), a failed smoke run once more.
// This module holds the marker's reading and writing, the gates' helpers, what sf serve does with
// the marker (at start and on a poll), and the update itself (runUpdate), with its seams (the
// server, npm, the service and the smoke) injected so that the tests use fakes.
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as z from 'zod/v4';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';
import { GIT_KILL_AFTER_MS, type GitResult, runGit } from './git.js';
import type { IpcResponse } from './ipc.js';
import { type Job, type JobState, JobStore, now, PAUSABLE_STATES, statesWith, TERMINAL_STATES } from './jobs.js';
import { liveOwner, ownerAlive, startTime, tryLock } from './pid-lock.js';
import { AUTO_LAND_WORKSPACE, loadRegistry } from './registry.js';
import { descendants } from './run-tests.js';
import { lockPath } from './runner.js';
import { JOURNAL_HINT, SERVICE_NAME, type ServeBusy, serveBusyLines } from './service.js';

export const UPDATE_MARKER_FILE = 'updating';
export const UPDATE_LOCK_FILE = 'update.lock';
export const SKIPPED_CHECKS_FILE = 'update-skipped-checks.json';
export const UPDATE_LOG_FILE = 'update.log';

export const UPDATE_PHASES = ['draining', 'building', 'restart_pending', 'resuming', 'rollback_failed'] as const;
export type UpdatePhase = (typeof UPDATE_PHASES)[number];

// The drain's steps 2-5 share one timeout; the new sf serve has this long to answer.
export const DRAIN_TIMEOUT_MS = 10 * 60_000;
export const SERVE_START_TIMEOUT_MS = 60_000;
const GIT_NETWORK_TIMEOUT_MS = 5 * 60_000; // the limit of the update's fetch and of its pull
// How often sf serve looks at the marker while it runs.
export const MARKER_POLL_MS = 5_000;
// How long sf update waits for a running sf serve to take over the marker of an update that died while it drained.
const TAKEOVER_WAIT_MS = 3 * MARKER_POLL_MS;

export interface JobRef {
  workspace: string;
  ticket: string;
}

const jobRef = z.strictObject({ workspace: z.string().min(1), ticket: z.string().min(1) });
const markerSchema = z.strictObject({
  phase: z.enum(UPDATE_PHASES),
  pid: z.number().int().positive(),
  // The start time of that process (/proc), so a reused pid is not taken for it; null without /proc.
  pid_start: z.string().nullable(),
  start_commit: z.string().regex(/^[0-9a-f]{40,64}$/),
  paused: z.array(jobRef),
  at: z.iso.datetime(),
});
export type UpdateMarker = z.infer<typeof markerSchema>;

export const markerPath = (stateDir: string): string => join(stateDir, UPDATE_MARKER_FILE);
const skippedPath = (stateDir: string): string => join(stateDir, SKIPPED_CHECKS_FILE);
const refText = (ref: JobRef): string => `${ref.workspace}/${ref.ticket}`;
const sameRef = (a: JobRef, b: JobRef): boolean => a.workspace === b.workspace && a.ticket === b.ticket;

// Whether the marker exists: the gates' check, synchronous and cheap. An unreadable marker gates too.
export function updateMarked(stateDir: string): boolean {
  return existsSync(markerPath(stateDir));
}

// The marker; undefined when there is none. An unreadable one is update_marker_invalid.
export async function readMarker(stateDir: string): Promise<UpdateMarker | undefined> {
  let text: string;
  try {
    text = await readFile(markerPath(stateDir), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
  try {
    return markerSchema.parse(JSON.parse(text));
  } catch { // not JSON or not a marker: reported as update_marker_invalid
    throw new FactoryError('update_marker_invalid', 'update_marker_invalid: the updating marker in the state directory cannot be read; check the install, then sf update --abandon.');
  }
}

export async function writeMarker(stateDir: string, marker: UpdateMarker): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writeFileAtomic(markerPath(stateDir), Buffer.from(`${JSON.stringify(markerSchema.parse(marker), null, 2)}\n`, 'utf8'));
}

export async function removeMarker(stateDir: string): Promise<void> {
  await rm(markerPath(stateDir), { force: true });
}

// A new marker of this process.
export function newMarker(phase: UpdatePhase, startCommit: string, paused: JobRef[] = []): UpdateMarker {
  return { phase, pid: process.pid, pid_start: startTime(process.pid) ?? null, start_commit: startCommit, paused, at: now() };
}

// Whether the sf update that wrote the marker still runs (its pid, with its start time as the pid
// lock checks it).
export function updaterAlive(marker: Pick<UpdateMarker, 'pid' | 'pid_start'>): boolean {
  return ownerAlive({ pid: marker.pid, start: marker.pid_start ?? undefined });
}

// Whether the sf update that wrote the marker ended while it drained: nothing was pulled.
const diedDraining = (marker: UpdateMarker): boolean => marker.phase === 'draining' && !updaterAlive(marker);
// Whether both are the marker of one update: its phase and its jobs change, its process and its start do not.
const sameUpdate = (a: UpdateMarker, b: UpdateMarker): boolean => a.at === b.at && a.pid === b.pid && a.start_commit === b.start_commit;
// The marker; undefined also for one that is no marker (update_marker_invalid). Any other failure rejects.
const validMarker = (stateDir: string): Promise<UpdateMarker | undefined> => readMarker(stateDir)
  .catch((error: unknown) => (error instanceof FactoryError && error.code === 'update_marker_invalid' ? undefined : Promise.reject(error)));
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const UPDATE_IN_PROGRESS = 'update_in_progress';

// The gates' refusal while the marker exists, before anything changes.
export function refuseWhileUpdating(stateDir: string): void {
  if (updateMarked(stateDir)) {
    throw new FactoryError(UPDATE_IN_PROGRESS, 'The factory is being updated (sf update); try again once it is done; sf status shows the update (update_in_progress).');
  }
}

// An automatic Task check skipped under the marker: its trigger is appended for the catch-up.
export async function recordSkippedCheck(stateDir: string, ref: JobRef): Promise<void> {
  const current = await readSkippedChecks(stateDir);
  if (!current.some((other) => sameRef(other, ref))) {
    await writeFileAtomic(skippedPath(stateDir), Buffer.from(`${JSON.stringify([...current, { workspace: ref.workspace, ticket: ref.ticket }])}\n`, 'utf8'));
  }
}

export async function readSkippedChecks(stateDir: string): Promise<JobRef[]> {
  try {
    const parsed = z.array(jobRef).safeParse(JSON.parse(await readFile(skippedPath(stateDir), 'utf8')));
    return parsed.success ? parsed.data : [];
  } catch { // missing or not JSON: no skipped checks are recorded
    return [];
  }
}

export async function removeSkippedChecks(stateDir: string): Promise<void> {
  await rm(skippedPath(stateDir), { force: true });
}

const INTERRUPTED_HINT = 'check the install, then sf update --abandon';

// Whether the marker's update was interrupted and needs the user: building with its pid dead, or
// rollback_failed.
const interrupted = (marker: UpdateMarker): boolean => marker.phase === 'rollback_failed' || (marker.phase === 'building' && !updaterAlive(marker));

// The marker, and what a person must do about it: the line of sf status and of the notification
// (src/auto-update.ts) for a marker that waits for a person: interrupted, restart_pending with its
// updater dead, or one that cannot be read (invalid, or its read failed). help undefined: nobody has to act.
export async function markerHelp(stateDir: string): Promise<{ marker: UpdateMarker | undefined; help: string | undefined }> {
  let marker: UpdateMarker | undefined;
  try {
    marker = await readMarker(stateDir);
  } catch { // invalid or unreadable: the line says so
    return { marker: undefined, help: `update: the updating marker cannot be read; ${INTERRUPTED_HINT}` };
  }
  if (marker !== undefined && interrupted(marker)) {
    return { marker, help: `update interrupted (${marker.phase}): the install started from ${marker.start_commit}; ${INTERRUPTED_HINT}` };
  }
  if (marker?.phase === 'restart_pending' && !updaterAlive(marker)) {
    return { marker, help: `update built: restart sf serve (systemctl --user restart ${SERVICE_NAME}, or by hand); it resumes the paused jobs` };
  }
  return { marker, help: undefined };
}

// sf status: the marker, its phase, and the guidance when the update waits for a person.
export async function markerLines(stateDir: string): Promise<string[]> {
  const { marker, help } = await markerHelp(stateDir);
  if (marker === undefined) {
    return help === undefined ? [] : [help];
  }
  const paused = marker.paused.length === 0 ? 'none' : marker.paused.map(refText).join(', ');
  return [
    `update: ${marker.phase} (sf update pid ${marker.pid}, ${updaterAlive(marker) ? 'running' : 'ended'}; from ${marker.start_commit.slice(0, 12)}; paused by it: ${paused})`,
    help ?? 'while it runs, sf serve refuses the commands that change something (update_in_progress)',
  ];
}

// The pid of the sf update that runs now, its smoke included (the live holder of update.lock);
// undefined when none runs, a lock whose process has ended included.
export function updateOwner(stateDir: string): Promise<number | undefined> {
  return liveOwner(join(stateDir, UPDATE_LOCK_FILE));
}

// Whether a job in MR preparation still has its whole test before it, so that a pause costs a test run at most: a job
// of the factory's own workspace with a test_command, on the workflow engine, whose test record of the current iteration
// is neither passed nor accepted_failing. A registry or a record that cannot be read, or does not say its outcome: false.
export async function testAhead(jobs: Pick<JobStore, 'readTests'>, job: Job): Promise<boolean> {
  if (job.workspace !== AUTO_LAND_WORKSPACE || job.engine !== 'workflow' || job.workflow_superseded !== undefined) {
    return false;
  }
  try {
    const { workspaces } = await loadRegistry();
    if (!Object.hasOwn(workspaces, job.workspace) || workspaces[job.workspace]!.test_command === undefined) {
      return false;
    }
    const record = await jobs.readTests(job.workspace, job.ticket, job.iteration);
    return record === undefined || record.outcome === 'failed' || record.outcome === 'unavailable';
  } catch { // what is on record is not known: the commit may be next
    return false;
  }
}

// The log's line for a marker that sf serve finishes.
const finishLine = (marker: UpdateMarker): string => (marker.phase === 'draining'
  ? `update: the sf update that drained (pid ${marker.pid}) has ended before it pulled: resuming ${marker.paused.length} job(s) it paused`
  : `update: finishing the update (${marker.phase}): resuming ${marker.paused.length} job(s) the update paused`);

// What sf serve does with the marker at its start; the file stays as it is. finish: the update to finish once sf serve
// is up (MarkerWatch.finish): restart_pending, resuming, or draining with its pid dead. gated: the marker waits for its
// sf update or for a person (draining or building with its pid alive, building with it dead, rollback_failed, or
// unreadable). With either, recovery starts no runner: the catch-up does.
export async function markerAtServeStart(stateDir: string, log: (line: string) => void = console.log): Promise<{ gated: boolean; finish?: UpdateMarker }> {
  let marker: UpdateMarker | undefined;
  try {
    marker = await readMarker(stateDir);
  } catch (error) {
    if (error instanceof FactoryError && error.code === 'update_marker_invalid') {
      log(`update: ${error.message}`);
      return { gated: true };
    }
    throw error;
  }
  if (marker === undefined) {
    return { gated: false };
  }
  if (marker.phase === 'restart_pending' || marker.phase === 'resuming' || diedDraining(marker)) {
    log(finishLine(marker));
    return { gated: false, finish: marker };
  }
  if (interrupted(marker)) {
    log(`update interrupted (${marker.phase}): the install started from ${marker.start_commit}; ${INTERRUPTED_HINT}. Until then sf serve refuses the commands that change something.`);
  } else {
    log(`update: sf update (pid ${marker.pid}) is ${marker.phase}; sf serve refuses the commands that change something until it is done`);
  }
  return { gated: true };
}

export interface MarkerWatchHooks {
  // Resumes one recorded job (Execution.resumePaused).
  resume(ref: JobRef): Promise<unknown>;
  // The catch-up: what the gates skipped.
  catchUp(): Promise<void>;
  log?: (line: string) => void;
}

// sf serve's poll of the marker while it runs: a marker that went away (whoever removed it) runs the catch-up; a draining
// marker whose sf update died is finished (finish), and so is one whose finish could not write or remove it.
export class MarkerWatch {
  readonly #stateDir: string;
  readonly #hooks: MarkerWatchHooks;
  readonly #pollMs: number;
  #present: boolean;
  #timer: NodeJS.Timeout | undefined;
  #busy: Promise<void> = Promise.resolve();
  #closed = false;
  #finishing = false;
  // The marker of the update that this sf serve finishes, with the jobs still to ask: a marker that could not be written
  // or removed holds more of them, and none is asked twice.
  #left: UpdateMarker | undefined;

  constructor(stateDir: string, present: boolean, hooks: MarkerWatchHooks, pollMs = MARKER_POLL_MS) {
    this.#stateDir = stateDir;
    this.#present = present;
    this.#hooks = hooks;
    this.#pollMs = pollMs;
  }

  #log(line: string): void {
    (this.#hooks.log ?? console.log)(line);
  }

  start(): void {
    if (this.#closed) {
      return;
    }
    this.#timer = setTimeout(() => {
      this.#busy = this.#busy.then(() => this.poll()).catch((error: unknown) => console.error(error)).finally(() => this.start());
    }, this.#pollMs);
    this.#timer.unref();
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#timer);
  }

  // Settles once the work begun so far has ended (tests).
  idle(): Promise<void> {
    return this.#busy;
  }

  // One look at the marker.
  async poll(): Promise<void> {
    if (this.#closed || this.#finishing) {
      return;
    }
    const marker = await validMarker(this.#stateDir);
    const before = this.#present;
    this.#present = marker !== undefined || updateMarked(this.#stateDir); // one that cannot be read is there too
    if (before && !this.#present) {
      this.#log('update: the updating marker is gone; catching up on what it held back');
      await this.#hooks.catchUp();
    }
    if (marker === undefined) {
      return;
    }
    if (this.#left !== undefined && sameUpdate(this.#left, marker)) {
      await this.finish(marker); // once more, whatever phase it was left in
    } else if (marker.phase === 'resuming' || diedDraining(marker)) {
      this.#log(finishLine(marker));
      await this.finish(marker);
    }
  }

  // The recorded jobs are resumed one by one under the marker (phase resuming), which loses each one once it was asked, so
  // that an sf serve that ends meanwhile leaves the others to the next. Then the marker goes, and the catch-up runs. A marker
  // that cannot be removed holds the catch-up back, and the poll comes here again.
  async finish(marker: UpdateMarker): Promise<void> {
    this.#present = this.#finishing = true;
    let left: UpdateMarker = this.#left !== undefined && sameUpdate(this.#left, marker) ? this.#left : { ...marker, phase: 'resuming' };
    try {
      for (;;) {
        this.#left = left;
        await this.#change(left, 'written');
        const [ref, ...paused] = left.paused;
        if (ref === undefined || this.#closed) {
          break;
        }
        try {
          await this.#hooks.resume(ref);
          this.#log(`update: resumed ${refText(ref)}`);
        } catch (error) {
          this.#log(`update: ${refText(ref)} was not resumed: ${errorText(error)}`);
        }
        left = { ...left, paused };
      }
      if (!this.#closed && (await this.#change(left, 'removed'))) {
        this.#present = false;
        await this.#hooks.catchUp();
      }
    } finally {
      this.#finishing = false;
    }
  }

  // The marker of this update written with the jobs that are left, or removed. It is read right before: one that is gone is not
  // written again, and another update's stays as it is (false, like a change that failed, which is logged). One that a person removes
  // between that read and the write comes back once, and finish removes it after its last job.
  async #change(left: UpdateMarker, how: 'written' | 'removed'): Promise<boolean> {
    try {
      const found = await readMarker(this.#stateDir);
      if (found !== undefined && sameUpdate(found, left)) {
        await (how === 'written' ? writeMarker(this.#stateDir, left) : removeMarker(this.#stateDir));
      }
      return found === undefined || sameUpdate(found, left);
    } catch (error) {
      this.#log(`update: the updating marker could not be ${how}: ${errorText(error)}`);
      return false;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The update itself.

// sf serve as sf update sees it: whether it answers, and one socket command.
export interface UpdateServer {
  answers(): Promise<boolean>;
  request(command: string, args: string[]): Promise<IpcResponse>;
}

// The systemd user service (src/service.ts).
export interface UpdateService {
  installed(): Promise<boolean>;
  active(): Promise<boolean>;
  ownsServe(): Promise<boolean>; // whether the sf serve that answers is the installed, active service's own process
  restart(): Promise<void>;
  start(): Promise<void>;
}

export interface CommandResult {
  code: number | null;
  output: string;
}

export interface UpdateOptions {
  stateDir: string;
  // The Git top level of the install.
  install: string;
  // The factory's package inside it (factory), where npm runs.
  packageDir: string;
  mode: 'update' | 'check' | 'abandon';
  smoke: boolean;
  server: UpdateServer;
  service: UpdateService;
  // npm with these arguments in cwd; its output goes to update.log.
  npm(args: string[], cwd: string): Promise<CommandResult>;
  // sf smoke of the new install; true when it passed.
  runSmoke(): Promise<boolean>;
  print(line: string): void;
  drainTimeoutMs?: number;
  serveStartMs?: number;
  pollMs?: number;
  gitTimeoutMs?: number; // the limit of the fetch and of the pull (GIT_NETWORK_TIMEOUT_MS)
  descendants?: (pid: number) => number[]; // the processes below one (src/run-tests.ts: none without /proc)
  auto?: true; // sf update --auto (see the top of this file); absent: by hand
}

// The job states the drain asks a Pause of; one refused (a delivery step, a classic MR preparation) is asked again at the next look.
const PAUSABLE: readonly JobState[] = [...PAUSABLE_STATES, 'preparing_mr'];
// Idle for the drain: nothing of the job runs or is about to.
const IDLE_STATES = statesWith('idle');
// The states that must not exist right before the pull.
const BUSY_STATES = statesWith('busy');

class DrainTimeout extends Error {
  constructor(readonly unsettled: string[]) {
    super('drain timeout');
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
// The refusal of --auto without sf serve as the active service.
const notActive = (): FactoryError => new FactoryError('service_not_active', 'service_not_active: sf serve does not run as the active service, so the factory does not update itself. Nothing was changed.');
const stillResuming = (): FactoryError => new FactoryError(UPDATE_IN_PROGRESS, 'update_in_progress: sf serve is resuming the jobs that the last update paused; run sf update again in a moment.');
const notStarted = (why: string): FactoryError => new FactoryError('serve_not_started', `serve_not_started: ${why}. The smoke was skipped and the marker stays (restart_pending): the first sf serve that starts resumes the paused jobs. See ${JOURNAL_HINT}.`);

// One update run (see the top of this file): its exit code. A refusal throws its FactoryError, its code in its message.
export async function runUpdate(options: UpdateOptions): Promise<number> {
  return new Updater(options).run();
}

class Updater {
  readonly #o: UpdateOptions;
  readonly #jobs: JobStore;
  readonly #poll: number;
  #marker: UpdateMarker | undefined;

  constructor(options: UpdateOptions) {
    this.#o = options;
    this.#jobs = new JobStore(options.stateDir);
    this.#poll = options.pollMs ?? 500;
  }

  #print(line: string): void {
    this.#o.print(line);
  }

  async #git(args: string[]): Promise<{ code: number | null; out: string; err: string }> {
    const result = await runGit(this.#o.install, args);
    return { code: result.code, out: result.stdout.toString('utf8').trim(), err: result.stderr.trim() };
  }

  // A Git command that uses the network. One that reaches its limit has failed (code null), whatever its exit code. runGit's timeout ends Git
  // itself; what Git started (a pull's fetch, its ssh) and would hold its pipes open is looked up and ended too, and a process that was not
  // found (no /proc, or it left Git) is waited for no longer than twice GIT_KILL_AFTER_MS. Git stays in this process's session: by hand, ssh
  // can still ask in the terminal and Ctrl-C reaches Git.
  async #gitNetwork(args: string[]): Promise<GitResult> {
    const [limit, below] = [this.#o.gitTimeoutMs ?? GIT_NETWORK_TIMEOUT_MS, this.#o.descendants ?? descendants];
    const [before, started] = [new Set(below(process.pid)), new Set<number>()];
    let late = false;
    const end = (name: NodeJS.Signals): void => {
      late = true;
      below(process.pid).filter((pid) => !before.has(pid)).forEach((pid) => started.add(pid));
      started.forEach((pid) => { try { process.kill(pid, name); } catch { /* it has ended already */ } });
    };
    const timers: NodeJS.Timeout[] = [];
    const givenUp = new Promise<GitResult>((resolve) => {
      // Set before runGit's timer of the same length: the lookup finds what Git started only while Git lives.
      timers.push(setTimeout(() => end('SIGTERM'), limit), setTimeout(() => end('SIGKILL'), limit + GIT_KILL_AFTER_MS));
      timers.push(setTimeout(() => resolve({ code: null, stdout: Buffer.alloc(0), stderr: '', truncated: false }), limit + 2 * GIT_KILL_AFTER_MS));
    });
    const result = await Promise.race([runGit(this.#o.install, args, undefined, limit), givenUp]).finally(() => timers.forEach((timer) => clearTimeout(timer)));
    return late ? { ...result, code: null, stderr: `${result.stderr}it did not end within ${Math.round(limit / 1000)} s and was stopped` } : result;
  }

  async run(): Promise<number> {
    if (this.#o.mode === 'abandon') {
      return this.#abandon();
    }
    if (this.#o.mode === 'check') {
      return this.#check();
    }
    const lock = await tryLock(join(this.#o.stateDir, UPDATE_LOCK_FILE));
    if ('owner' in lock) {
      // The update that holds it may be past its restart, with sf serve at the resumes; a marker that cannot be read says nothing here.
      const marker = await readMarker(this.#o.stateDir).catch(() => undefined);
      throw marker?.phase === 'resuming' ? stillResuming() : new FactoryError(UPDATE_IN_PROGRESS, `update_in_progress: another sf update (pid ${lock.owner}) runs; wait for it to end.`);
    }
    try {
      return await this.#update();
    } finally {
      await lock.held.release();
    }
  }

  // The update, under update.lock.
  async #update(): Promise<number> {
    if (this.#o.auto === true && !(await this.#o.service.ownsServe())) {
      throw notActive();
    }
    // The refusals, before any job is touched or anything written.
    await this.#refuseMarker();
    const start = await this.#refuseInstall();
    if (start.behind === 0) {
      this.#print(`The install is up to date with origin/main (${start.head.slice(0, 12)}).`);
      return 0;
    }
    this.#print(`Updating the install ${this.#o.install} from ${start.head.slice(0, 12)}: ${start.behind} commit(s) behind origin/main (newest: ${start.subject}).`);
    if (!(await (this.#o.auto === true ? this.#o.service.ownsServe() : this.#o.server.answers()))) {
      if (this.#o.auto === true) {
        throw notActive(); // it stopped during the fetch: the way without a running sf serve is by hand only
      }
      return this.#direct(start.head);
    }
    return this.#withServer(start.head);
  }

  // A marker that exists is never overwritten.
  async #refuseMarker(): Promise<void> {
    let marker = await this.#readMarkerOrRefuse();
    if (marker === undefined) {
      return;
    }
    if (diedDraining(marker) && (await this.#o.server.answers())) {
      // The running sf serve resumes its jobs and removes it (MarkerWatch).
      this.#print(`An earlier sf update (pid ${marker.pid}) died while it drained; waiting for sf serve to resume the jobs it paused.`);
      const deadline = Date.now() + TAKEOVER_WAIT_MS;
      while (marker !== undefined && Date.now() < deadline) {
        await sleep(this.#poll);
        marker = await this.#readMarkerOrRefuse();
      }
      if (marker === undefined) {
        return;
      }
    }
    if (marker.phase === 'resuming') {
      throw stillResuming();
    }
    if (updaterAlive(marker) && marker.phase !== 'rollback_failed') {
      throw new FactoryError(UPDATE_IN_PROGRESS, `update_in_progress: another sf update (pid ${marker.pid}) is ${marker.phase}; wait for it to end.`);
    }
    if (marker.phase === 'restart_pending') {
      throw new FactoryError(UPDATE_IN_PROGRESS, 'update_in_progress: the last update is built and waits for sf serve to restart (restart_pending); restart sf serve, then run sf update again.');
    }
    throw new FactoryError('update_interrupted', `update_interrupted: an earlier sf update (pid ${marker.pid}) ended in ${marker.phase}; the install started from ${marker.start_commit}: ${INTERRUPTED_HINT}.`);
  }

  async #readMarkerOrRefuse(): Promise<UpdateMarker | undefined> {
    try {
      return await readMarker(this.#o.stateDir);
    } catch (error) {
      if (error instanceof FactoryError && error.code === 'update_marker_invalid') {
        throw new FactoryError('update_interrupted', `update_interrupted: the updating marker cannot be read; ${INTERRUPTED_HINT}.`);
      }
      throw error;
    }
  }

  // Fetches origin main and returns where the install is; refuses a dirty install, another branch
  // and one that cannot fast-forward.
  async #refuseInstall(): Promise<{ head: string; behind: number; subject: string }> {
    const found = await this.#look();
    if (found.problems.length > 0) {
      throw found.problems[0]!;
    }
    return found;
  }

  async #look(): Promise<{ head: string; behind: number; subject: string; problems: FactoryError[] }> {
    const install = this.#o.install;
    const fetched = await this.#gitNetwork(['fetch', '--quiet', 'origin', 'main']);
    if (fetched.code !== 0) {
      throw new FactoryError('fetch_failed', `fetch_failed: git fetch origin main failed in the install: ${fetched.stderr.trim().slice(0, 500)}`);
    }
    const head = (await this.#git(['rev-parse', 'HEAD'])).out;
    const remote = (await this.#git(['rev-parse', 'origin/main'])).out;
    const behind = Number((await this.#git(['rev-list', '--count', 'HEAD..origin/main'])).out);
    const subject = (await this.#git(['log', '-1', '--format=%s', 'origin/main'])).out;
    const problems: FactoryError[] = [];
    const dirty = (await runGit(install, ['status', '--porcelain'])).stdout.toString('utf8');
    if (dirty.trim() !== '') {
      const files = dirty.split('\n').filter((line) => line !== '').slice(0, 5).map((line) => line.slice(3)).join(', ');
      problems.push(new FactoryError('install_not_clean', `install_not_clean: the install has uncommitted changes (${files}); commit, stash or discard them, then run sf update again.`));
    }
    const branch = (await this.#git(['branch', '--show-current'])).out;
    if (branch !== 'main') {
      problems.push(new FactoryError('install_not_on_main', `install_not_on_main: the install is on ${branch === '' ? 'a detached HEAD' : `branch ${branch}`}; switch it to main (git switch main), then run sf update again.`));
    }
    if (head !== remote && (await this.#git(['merge-base', '--is-ancestor', 'HEAD', 'origin/main'])).code !== 0) {
      problems.push(new FactoryError('install_diverged', `install_diverged: the install has commits that origin/main does not (it cannot fast-forward); reset it to origin/main or push them through a merge request, then run sf update again.`));
    }
    return { head, behind: head === remote ? 0 : behind, subject, problems };
  }

  // sf update --check: fetches and reports; changes nothing.
  async #check(): Promise<number> {
    const found = await this.#look();
    this.#print(found.behind === 0
      ? `The install ${this.#o.install} is up to date with origin/main (${found.head.slice(0, 12)}).`
      : `The install ${this.#o.install} is ${found.behind} commit(s) behind origin/main; newest: ${found.subject}`);
    for (const problem of found.problems) {
      this.#print(`sf update would refuse: ${problem.message}`);
    }
    const marker = await readMarker(this.#o.stateDir).catch(() => undefined);
    if (marker !== undefined) {
      this.#print(`An updating marker exists (${marker.phase}); sf status shows it.`);
    }
    return 0;
  }

  // sf update --abandon: the marker goes, then the recorded jobs are resumed.
  async #abandon(): Promise<number> {
    const marker = await validMarker(this.#o.stateDir);
    if (marker === undefined && !updateMarked(this.#o.stateDir)) {
      this.#print('There is no updating marker; nothing to abandon.');
      return 0;
    }
    if (marker !== undefined && marker.phase !== 'rollback_failed' && updaterAlive(marker) && marker.pid !== process.pid) {
      throw new FactoryError(UPDATE_IN_PROGRESS, `update_in_progress: sf update (pid ${marker.pid}) is still ${marker.phase}; stop it first.`);
    }
    this.#print(`Abandoning the update${marker !== undefined ? ` (${marker.phase}, from ${marker.start_commit.slice(0, 12)})` : ''}.`);
    return (await this.#handBack()) ? 0 : 1;
  }

  // The jobs the update paused go back. With sf serve answering, the marker is removed, then each
  // one is resumed. Without one, the marker is left in draining with them: once this sf update has
  // ended, the next sf serve resumes them as the jobs of an update that died before it pulled (an
  // unreadable marker or one without jobs is removed). True when every one was resumed.
  async #handBack(): Promise<boolean> {
    const marker = await validMarker(this.#o.stateDir);
    if (marker !== undefined && marker.paused.length > 0 && !(await this.#o.server.answers())) {
      await writeMarker(this.#o.stateDir, { ...marker, phase: 'draining' });
      this.#print(`sf serve does not answer: the updating marker stays (draining) with the jobs the update paused, and the next sf serve resumes them: ${marker.paused.map(refText).join(', ')}`);
      return false;
    }
    if (marker === undefined && updateMarked(this.#o.stateDir)) {
      this.#print('Removed the unreadable updating marker.');
    }
    await removeMarker(this.#o.stateDir);
    return this.#resumeJobs(marker?.paused ?? []);
  }

  // Resumes the jobs (the marker is gone already); true when every one was resumed.
  async #resumeJobs(jobs: JobRef[]): Promise<boolean> {
    if (jobs.length === 0) {
      return true;
    }
    if (!(await this.#o.server.answers())) {
      this.#print(`sf serve does not answer: these jobs stay paused; sf resume each once it runs: ${jobs.map(refText).join(', ')}`);
      return false;
    }
    let all = true;
    for (const ref of jobs) {
      const response = await this.#o.server.request('resume', [ref.workspace, ref.ticket]).catch((error: unknown): IpcResponse => ({ ok: false, error: { code: 'serve_not_running', message: errorText(error) } }));
      if (response.ok) {
        this.#print(`resumed ${refText(ref)}`);
      } else {
        all = false;
        this.#print(`${refText(ref)} was not resumed: ${response.error.code}: ${response.error.message}`);
      }
    }
    return all;
  }

  async #writeMarker(): Promise<void> {
    await writeMarker(this.#o.stateDir, this.#marker!);
  }

  async #setPhase(phase: UpdatePhase): Promise<void> {
    this.#marker = { ...this.#marker!, phase };
    await this.#writeMarker();
  }

  // The live runners of the jobs (runner.pid, as the pid lock checks it).
  async #liveRunners(jobs: Job[]): Promise<Job[]> {
    const live: Job[] = [];
    for (const job of jobs) {
      if ((await liveOwner(lockPath(this.#jobs.dir(job.workspace, job.ticket)))) !== undefined) {
        live.push(job);
      }
    }
    return live;
  }

  // No sf serve answers: the runners may still run (they are detached).
  async #direct(start: string): Promise<number> {
    const refuseRunning = async (): Promise<void> => {
      const running = await this.#liveRunners((await this.#jobs.list()).filter((job) => !TERMINAL_STATES.includes(job.state)));
      if (running.length > 0) {
        throw new FactoryError('jobs_running', `jobs_running: sf serve is not running, but these jobs' runners are: ${running.map((job) => `${refText(job)} (${job.state})`).join(', ')}; start sf serve and run sf update again.`);
      }
    };
    await refuseRunning();
    this.#marker = newMarker('building', start);
    await this.#writeMarker();
    try {
      await refuseRunning();
    } catch (error) {
      await removeMarker(this.#o.stateDir);
      throw error;
    }
    if (!(await this.#build(start))) {
      return 1;
    }
    if (await this.#o.service.installed()) {
      await this.#setPhase('restart_pending');
      this.#print(`Restarting the service: systemctl --user restart ${SERVICE_NAME}`);
      await this.#serviceStep(() => this.#o.service.restart());
      return this.#afterRestart();
    }
    await removeMarker(this.#o.stateDir);
    this.#print('The install is updated. Start sf serve (the service is not installed: sf service install, or sf serve by hand).');
    return 0;
  }

  // The drain, the build and the restart with a running sf serve.
  async #withServer(start: string): Promise<number> {
    this.#marker = newMarker('draining', start);
    await this.#writeMarker();
    this.#print('Draining: sf serve refuses changes now; pausing the running jobs.');
    const deadline = Date.now() + (this.#o.drainTimeoutMs ?? DRAIN_TIMEOUT_MS);
    try {
      await this.#drain(deadline);
    } catch (error) {
      if (!(error instanceof DrainTimeout)) {
        // A failure of the drain itself: nothing was pulled; the jobs it paused go on.
        await this.#giveUp([`the drain failed: ${error instanceof Error ? error.message : String(error)}`]);
        throw error;
      }
      await this.#giveUp(error.unsettled);
      throw new FactoryError('drain_timeout', `drain_timeout: these did not settle within ${Math.round((this.#o.drainTimeoutMs ?? DRAIN_TIMEOUT_MS) / 1000)} s: ${error.unsettled.join('; ')}. Nothing was pulled; the jobs the update paused are resumed.`);
    }
    if (!(await this.#build(start))) {
      return 1;
    }
    return this.#restart();
  }

  // Gives up without pulling: names what did not settle, removes the marker, resumes the jobs.
  async #giveUp(unsettled: string[]): Promise<void> {
    for (const line of unsettled) {
      this.#print(`did not settle: ${line}`);
    }
    await this.#handBack();
  }

  async #busy(): Promise<ServeBusy> {
    const response = await this.#o.server.request('serve-busy', []);
    if (!response.ok) {
      throw new FactoryError(response.error.code, response.error.message);
    }
    return response.result as ServeBusy;
  }

  // Waits until probe finds nothing unsettled; DrainTimeout with what it found last at the deadline.
  async #until(deadline: number, probe: () => Promise<string[]>): Promise<void> {
    for (;;) {
      const unsettled = await probe();
      if (unsettled.length === 0) {
        return;
      }
      if (Date.now() >= deadline) {
        throw new DrainTimeout(unsettled);
      }
      await sleep(this.#poll);
    }
  }

  // The drain (what runs inside sf serve, pauses, idle jobs, no runner), then the last check before
  // the pull, from the pauses again while it finds work.
  async #drain(deadline: number): Promise<void> {
    // 2. No Task check, no hand-over and no plan revision runs inside sf serve.
    await this.#until(deadline, async () => serveBusyLines(await this.#busy()));
    for (;;) {
      // 3-4. Every job idle, pausing any that is pausable.
      await this.#until(deadline, async () => {
        for (const listed of await this.#jobs.list()) {
          const job = await this.#toPause(listed);
          if (job !== undefined) {
            await this.#pause(job);
          }
        }
        const busy = await this.#busy();
        const unsettled: string[] = [];
        for (const job of await this.#jobs.list()) {
          if (!IDLE_STATES.includes(job.state)) {
            unsettled.push(`${refText(job)} (${job.state})`);
            continue;
          }
          const step = job.handover?.step ?? null;
          if (step !== null && ((await this.#liveRunners([job])).length > 0 || busy.handovers?.some((other) => sameRef(other, job)))) {
            unsettled.push(`${refText(job)} (hand-over step ${step})`);
          }
        }
        return unsettled;
      });
      // 5. No runner left: a resumed job runs the new code in a new runner.
      await this.#until(deadline, async () => (await this.#liveRunners(await this.#jobs.list())).map((job) => `the runner of ${refText(job)} (${job.state})`));
      // Once more right before the pull; work already past a gate goes back to the pauses.
      const jobs = await this.#jobs.list();
      const busyJobs = jobs.filter((job) => BUSY_STATES.includes(job.state));
      if (busyJobs.length === 0 && (await this.#liveRunners(jobs)).length === 0) {
        return;
      }
      if (Date.now() >= deadline) {
        throw new DrainTimeout(busyJobs.map((job) => `${refText(job)} (${job.state})`));
      }
    }
  }

  // The job when a pause goes to it now. With auto it is read again, as the pauses go out one after the other and each is recorded first:
  // one in preparing_mr gets none unless its whole test is still ahead (testAhead); it is waited for like any job that is not idle.
  async #toPause(listed: Job): Promise<Job | undefined> {
    const job = this.#o.auto === true ? await this.#jobs.read(listed.workspace, listed.ticket) : listed;
    if (job === undefined || !PAUSABLE.includes(job.state)) {
      return undefined;
    }
    return this.#o.auto === true && job.state === 'preparing_mr' && !(await testAhead(this.#jobs, job)) ? undefined : job;
  }

  // One pause, recorded in the marker before it is sent; the job read again after it. With auto the record goes
  // again, and nothing is sent, when the job must not be paused any more once it is written (#toPause).
  async #pause(listed: Job): Promise<void> {
    const ref = { workspace: listed.workspace, ticket: listed.ticket };
    const drop = async (): Promise<void> => {
      this.#marker = { ...this.#marker!, paused: this.#marker!.paused.filter((other) => !sameRef(other, ref)) };
      await this.#writeMarker();
    };
    if (!this.#marker!.paused.some((other) => sameRef(other, ref))) {
      this.#marker = { ...this.#marker!, paused: [...this.#marker!.paused, ref] };
      await this.#writeMarker();
    }
    const job = await this.#toPause(listed);
    if (job === undefined) {
      return drop();
    }
    const response = await this.#o.server.request('pause', [job.workspace, job.ticket]).catch((error: unknown): IpcResponse => ({ ok: false, error: { code: 'pause_failed', message: errorText(error) } }));
    const after = await this.#jobs.read(job.workspace, job.ticket);
    if (after?.state === 'paused' && (response.ok || response.error.code !== 'invalid_state')) {
      if (response.ok) {
        this.#print(`paused ${refText(ref)} (it was ${job.state})`);
      }
      return;
    }
    await drop();
    // The job moved meanwhile, or its MR preparation cannot be paused now: classified again in the next round.
    if (!response.ok && response.error.code === 'invalid_state') {
      return;
    }
    if (after === undefined) {
      this.#print(`${refText(ref)}: not paused by the update; its job is gone`);
      return;
    }
    if (after.state === 'needs_human' && after.error?.code === 'mr_interrupted') {
      this.#print(`${refText(ref)}: not paused by the update: the pause cut off the start of its MR preparation, so it is needs_human (mr_interrupted); sf say goes on with it`);
      return;
    }
    this.#print(`${refText(ref)}: not paused by the update; it is ${after.state}${response.ok ? '' : ` (${response.error.code}: ${response.error.message})`}`);
  }

  async #log(text: string): Promise<void> {
    await appendFile(join(this.#o.stateDir, UPDATE_LOG_FILE), text.endsWith('\n') ? text : `${text}\n`, { mode: 0o600 });
  }

  async #logTail(lines = 20): Promise<string> {
    const text = await readFile(join(this.#o.stateDir, UPDATE_LOG_FILE), 'utf8').catch(() => '');
    return text.trimEnd().split('\n').slice(-lines).join('\n');
  }

  // One step of the build, its output in update.log; true when it succeeded.
  async #step(name: string, work: () => Promise<CommandResult>): Promise<boolean> {
    await this.#log(`\n$ ${name}`);
    const result = await work().catch((error: unknown): CommandResult => ({ code: null, output: error instanceof Error ? error.message : String(error) }));
    await this.#log(result.output);
    await this.#log(`[${name}: exit ${result.code ?? 'none'}]`);
    if (result.code !== 0) {
      this.#print(`${name} failed`);
      return false;
    }
    this.#print(`${name}: ok`);
    return true;
  }

  async #gitStep(git: Promise<GitResult>): Promise<CommandResult> {
    const result = await git;
    return { code: result.code, output: `${result.stdout.toString('utf8')}${result.stderr}` };
  }

  // Building: true after a good build. A failed step rolls back and resumes, then throws
  // update_failed; a failed rollback leaves rollback_failed and throws it.
  async #build(start: string): Promise<boolean> {
    await this.#setPhase('building');
    const logPath = join(this.#o.stateDir, UPDATE_LOG_FILE);
    await writeFile(logPath, `sf update ${now()} from ${start} in ${this.#o.install}\n`, { mode: 0o600 });
    const pkg = join(this.#o.install, this.#o.packageDir);
    const lockFile = `${this.#o.packageDir === '' ? '' : `${this.#o.packageDir}/`}package-lock.json`;
    let lockChanged = false;
    let ok = await this.#step('git pull --ff-only origin main', () => this.#gitStep(this.#gitNetwork(['pull', '--ff-only', '--quiet', 'origin', 'main'])));
    if (ok) {
      lockChanged = (await runGit(this.#o.install, ['diff', '--quiet', start, 'HEAD', '--', lockFile])).code !== 0;
      const rest: Array<[string, string[]]> = [...(lockChanged ? [['npm ci', ['ci']] as [string, string[]]] : []), ['npm run build', ['run', 'build']], ['npm run typecheck', ['run', 'typecheck']]];
      for (const [name, args] of rest) {
        if (!(await this.#step(name, () => this.#o.npm(args, pkg)))) {
          ok = false;
          break;
        }
      }
    }
    if (ok) {
      const head = (await this.#git(['rev-parse', 'HEAD'])).out;
      this.#print(`Built ${head.slice(0, 12)} (${lockChanged ? 'with npm ci: the lockfile changed' : 'the lockfile did not change'}).`);
      return true;
    }
    const tail = await this.#logTail();
    this.#print(`The update failed; rolling back to ${start.slice(0, 12)}.`);
    // The tree was clean (checked before the drain), so the reset loses nothing.
    const back = await this.#step(`git reset --hard ${start.slice(0, 12)}`, () => this.#gitStep(runGit(this.#o.install, ['reset', '--hard', '--quiet', start])))
      && (!lockChanged || (await this.#step('npm ci', () => this.#o.npm(['ci'], pkg))))
      && (await this.#step('npm run build', () => this.#o.npm(['run', 'build'], pkg)));
    if (!back) {
      await this.#setPhase('rollback_failed');
      throw new FactoryError('rollback_failed', `rollback_failed: the update failed and so did the rollback to ${start}: the install may not run. The updating marker stays (rollback_failed) and sf serve refuses changes; fix the install by hand (update.log in the state directory), then sf update --abandon.\n${await this.#logTail()}`);
    }
    this.#print(`Rolled back to ${start.slice(0, 12)} and rebuilt; resuming the jobs the update paused on the old code.`);
    await this.#handBack();
    throw new FactoryError('update_failed', `update_failed: a step of the update failed; the install is back at ${start.slice(0, 12)}. See update.log in the state directory.\nIts last lines:\n${tail}`);
  }

  // After a good build with a running sf serve: the restart.
  async #restart(): Promise<number> {
    await this.#setPhase('restart_pending');
    const service = this.#o.service;
    const auto = this.#o.auto === true;
    // With auto only the active service's own sf serve is restarted. One that was stopped during the build stays stopped, and beside another
    // sf serve nothing is restarted: its answer would pass for the new one's (#afterRestart). Exit code 0 would say that nothing was due.
    if (auto && !(await service.ownsServe())) {
      throw notStarted('sf serve does not run as the active service any more, so it was not restarted');
    }
    if (auto || ((await service.installed()) && (await service.active()))) {
      this.#print(`Restarting the service: systemctl --user restart ${SERVICE_NAME}`);
      await this.#serviceStep(() => service.restart());
      return this.#afterRestart();
    }
    if ((await service.installed()) && !(await this.#o.server.answers())) {
      this.#print(`Starting the service: systemctl --user start ${SERVICE_NAME}`);
      await this.#serviceStep(() => service.start());
      return this.#afterRestart();
    }
    this.#print('The install is built. Restart sf serve now (it was started by hand): the new one finishes the update and resumes the jobs the update paused. Until then sf serve refuses changes.');
    return 0;
  }

  // systemctl restart or start; a failure is serve_not_started, the marker left in restart_pending.
  async #serviceStep(step: () => Promise<void>): Promise<void> {
    try {
      await step();
    } catch (error) {
      throw notStarted(error instanceof Error ? error.message : String(error));
    }
  }

  // Waits for the new sf serve, then the smoke. It answers before its start is over, and takes the marker out of restart_pending
  // only once it is (MarkerWatch.finish); a marker that cannot be read is waited for too.
  async #afterRestart(): Promise<number> {
    const deadline = Date.now() + (this.#o.serveStartMs ?? SERVE_START_TIMEOUT_MS);
    const starting = (): Promise<boolean> => readMarker(this.#o.stateDir).then((marker) => marker?.phase === 'restart_pending', () => true);
    while (!(await this.#o.server.answers()) || (await starting())) {
      if (Date.now() >= deadline) {
        throw new FactoryError('serve_not_started', `serve_not_started: the new sf serve did not answer within ${Math.round((this.#o.serveStartMs ?? SERVE_START_TIMEOUT_MS) / 1000)} s; the smoke was skipped and the marker stays (restart_pending): the first sf serve that starts resumes the paused jobs. See ${JOURNAL_HINT}.`);
      }
      await sleep(this.#poll);
    }
    this.#print('sf serve answers on the new code.');
    if (!this.#o.smoke) {
      this.#print('smoke: skipped (--no-smoke)');
      return 0;
    }
    const smoke = async (): Promise<boolean> => {
      const passed = await this.#o.runSmoke();
      this.#print(`smoke: ${passed ? 'PASS' : 'FAIL (nothing is rolled back)'}`);
      return passed;
    };
    if (await smoke()) {
      return 0;
    }
    if (this.#o.auto !== true) {
      return 1;
    }
    this.#print('The smoke runs once more.');
    if (await smoke()) {
      return 0;
    }
    throw new FactoryError('smoke_failed', 'smoke_failed: the smoke test of the updated install failed twice; nothing was rolled back.');
  }
}
