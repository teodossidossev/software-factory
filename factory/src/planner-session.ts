// Run one detached Claude Code planner per ticket in its planning copy.
// Start uses the copy as saved. Check it for repository configuration before accepting trust
// or launching Claude Code. The factory reads trust from Claude Code's global config.
import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { lstat, lutimes, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { checkJob, checkName, UsageError } from './commands.js';
import { planningDir, plannerTrustSetting } from './config.js';
import { resultConversation } from './conversation.js';
import { FactoryError } from './errors.js';
import { localTime } from './local-time.js';
import { type HeldLock, ownerAlive, startTime, tryLock } from './pid-lock.js';
import { resolveWorkspace } from './registry.js';
import { repositoryConfigIn } from './repository-config.js';
import { claudeUserSettings } from './sandbox-denials.js';
import { COPIED_SETTINGS, runCommand } from './service.js';
import { sessionEnvironment } from './session.js';
import { TICKET_PATTERN } from './task-file.js';

export const START_CHECK_MS = 3_000;
export const STOP_GRACE_MS = 10_000;
export const TRUST_DIALOG_MS = 30_000;

export interface SessionDeps {
  env: NodeJS.ProcessEnv;
  stateDir: string;
  configDir: string;
}

export interface PlannerSession {
  workspace: string;
  ticket: string;
  name: string;
  id: string; // Matches SF_PLANNER_ID.
  pid: number; // PID of script, which runs Claude Code.
  pid_start?: string; // Clock ticks since boot guard against PID reuse.
  started_at: string; // ISO 8601.
  result_of?: number; // Job iteration at the start.
  link?: string;
  waiting_since?: string; // Start of the current wait, in ISO 8601.
  last_wait_at?: string; // Latest wait while awaiting an answer.
  answered_at?: string; // Latest user prompt, even without an active wait.
}

const BRIDGE_ID = /^[A-Za-z0-9_-]{1,128}$/;
// Keep factory credentials from overriding the user's claude.ai login.
const LEFT_OUT = /^(ANTHROPIC_|CLAUDE_|AWS_|GOOGLE_|CLOUD_ML_)/;
const POLL_MS = 100;
const KILL_WAIT_MS = 2_000;
// Allow for startup checks and spawning as well as the startup watch.
const LOCK_WAIT_MORE_MS = 10_000;
// Let the dialog settle before sending Down. Wait for its selection mark before Enter.
const TRUST_SETTLE_MS = 500;
const TRUST_OUTPUT_CHARS = 64 * 1024;
const TRUST_MARK_MS = 2_000;
const DOWN = '\x1b[B';
const MARK = '❯';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function sessionFile(stateDir: string, workspace: string, ticket: string): string {
  return join(stateDir, 'planner', workspace, `${ticket}.json`);
}

// Each ticket's .activity file holds one UTC timestamp. Removing other tickets cannot overwrite it.
export const activityFile = (stateDir: string, workspace: string, ticket: string): string => join(stateDir, 'planner', workspace, `${ticket}.activity`);
const MARKER_KEEP_MS = 2 * 60 * 60_000;

// Save the record's mtime in the marker before deleting the record so activity survives removal.
export async function removeRecord(file: string, afterMarker?: () => Promise<void>): Promise<void> {
  const found = await lstat(file).catch(() => undefined);
  if (found?.isFile() === true) {
    const marker = file.replace(/\.json$/u, '.activity');
    const held = await markerTime(marker);
    if (held === undefined || held < found.mtimeMs) {
      await writeFileAtomic(marker, Buffer.from(`${new Date(found.mtimeMs).toISOString()}\n`));
    }
  }
  await afterMarker?.();
  await rm(file, { force: true });
}

// Skip symlink markers. An invalid or unreadable time gives no activity.
async function markerTime(path: string): Promise<number | undefined> {
  const found = await lstat(path).catch(() => undefined);
  if (found?.isFile() !== true) {
    return undefined;
  }
  const time = Date.parse((await readFile(path, 'utf8').catch(() => '')).trim());
  return Number.isNaN(time) ? undefined : time;
}

// Read record mtimes in milliseconds, then list folders again to pick up markers from removals
// during the first scan. Only markers expire. A folder that cannot be read counts as empty.
// A scan never rejects on read errors and returns undefined when no activity is found.
export async function plannerActivity(stateDir: string, now: number = Date.now()): Promise<number | undefined> {
  const root = join(stateDir, 'planner');
  let newest: number | undefined;
  const keep = (time: number | undefined): void => {
    if (time !== undefined && (newest === undefined || time > newest)) {
      newest = time;
    }
  };
  const entries = async (dir: string): Promise<Array<{ name: string; isFile: boolean; isDirectory: boolean }>> => {
    try {
      return (await readdir(dir, { withFileTypes: true })).map((entry) => ({ name: entry.name, isFile: entry.isFile(), isDirectory: entry.isDirectory() }));
    } catch { // a folder that cannot be listed: no records in it
      return [];
    }
  };
  const workspaces = (await entries(root)).filter((entry) => entry.isDirectory).map((entry) => join(root, entry.name));
  for (const dir of workspaces) {
    for (const record of (await entries(dir)).filter((entry) => entry.isFile && entry.name.endsWith('.json'))) {
      const found = await lstat(join(dir, record.name)).catch(() => undefined);
      keep(found?.isFile() === true ? found.mtimeMs : undefined);
    }
  }
  for (const dir of workspaces) {
    for (const marker of (await entries(dir)).filter((entry) => entry.isFile && entry.name.endsWith('.activity'))) {
      const time = await markerTime(join(dir, marker.name));
      keep(time !== undefined && now - time <= MARKER_KEEP_MS ? time : undefined);
    }
  }
  return newest;
}

const lockFile = (file: string): string => file.replace(/\.json$/, '.lock');

// Escape single quotes before passing the command to the shell.
const word = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

const sessionName = (workspace: string, ticket: string): string => `Planner ${workspace} ${ticket}`;

export interface ResultStart {
  iteration: number;
}

function commandLine(workspace: string, ticket: string, result?: ResultStart): string {
  const first = result === undefined ? `/planning-tasks workspace ${workspace}, ticket ${ticket}` : resultConversation(workspace, ticket, 'claude_code');
  return `exec claude --remote-control ${word(sessionName(workspace, ticket))} ${word(first)}`;
}

// Keep CLAUDE_CONFIG_DIR for the login and factory paths for the hooks.
function baseEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(sessionEnvironment(env))) {
    if (name === 'CLAUDE_CONFIG_DIR' || !LEFT_OUT.test(name)) {
      result[name] = value;
    }
  }
  for (const name of COPIED_SETTINGS) {
    const value = env[name];
    if (value !== undefined) {
      result[name] = value;
    }
  }
  return result;
}

