// Run each test file in a separate process group, longest first.
// Limit starts under load, but let one file through so a busy machine cannot stall the suite.
// Retry a small number of failures serially to give load-sensitive tests another chance.
import { spawn } from 'node:child_process';
import { globSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Mode = 'unit' | 'browser';

type Env = Record<string, string | undefined>;
type Result<T> = { ok: true; value: T } | { ok: false; error: string };

export type ChildLike = {
  readonly pid?: number | undefined;
  readonly stdout?: { on(event: 'data', listener: (chunk: Buffer) => void): unknown } | null;
  readonly stderr?: { on(event: 'data', listener: (chunk: Buffer) => void): unknown } | null;
  on(event: string, listener: (...args: any[]) => void): unknown;
};

export type SpawnOptions = { cwd: string; env: Env; detached: true; stdio: ['ignore', 'pipe', 'pipe'] };

export type RunTestsDeps = {
  spawn: (command: string, args: readonly string[], options: SpawnOptions) => ChildLike;
  setPriority: (pid: number, priority: number) => void;
  // Kill the process group and descendants.
  kill: (pid: number) => void;
  // Look up processes by RUN_MARK.
  marked?: (mark: string) => number[];
  closeGraceMs?: number;
  // Return the machine's 1-minute load average.
  load?: () => number;
  busyPollMs?: number;
  env: Env;
  // Default concurrency uses the CPUs available to this process.
  cores: number;
  // The busy limit uses machine cores because load is machine-wide.
  machineCores?: number;
  rerunFailures?: boolean;
  log: (line: string) => void;
  write: (text: string) => void;
  // Test globs are relative to this directory.
  root?: string;
  // Return a function that removes the signal handlers.
  onInterrupt?: (stop: () => void) => () => void;
};

const MODES: Record<Mode, { flags: readonly string[]; files: string }> = {
  unit: { flags: ['--test-timeout=120000'], files: 'dist/test/*.test.js' },
  browser: { flags: [], files: 'dist/test/browser/*.test.js' },
};

const DEFAULT_NICE = 10;

export const DEFAULT_FILE_TIMEOUT_MS = 5 * 60_000;
// Share the cache with test descendants that load the same modules.
// Keeping it under dist invalidates it on a successful build.
export const COMPILE_CACHE_DIR = 'dist/.compile-cache';

export const MAX_RETRIED_FILES = 6;

// Node turns larger timer delays into 1 ms.
export const MAX_FILE_TIMEOUT_MS = 2 ** 31 - 1;

export const CLOSE_GRACE_MS = 5_000;

// Keys are file basenames without .test.js. Values are seconds.
// Starting the longest files first keeps them from running alone at the end.
// Refresh from a full run's printed timings for files taking a minute or more.
export const TIMES_FILE = 'test/file-times.json';
const OTHER_SECONDS = 12;

type FileTimes = ReadonlyMap<string, number>;

// Ignore invalid durations so they cannot make a shard's sum NaN.
function fileTimes(root: string): FileTimes {
  let entries: unknown;
  try {
    entries = JSON.parse(readFileSync(join(root, TIMES_FILE), 'utf8'));
  } catch { // Missing or invalid timings use the same estimate for every file.
  }
  return new Map(Object.entries(entries ?? {}).filter(([, value]) => Number.isSafeInteger(value) && value > 0));
}

const seconds = (file: string, times: FileTimes): number => times.get(basename(file, '.test.js')) ?? OTHER_SECONDS;

export const BUSY_POLL_MS = 5_000;

const BUSY_SHARE = 0.75;

// Resolve from dist/src so callers can run from any directory.
const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));

export function isMode(value: string | undefined): value is Mode {
  return value === 'unit' || value === 'browser';
}

function positiveSetting(env: Env, name: string): Result<number | undefined> {
  const raw = env[name];
  if (raw === undefined || raw === '') return { ok: true, value: undefined };
  const value = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(value)) {
    return { ok: false, error: `${name} must be a positive integer, not ${JSON.stringify(raw)}` };
  }
  return { ok: true, value };
}

export function concurrency(env: Env, cores: number): Result<number> {
  const set = positiveSetting(env, 'SF_TEST_CONCURRENCY');
  return set.ok ? { ok: true, value: set.value ?? Math.max(1, Math.floor(cores / 2)) } : set;
}

