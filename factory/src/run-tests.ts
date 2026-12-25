// The test runner behind npm test and npm run test:browser, started by scripts/run-tests.mjs. It
// runs each test file as its own `node --test <file>` child, the longest files first (TIMES_FILE),
// at most N at once (half the cores), each at nice 10, which the test processes it starts inherit, so the user's IDE stays responsive
// while the suite runs. It gives way when the machine is busy: while the 1-minute load average is
// at or above the busy limit (SF_TEST_BUSY_LOAD, 0.75 times the machine's cores by default, under a
// CPU quota too: the load is the whole machine's), no further file
// starts as long as another file of the run is running, so a run under load starts fewer files at
// once, and always has one running. Each child is detached (a process group of its own) and has
// SF_TEST_FILE_TIMEOUT_MS (5 minutes by default): a file that runs longer is killed, with every
// process below it and every process of its mark (RUN_MARK), and the run fails, so one file cannot
// hold the suite forever; so is a file whose output processes it left still hold open after it
// exited. A child's output is printed whole: a passing file's when it ends, a failing file's at
// the end of the run. After the parallel run, up to MAX_RETRIED_FILES failed files get a retry,
// one at a time (a test can miss its deadline under the load of a full run), none when one of them
// was killed at its limit on a calm machine (one killed while the machine was busy counts as
// failed): one that passes then counts as passed, its first output printed all the same. The retry
// repeats only the tests that failed: Node (--test-rerun-failures) keeps those that passed in a
// state file per test file. A file that left none or an empty one, whose retry passes without a test
// to repeat, or whose Node lacks the option runs whole again. A file failing twice never exits 0.
import { spawn } from 'node:child_process';
import { globSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Mode = 'unit' | 'browser';

type Env = Record<string, string | undefined>;
type Result<T> = { ok: true; value: T } | { ok: false; error: string };

// What main needs of a child process: its pid, its output and its events ('error', 'exit', 'close').
export type ChildLike = {
  readonly pid?: number | undefined;
  readonly stdout?: { on(event: 'data', listener: (chunk: Buffer) => void): unknown } | null;
  readonly stderr?: { on(event: 'data', listener: (chunk: Buffer) => void): unknown } | null;
  on(event: string, listener: (...args: any[]) => void): unknown;
};

// How main spawns a child: detached, its output piped, in env with the run's compile cache and its
// own RUN_MARK.
export type SpawnOptions = { cwd: string; env: Env; detached: true; stdio: ['ignore', 'pipe', 'pipe'] };

export type RunTestsDeps = {
  spawn: (command: string, args: readonly string[], options: SpawnOptions) => ChildLike;
  setPriority: (pid: number, priority: number) => void;
  // Ends the child's process group and every process below the child, with SIGKILL.
  kill: (pid: number) => void;
  // The processes that carry RUN_MARK=mark (default: marked).
  marked?: (mark: string) => number[];
  // How long main waits for the child's output to close after it exited (default: CLOSE_GRACE_MS).
  closeGraceMs?: number;
  // The machine's 1-minute load average (default: machineLoad).
  load?: () => number;
  // How often a lane that gives way reads the load again (default: BUSY_POLL_MS).
  busyPollMs?: number;
  env: Env;
  // The cores the run may use, for the concurrency: under a CPU quota, the quota's.
  cores: number;
  // The machine's cores, for the busy limit: the load average is the whole machine's, whatever the
  // run's quota (default: cores).
  machineCores?: number;
  // Whether the children's Node has --test-rerun-failures (default: whether this one has it).
  rerunFailures?: boolean;
  // run-tests' own lines (stderr); write: a child's output (stdout).
  log: (line: string) => void;
  write: (text: string) => void;
  // factory/, the directory the file globs are relative to.
  root?: string;
  // Calls stop on SIGINT or SIGTERM until the returned function is called.
  onInterrupt?: (stop: () => void) => () => void;
};

const MODES: Record<Mode, { flags: readonly string[]; files: string }> = {
  unit: { flags: ['--test-timeout=120000'], files: 'dist/test/*.test.js' },
  browser: { flags: [], files: 'dist/test/browser/*.test.js' },
};

const DEFAULT_NICE = 10;

// SF_TEST_FILE_TIMEOUT_MS: how long one test file may run.
export const DEFAULT_FILE_TIMEOUT_MS = 5 * 60_000;
// Node's compile cache of a run's processes, under root: each sf process a test starts loads
// the same modules, and compiles them again without it. dist/ is removed by every build, and the
// cache with it.
export const COMPILE_CACHE_DIR = 'dist/.compile-cache';

// The most failed files run again after the parallel run; more, and the run fails without a retry.
export const MAX_RETRIED_FILES = 6;

// The longest delay a Node timer keeps (a longer one fires at once).
export const MAX_FILE_TIMEOUT_MS = 2 ** 31 - 1;

// How long main waits for a child's output to close after the child exited. A process the file left
// behind may hold it, one that escaped the child's group and tree too: after this the file failed,
// and those processes are killed.
export const CLOSE_GRACE_MS = 5_000;

// The seconds the long unit test files take, by name without folder and extension; a file without an
// entry counts as OTHER_SECONDS. They order a run (the longest first: started last, they would run on
// alone while the other lanes are idle) and share its files out among machines (SF_TEST_PART). To
// renew the file, take the files of a minute and more from a whole run: the runner prints their times.
export const TIMES_FILE = 'test/file-times.json';
const OTHER_SECONDS = 12;

type FileTimes = ReadonlyMap<string, number>;

// The entries of root's TIMES_FILE that are whole seconds above zero. Any other is left out: with a
// value that is no number in a part's sum, the files after it would get no part.
function fileTimes(root: string): FileTimes {
  let entries: unknown;
  try {
    entries = JSON.parse(readFileSync(join(root, TIMES_FILE), 'utf8'));
  } catch { // no times: the files count the same and start by name
  }
  return new Map(Object.entries(entries ?? {}).filter(([, value]) => Number.isSafeInteger(value) && value > 0));
}

const seconds = (file: string, times: FileTimes): number => times.get(basename(file, '.test.js')) ?? OTHER_SECONDS;

// How often a lane that gives way to the machine's load reads it again; it also does as soon as
// another file of the run ends.
export const BUSY_POLL_MS = 5_000;

// The busy limit by default, times the cores.
const BUSY_SHARE = 0.75;

// factory/ (this file is dist/src/run-tests.js).
const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));