function plannerEnvironment(env: NodeJS.ProcessEnv, ticket: string, id: string): Record<string, string> {
  return { ...baseEnvironment(env), TERM: 'xterm-256color', SF_PLANNER_TICKET: ticket, SF_PLANNER_ID: id };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const wholeFromZero = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

// Return 'missing' for ENOENT and undefined for unreadable or invalid records.
async function readRecord(file: string, workspace: string, ticket: string): Promise<PlannerSession | 'missing' | undefined> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : undefined;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch { // not JSON: no record
    return undefined;
  }
  if (!isObject(data) || typeof data.id !== 'string' || typeof data.started_at !== 'string' || !Number.isInteger(data.pid) || (data.pid as number) <= 0) {
    return undefined;
  }
  return {
    workspace,
    ticket,
    name: typeof data.name === 'string' ? data.name : sessionName(workspace, ticket),
    id: data.id,
    pid: data.pid as number,
    pid_start: typeof data.pid_start === 'string' ? data.pid_start : undefined,
    started_at: data.started_at,
    result_of: wholeFromZero(data.result_of) ? data.result_of : undefined,
    link: typeof data.link === 'string' ? data.link : undefined,
    ...Object.fromEntries((['waiting_since', 'last_wait_at', 'answered_at'] as const).map((key) => [key, typeof data[key] === 'string' ? data[key] : undefined])),
  };
}

function writeRecord(file: string, session: PlannerSession): Promise<void> {
  const { workspace, ticket, name, id, pid, pid_start, started_at, result_of, link, waiting_since, last_wait_at, answered_at } = session;
  const record = { workspace, ticket, name, id, pid, pid_start, started_at, result_of, link, waiting_since, last_wait_at, answered_at };
  return writeFileAtomic(file, Buffer.from(`${JSON.stringify(record, null, 2)}\n`), 0o600);
}