export function busyLoad(env: Env, cores: number): Result<number> {
  const raw = env.SF_TEST_BUSY_LOAD;
  if (raw === undefined || raw === '') return { ok: true, value: BUSY_SHARE * cores };
  const value = Number(raw);
  if (!/^[0-9]+(\.[0-9]+)?$/.test(raw) || !Number.isFinite(value) || value <= 0) {
    return { ok: false, error: `SF_TEST_BUSY_LOAD must be a positive number, not ${JSON.stringify(raw)}` };
  }
  return { ok: true, value };
}

export function fileTimeout(env: Env): Result<number> {
  const set = positiveSetting(env, 'SF_TEST_FILE_TIMEOUT_MS');
  if (set.ok && set.value !== undefined && set.value > MAX_FILE_TIMEOUT_MS) {
    return { ok: false, error: `SF_TEST_FILE_TIMEOUT_MS must be at most ${MAX_FILE_TIMEOUT_MS}, not ${set.value}` };
  }
  return set.ok ? { ok: true, value: set.value ?? DEFAULT_FILE_TIMEOUT_MS } : set;
}

export function niceValue(env: Env): Result<number> {
  const raw = env.SF_TEST_NICE;
  if (raw === undefined || raw === '') return { ok: true, value: DEFAULT_NICE };
  if (raw === '0') return { ok: true, value: 0 };
  return { ok: false, error: `SF_TEST_NICE must be unset (nice ${DEFAULT_NICE}) or 0 (no priority change), not ${JSON.stringify(raw)}` };
}

export function testArgs(mode: Mode, extra: readonly string[], file: string, state?: string): string[] {
  return ['--test', ...MODES[mode].flags, ...(state === undefined ? [] : [`--test-rerun-failures=${state}`]), ...extra, file];
}

export function testFiles(mode: Mode, root: string = PACKAGE_ROOT): string[] {
  return globSync(MODES[mode].files, { cwd: root }).map((file) => file.split('\\').join('/')).sort();
}

function startOrder(files: readonly string[], times: FileTimes): string[] {
  return [...files].sort((a, b) => seconds(b, times) - seconds(a, times));
}

type Part = { part: number; parts: number };

function testPart(env: Env): Result<Part | undefined> {
  const raw = env.SF_TEST_PART;
  if (raw === undefined || raw === '') return { ok: true, value: undefined };
  const [part, parts] = /^[1-9][0-9]?\/[1-9][0-9]?$/.test(raw) ? raw.split('/').map(Number) : [];
  if (part === undefined || parts === undefined || part > parts) {
    return { ok: false, error: `SF_TEST_PART must be <part>/<parts>, as 1/12, not ${JSON.stringify(raw)}` };
  }
  return { ok: true, value: { part, parts } };
}

// Use the same sorted files and timings on every machine for matching shard assignments.
function filesOfPart(files: readonly string[], times: FileTimes, { part, parts }: Part): string[] {
  const load = Array.from({ length: parts }, () => 0);
  const mine = startOrder(files, times).filter((file) => {
    const least = load.indexOf(Math.min(...load));
    load[least]! += seconds(file, times);
    return least === part - 1;
  });
  return mine.sort();
}

function processes(proc: string): string[] {
  try {
    return readdirSync(proc).filter((name) => /^\d+$/.test(name));
  } catch { // Unavailable /proc leaves no process list.
    return [];
  }
}

export function descendants(pid: number, proc = '/proc'): number[] {
  const children = new Map<number, number[]>();
  for (const name of processes(proc)) {
    let stat: string;
    try {
      stat = readFileSync(join(proc, name, 'stat'), 'utf8');
    } catch { // The process may exit before stat can be read.
      continue;
    }
    // Find the last ")" because the process name can contain spaces and parentheses.
    const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    children.set(ppid, [...(children.get(ppid) ?? []), Number(name)]);
  }
  const found: number[] = [];
  for (let queue = [pid]; queue.length > 0; ) {
    const next = children.get(queue.shift()!) ?? [];
    found.push(...next);
    queue.push(...next);
  }
  return found;
}

