// The workspace's test command: run by the factory itself before a job is ready, as the
// first step of MR preparation, on the reviewed worktree (with test_merged, on the reviewed change
// merged into its target in a temporary worktree: src/execution/test-step.ts). The command is Implementer-written code
// to the factory, so it never runs outside a bubblewrap (bwrap) sandbox the factory builds: the
// whole file system read-only, the paths of the job's path denials (src/sandbox-denials.ts)
// hidden, only the worktree (but its .git) and a private /tmp writable, no network but loopback, an
// environment of PATH, LANG, CI, HOME, TMPDIR and npm_config_cache only, and NODE_OPTIONS capping
// Node's old-space heap at SF_TEST_HEAP_MB (4096 MB by default; off: no cap); a failure whose output
// has Node's heap error says Node heap limit reached. A run that changes the worktree's .git or
// agent configuration (.claude, .mcp.json, .codex) failed, whatever its exit:
// the runner compares a fingerprint of them taken before and after it; a run where one of them is
// a link does not start, and failed. The private /tmp of each run is a tmpfs of the sandbox's own
// mount namespace, never a directory of the host: it goes with the sandbox, so a runner killed
// mid-run leaves nothing to clean. The sandbox dies with its parent
// (--die-with-parent, --unshare-pid), and a timeout or an abort kills its process group. Also the
// run's record (tests-<N>.json), the Fix section of a failure and the MR text's ### Checks lines.
// A run may add bwrap mounts after the hidden paths, a wrapper before the start script, variables to
// the environment and a reader of the output as it comes (the e2e runner, src/e2e-command.ts);
// without them every argument, the environment and the record are as above.
// This module knows processes, text and the files of the worktree; it knows nothing about jobs.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readlink, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative, isAbsolute, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { FactoryError } from './errors.js';

// The Tests Fix sections a job gets at most: once more records of the job say failed, the job stops
// (tests_failed).
export const TEST_FIX_ROUNDS = 2;

// The output a record keeps: its last 64 KiB and, when that is not all of it, its first 8 KiB, so
// what a test command prints first (a code check's warnings and summary) stays in the record.
export const MAX_TESTS_OUTPUT_BYTES = 64 * 1024;
export const MAX_TESTS_OUTPUT_HEAD_BYTES = 8 * 1024;

// What a Fix section quotes of the output: its last 150 lines, at most 12 KiB.
export const FIX_TAIL_LINES = 150;
export const FIX_TAIL_BYTES = 12 * 1024;

// What a tests event carries of the output for the Stream: its last 40 lines, at most 4 KiB.
export const EVENT_TAIL_LINES = 40;
export const EVENT_TAIL_BYTES = 4 * 1024;

// How often a run compares the clock with its deadline: Node's timers count only the time
// the machine is awake, so a run the machine slept through ends within this long of the resume.
export const DEADLINE_CHECK_MS = 1000;

// The longest test_command of workspaces.json.
export const MAX_TEST_COMMAND_CHARS = 2000;

// The stop codes of the test step: the tests failed after the Tests Fix rounds, or could not run.
export const TESTS_FAILED = 'tests_failed';
export const TESTS_UNAVAILABLE = 'tests_unavailable';
export const TEST_CODES: readonly string[] = [TESTS_FAILED, TESTS_UNAVAILABLE];

// The exit codes of a shell that could not run the command (not executable, not found).
const UNAVAILABLE_EXITS = [126, 127];

// How a run ended: passed, failed (an exit other than 0, 126 and 127, or the timeout), unavailable
// (it could not run), or accepted_failing (the user accepted it without passing tests).
export const TESTS_OUTCOMES = ['passed', 'failed', 'unavailable', 'accepted_failing'] as const;
export type TestsOutcome = (typeof TESTS_OUTCOMES)[number];

// One run of the test command (tests-<N>.json of the job, N the iteration it ran on).
export interface TestsRecord {
  command: string;
  started_at: string;
  ended_at: string;
  duration_ms: number;
  // null after a timeout or when the sandbox never ran the command.
  exit_code: number | null;
  timed_out: boolean;
  outcome: TestsOutcome;
  // unavailable: why the command could not run.
  reason?: string;
  // stdout and stderr together, as they came: all of it, or past the bounds its first
  // MAX_TESTS_OUTPUT_HEAD_BYTES and its last MAX_TESTS_OUTPUT_BYTES in whole lines, with a line
  // between them saying how many bytes were left out (KeptOutput).
  output: string;
  output_truncated: boolean;
  // accepted_failing: when the user accepted, and what the run's outcome was.
  accepted_at?: string;
  accepted_from?: 'failed' | 'unavailable';
  // A run on the change merged into its target (test_merged): the target's ref (origin/<branch>)
  // and commit it merged into, and the job's base commit the change was on. Absent: a run on the
  // job's worktree.
  merged_into?: MergedInto;
  // The Git tree the run saw: the iteration's commit_tree on the worktree, the merge's tree on the
  // merge. Absent when it was not known; such a record is never reused.
  tree?: string;
  // A pass taken over from an earlier run of the job on the same tree with the same command
  // (reusableRun): that run's iteration, start and duration. The record's own times are the
  // lookup's, its duration 0 and its output empty.
  reused?: ReusedRun;
  // The unified result published for this record (src/review-result-store.ts): its attempt id,
  // and the proof's tree and source as that result holds them (src/review-results.ts
  // CommandProof). Written after the result, beside the classic fields; kept by an Accept.
  workflow_result?: { attempt: string; tree?: string; source?: CommandSource };
}