type ProcessRef = Pick<PlannerSession, 'pid' | 'pid_start'>;

const alive = (session: ProcessRef): boolean => ownerAlive({ pid: session.pid, start: session.pid_start });

// Pass locked only while holding the ticket lock. Otherwise reread under the lock before
// removing a stale record, in case another process replaced it.
// Probing for a missing record skips the lock and creates no directory.
async function liveSession(workspace: string, ticket: string, stateDir: string, locked: boolean): Promise<PlannerSession | undefined> {
  const file = sessionFile(stateDir, workspace, ticket);
  const found = await readRecord(file, workspace, ticket);
  if (found === 'missing') {
    return undefined;
  }
  if (found !== undefined && alive(found)) {
    return found;
  }
  if (locked) {
    await removeRecord(file);
    return undefined;
  }
  const taken = await tryLock(lockFile(file));
  if ('held' in taken) {
    try {
      const again = await readRecord(file, workspace, ticket);
      if (again !== 'missing' && (again === undefined || !alive(again))) {
        await removeRecord(file);
      }
    } finally {
      await taken.held.release();
    }
  }
  return undefined;
}

// Only the copy's own path or real path may supply trust. A parent's entry is insufficient.
export async function copyTrusted(copy: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const home = env.HOME || homedir();
  let data: unknown;
  try {
    data = JSON.parse(await readFile(claudeUserSettings(env, home)[1]!, 'utf8'));
  } catch { // missing, unreadable or not JSON: not trusted
    return false;
  }
  const projects = isObject(data) ? data.projects : undefined;
  if (!isObject(projects)) {
    return false;
  }
  const real = await realpath(copy).catch(() => copy);
  return [copy, real].some((path) => {
    const entry = Object.hasOwn(projects, path) ? projects[path] : undefined;
    return isObject(entry) && entry.hasTrustDialogAccepted === true;
  });
}

export async function plannerSession(workspace: string, ticket: string, deps: SessionDeps): Promise<PlannerSession | undefined> {
  const [name, checked] = checkJob([workspace, ticket], 'planner session');
  return liveSession(name, checked, deps.stateDir, false);
}

const starting = (workspace: string, ticket: string): FactoryError =>
  new FactoryError('planner_starting', `A start or stop of the planner of ${workspace} ${ticket} is under way: try again in a few seconds.`);

const startFailed = (workspace: string, ticket: string, why: string): FactoryError =>
  new FactoryError('planner_start_failed', `The planner of ${workspace} ${ticket} did not start: ${why}`);

// Hold the ticket lock through startup. Return any running session without sending it a prompt.
export async function startPlanner(workspace: string, ticket: string, deps: SessionDeps, result?: ResultStart): Promise<{ started: boolean; session: PlannerSession }> {
  const [w, t] = checkJob([workspace, ticket], 'planner start');
  if (result !== undefined && !wholeFromZero(result.iteration)) {
    throw new FactoryError('invalid_content', 'The iteration must be a whole number from 0.');
  }
  const trust = plannerTrustSetting(deps.env);
  const file = sessionFile(deps.stateDir, w, t);
  const taken = await tryLock(lockFile(file));
  if ('owner' in taken) {
    throw starting(w, t);
  }
  try {
    const running = await liveSession(w, t, deps.stateDir, true);
    if (running !== undefined) {
      return { started: false, session: running };
    }
    const copy = await safeCopy(w, deps, 'start the planner again');
    if (!(await copyTrusted(copy, deps.env))) {
      if (trust === 'ask') {
        throw new FactoryError('planning_copy_untrusted', `Claude Code does not trust the planning copy of ${w} yet: run sf planner trust ${w}, accept its trust dialog, then start the planner again.`);
      }
      const why = await acceptTrustDialog(w, deps.env);
      if (why !== undefined) {
        throw new FactoryError('planning_copy_untrusted', `Claude Code does not trust the planning copy of ${w} yet, and the factory could not accept its trust dialog: ${why}. Run sf planner trust ${w}, accept its trust dialog, then start the planner again.`);
      }
    }
    return { started: true, session: await launch(w, t, copy, file, deps.env, result) };
  } finally {
    await taken.held.release();
  }
}