export function isMode(value: string | undefined): value is Mode {
  return value === 'unit' || value === 'browser';
}

// A positive integer setting: undefined when unset or empty, else the value or the error.
function positiveSetting(env: Env, name: string): Result<number | undefined> {
  const raw = env[name];
  if (raw === undefined || raw === '') return { ok: true, value: undefined };
  const value = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(value)) {
    return { ok: false, error: `${name} must be a positive integer, not ${JSON.stringify(raw)}` };
  }
  return { ok: true, value };
}

// The number of test files run at once: half the cores rounded down, at least 1;
// SF_TEST_CONCURRENCY replaces it when set (empty counts as unset) to a positive integer.
export function concurrency(env: Env, cores: number): Result<number> {
  const set = positiveSetting(env, 'SF_TEST_CONCURRENCY');
  return set.ok ? { ok: true, value: set.value ?? Math.max(1, Math.floor(cores / 2)) } : set;
}

// The 1-minute load average at or above which the machine is busy: 0.75 times the machine's cores,
// unrounded; SF_TEST_BUSY_LOAD replaces it when set (empty counts as unset) to a positive number of
// digits with an optional fraction (12, 12.5).
export function busyLoad(env: Env, cores: number): Result<number> {
  const raw = env.SF_TEST_BUSY_LOAD;
  if (raw === undefined || raw === '') return { ok: true, value: BUSY_SHARE * cores };
  const value = Number(raw);
  if (!/^[0-9]+(\.[0-9]+)?$/.test(raw) || !Number.isFinite(value) || value <= 0) {
    return { ok: false, error: `SF_TEST_BUSY_LOAD must be a positive number, not ${JSON.stringify(raw)}` };
  }
  return { ok: true, value };
}