// The original pass a reused record stands for, as its unified result names it: the iteration it
// ran on and the attempt id of its result.
export interface CommandSource {
  iteration: number;
  attempt: string;
}

// The run a reused record stands for: the iteration it ran on, when it started and how long it took.
export interface ReusedRun {
  iteration: number;
  started_at: string;
  duration_ms: number;
}

// Where a run on the merge ran: the change on base, merged into ref at commit.
export interface MergedInto {
  ref: string;
  commit: string;
  base: string;
}

// How the merge of a run on the merge ended: built, a conflict, or a failure of another kind.
export const TESTS_MERGE_OUTCOMES = ['merged', 'conflict', 'failed'] as const;
export type TestsMergeOutcome = (typeof TESTS_MERGE_OUTCOMES)[number];

// What a run returns: its record, or aborted (the controller's abort; nothing of it applies but
// changed, the first watched path it changed, if any).
export type TestsResult = { aborted: false; record: TestsRecord } | { aborted: true; changed?: string };

// The test step's events of a job (run: the step's start, which all the run's events share): the
// merge a run on the merge tried (test_merged: ref and commit of the target, how it ended, and the
// first line of a failure's reason; the run then goes on the worktree unless merged), waiting for
// the test lane (holder: its holder), running without it (reason: why it could not be
// taken), the run started (at the lane's grant), and how it ended or the user's Accept of it
// (accepted_failing), with the last lines of its output (tail); or a pass reused without a run
// (tests_reused: the tree and the run it took over, reusableRun).
export type TestsEvent =
  | { type: 'tests_merge'; run: string; ref: string; commit: string; outcome: TestsMergeOutcome; reason?: string }
  | { type: 'tests_reused'; run: string; command: string; tree: string; reused: ReusedRun }
  | { type: 'tests_waiting'; run: string; holder: string }
  | { type: 'tests_lane_skipped'; run: string; reason: string }
  | { type: 'tests_started'; run: string; command: string }
  | { type: 'tests'; run: string; command: string; outcome: TestsOutcome; exit_code: number | null; timed_out: boolean; duration_ms: number; reason?: string; tail: string; tail_truncated?: true };

// A hidden path as the sandbox mounts it: an empty read-only directory, or /dev/null for a file.
export interface HiddenMount {
  path: string;
  directory: boolean;
}

// The fields of a record a run decides; the command and the times are runTestCommand's.
type Ending = Pick<TestsRecord, 'exit_code' | 'timed_out' | 'outcome'> & { reason?: string; output?: string; output_truncated?: boolean };

// One run of runTestCommand: the command, where, what is hidden, how long, and what cancels it.
export interface TestRun {
  command: string;
  // The worktree: the command's working directory, writable.
  cwd: string;
  // The paths hidden in the sandbox (the job's path denials, read and write): directories as an
  // empty read-only directory, files as /dev/null.
  hidden: readonly string[];
  // How long the run may take from since on, by the clock (sleep of the machine included): the
  // sandbox's preparation counts, and a run out of time before its sandbox starts is timed out
  // without starting it.
  timeoutMs: number;
  signal: AbortSignal;
  // The clock of the record's times and of the limit, in ms (default: Date.now).
  now?: () => number;
  // When the record and the limit start, in ms of the clock (default: this call).
  since?: number;
  // The environment the PATH, LANG and HOME come from (default: process.env).
  env?: NodeJS.ProcessEnv;
  // bwrap arguments after the hidden paths (bwrapArgs).
  mounts?: readonly string[];
  // The argv that runs the start script and the command as its last arguments (bwrapArgs).
  wrapper?: readonly string[];
  // Variables added to testEnvironment's; its NODE_OPTIONS gets the heap cap after it (nodeOptions).
  extraEnv?: Readonly<Record<string, string>>;
  // Each chunk of the output as it comes, by its stream.
  onOutput?: (chunk: Buffer, stream: 'stdout' | 'stderr') => void;
}

// The sandbox's shell: tells the runner on fd 3 that the sandbox started, closes fd 3, then runs
// the command ($1) in a shell of its own.
const START_SCRIPT = 'printf started >&3; exec 3>&-; exec /bin/sh -c "$1"';