// Reject repository settings before Claude Code can load them.
async function safeCopy(w: string, deps: SessionDeps, retry: string): Promise<string> {
  await resolveWorkspace(w, deps.configDir);
  const copy = join(planningDir(deps.env), w);
  const pointers = await lstat(join(copy, '.claude', 'planning-copy.md')).catch(() => undefined);
  if (pointers === undefined || !pointers.isFile()) {
    throw new FactoryError('planning_copy_missing', `The planning copy of ${w} is not set up: run sf planner setup ${w} first.`);
  }
  const config = await repositoryConfigIn(copy);
  if (config.length > 0) {
    throw new FactoryError('planning_copy_unsafe', `${config[0]} is in the planning copy of ${w}, and Claude Code would load it: remove it, run sf planner setup ${w}, then ${retry}.`);
  }
  return copy;
}

// Leave Ctrl+C to Claude Code while it runs. The factory only reads the trust decision.
export async function trustPlanner(workspace: string, deps: SessionDeps & { print: (line: string) => void }): Promise<void> {
  const w = checkName(workspace);
  const copy = await safeCopy(w, deps, `sf planner trust ${w}`);
  if (await copyTrusted(copy, deps.env)) {
    deps.print(`Claude Code trusts the planning copy of ${w} already.`);
    return;
  }
  deps.print(`Claude Code opens in the planning copy of ${w}: accept its trust dialog, then leave it with /exit.`);
  const ignore = (): void => undefined;
  process.on('SIGINT', ignore);
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('claude', [], { cwd: copy, env: baseEnvironment(deps.env), stdio: 'inherit' });
      child.once('exit', () => resolve());
      child.once('error', (error: NodeJS.ErrnoException) => reject(error.code === 'ENOENT'
        ? new FactoryError('claude_not_found', `Claude Code (claude) is not on PATH: install it, then run sf planner trust ${w} again.`)
        : new FactoryError('planner_trust_failed', `Claude Code could not start in the planning copy of ${w} (${error.code}).`)));
    });
  } finally {
    process.off('SIGINT', ignore);
  }
  if (!(await copyTrusted(copy, deps.env))) {
    throw new FactoryError('planning_copy_untrusted', `Claude Code still does not trust the planning copy of ${w}: its trust dialog was not accepted. Run sf planner trust ${w} again.`);
  }
  deps.print(`Claude Code trusts the planning copy of ${w} now: start its planner with sf planner start ${w} <ticket>.`);
}

// Match the dialog text across terminal escapes and line breaks.
export function trustDialogShown(output: string): boolean {
  const letters = output
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '')   // OSC, up to BEL or ESC \
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')         // CSI
    .replace(/\x1b[\s\S]?/g, '')                     // any other ESC and the character after it
    .toLowerCase()
    .replace(/[^a-z]/g, '');
  return letters.includes('yesitrustthisfolder');
}