// Stop the group and descendants before killing them so they cannot keep forking.
// Repeat discovery up to 20 times to catch children forked before SIGSTOP takes effect.
export function killTree(pid: number, signal: (pid: number, signal: NodeJS.Signals) => void = process.kill, below: (pid: number) => number[] = descendants): void {
  const send = (target: number, name: NodeJS.Signals): void => {
    try {
      signal(target, name);
    } catch { // The target may have exited. Continue signalling the others.
    }
  };
  const tree = new Set<number>([pid]);
  send(-pid, 'SIGSTOP');
  send(pid, 'SIGSTOP');
  for (let round = 0; round < 20; round += 1) {
    const found = below(pid).filter((entry) => !tree.has(entry));
    if (found.length === 0) break;
    for (const entry of found) {
      tree.add(entry);
      send(entry, 'SIGSTOP');
    }
  }
  send(-pid, 'SIGKILL');
  for (const entry of tree) send(entry, 'SIGKILL');
}

// The mark finds descendants that left the process group and were reparented.
// Preserve RUN_MARK when launching a child with a replacement environment.
export const RUN_MARK = 'RUN_TESTS_MARK';

export function marked(mark: string, proc = '/proc', self = process.pid): number[] {
  const wanted = `${RUN_MARK}=${mark}`;
  const found: number[] = [];
  for (const name of processes(proc)) {
    if (Number(name) === self) continue;
    try {
      if (readFileSync(join(proc, name, 'environ'), 'utf8').split('\0').includes(wanted)) found.push(Number(name));
    } catch { // A vanished or inaccessible environment cannot confirm the mark.
    }
  }
  return found;
}

function processInterrupt(stop: () => void): () => void {
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return () => {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  };
}

const machineLoad = (): number => os.loadavg()[0] ?? 0;

const defaultDeps = (): RunTestsDeps => ({
  spawn,
  setPriority: os.setPriority,
  kill: (pid) => killTree(pid),
  marked,
  load: machineLoad,
  env: process.env,
  cores: os.availableParallelism(),
  machineCores: os.cpus().length || os.availableParallelism(),
  log: console.error,
  write: (text) => void process.stdout.write(text),
  onInterrupt: processInterrupt,
});

type FileEnd = ({ code: number } | { failure: string }) & { output: string; ms: number; timedOut: boolean; busy: boolean };

const passed = (end: FileEnd): boolean => 'code' in end && end.code === 0;

function fileReport(file: string, end: FileEnd): string {
  const how = 'code' in end ? `exit ${end.code}` : end.failure;
  return `run-tests: ${file} (${how}, ${(end.ms / 1000).toFixed(1)} s)\n${end.output}`;
}

// Skip retries after a timeout on a calm machine. A hung file could cost another full timeout.
function retryAllowed(env: Env, failed: readonly FileEnd[]): boolean {
  return env.SF_TEST_RETRY !== '0' && failed.length > 0 && failed.length <= MAX_RETRIED_FILES && !failed.some((end) => end.timedOut && !end.busy);
}

const isAttempt = (value: unknown): value is Record<string, { passed_on_attempt: number }> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every((entry) => Number.isInteger(entry?.passed_on_attempt));

// Node's state file is a zero-indexed array of attempts.
function testPassedLast(state: string): boolean {
  try {
    const attempts: unknown = JSON.parse(readFileSync(state, 'utf8'));
    return Array.isArray(attempts) && attempts.every(isAttempt) && Object.values(attempts.at(-1) ?? {}).some((entry) => entry.passed_on_attempt === attempts.length - 1);
  } catch { // Missing or invalid state cannot prove a test passed.
    return false;
  }
}

function retryReport(file: string, first: FileEnd, retry: FileEnd): string {
  const how = passed(retry) ? 'failed on the first run, passed on the retry' : 'failed on the first run and on the retry';
  return `--- ${file} ${how} ---\n${fileReport(file, first)}${fileReport(file, retry)}`;
}