// Whether path is inside dir or dir itself (both absolute, resolved).
export function within(path: string, dir: string): boolean {
  const inside = relative(dir, path);
  return inside === '' || (inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside));
}

// The hidden paths as the sandbox mounts them: each by its real path, once, none that is the
// worktree, without the paths inside a hidden directory (the empty directory over it already hides
// them) but those in the worktree when that directory holds it (the worktree is bound back over it,
// so its .env files are hidden again); directories marked. A path that is gone is left out.
export async function hiddenMounts(paths: readonly string[], cwd: string): Promise<HiddenMount[]> {
  const found: HiddenMount[] = [];
  for (const path of paths) {
    const real = await realpath(path).catch(() => undefined);
    const info = real === undefined ? undefined : await stat(real).catch(() => undefined);
    if (real !== undefined && info !== undefined && !found.some((entry) => entry.path === real) && real !== cwd) {
      found.push({ path: real, directory: info.isDirectory() });
    }
  }
  found.sort((a, b) => a.path.length - b.path.length);
  const kept: HiddenMount[] = [];
  for (const entry of found) {
    if (!kept.some((outer) => outer.directory && within(entry.path, outer.path) && !(within(cwd, outer.path) && within(entry.path, cwd)))) {
      kept.push(entry);
    }
  }
  return kept;
}

// The runtime directories hidden in every run, whatever the path denials say: their Unix sockets
// (the user's D-Bus and systemd manager, the SSH and keyring agents, Docker) would reach past the
// sandbox, since a read-only mount does not refuse a connect() and the network namespace covers
// only abstract sockets. /var/run is a link to /run.
const RUNTIME_DIRS = ['/run'];