// Wait for a redraw after Down before sending Enter to avoid confirming the default choice.
// Wait for the trust process to exit before returning. Claude Code saves the decision.
// Return undefined if the copy is trusted, or an explanation otherwise. Drop terminal output.
export async function acceptTrustDialog(workspace: string, env: NodeJS.ProcessEnv, limitMs = TRUST_DIALOG_MS): Promise<string | undefined> {
  const copy = join(planningDir(env), checkName(workspace));
  const pointers = await lstat(join(copy, '.claude', 'planning-copy.md')).catch(() => undefined);
  if (pointers === undefined || !pointers.isFile()) {
    return 'the copy is not set up';
  }
  const paths = await repositoryConfigIn(copy);
  if (paths.length > 0) {
    return `${paths[0]} is in the copy, and Claude Code would load it`;
  }

  const child = spawn('script', ['-qfec', 'exec claude', '/dev/null'], {
    cwd: copy, env: { ...baseEnvironment(env), TERM: 'xterm-256color' }, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const deadline = Date.now() + limitMs;
  child.stdin.on('error', () => undefined); // A closed stdin cannot take another answer.
  let ended = false;
  let endedAt = 0;
  // Listen before awaiting spawn so an early exit is seen.
  const exited = new Promise<void>((resolve) => child.once('exit', () => {
    ended = true;
    endedAt = Date.now();
    resolve();
  }));
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.on('error', reject);
    });
  } catch (error) {
    child.stdout.destroy();
    child.stdin.destroy();
    return `script could not run (${(error as NodeJS.ErrnoException).code})`;
  }
  const run: ProcessRef ={ pid: child.pid!, pid_start: startTime(child.pid!) };

  let kept = '';
  let shown = false;
  let afterDown: string | undefined;
  let wake = (): void => undefined;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    if (!shown) {
      kept = `${kept}${chunk}`.slice(-TRUST_OUTPUT_CHARS);
      shown = trustDialogShown(kept);
      if (shown) {
        kept = '';
      }
    } else if (afterDown !== undefined && !afterDown.includes(MARK)) {
      afterDown += chunk;
    }
    wake();
  });
  const pause = (ms: number, output: boolean): Promise<void> => {
    let timer: NodeJS.Timeout | undefined;
    const outputCame = output ? new Promise<void>((resolve) => (wake = resolve)) : new Promise<void>(() => undefined);
    return Promise.race([exited, outputCame, new Promise<void>((resolve) => (timer = setTimeout(resolve, Math.max(0, ms))))]).finally(() => {
      clearTimeout(timer);
      wake = () => undefined;
    });
  };
  const running = (): boolean => !ended && Date.now() < deadline;

  let entered = false;
  // Capture the exit and dialog state before shutdown so cleanup cannot change the diagnosis.
  let endedEarly = false;
  let shownInTime = false;
  try {
    while (!shown && running()) {
      await pause(deadline - Date.now(), true);
    }
    if (shown && running()) {
      const settled = Math.min(Date.now() + TRUST_SETTLE_MS, deadline);
      while (!ended && Date.now() < settled) {
        await pause(settled - Date.now(), false);
      }
    }
    if (shown && running()) {
      afterDown = '';
      child.stdin.write(DOWN);
      const moved = Math.min(Date.now() + TRUST_MARK_MS, deadline);
      while (!afterDown.includes(MARK) && !ended && Date.now() < moved) {
        await pause(moved - Date.now(), true);
      }
      if (afterDown.includes(MARK) && running()) {
        child.stdin.write('\r');
        entered = true;
        while (running() && !(await copyTrusted(copy, env))) {
          await pause(Math.min(POLL_MS, deadline - Date.now()), false);
        }
      }
    }
  } finally {
    endedEarly = ended && endedAt < deadline;
    shownInTime = shown;
    if (!ended) {
      await endSession(run);
      await exited;
    }
    child.stdin.destroy();
    child.stdout.destroy();
  }

  if (await copyTrusted(copy, env)) {
    return undefined;
  }
  if (!shownInTime) {
    return endedEarly ? 'Claude Code ended before the dialog showed' : `the dialog did not show within ${limitMs / 1000} s`;
  }
  return entered ? 'Claude Code did not save the answer' : 'the selection did not move to "Yes, I trust this folder"';
}

// Open both ends of the FIFO to avoid blocking and keep stdin open without a separate writer.
// The open descriptor survives unlinking the FIFO.
async function openInput(workspace: string, ticket: string, file: string, id: string): Promise<number> {
  const fifo = join(dirname(file), `.${ticket}.${id}.fifo`);
  const made = await runCommand('mkfifo', ['-m', '600', fifo]);
  if (made.code !== 0) {
    throw startFailed(workspace, ticket, made.code === null ? 'mkfifo could not run.' : `mkfifo failed (exit ${made.code}).`);
  }
  try {
    return openSync(fifo, 'r+');
  } finally {
    await rm(fifo, { force: true });
  }
}