// How long one test file may run, in ms: DEFAULT_FILE_TIMEOUT_MS; SF_TEST_FILE_TIMEOUT_MS replaces
// it when set (empty counts as unset) to a positive integer up to MAX_FILE_TIMEOUT_MS.
export function fileTimeout(env: Env): Result<number> {
  const set = positiveSetting(env, 'SF_TEST_FILE_TIMEOUT_MS');
  if (set.ok && set.value !== undefined && set.value > MAX_FILE_TIMEOUT_MS) {
    return { ok: false, error: `SF_TEST_FILE_TIMEOUT_MS must be at most ${MAX_FILE_TIMEOUT_MS}, not ${set.value}` };
  }
  return set.ok ? { ok: true, value: set.value ?? DEFAULT_FILE_TIMEOUT_MS } : set;
}

// The nice value of the children: unset or empty is 10, exactly 0 skips the priority change.
export function niceValue(env: Env): Result<number> {
  const raw = env.SF_TEST_NICE;
  if (raw === undefined || raw === '') return { ok: true, value: DEFAULT_NICE };
  if (raw === '0') return { ok: true, value: 0 };
  return { ok: false, error: `SF_TEST_NICE must be unset (nice ${DEFAULT_NICE}) or 0 (no priority change), not ${JSON.stringify(raw)}` };
}

// A child's arguments: --test, the mode's flags, its state file if any, the caller's arguments, the file.
export function testArgs(mode: Mode, extra: readonly string[], file: string, state?: string): string[] {
  return ['--test', ...MODES[mode].flags, ...(state === undefined ? [] : [`--test-rerun-failures=${state}`]), ...extra, file];
}

// The mode's test files, relative to root and sorted, expanded without a shell.
export function testFiles(mode: Mode, root: string = PACKAGE_ROOT): string[] {
  return globSync(MODES[mode].files, { cwd: root }).map((file) => file.split('\\').join('/')).sort();
}

// files in the order a run starts them: the longest first, equal ones in the order given.
function startOrder(files: readonly string[], times: FileTimes): string[] {
  return [...files].sort((a, b) => seconds(b, times) - seconds(a, times));
}

type Part = { part: number; parts: number };

// SF_TEST_PART: the part k of n of the files this run takes, as "k/n", each from 1 to 99 and k at
// most n; unset or empty: all of them.
function testPart(env: Env): Result<Part | undefined> {
  const raw = env.SF_TEST_PART;
  if (raw === undefined || raw === '') return { ok: true, value: undefined };
  const [part, parts] = /^[1-9][0-9]?\/[1-9][0-9]?$/.test(raw) ? raw.split('/').map(Number) : [];
  if (part === undefined || parts === undefined || part > parts) {
    return { ok: false, error: `SF_TEST_PART must be <part>/<parts>, as 1/12, not ${JSON.stringify(raw)}` };
  }
  return { ok: true, value: { part, parts } };
}

// The files of one part, by name, of files sorted by name: each file, the longest first, goes to the
// part with the least time so far (the first of equals). So every file is in exactly one part, on
// every machine alike.
function filesOfPart(files: readonly string[], times: FileTimes, { part, parts }: Part): string[] {
  const load = Array.from({ length: parts }, () => 0);
  const mine = startOrder(files, times).filter((file) => {
    const least = load.indexOf(Math.min(...load));
    load[least]! += seconds(file, times);
    return least === part - 1;
  });
  return mine.sort();
}