// The bwrap arguments of a run: the root read-only, a fresh /dev and /proc, a fresh tmpfs at /tmp
// (the run's private /tmp, in the sandbox's memory: it ends with the sandbox, however the runner
// ends); an empty tmpfs on each hidden folder that holds the worktree (the state directory, the
// worktree root), shallowest first; the worktree writable but its .git (a file in a worktree, a
// folder in a checkout; none in a plain folder); those folders made read-only (--remount-ro leaves
// the worktree's mounts inside them as they are); then the runtime directories and the other hidden
// paths over them all, shallowest first (a denied path inside the worktree stays hidden); then the
// given mounts, then the wrapper, if any, with the start script and the command.
export function bwrapArgs(options: { command: string; cwd: string; hidden: readonly HiddenMount[]; mounts?: readonly string[] | undefined; wrapper?: readonly string[] | undefined }): string[] {
  const args = ['--die-with-parent', '--unshare-pid', '--unshare-net', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc'];
  const byDepth = (a: HiddenMount, b: HiddenMount): number => a.path.split(sep).length - b.path.split(sep).length;
  const holders = options.hidden.filter((entry) => entry.directory && entry.path !== options.cwd && within(options.cwd, entry.path)).sort(byDepth);
  args.push('--tmpfs', '/tmp', ...holders.flatMap((entry) => ['--tmpfs', entry.path]));
  args.push('--bind', options.cwd, options.cwd, '--ro-bind-try', join(options.cwd, '.git'), join(options.cwd, '.git'));
  args.push(...holders.flatMap((entry) => ['--remount-ro', entry.path]));
  for (const entry of options.hidden.filter((each) => !holders.includes(each)).sort(byDepth)) {
    args.push(...(entry.directory ? ['--tmpfs', entry.path, '--remount-ro', entry.path] : ['--ro-bind', '/dev/null', entry.path]));
  }
  args.push(...(options.mounts ?? []), '--chdir', options.cwd);
  return [...args, '--', ...(options.wrapper ?? []), '/bin/sh', '-c', START_SCRIPT, 'sh', options.command];
}

// The worktree's agent configuration, which the next Claude Code or Codex session in the worktree
// loads, outside any sandbox for its hooks and MCP servers.
export const AGENT_CONFIG = ['.claude', '.mcp.json', '.codex'] as const;
// What a test run may not change: the worktree's link to Git (its config runs commands in the
// factory's own Git calls), then the agent configuration.
export const WATCHED_PATHS = ['.git', ...AGENT_CONFIG] as const;

// The watched paths of a worktree, absolute. A link that leads nowhere among them could not be
// denied for writing and could be replaced: it throws WATCHED_PATH_UNSAFE.
export async function watchedPaths(worktree: string): Promise<string[]> {
  const paths = WATCHED_PATHS.map((name) => join(worktree, name));
  for (const path of paths) {
    const info = await lstat(path).catch(() => undefined);
    if (info?.isSymbolicLink() === true && (await stat(path).catch(() => undefined)) === undefined) {
      throw new FactoryError(WATCHED_PATH_UNSAFE, `${path} is a link that leads nowhere, so no sandbox can keep it from being replaced; remove it or make it lead to a real file or folder.`);
    }
  }
  return paths;
}
export const WATCHED_PATH_UNSAFE = 'watched_path_unsafe';

// A fingerprint: each path (relative to the worktree) with its kind; a file's size, mtime, SHA-256.
export type Fingerprint = Map<string, string>;

// The fingerprint of WATCHED_PATHS under cwd (a real path): each path, each entry of a folder below
// it, every one, a missing path as absent, an unreadable one by its error. A link is its target,
// followed only into cwd (outside it the sandbox writes nothing that stays). Never throws.
export async function configFingerprint(cwd: string): Promise<Fingerprint> {
  const found: Fingerprint = new Map();
  const seen = new Set<string>();
  for (const name of WATCHED_PATHS) {
    await addEntries(cwd, name, found, seen);
  }
  return found;
}

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? 'error';

async function sha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

// Adds the entry of name (relative to cwd) and, for a folder, of everything below it; seen: the
// real folders already walked (a loop of links ends there).
async function addEntries(cwd: string, name: string, found: Fingerprint, seen: Set<string>): Promise<void> {
  const path = join(cwd, name);
  let info = await lstat(path).catch((error: unknown) => errorCode(error));
  if (typeof info === 'string') {
    found.set(name, info === 'ENOENT' ? 'absent' : `unreadable ${info}`);
    return;
  }
  let link = '';
  if (info.isSymbolicLink()) {
    link = `link ${await readlink(path).catch(errorCode)} `;
    const real = await realpath(path).catch(() => undefined);
    const target = real === undefined || !within(real, cwd) ? undefined : await stat(real).catch(() => undefined);
    if (target === undefined) {
      found.set(name, link.trimEnd());
      return;
    }
    info = target;
  }
  if (info.isFile()) {
    found.set(name, `${link}file ${info.size} ${info.mtimeMs} ${await sha256(path).catch(errorCode)}`);
    return;
  }
  if (!info.isDirectory()) {
    found.set(name, `${link}other ${info.mode}`);
    return;
  }
  const real = await realpath(path).catch(() => path);
  if (seen.has(real)) {
    found.set(name, `${link}folder seen`);
    return;
  }
  seen.add(real);
  const names = await readdir(path).catch(errorCode);
  found.set(name, `${link}folder${typeof names === 'string' ? ` unreadable ${names}` : ''}`);
  for (const entry of typeof names === 'string' ? [] : names.sort()) {
    await addEntries(cwd, `${name}/${entry}`, found, seen);
  }
}

// The first path (in order) whose entry differs between two fingerprints, or undefined.
export function firstChange(before: Fingerprint, after: Fingerprint): string | undefined {
  return [...new Set([...before.keys(), ...after.keys()])].sort().find((path) => before.get(path) !== after.get(path));
}

// Why a failed run failed when Node said so: a line of its output, stdout or stderr, that begins
// with V8's fatal error for a heap out of memory (the old-space cap of SF_TEST_HEAP_MB reached).
export const NODE_HEAP_REASON = 'Node heap limit reached';
const HEAP_PREFIX = 'FATAL ERROR: ';
const HEAP_NEEDLE = 'JavaScript heap out of memory';

// Watches one stream, chunk by chunk, for a line matching ^FATAL ERROR: [^\r\n]*JavaScript heap out
// of memory (case-sensitive; CR and LF both end a line). Its state is bounded whatever the output:
// the line's first bytes until they are the prefix or not, then the last bytes that may begin the
// needle. Bytes are compared as latin1 characters, so a multi-byte character never matches.
export class HeapWatch {
  found = false;
  #state: 'head' | 'body' | 'skip' = 'head';
  #carry = '';

  push(chunk: Buffer): void {
    const parts = chunk.toString('latin1').split(/[\r\n]/u);
    parts.forEach((part, index) => {
      if (index > 0) {
        this.#state = 'head';
        this.#carry = '';
      }
      this.#feed(part);
    });
  }

  #feed(part: string): void {
    if (this.found || part === '' || this.#state === 'skip') {
      return;
    }
    if (this.#state === 'head') {
      const head = this.#carry + part;
      if (head.length < HEAP_PREFIX.length) {
        this.#state = HEAP_PREFIX.startsWith(head) ? 'head' : 'skip';
        this.#carry = this.#state === 'head' ? head : '';
        return;
      }
      if (!head.startsWith(HEAP_PREFIX)) {
        this.#state = 'skip';
        this.#carry = '';
        return;
      }
      this.#state = 'body';
      this.#carry = '';
      part = head.slice(HEAP_PREFIX.length);
    }
    const body = this.#carry + part;
    this.found = body.includes(HEAP_NEEDLE);
    this.#carry = body.slice(-(HEAP_NEEDLE.length - 1));
  }
}

// The NODE_OPTIONS of a run: the caller's (TestRun.extraEnv) with the heap cap after it, so the cap
// wins over a cap of the caller's; with off the caller's as it is, or none.
export function nodeOptions(callers: string | undefined, heapMb: number | 'off'): string | undefined {
  if (heapMb === 'off') {
    return callers;
  }
  const flag = `--max-old-space-size=${heapMb}`;
  return callers === undefined || callers === '' ? flag : `${callers} ${flag}`;
}