async function launch(workspace: string, ticket: string, copy: string, file: string, env: NodeJS.ProcessEnv, result?: ResultStart): Promise<PlannerSession> {
  const id = randomUUID();
  // Taking the ticket lock creates the parent directory before we make the FIFO.
  const fd = await openInput(workspace, ticket, file, id);
  let exited: Promise<void>;
  let child: ChildProcess;
  try {
    child = spawn('script', ['-qfec', commandLine(workspace, ticket, result), '/dev/null'], {
      cwd: copy, env: plannerEnvironment(env, ticket, id), detached: true, stdio: [fd, 'ignore', 'ignore'],
    });
    // Listen before writing the record so a quick exit is seen.
    exited = new Promise((resolve) => child.once('exit', () => resolve()));
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', (error: NodeJS.ErrnoException) => reject(startFailed(workspace, ticket, `script could not run (${error.code}).`)));
    });
  } finally {
    closeSync(fd);
  }
  child.unref();
  const pid = child.pid!;
  const session: PlannerSession = { workspace, ticket, name: sessionName(workspace, ticket), id, pid, pid_start: startTime(pid), started_at: new Date().toISOString(), result_of: result?.iteration };
  try {
    await writeRecord(file, session);
  } catch (error) {
    // Stop before releasing the lock. Without a record, a later stop could not find this session.
    await endSession(session);
    throw startFailed(workspace, ticket, `its record could not be written (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}).`);
  }
  let timer: NodeJS.Timeout | undefined;
  const ended = await Promise.race([
    exited.then(() => true),
    new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), START_CHECK_MS))),
  ]);
  clearTimeout(timer);
  if (ended) {
    await rm(file, { force: true }); // Failed starts leave no activity marker.
    throw new FactoryError('planner_start_failed', `The planner of ${workspace} ${ticket} ended within 3 s of its start: open Claude Code in the planning copy of ${workspace} by hand to see why (claude on PATH, its login, its sandbox).`);
  }
  return session;
}

async function waitForLock(file: string, workspace: string, ticket: string): Promise<HeldLock> {
  const deadline = Date.now() + START_CHECK_MS + LOCK_WAIT_MORE_MS;
  for (;;) {
    const taken = await tryLock(lockFile(file));
    if ('held' in taken) {
      return taken.held;
    }
    if (Date.now() >= deadline) {
      throw starting(workspace, ticket);
    }
    await sleep(POLL_MS);
  }
}

function firstChild(pid: number): number | undefined {
  try {
    const first = Number(readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim().split(/\s+/)[0]);
    return Number.isInteger(first) && first > 0 ? first : undefined;
  } catch { // no such process or no /proc: no child known
    return undefined;
  }
}

function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name);
  } catch { // signal refused or process gone: continue checking for exit.
  }
}

// A zombie counts as ended even if the PID survives.
function zombie(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z');
  } catch { // Missing or unreadable stat: use the PID check alone.
    return false;
  }
}

async function waitEnded(session: ProcessRef,ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (!alive(session) || zombie(session.pid)) {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await sleep(POLL_MS);
  }
}

export async function stopPlanner(workspace: string, ticket: string, deps: SessionDeps): Promise<PlannerSession | undefined> {
  const [w, t] = checkJob([workspace, ticket], 'planner stop');
  const file = sessionFile(deps.stateDir, w, t);
  if (!(await lstat(file).then(() => true, () => false))) {
    return undefined;
  }
  const held = await waitForLock(file, w, t);
  try {
    const session = await liveSession(w, t, deps.stateDir, true);
    if (session === undefined) {
      return undefined;
    }
    await endSession(session);
    await removeRecord(file);
    return session;
  } finally {
    await held.release();
  }
}

async function endSession(session: ProcessRef): Promise<void> {
  const child = firstChild(session.pid);
  if (child !== undefined) {
    signal(child, 'SIGTERM');
  } else {
    signal(session.pid, 'SIGKILL');
  }
  if (!(await waitEnded(session, STOP_GRACE_MS))) {
    if (child !== undefined) {
      signal(child, 'SIGKILL');
    }
    signal(session.pid, 'SIGKILL');
    await waitEnded(session, KILL_WAIT_MS);
  }
}

// Only update the session matching the hook's ID. Log errors without rejecting the hook.
export async function recordLink(workspace: string, deps: { env: NodeJS.ProcessEnv; stateDir: string }): Promise<void> {
  try {
    const { SF_PLANNER_TICKET: ticket, SF_PLANNER_ID: id, CLAUDE_CODE_BRIDGE_SESSION_ID: bridge } = deps.env;
    if (ticket === undefined || !TICKET_PATTERN.test(ticket) || !id || bridge === undefined || !BRIDGE_ID.test(bridge)) {
      return;
    }
    const file = sessionFile(deps.stateDir, workspace, ticket);
    const found = await readRecord(file, workspace, ticket);
    if (found === 'missing' || found === undefined || found.id !== id) {
      return;
    }
    // If startup or shutdown holds the lock, leave the link for the next hook invocation.
    const taken = await tryLock(lockFile(file));
    if ('owner' in taken) {
      return;
    }
    try {
      const again = await readRecord(file, workspace, ticket);
      const link = `https://claude.ai/code/${bridge}`;
      if (again !== 'missing' && again !== undefined && again.id === id) {
        if (again.link !== link) {
          await writeRecord(file, { ...again, link });
        } else {
          // Refresh activity even if the link is unchanged so an automatic update waits.
          const at = new Date();
          await lutimes(file, at, at); // never through a link
        }
      }
    } finally {
      await taken.held.release();
    }
  } catch (error) {
    console.error(`sf planner waiting: ${(error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ')}`);
  }
}

