// Updates a Git install after jobs and runners drain.
// The atomic JSON marker gates changes while work drains, builds and resumes on restart.
// update.lock serializes normal updates through the smoke test.
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as z from 'zod/v4';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';
import { GIT_KILL_AFTER_MS, type GitResult, runGit } from './git.js';
import type { IpcResponse } from './ipc.js';
import { type Job, type JobState, JobStore, now, oldRun, PAUSABLE_STATES, statesWith, TERMINAL_STATES } from './jobs.js';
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

// One deadline covers every drain pass.
export const DRAIN_TIMEOUT_MS = 10 * 60_000;
export const SERVE_START_TIMEOUT_MS = 60_000;
const GIT_NETWORK_TIMEOUT_MS = 5 * 60_000;
export const MARKER_POLL_MS = 5_000;
// Give sf serve three polls to resume jobs from an update that died during the drain.
const TAKEOVER_WAIT_MS = 3 * MARKER_POLL_MS;

export interface JobRef {
  workspace: string;
  ticket: string;
}

const jobRef = z.strictObject({ workspace: z.string().min(1), ticket: z.string().min(1) });
const markerSchema = z.strictObject({
  phase: z.enum(UPDATE_PHASES),
  pid: z.number().int().positive(),
  // A /proc start time distinguishes PID reuse. Null falls back to the PID.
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

// Gate on file existence, including invalid marker contents.
export function updateMarked(stateDir: string): boolean {
  return existsSync(markerPath(stateDir));
}

// Undefined means missing. Invalid content raises update_marker_invalid.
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

export function newMarker(phase: UpdatePhase, startCommit: string, paused: JobRef[] = []): UpdateMarker {
  return { phase, pid: process.pid, pid_start: startTime(process.pid) ?? null, start_commit: startCommit, paused, at: now() };
}

export function updaterAlive(marker: Pick<UpdateMarker, 'pid' | 'pid_start'>): boolean {
  return ownerAlive({ pid: marker.pid, start: marker.pid_start ?? undefined });
}

// An updater that dies during draining has yet to pull.
const diedDraining = (marker: UpdateMarker): boolean => marker.phase === 'draining' && !updaterAlive(marker);
// Marker identity survives phase changes and removal of paused jobs.
const sameUpdate = (a: UpdateMarker, b: UpdateMarker): boolean => a.at === b.at && a.pid === b.pid && a.start_commit === b.start_commit;
// Treat invalid content as absent. Other read failures reject.
const validMarker = (stateDir: string): Promise<UpdateMarker | undefined> => readMarker(stateDir)
  .catch((error: unknown) => (error instanceof FactoryError && error.code === 'update_marker_invalid' ? undefined : Promise.reject(error)));
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const UPDATE_IN_PROGRESS = 'update_in_progress';

export function refuseWhileUpdating(stateDir: string): void {
  if (updateMarked(stateDir)) {
    throw new FactoryError(UPDATE_IN_PROGRESS, 'The factory is being updated (sf update); try again once it is done; sf status shows the update (update_in_progress).');
  }
}

// Persist skipped checks so catch-up can run them after the marker is gone.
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

const interrupted = (marker: UpdateMarker): boolean => marker.phase === 'rollback_failed' || (marker.phase === 'building' && !updaterAlive(marker));

// Undefined help means the user has no action to take.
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

// The lock remains held through smoke. A dead owner counts as no updater.
export function updateOwner(stateDir: string): Promise<number | undefined> {
  return liveOwner(join(stateDir, UPDATE_LOCK_FILE));
}

// Auto update avoids pausing MR preparation once it may be near the commit.
// Only a factory workspace workflow run with a test command can qualify.
// A missing, failed or unavailable result counts as a test ahead. Read errors give false.
export async function testAhead(jobs: Pick<JobStore, 'readTests'>, job: Job): Promise<boolean> {
  if (job.workspace !== AUTO_LAND_WORKSPACE || oldRun(job)) {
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

const finishLine = (marker: UpdateMarker): string => (marker.phase === 'draining'
  ? `update: the sf update that drained (pid ${marker.pid}) has ended before it pulled: resuming ${marker.paused.length} job(s) it paused`
  : `update: finishing the update (${marker.phase}): resuming ${marker.paused.length} job(s) the update paused`);

// With gated or finish set, startup recovery must skip runners.
// Finish resumes jobs once sf serve is up. Invalid marker contents keep startup gated.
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
  resume(ref: JobRef): Promise<unknown>;
  catchUp(): Promise<void>;
  log?: (line: string) => void;
}

// Catch up after marker removal and retry unfinished marker writes from this process.
export class MarkerWatch {
  readonly #stateDir: string;
  readonly #hooks: MarkerWatchHooks;
  readonly #pollMs: number;
  #present: boolean;
  #timer: NodeJS.Timeout | undefined;
  #busy: Promise<void> = Promise.resolve();
  #closed = false;
  #finishing = false;
  // Keep the remaining jobs in memory so a failed marker write cannot repeat a resume request.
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

  idle(): Promise<void> {
    return this.#busy;
  }

  async poll(): Promise<void> {
    if (this.#closed || this.#finishing) {
      return;
    }
    const marker = await validMarker(this.#stateDir);
    const before = this.#present;
    this.#present = marker !== undefined || updateMarked(this.#stateDir);
    if (before && !this.#present) {
      this.#log('update: the updating marker is gone; catching up on what it held back');
      await this.#hooks.catchUp();
    }
    if (marker === undefined) {
      return;
    }
    if (this.#left !== undefined && sameUpdate(this.#left, marker)) {
      await this.finish(marker);
    } else if (marker.phase === 'resuming' || diedDraining(marker)) {
      this.#log(finishLine(marker));
      await this.finish(marker);
    }
  }

  // Drop a job from the marker after its resume attempt. A crash before the write can repeat it.
  // Remove the marker before catch-up. Retry a failed removal on the next poll.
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

  // Re-read before changing the marker to avoid overwriting a different update.
  // If a user removes it between the read and write, finish can briefly recreate it.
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

export interface UpdateServer {
  answers(): Promise<boolean>;
  request(command: string, args: string[]): Promise<IpcResponse>;
}

export interface UpdateService {
  installed(): Promise<boolean>;
  active(): Promise<boolean>;
  ownsServe(): Promise<boolean>; // The answering server belongs to the active service.
  restart(): Promise<void>;
  start(): Promise<void>;
}

export interface CommandResult {
  code: number | null;
  output: string;
}

export interface UpdateOptions {
  stateDir: string;
  install: string;
  // Where npm runs, relative to install.
  packageDir: string;
  mode: 'update' | 'check' | 'abandon';
  smoke: boolean;
  server: UpdateServer;
  service: UpdateService;
  npm(args: string[], cwd: string): Promise<CommandResult>;
  runSmoke(): Promise<boolean>;
  print(line: string): void;
  drainTimeoutMs?: number;
  serveStartMs?: number;
  pollMs?: number;
  gitTimeoutMs?: number; // Per fetch or pull.
  descendants?: (pid: number) => number[]; // Empty if /proc is unavailable.
  auto?: true; // Absent for manual updates.
}

const PAUSABLE: readonly JobState[] = [...PAUSABLE_STATES, 'preparing_mr'];
const IDLE_STATES = statesWith('idle');
const BUSY_STATES = statesWith('busy');

class DrainTimeout extends Error {
  constructor(readonly unsettled: string[]) {
    super('drain timeout');
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const notActive = (): FactoryError => new FactoryError('service_not_active', 'service_not_active: sf serve does not run as the active service, so the factory does not update itself. Nothing was changed.');
const stillResuming = (): FactoryError => new FactoryError(UPDATE_IN_PROGRESS, 'update_in_progress: sf serve is resuming the jobs that the last update paused; run sf update again in a moment.');
const notStarted = (why: string): FactoryError => new FactoryError('serve_not_started', `serve_not_started: ${why}. The smoke was skipped and the marker stays (restart_pending): the first sf serve that starts resumes the paused jobs. See ${JOURNAL_HINT}.`);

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

  // Keep Git in the terminal session so SSH can prompt and Ctrl-C reaches Git.
  // Kill descendants holding Git's pipes open. Timeout overrides the exit code.
  // Stop waiting after two kill grace periods if a descendant escaped the scan.
  async #gitNetwork(args: string[]): Promise<GitResult> {
    const [limit, below] = [this.#o.gitTimeoutMs ?? GIT_NETWORK_TIMEOUT_MS, this.#o.descendants ?? descendants];
    const [before, started] = [new Set(below(process.pid)), new Set<number>()];
    let late = false;
    const end = (name: NodeJS.Signals): void => {
      late = true;
      below(process.pid).filter((pid) => !before.has(pid)).forEach((pid) => started.add(pid));
      started.forEach((pid) => { try { process.kill(pid, name); } catch { /* PID may be gone. Try the rest. */ } });
    };
    const timers: NodeJS.Timeout[] = [];
    const givenUp = new Promise<GitResult>((resolve) => {
      // Scan before runGit times out so Git has not yet lost its descendants.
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
    // Take the lock before checking for a marker so two updaters cannot create one.
    const lock = await tryLock(join(this.#o.stateDir, UPDATE_LOCK_FILE));
    if ('owner' in lock) {
      const marker = await readMarker(this.#o.stateDir).catch(() => undefined);
      throw marker?.phase === 'resuming' ? stillResuming() : new FactoryError(UPDATE_IN_PROGRESS, `update_in_progress: another sf update (pid ${lock.owner}) runs; wait for it to end.`);
    }
    try {
      return await this.#update();
    } finally {
      await lock.held.release();
    }
  }

  async #update(): Promise<number> {
    if (this.#o.auto === true && !(await this.#o.service.ownsServe())) {
      throw notActive();
    }
    await this.#refuseMarker();
    const start = await this.#refuseInstall();
    if (start.behind === 0) {
      this.#print(`The install is up to date with origin/main (${start.head.slice(0, 12)}).`);
      return 0;
    }
    this.#print(`Updating the install ${this.#o.install} from ${start.head.slice(0, 12)}: ${start.behind} commit(s) behind origin/main (newest: ${start.subject}).`);
    if (!(await (this.#o.auto === true ? this.#o.service.ownsServe() : this.#o.server.answers()))) {
      if (this.#o.auto === true) {
        throw notActive();
      }
      return this.#direct(start.head);
    }
    return this.#withServer(start.head);
  }

  async #refuseMarker(): Promise<void> {
    let marker = await this.#readMarkerOrRefuse();
    if (marker === undefined) {
      return;
    }
    if (diedDraining(marker) && (await this.#o.server.answers())) {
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

  // Fetches remote refs without updating the checked-out install.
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

  // Remove the marker before ordinary resume commands so the gate allows them.
  // If sf serve is down, leave paused jobs in a draining marker for recovery after the owner dies.
  // Return false if any job was left paused or its resume failed.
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

  // Requires the marker to be removed before sending resume commands.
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

  async #liveRunners(jobs: Job[]): Promise<Job[]> {
    const live: Job[] = [];
    for (const job of jobs) {
      if ((await liveOwner(lockPath(this.#jobs.dir(job.workspace, job.ticket)))) !== undefined) {
        live.push(job);
      }
    }
    return live;
  }

  // Detached runners can outlive sf serve. Check again after marking the update.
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

  async #withServer(start: string): Promise<number> {
    this.#marker = newMarker('draining', start);
    await this.#writeMarker();
    this.#print('Draining: sf serve refuses changes now; pausing the running jobs.');
    const deadline = Date.now() + (this.#o.drainTimeoutMs ?? DRAIN_TIMEOUT_MS);
    try {
      await this.#drain(deadline);
    } catch (error) {
      if (!(error instanceof DrainTimeout)) {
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

  async #drain(deadline: number): Promise<void> {
    await this.#until(deadline, async () => serveBusyLines(await this.#busy()));
    for (;;) {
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
      // Wait for detached runners to exit so resumed jobs start on the new code.
      await this.#until(deadline, async () => (await this.#liveRunners(await this.#jobs.list())).map((job) => `the runner of ${refText(job)} (${job.state})`));
      // Recheck for work that was already past a gate.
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

  // Read again for auto update because a job can finish its test while earlier pauses go out.
  async #toPause(listed: Job): Promise<Job | undefined> {
    const job = this.#o.auto === true ? await this.#jobs.read(listed.workspace, listed.ticket) : listed;
    if (job === undefined || !PAUSABLE.includes(job.state)) {
      return undefined;
    }
    return this.#o.auto === true && job.state === 'preparing_mr' && !(await testAhead(this.#jobs, job)) ? undefined : job;
  }

  // Write the paused list before sending Pause so recovery can find the job after a crash.
  // Recheck auto-update eligibility after the write because the job can advance in that gap.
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
    // A refused Pause leaves the next drain pass to check the job again.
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
    // The hard reset relies on the clean install check before the drain.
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

  async #restart(): Promise<number> {
    await this.#setPhase('restart_pending');
    const service = this.#o.service;
    const auto = this.#o.auto === true;
    // Recheck service ownership because an unrelated sf serve could answer after the restart.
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

  // Leave restart_pending on service failure so the next start can resume jobs.
  async #serviceStep(step: () => Promise<void>): Promise<void> {
    try {
      await step();
    } catch (error) {
      throw notStarted(error instanceof Error ? error.message : String(error));
    }
  }

  // The socket can answer before startup finishes. Wait for sf serve to advance or remove
  // the marker before smoke. An unreadable marker keeps the wait open.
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