// Why a run that changed path failed.
export const configChangedReason = (path: string): string =>
  `the test run changed ${path}: the factory does not let a test run change .git, .claude, .mcp.json or .codex`;

// The only environment of a run: PATH and LANG as the factory has them, CI, the real HOME (read-only
// in the sandbox) and the private /tmp for TMPDIR and npm's cache. No SF_* variable, no value of
// the env file, no NODE_OPTIONS of the factory's (the run's own is set by sandboxed).
export function testEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    PATH: env.PATH || '/usr/local/bin:/usr/bin:/bin',
    LANG: env.LANG || 'C.UTF-8',
    CI: '1',
    HOME: env.HOME || homedir(),
    TMPDIR: '/tmp',
    npm_config_cache: '/tmp/npm-cache',
  };
}

// The output a record keeps, as it comes: all of it within the bounds; past them its first
// headLimit bytes cut back to a whole line, a line saying how many bytes were left out, and its
// last tailLimit bytes cut forward to a whole line (a part with no line end is kept whole).
export class KeptOutput {
  readonly #headLimit: number;
  readonly #tailLimit: number;
  #head: Buffer[] = [];
  #headBytes = 0;
  #chunks: Buffer[] = [];
  #bytes = 0;
  #dropped = 0;
  truncated = false;

  constructor(headLimit: number, tailLimit: number) {
    this.#headLimit = headLimit;
    this.#tailLimit = tailLimit;
  }

  push(chunk: Buffer): void {
    const room = this.#headLimit - this.#headBytes;
    if (room > 0) {
      this.#head.push(chunk.subarray(0, room));
      this.#headBytes += Math.min(room, chunk.length);
      chunk = chunk.subarray(room);
    }
    if (chunk.length === 0) {
      return;
    }
    this.#chunks.push(chunk);
    this.#bytes += chunk.length;
    while (this.#bytes - this.#chunks[0]!.length >= this.#tailLimit) {
      this.#dropped += this.#chunks[0]!.length;
      this.#bytes -= this.#chunks.shift()!.length;
    }
  }