// Resolve to an exit code so callers control process exit.
export async function main(argv: string[], deps: RunTestsDeps = defaultDeps()): Promise<number> {
  const usageError = (error: string): number => {
    deps.log(`run-tests: ${error}`);
    return 2;
  };
  const [mode, ...extra] = argv;
  if (!isMode(mode)) return usageError(`the mode must be unit or browser, not ${JSON.stringify(mode ?? '')}`);
  const n = concurrency(deps.env, deps.cores);
  if (!n.ok) return usageError(n.error);
  const nice = niceValue(deps.env);
  if (!nice.ok) return usageError(nice.error);
  const limit = fileTimeout(deps.env);
  if (!limit.ok) return usageError(limit.error);
  const busyLimit = busyLoad(deps.env, deps.machineCores ?? deps.cores);
  if (!busyLimit.ok) return usageError(busyLimit.error);
  const part = testPart(deps.env);
  if (!part.ok) return usageError(part.error);
  const root = deps.root ?? PACKAGE_ROOT;
  const all = testFiles(mode, root);
  if (all.length === 0) {
    deps.log(`run-tests: no test files match ${MODES[mode].files} (run npm run build first)`);
    return 1;
  }
  const times: FileTimes = mode === 'unit' ? fileTimes(root) : new Map();
  const files = part.value === undefined ? all : filesOfPart(all, times, part.value);
  if (part.value !== undefined) {
    deps.log(`run-tests: part ${part.value.part} of ${part.value.parts}: ${files.length} of ${all.length} test files`);
  }

  const childEnv: Env = { ...deps.env, NODE_COMPILE_CACHE: deps.env.NODE_COMPILE_CACHE || join(root, COMPILE_CACHE_DIR) };
  let states: string | undefined;
  const stateFile = (file: string): string | undefined => states && join(states, `${basename(file)}.json`);
  const running = new Set<number>();
  const load = deps.load ?? machineLoad;
  // Count even children without a PID while they wait for a spawn result.
  let active = 0;
  const waits = new Set<() => void>();
  const wake = (): void => [...waits].forEach((end) => end());
  let marks = 0;
  let warned = false;
  let stopped = false;
  const stop = (): void => {
    stopped = true;
    for (const pid of running) deps.kill(pid);
    wake();
  };
  const removeInterrupt = deps.onInterrupt?.(() => {
    if (!stopped) deps.log('run-tests: interrupted; the running test files are killed');
    stop();
  });

  const runFile = (file: string): Promise<FileEnd> => new Promise<FileEnd>((resolve) => {
    active += 1;
    const started = Date.now();
    const output: Buffer[] = [];
    const mark = `${process.pid}-${(marks += 1)}`;
    let child: ChildLike;
    try {
      child = deps.spawn(process.execPath, testArgs(mode, extra, file, stateFile(file)), { cwd: root, env: { ...childEnv, [RUN_MARK]: mark }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) { // Stop synchronously so another lane cannot start a file.
      stop();
      throw err;
    }
    for (const stream of [child.stdout, child.stderr]) stream?.on('data', (chunk) => output.push(chunk));
    let timedOut = false;
    let busyAtKill = false;
    let settled = false;
    let grace: NodeJS.Timeout | undefined;
    const killAll = (): void => {
      for (const pid of [child.pid, ...(deps.marked?.(mark) ?? [])]) if (pid !== undefined) deps.kill(pid);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      busyAtKill = load() >= busyLimit.value;
      deps.log(`run-tests: ${file} exceeded ${limit.value} ms and was killed`);
      killAll();
    }, limit.value);
    const settle = (end: { code: number } | { failure: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      if (child.pid !== undefined) running.delete(child.pid);
      active -= 1;
      const how = timedOut ? { failure: `exceeded ${limit.value} ms and was killed` } : end;
      resolve({ ...how, output: Buffer.concat(output).toString('utf8'), ms: Date.now() - started, timedOut, busy: busyAtKill });
      wake();
    };
    // An error can be followed by close. Keep the first result.
    child.on('error', (err: Error) => settle({ failure: `could not start node --test: ${err.message}` }));
    // Cancel the file timeout at exit so open output pipes get their own grace period.
    // If a descendant keeps the pipes open past that, kill the marked processes and fail the file.
    child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      const graceMs = deps.closeGraceMs ?? CLOSE_GRACE_MS;
      grace = setTimeout(() => {
        if (settled) return;
        const left = `exited (${code ?? signal ?? '?'}), but processes it left kept its output open ${graceMs} ms later and were killed`;
        if (!timedOut) deps.log(`run-tests: ${file} ${left}`);
        killAll();
        settle(timedOut ? { code: 1 } : { failure: left });
      }, graceMs);
    });
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => settle(code === null ? { failure: `was killed by ${signal ?? 'a signal'}` } : { code }));
    if (child.pid === undefined) return;
    running.add(child.pid);
    if (nice.value === 0) return;
    try {
      deps.setPriority(child.pid, nice.value);
    } catch (err) {
      if (!warned) deps.log(`run-tests: warning: could not lower the test priority to nice ${nice.value}: ${(err as Error).message}`);
      warned = true;
    }
  });

  const ends = new Map<string, FileEnd>();
  const queue = startOrder(files, times);
  const pollMs = deps.busyPollMs ?? BUSY_POLL_MS;
  let waiting = 0;
  let waitingSince = 0;
  let waitedMs = 0;
  let gaveWay = false;
  const giveWay = async (): Promise<void> => {
    if (waiting === 0) waitingSince = Date.now();
    waiting += 1;
    await new Promise<void>((resolve) => {
      const end = (): void => {
        clearTimeout(poll);
        waits.delete(end);
        resolve();
      };
      const poll = setTimeout(end, pollMs);
      waits.add(end);
    });
    waiting -= 1;
    if (waiting === 0) waitedMs += Date.now() - waitingSince;
  };
  // Check load and start in one step so only one lane can start while the machine is busy.
  const lane = async (): Promise<void> => {
    while (queue.length > 0 && !stopped) {
      const current = active > 0 ? load() : 0;
      if (current >= busyLimit.value) {
        if (!gaveWay) {
          gaveWay = true;
          deps.log(`run-tests: the machine is busy (load ${current.toFixed(1)} at or above ${busyLimit.value.toFixed(1)}): fewer files at once until it calms`);
        }
        await giveWay();
        continue;
      }
      const file = queue.shift()!;
      const end = await runFile(file);
      ends.set(file, end);
      if (passed(end)) deps.write(fileReport(file, end));
    }
  };
  // Node can exit 0 with no test to retry after a file-level failure.
  // Require a recorded pass from this attempt or rerun the full file.
  const retryFile = async (file: string): Promise<FileEnd> => {
    const end = await runFile(file);
    const state = stateFile(file);
    if (stopped || !passed(end) || state === undefined || testPassedLast(state)) return end;
    rmSync(state, { recursive: true, force: true });
    return runFile(file);
  };
  const retries = new Map<string, FileEnd>();
  try {
    if (deps.rerunFailures ?? process.allowedNodeEnvironmentFlags.has('--test-rerun-failures')) states = mkdtempSync(join(os.tmpdir(), 'sf-run-tests-state-'));
    // Drain all lanes before removing the retry state directory.
    const lanes = Array.from({ length: Math.min(n.value, files.length) }, () => lane().catch((err) => { if (!stopped) stop(); throw err; }));
    await Promise.all(lanes).finally(() => Promise.allSettled(lanes));
    const failed = files.filter((file) => ends.has(file) && !passed(ends.get(file)!));
    if (retryAllowed(deps.env, failed.map((file) => ends.get(file)!))) {
      for (const file of failed) {
        if (stopped) break;
        const end = await retryFile(file);
        retries.set(file, end);
        if (passed(end)) deps.write(retryReport(file, ends.get(file)!, end));
      }
    }
  } finally {
    removeInterrupt?.();
    if (states !== undefined) rmSync(states, { recursive: true, force: true });
  }

  const last = (file: string): FileEnd => retries.get(file) ?? ends.get(file)!;
  const failing = files.filter((file) => ends.has(file) && !passed(last(file)));
  for (const file of failing) deps.write(retries.has(file) ? retryReport(file, ends.get(file)!, last(file)) : fileReport(file, last(file)));
  if (stopped) return 1;
  const minutes = Math.floor(waitedMs / 60_000);
  const suffix = gaveWay ? `; it gave way to the machine's load for ${minutes >= 1 ? `${minutes} min` : 'under a minute'}` : '';
  if (failing.length === 0) {
    const retried = [...retries.keys()];
    if (retried.length > 0) deps.log(`run-tests: ${files.length} test files passed (${retried.length} after a retry: ${retried.join(', ')})${suffix}`);
    else if (gaveWay) deps.log(`run-tests: ${files.length} test files passed${suffix}`);
    return 0;
  }
  deps.log(`run-tests: ${failing.length} of ${files.length} test files failed: ${failing.join(', ')}${suffix}`);
  const first = last(failing[0]!);
  return 'code' in first && failing.every((file) => 'code' in last(file)) ? first.code : 1;
}