// Compare hook times taken before locking so a delayed answer cannot clear a newer wait,
// and a delayed wait cannot undo a newer answer. Return the ticket only when waiting_since changes.
export async function markWaiting(
  workspace: string, waiting: boolean,
  deps: { env: NodeJS.ProcessEnv; stateDir: string; now?: () => Date; beforeLock?: () => Promise<void> },
): Promise<string | undefined> {
  const at = (deps.now ?? (() => new Date()))().toISOString();
  const { SF_PLANNER_TICKET: ticket, SF_PLANNER_ID: id } = deps.env;
  if (ticket === undefined || !TICKET_PATTERN.test(ticket) || !id) {
    return undefined;
  }
  const matches = (found: PlannerSession | 'missing' | undefined): found is PlannerSession => found !== 'missing' && found !== undefined && found.id === id;
  const file = sessionFile(deps.stateDir, workspace, ticket);
  if (!matches(await readRecord(file, workspace, ticket))) {
    return undefined;
  }
  await deps.beforeLock?.();
  const held = await waitForLock(file, workspace, ticket);
  try {
    const again = await readRecord(file, workspace, ticket);
    if (!matches(again) || !alive(again)) {
      return undefined;
    }
    const t = Date.parse(at), ms = (time: string | undefined): number => (time === undefined ? -Infinity : Date.parse(time));
    if (!waiting) {
      const clears = again.waiting_since !== undefined && ms(again.last_wait_at ?? again.waiting_since) <= t;
      const answeredAt = ms(again.answered_at) >= t ? again.answered_at : at;
      if (clears || answeredAt !== again.answered_at) await writeRecord(file, { ...again, answered_at: answeredAt, ...(clears ? { waiting_since: undefined, last_wait_at: undefined } : {}) });
      return clears ? ticket : undefined;
    }
    if (ms(again.answered_at) >= t) return undefined;
    await writeRecord(file, { ...again, waiting_since: again.waiting_since ?? at, last_wait_at: ms(again.last_wait_at) > t ? again.last_wait_at : at });
    return again.waiting_since === undefined ? ticket : undefined;
  } finally {
    await held.release();
  }
}

export async function plannerSessionCommand(args: string[], deps: SessionDeps & { print: (line: string) => void }): Promise<void> {
  const [verb, workspace, ticket] = args;
  if (verb === 'trust' && args.length === 2 && workspace !== undefined) {
    await trustPlanner(workspace, deps);
    return;
  }
  if (args.length !== 3 || (verb !== 'start' && verb !== 'stop') || workspace === undefined || ticket === undefined) {
    throw new UsageError('planner start and planner stop need <workspace> <ticket>; planner trust needs <workspace>.');
  }
  if (verb === 'stop') {
    const stopped = await stopPlanner(workspace, ticket, deps);
    deps.print(stopped === undefined ? `No planner of ${workspace} ${ticket} is running.` : `Stopped the planner of ${workspace} ${ticket} (pid ${stopped.pid}).`);
    return;
  }
  const { started, session: s } = await startPlanner(workspace, ticket, deps);
  const [w, t] = [s.workspace, s.ticket];
  if (started) {
    deps.print(`Planner of ${w} ${t} started: Claude Code session "${s.name}" in the planning copy of ${w} (pid ${s.pid}).`);
    deps.print(`Open it in the Claude app or on claude.ai/code under that name; once the planner first waits for you, sf planner start ${w} ${t} prints its link.`);
    return;
  }
  const since = localTime(s.started_at) ?? s.started_at;
  deps.print(s.link !== undefined
    ? `Planner of ${w} ${t} is running since ${since} (pid ${s.pid}): ${s.link}`
    : `Planner of ${w} ${t} is running since ${since} (pid ${s.pid}); its link is recorded when it first waits for you.`);
}