  text(): string {
    const head = Buffer.concat(this.#head);
    let tail = Buffer.concat(this.#chunks);
    if (this.#dropped === 0 && tail.length <= this.#tailLimit) {
      return cleanOutput(Buffer.concat([head, tail]).toString('utf8'));
    }
    this.truncated = true;
    tail = tail.subarray(tail.length - this.#tailLimit);
    const tailStart = tail.indexOf(0x0a) + 1;
    const kept = tailStart > 0 && tailStart < tail.length ? tail.subarray(tailStart) : tail;
    const headEnd = head.lastIndexOf(0x0a) + 1;
    const first = headEnd > 0 ? head.subarray(0, headEnd) : head;
    const left = this.#headBytes + this.#dropped + this.#bytes - first.length - kept.length;
    const gap = `${first.length > 0 && headEnd === 0 ? '\n' : ''}[${left} bytes of the output left out]\n`;
    return cleanOutput(`${first.toString('utf8')}${gap}${kept.toString('utf8')}`);
  }
}

// Output as text the records, the Task file and the Stream can hold: no NUL, no ANSI escape
// sequences, LF line ends.
export function cleanOutput(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, '').replace(/\r\n?/gu, '\n').replace(/\0/gu, '');
}

// The last line of the sandbox's own error output (bwrap: …), on one line, at most 300 characters.
function sandboxError(stderr: string): string | undefined {
  const line = stderr.split('\n').map((entry) => entry.trim()).filter((entry) => entry !== '').at(-1);
  return line === undefined ? undefined : line.slice(0, 300);
}

// Runs the command once in the sandbox. Never throws: bwrap missing, a sandbox that does not start or
// a spawn error is unavailable, and so is exit 126 or 127; exit 0 passed; any other exit or the
// timeout failed. The controller's abort kills the run and returns aborted.
export async function runTestCommand(run: TestRun): Promise<TestsResult> {
  const clock = run.now ?? Date.now;
  const startedAt = new Date(run.since ?? clock());
  const deadline = startedAt.getTime() + run.timeoutMs;
  const finish = (fields: Ending): TestsResult => {
    const ended = new Date(clock());
    return {
      aborted: false,
      record: {
        command: run.command, started_at: startedAt.toISOString(), ended_at: ended.toISOString(), duration_ms: ended.getTime() - startedAt.getTime(),
        exit_code: fields.exit_code, timed_out: fields.timed_out, outcome: fields.outcome, ...(fields.reason !== undefined ? { reason: fields.reason } : {}),
        output: fields.output ?? '', output_truncated: fields.output_truncated ?? false,
      },
    };
  };
  if (run.signal.aborted) {
    return { aborted: true };
  }
  // SF_TEST_HEAP_MB of the factory's environment (never the sandbox's: testEnvironment leaves it
  // out); invalid, the run cannot happen. config.js is loaded here, not imported at the top:
  // src/registry.ts, which config.js imports, reads MAX_TEST_COMMAND_CHARS of this module when it loads.
  let heapMb: number | 'off';
  try {
    heapMb = (await import('./config.js')).testHeapMb(run.env ?? process.env);
  } catch (error) {
    return finish({ exit_code: null, timed_out: false, outcome: 'unavailable', reason: error instanceof Error ? error.message : String(error) });
  }
  let cwd: string;
  let hidden: HiddenMount[];
  try {
    cwd = await realpath(run.cwd);
    hidden = await hiddenMounts([...RUNTIME_DIRS, ...run.hidden], cwd);
  } catch (error) {
    return finish({ exit_code: null, timed_out: false, outcome: 'unavailable', reason: `the sandbox could not be prepared: ${(error as Error).message}`.slice(0, 300) });
  }
  // A watched path that is a link: the fingerprint could not hold what it leads to.
  for (const name of WATCHED_PATHS) {
    if ((await lstat(join(cwd, name)).catch(() => undefined))?.isSymbolicLink() === true) {
      return finish({ exit_code: null, timed_out: false, outcome: 'failed', reason: `the test run did not start: ${name} is a link` });
    }
  }
  const before = await configFingerprint(cwd);
  // The preparation took the whole limit: the sandbox does not start.
  if (clock() >= deadline) {
    return finish({ exit_code: null, timed_out: true, outcome: 'failed' });
  }
  const result = await sandboxed(run, cwd, hidden, heapMb, { clock, deadline }, finish);
  const changed = firstChange(before, await configFingerprint(cwd));
  if (result.aborted) {
    return changed === undefined ? result : { aborted: true, changed };
  }
  return changed === undefined ? result : { aborted: false, record: { ...result.record, outcome: 'failed', reason: configChangedReason(changed) } };
}

// The run in bwrap itself, with the worktree and the hidden paths prepared, Node's heap capped at
// heapMb (NODE_OPTIONS, nodeOptions), until the deadline (ms of the clock); finish makes the record
// of how it ended. A failure (not a timeout) whose output had Node's heap error (HeapWatch, on each
// stream as it came, before KeptOutput cuts it) says NODE_HEAP_REASON.
async function sandboxed(run: TestRun, cwd: string, hidden: readonly HiddenMount[], heapMb: number | 'off', limit: { clock: () => number; deadline: number }, finish: (fields: Ending) => TestsResult): Promise<TestsResult> {
  const output = new KeptOutput(MAX_TESTS_OUTPUT_HEAD_BYTES, MAX_TESTS_OUTPUT_BYTES);
  const heap = { stdout: new HeapWatch(), stderr: new HeapWatch() };
  const { NODE_OPTIONS: callers, ...extraEnv } = run.extraEnv ?? {};
  const options = nodeOptions(callers, heapMb);
  let stderr = '';
  let started = false;
  let timedOut = false;
  let aborted = false;
  const ended = await new Promise<{ code: number | null; signal: NodeJS.Signals | null } | { spawnError: Error }>((resolve) => {
    // Detached: the run's process group is the sandbox's, killed whole. The environment is the
    // sandbox's, so nothing else of the factory's reaches bwrap or the command.
    const child = spawn('bwrap', bwrapArgs({ command: run.command, cwd, hidden, mounts: run.mounts, wrapper: run.wrapper }), {
      cwd, env: { ...testEnvironment(run.env), ...extraEnv, ...(options !== undefined ? { NODE_OPTIONS: options } : {}) }, stdio: ['ignore', 'pipe', 'pipe', 'pipe'], detached: true,
    });
    const killGroup = (): void => {
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch { // the group is already gone
      }
    };
    const expire = (): void => {
      timedOut = true;
      killGroup();
    };
    // The limit by the clock: Node's timers stand still while the machine is suspended, so a
    // run the machine slept through past its deadline ends within DEADLINE_CHECK_MS of the resume.
    // A timer of the limit's time left at the spawn stays, for a clock that is set back; a clock set
    // forward past the deadline ends the run early, as a sleep would (Node has no clock that counts
    // a suspend).
    const timer = setTimeout(expire, Math.max(0, limit.deadline - limit.clock()));
    const check = setInterval(() => {
      if (limit.clock() >= limit.deadline) {
        expire();
      }
    }, DEADLINE_CHECK_MS);
    const onAbort = (): void => {
      aborted = true;
      killGroup();
    };
    run.signal.addEventListener('abort', onAbort, { once: true });
    // An abort while the sandbox was being prepared fired before the listener.
    if (run.signal.aborted) {
      onAbort();
    }
    // The runner does not leave a run behind it (--die-with-parent covers a runner that is killed).
    process.once('exit', killGroup);
    child.stdout!.on('data', (chunk: Buffer) => {
      heap.stdout.push(chunk);
      output.push(chunk);
      run.onOutput?.(chunk, 'stdout');
    });
    child.stderr!.on('data', (chunk: Buffer) => {
      heap.stderr.push(chunk);
      output.push(chunk);
      run.onOutput?.(chunk, 'stderr');
      if (!started && stderr.length < 4096) {
        stderr += chunk.toString('utf8');
      }
    });
    (child.stdio[3] as NodeJS.ReadableStream).on('data', () => {
      started = true;
    });
    const done = (value: { code: number | null; signal: NodeJS.Signals | null } | { spawnError: Error }): void => {
      clearTimeout(timer);
      clearInterval(check);
      run.signal.removeEventListener('abort', onAbort);
      process.off('exit', killGroup);
      resolve(value);
    };
    child.once('error', (error) => done({ spawnError: error }));
    child.once('close', (code, signal) => done({ code, signal }));
  });
  if (aborted) {
    return { aborted: true };
  }
  const tail = { output: output.text(), output_truncated: output.truncated };
  if ('spawnError' in ended) {
    const missing = (ended.spawnError as NodeJS.ErrnoException).code === 'ENOENT';
    return finish({ exit_code: null, timed_out: false, outcome: 'unavailable', reason: missing ? 'bwrap is not installed' : `bwrap could not be started: ${ended.spawnError.message}`.slice(0, 300), ...tail });
  }
  if (timedOut) {
    return finish({ exit_code: null, timed_out: true, outcome: 'failed', ...tail });
  }
  if (!started) {
    const said = sandboxError(cleanOutput(stderr));
    return finish({ exit_code: ended.code, timed_out: false, outcome: 'unavailable', reason: `the sandbox did not start${said !== undefined ? `: ${said}` : ended.code !== null ? ` (exit ${ended.code})` : ''}`, ...tail });
  }
  if (ended.code === 0) {
    return finish({ exit_code: 0, timed_out: false, outcome: 'passed', ...tail });
  }
  if (ended.code !== null && UNAVAILABLE_EXITS.includes(ended.code)) {
    const reason = ended.code === 127 ? 'the command was not found (exit 127)' : 'the command could not be executed (exit 126)';
    return finish({ exit_code: ended.code, timed_out: false, outcome: 'unavailable', reason, ...tail });
  }
  const heapFailed = heap.stdout.found || heap.stderr.found;
  return finish({ exit_code: ended.code, timed_out: false, outcome: 'failed', ...(heapFailed ? { reason: NODE_HEAP_REASON } : {}), ...tail });
}

// A duration in words: "12 s", "4 min 12 s", "2 min", "1 h 5 min".
export function durationText(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) {
    return `${seconds} s`;
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return seconds % 60 === 0 ? `${minutes} min` : `${minutes} min ${seconds % 60} s`;
  }
  const hours = Math.floor(minutes / 60);
  return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
}

// How a failed run ended: "exit 1", "timed out after 30 min", "killed after 7 h" (a signal from
// outside the factory, or the kernel, ended the sandbox: no exit code, no timeout), or the reason
// it failed whatever its exit (it changed the agent configuration).
export function failureText(record: Pick<TestsRecord, 'exit_code' | 'timed_out' | 'duration_ms' | 'reason'>): string {
  if (record.reason !== undefined) {
    return record.reason;
  }
  if (record.timed_out) {
    return `timed out after ${durationText(record.duration_ms)}`;
  }
  return record.exit_code === null ? `killed after ${durationText(record.duration_ms)}` : `exit ${record.exit_code}`;
}

// The last lines of a text, at most lines lines and bytes bytes (whole lines; the last line cut from
// its start when it alone is longer).
export function lastLines(text: string, lines: number, bytes: number): string {
  const all = text.replace(/\n+$/u, '').split('\n');
  const kept: string[] = [];
  let size = 0;
  for (let index = all.length - 1; index >= 0 && kept.length < lines; index -= 1) {
    const line = all[index]!;
    const length = Buffer.byteLength(line, 'utf8') + 1;
    if (size + length > bytes) {
      if (kept.length === 0) {
        kept.unshift(Buffer.from(line, 'utf8').subarray(-(bytes - 1)).toString('utf8').replace(/^�+/u, ''));
      }
      break;
    }
    kept.unshift(line);
    size += length;
  }
  return kept.join('\n');
}

// The longest run of backticks in text.
const longestTicks = (text: string): number => Math.max(0, ...[...text.matchAll(/`+/gu)].map((match) => match[0].length));

// A fence for text: one backtick more than its longest run of backticks, at least three.
export function fence(text: string): string {
  return '`'.repeat(Math.max(3, longestTicks(text) + 1));
}

// A command as inline code on one line: its lines joined with " ", in enough backticks.
export function inlineCommand(command: string): string {
  const line = command.split(/\r?\n/u).map((part) => part.trim()).filter((part) => part !== '').join(' ');
  const ticks = '`'.repeat(longestTicks(line) + 1);
  const pad = line.startsWith('`') || line.endsWith('`') ? ' ' : '';
  return `${ticks}${pad}${line}${pad}${ticks}`;
}

// The Fix section of a failed run (titled Tests): the command, how it ended and the output's last
// lines in a fence. A run on the merge names the target it merged into and the worktree's base.
export function testsFixContent(record: TestsRecord): string {
  const merged = record.merged_into;
  const where = merged === undefined ? 'on your worktree' : `on your change merged into ${merged.ref} as it was at MR preparation (${merged.commit.slice(0, 12)})`;
  const since = merged === undefined ? '' : ` Your worktree is still on ${merged.base.slice(0, 12)}: \`git diff ${merged.base.slice(0, 12)} ${merged.commit.slice(0, 12)}\` shows what ${merged.ref} brought since.`;
  return [
    `The factory ran the workspace's test command ${where}, in a sandbox without network, and it failed: ${inlineCommand(record.command)}. ${fixEnding(record)}${since} Make the tests pass; do not weaken or skip a test to get there.`,
    '',
    ...fixOutput(record),
  ].join('\n');
}

// How a failed run ended, as its Fix section says it, and why it failed whatever its exit.
export function fixEnding(record: TestsRecord): string {
  const ending = record.timed_out
    ? `It timed out after ${durationText(record.duration_ms)} and was stopped.`
    : record.exit_code === null
      ? `It was killed by a signal after ${durationText(record.duration_ms)}, before it exited.`
      : `It exited with ${record.exit_code}.`;
  return record.reason === undefined ? ending : `${ending} It failed because ${record.reason}.`;
}

// The output part of a Fix section, its lines: the output's last lines in a fence, or that it had none.
export function fixOutput(record: TestsRecord): string[] {
  const tail = lastLines(record.output, FIX_TAIL_LINES, FIX_TAIL_BYTES);
  if (tail === '') {
    return ['The command wrote no output.'];
  }
  const marks = fence(tail);
  return [`The last lines of its output${record.output_truncated || tail !== record.output.replace(/\n+$/u, '') ? '' : ' (all of it)'}:`, '', `${marks}text`, tail, marks];
}

// The ### Checks line of the MR text for the record of the iteration the MR is prepared from: the
// command and its result only. An accepted run reads as the run did (could not run, or failed).
export function checksLine(record: TestsRecord): string {
  const command = inlineCommand(record.command);
  if (record.outcome === 'passed' && record.reused !== undefined) {
    return `- ${command}: passed in ${durationText(record.reused.duration_ms)} in an earlier run on the same tree; not run again.`;
  }
  if (record.outcome === 'passed') {
    return `- ${command}: passed in ${durationText(record.duration_ms)}.`;
  }
  if (record.outcome === 'unavailable' || (record.outcome === 'accepted_failing' && record.accepted_from === 'unavailable')) {
    return `- ${command}: could not run (${record.reason ?? 'unknown reason'}).`;
  }
  return `- ${command}: failed (${failureText(record)}).`;
}

// Whether value is a run a record may stand for: an iteration, a start and a duration.
const isReusedRun = (value: unknown): value is ReusedRun => {
  const run = value as Partial<ReusedRun> | null;
  return typeof run === 'object' && run !== null && Number.isInteger(run.iteration) && typeof run.started_at === 'string' && typeof run.duration_ms === 'number' && Number.isFinite(run.duration_ms);
};

// The earlier run of one job a new run on tree with command may take over instead of running: the
// newest record of iterations upTo, upTo - 1, ... 1 (read(n): that iteration's tests-<n>.json,
// undefined when there is none) that passed, on the same tree, with exactly the same command; the
// run it stands for (its reused when it was itself reused). failed, unavailable and accepted_failing
// never count, nor does a record without a tree. A read that throws counts as no record, logged.
// onHit: the record selected and its iteration, as read, before the new record may overwrite it.
export async function reusableRun(read: (iteration: number) => Promise<TestsRecord | undefined>, upTo: number, tree: string, command: string, onHit?: (iteration: number, record: TestsRecord) => void): Promise<ReusedRun | undefined> {
  for (let iteration = upTo; iteration >= 1; iteration -= 1) {
    let record: TestsRecord | undefined;
    try {
      record = await read(iteration);
    } catch (error) {
      console.error(`tests-${iteration}.json could not be read for a reuse; it does not count: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (record?.outcome !== 'passed' || record.tree !== tree || record.command !== command) {
      continue;
    }
    const ran = record.reused ?? { iteration, started_at: record.started_at, duration_ms: record.duration_ms };
    if (isReusedRun(ran)) {
      onHit?.(iteration, record);
      return { iteration: ran.iteration, started_at: ran.started_at, duration_ms: ran.duration_ms };
    }
  }
  return undefined;
}