// The names of the processes proc shows now, their pids; none without proc.
function processes(proc: string): string[] {
  try {
    return readdirSync(proc).filter((name) => /^\d+$/.test(name));
  } catch { // no proc: no processes
    return [];
  }
}

// The pids below pid (its children, theirs, and so on) as proc shows them now; none without proc.
export function descendants(pid: number, proc = '/proc'): number[] {
  const children = new Map<number, number[]>();
  for (const name of processes(proc)) {
    let stat: string;
    try {
      stat = readFileSync(join(proc, name, 'stat'), 'utf8');
    } catch { // the process is gone meanwhile: skipped
      continue;
    }
    // "<pid> (<comm>) <state> <ppid> …"; comm may hold spaces and parentheses.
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

// Ends pid's process group and every process below pid, those that left the group (a detached
// server a test started) included. The tree is stopped first, until no new process shows up (a
// stopped process starts none, and its children stay its own), then all of it is killed.
export function killTree(pid: number, signal: (pid: number, signal: NodeJS.Signals) => void = process.kill, below: (pid: number) => number[] = descendants): void {
  const send = (target: number, name: NodeJS.Signals): void => {
    try {
      signal(target, name);
    } catch { // the process is already gone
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

// The environment variable that marks the processes of one file's child: every process it
// starts inherits it, one that left the child's group and tree too, unless it is given an
// environment without it. test/support/harness.ts passes it on to the sf processes it starts.
export const RUN_MARK = 'RUN_TESTS_MARK';

// The processes other than self that carry RUN_MARK=mark in their environment, as proc shows them now.
export function marked(mark: string, proc = '/proc', self = process.pid): number[] {
  const wanted = `${RUN_MARK}=${mark}`;
  const found: number[] = [];
  for (const name of processes(proc)) {
    if (Number(name) === self) continue;
    try {
      if (readFileSync(join(proc, name, 'environ'), 'utf8').split('\0').includes(wanted)) found.push(Number(name));
    } catch { // gone, or not ours: not marked
    }
  }
  return found;
}

// SIGINT and SIGTERM call stop until the returned function removes them.
function processInterrupt(stop: () => void): () => void {
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return () => {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  };
}

// The machine's 1-minute load average; on Linux it is global, inside a sandbox's namespaces too.
const machineLoad = (): number => os.loadavg()[0] ?? 0;

// The real process functions, this process's environment, cores and load, stdout and stderr.
const defaultDeps = (): RunTestsDeps => ({
  spawn,
  setPriority: os.setPriority,
  kill: (pid) => killTree(pid),
  marked,
  load: machineLoad,
  env: process.env,
  cores: os.availableParallelism(),
  // Every logical CPU, quota or not; none listed (no /proc or /sys) falls back to the run's own.
  machineCores: os.cpus().length || os.availableParallelism(),
  log: console.error,
  write: (text) => void process.stdout.write(text),
  onInterrupt: processInterrupt,
});

// How one file ended: its exit code, or why it has none (a phrase after the file's name); its
// output, how long it ran, whether it was killed at its limit and whether the machine was busy then.
type FileEnd = ({ code: number } | { failure: string }) & { output: string; ms: number; timedOut: boolean; busy: boolean };

// Whether a file passed: it exited 0.
const passed = (end: FileEnd): boolean => 'code' in end && end.code === 0;

// A file's output as printed: a line that names the file, how it ended and how long it ran, then
// its output.
function fileReport(file: string, end: FileEnd): string {
  const how = 'code' in end ? `exit ${end.code}` : end.failure;
  return `run-tests: ${file} (${how}, ${(end.ms / 1000).toFixed(1)} s)\n${end.output}`;
}

// Whether the failed files of the parallel run get their retry: one to MAX_RETRIED_FILES of them,
// none killed at its limit on a calm machine (a file that hangs would hold the run as long again;
// one killed while the machine was busy counts as failed), unless SF_TEST_RETRY is 0.
function retryAllowed(env: Env, failed: readonly FileEnd[]): boolean {
  return env.SF_TEST_RETRY !== '0' && failed.length > 0 && failed.length <= MAX_RETRIED_FILES && !failed.some((end) => end.timedOut && !end.busy);
}

// Whether value is an attempt of a state file: an object, each value naming the attempt its test passed in.
const isAttempt = (value: unknown): value is Record<string, { passed_on_attempt: number }> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every((entry) => Number.isInteger(entry?.passed_on_attempt));

// Whether a test passed in the last run that wrote this state file: an array of attempts, from 0.
function testPassedLast(state: string): boolean {
  try {
    const attempts: unknown = JSON.parse(readFileSync(state, 'utf8'));
    return Array.isArray(attempts) && attempts.every(isAttempt) && Object.values(attempts.at(-1) ?? {}).some((entry) => entry.passed_on_attempt === attempts.length - 1);
  } catch { // no state or no JSON: it shows no test that passed, as one of another shape
    return false;
  }
}

// A retried file's two outputs, under a line that says how its runs ended.
function retryReport(file: string, first: FileEnd, retry: FileEnd): string {
  const how = passed(retry) ? 'failed on the first run, passed on the retry' : 'failed on the first run and on the retry';
  return `--- ${file} ${how} ---\n${fileReport(file, first)}${fileReport(file, retry)}`;
}

// Runs the tests of mode argv[0] (with SF_TEST_PART, the files of that part), each file as
// `node --test <argv[1..]> <file>`. A passing file's output is printed when it ends; a failing
// file's at the end of the run, with the line that says why, so the last lines show the failures.
// While the machine is busy, a lane waits to take its next file as long as another file runs (the
// busy line once; the summary says how long the run gave way). Failed files of the parallel run get one retry each, one at a time, as
// retryAllowed says; a file is judged by its last run, and a retried file's outputs are printed
// together (retryReport). Resolves to the exit code: 2 for a usage error (nothing runs); 1 when no
// file matches, or a failing file could not start, was killed by a signal or ran past its limit;
// else the first failing file's exit code, or 0. Never calls process.exit.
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
  // The times are the unit files'; every browser file counts the same.
  const times: FileTimes = mode === 'unit' ? fileTimes(root) : new Map();
  const files = part.value === undefined ? all : filesOfPart(all, times, part.value);
  if (part.value !== undefined) {
    deps.log(`run-tests: part ${part.value.part} of ${part.value.parts}: ${files.length} of ${all.length} test files`);
  }

  // NODE_COMPILE_CACHE as the caller set it, else the run's own; the test processes pass it on.
  const childEnv: Env = { ...deps.env, NODE_COMPILE_CACHE: deps.env.NODE_COMPILE_CACHE || join(root, COMPILE_CACHE_DIR) };
  // The folder of the run's state files while it lasts; undefined with a Node that writes none.
  let states: string | undefined;
  const stateFile = (file: string): string | undefined => states && join(states, `${basename(file)}.json`);
  const running = new Set<number>();
  const load = deps.load ?? machineLoad;
  // The files of the run from their runFile call to their end (running holds pids only).
  let active = 0;
  // The lanes' waits for the load: each ends at its poll, or at once when woken.
  const waits = new Set<() => void>();
  const wake = (): void => [...waits].forEach((end) => end());
  let marks = 0;
  let warned = false;
  // stop ends the run early (an interrupt, a lane that threw): it starts no more and kills the running.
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

  // One file in its own child; resolves when the child has ended.
  const runFile = (file: string): Promise<FileEnd> => new Promise<FileEnd>((resolve) => {
    active += 1;
    const started = Date.now();
    const output: Buffer[] = [];
    const mark = `${process.pid}-${(marks += 1)}`;
    let child: ChildLike;
    try {
      child = deps.spawn(process.execPath, testArgs(mode, extra, file, stateFile(file)), { cwd: root, env: { ...childEnv, [RUN_MARK]: mark }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) { // stopped here, before the lane's own catch: a lane that starts in this tick takes no file
      stop();
      throw err;
    }
    for (const stream of [child.stdout, child.stderr]) stream?.on('data', (chunk) => output.push(chunk));
    let timedOut = false;
    let busyAtKill = false; // whether the machine was busy when the file was killed at its limit
    let settled = false;
    let grace: NodeJS.Timeout | undefined;
    // Kills the child's group and tree, and every process of it that left both (by its mark).
    const killAll = (): void => {
      for (const pid of [child.pid, ...(deps.marked?.(mark) ?? [])]) if (pid !== undefined) deps.kill(pid);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      busyAtKill = load() >= busyLimit.value;
      deps.log(`run-tests: ${file} exceeded ${limit.value} ms and was killed`);
      killAll();
    }, limit.value);
    // The end of the child, once: the timer goes, and the limit's kill wins over how it ended.
    const settle = (end: { code: number } | { failure: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      if (child.pid !== undefined) running.delete(child.pid);
      active -= 1;
      const how = timedOut ? { failure: `exceeded ${limit.value} ms and was killed` } : end;
      resolve({ ...how, output: Buffer.concat(output).toString('utf8'), ms: Date.now() - started, timedOut, busy: busyAtKill });
      wake(); // a lane that gives way looks at the load again
    };
    // A close may follow a spawn error: the first end stays.
    child.on('error', (err: Error) => settle({ failure: `could not start node --test: ${err.message}` }));
    // An exited child is no longer past its limit; its output may close later. Still open after the
    // grace, it is held by processes the file left: the file failed, and they are killed with every
    // other process of its mark.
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
  // How many lanes are waiting for the load, when the first of them began, the total time at least
  // one lane waited, and whether any lane ever waited.
  let waiting = 0;
  let waitingSince = 0;
  let waitedMs = 0;
  let gaveWay = false;
  // Waits until the next poll, another file's end or an interrupt, counting the time waited.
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
  // One lane of the pool: takes the next file until none is left or the run was stopped. While
  // the machine is busy and another file of the run is running, it gives way first; the check and
  // the file's start are one synchronous step, so with no file running exactly one lane starts.
  const lane = async (): Promise<void> => {
    while (queue.length > 0 && !stopped) {
      const current = active > 0 ? load() : 0; // the limit is above 0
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
  // A failed file's retry. One that passed although no test passed in it proves nothing: Node finds
  // no test to repeat in a file that failed by itself, and exits 0. Then the whole file runs, without
  // the state, and that run is the retry; the output of the one before is dropped.
  const retryFile = async (file: string): Promise<FileEnd> => {
    const end = await runFile(file);
    const state = stateFile(file);
    if (stopped || !passed(end) || state === undefined || testPassedLast(state)) return end;
    rmSync(state, { recursive: true, force: true });
    return runFile(file);
  };
  // The retry's end of each retried file.
  const retries = new Map<string, FileEnd>();
  try {
    if (deps.rerunFailures ?? process.allowedNodeEnvironmentFlags.has('--test-rerun-failures')) states = mkdtempSync(join(os.tmpdir(), 'sf-run-tests-state-'));
    // A lane that throws stops the run; its error goes on once every lane has ended, so no child
    // outlives the folder of the states.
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

  // A file's last run.
  const last = (file: string): FileEnd => retries.get(file) ?? ends.get(file)!;
  const failing = files.filter((file) => ends.has(file) && !passed(last(file)));
  for (const file of failing) deps.write(retries.has(file) ? retryReport(file, ends.get(file)!, last(file)) : fileReport(file, last(file)));
  if (stopped) return 1;
  // How long the run gave way to the machine's load, after its summary; nothing when it never did.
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
  // A failure (no exit code) anywhere is 1; else the first failing file's exit code.
  return 'code' in first && failing.every((file) => 'code' in last(file)) ? first.code : 1;
}
