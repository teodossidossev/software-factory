// Run untrusted workspace commands in bubblewrap and record their outcomes.
// Only the worktree and private /tmp are writable by default, with .git kept read-only.
// Refuse watched symlinks before launch and check protected files even if the run aborts.
// Guarded workflow steps supply their own launch policy (ADR 0006, Guards and protected paths).
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readlink, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { spawnCommandSandbox } from './command-sandbox.js';
import { FactoryError } from './errors.js';
import { bwrapArgs, type HiddenMount, hiddenMounts, RUNTIME_DIRS, within } from './test-sandbox-args.js';

export { bwrapArgs, type HiddenMount, hiddenMounts, RUNTIME_DIRS, within } from './test-sandbox-args.js';

export { DEADLINE_CHECK_MS } from './command-sandbox.js';

export const TEST_FIX_ROUNDS = 2;

// Keep the start as well as the tail so early warnings survive truncation.
export const MAX_TESTS_OUTPUT_BYTES = 64 * 1024;
export const MAX_TESTS_OUTPUT_HEAD_BYTES = 8 * 1024;

export const FIX_TAIL_LINES = 150;
export const FIX_TAIL_BYTES = 12 * 1024;

export const EVENT_TAIL_LINES = 40;
export const EVENT_TAIL_BYTES = 4 * 1024;

export const MAX_TEST_COMMAND_CHARS = 2000;

export const TESTS_FAILED = 'tests_failed';
export const TESTS_UNAVAILABLE = 'tests_unavailable';
export const TEST_CODES: readonly string[] = [TESTS_FAILED, TESTS_UNAVAILABLE];

// Shell exits 126 and 127 mean the command could not run.
const UNAVAILABLE_EXITS = [126, 127];

export const TESTS_OUTCOMES = ['passed', 'failed', 'unavailable', 'accepted_failing'] as const;
export type TestsOutcome = (typeof TESTS_OUTCOMES)[number];

// A job stores the record as tests-<N>.json for iteration N.
export interface TestsRecord {
  command: string;
  started_at: string;
  ended_at: string;
  duration_ms: number;
  // Null if no exit code was captured. GitHub uses synthetic codes 0 and 1.
  exit_code: number | null;
  timed_out: boolean;
  outcome: TestsOutcome;
  reason?: string;
  // Stdout and stderr in arrival order. See KeptOutput for truncation.
  output: string;
  output_truncated: boolean;
  accepted_at?: string;
  accepted_from?: 'failed' | 'unavailable';
  // Absent when the run did not test a merge into its target.
  merged_into?: MergedInto;
  // Unknown trees are omitted and cannot qualify a record for reuse.
  tree?: string;
  // A reused pass has the lookup's timestamps, zero duration and empty output.
  reused?: ReusedRun;
  // Publish the workflow result before this reference to it. Accept preserves the reference.
  workflow_result?: { attempt: string; tree?: string; source?: CommandSource };
  // An unavailable record with a typed stop goes to a hold without a Fix or Accept.
  stop_code?: GuardedCommandStop;
  github?: GithubRun;
}

export interface GithubRun {
  url: string;
  commit: string;
  failed?: string;
}

export const GUARDED_COMMAND_STOPS = ['sandbox_unavailable', 'sandbox_integrity_changed', 'command_unavailable', 'hook_failed'] as const;
export type GuardedCommandStop = (typeof GUARDED_COMMAND_STOPS)[number];

// The result ID and iteration of the original pass.
export interface CommandSource {
  iteration: number;
  attempt: string;
}

export interface ReusedRun {
  iteration: number;
  started_at: string;
  duration_ms: number;
}

export interface MergedInto {
  ref: string;
  commit: string;
  base: string;
}

export const TESTS_MERGE_OUTCOMES = ['merged', 'conflict', 'failed'] as const;
export type TestsMergeOutcome = (typeof TESTS_MERGE_OUTCOMES)[number];

// An aborted result can still report the first changed protected path.
export type TestsResult = { aborted: false; record: TestsRecord } | { aborted: true; changed?: string };

// The run ID joins events for one attempt. Discarding a GitHub run emits an unavailable event
// without saving a test record. The next attempt gets a new ID.
// A merge conflict with files asks for a Fix without running the tests.
export type TestsEvent =
  | { type: 'tests_merge'; run: string; ref: string; commit: string; outcome: TestsMergeOutcome; reason?: string; files?: string[] }
  | { type: 'tests_reused'; run: string; command: string; tree: string; reused: ReusedRun }
  | { type: 'tests_waiting'; run: string; holder: string }
  | { type: 'tests_lane_skipped'; run: string; reason: string }
  | { type: 'tests_github_skipped'; run: string; reason: string }
  | { type: 'tests_started'; run: string; command: string; github?: GithubRun }
  | { type: 'tests'; run: string; command: string; outcome: TestsOutcome; exit_code: number | null; timed_out: boolean; duration_ms: number; reason?: string; github?: GithubRun; tail: string; tail_truncated?: true };

export type Ending = Pick<TestsRecord, 'exit_code' | 'timed_out' | 'outcome' | 'stop_code'> & { reason?: string; output?: string; output_truncated?: boolean };

export interface CommandGuard {
  run(run: TestRun): Promise<TestsResult>;
  // Return a sanitized prelaunch refusal and retain its cause for the hold.
  refuse(run: TestRun): Promise<TestsResult>;
}

export interface TestRun {
  command: string;
  cwd: string;
  // Hide directories with empty read-only mounts and files with /dev/null.
  hidden: readonly string[];
  // Includes setup time and machine sleep.
  timeoutMs: number;
  signal: AbortSignal;
  // Epoch milliseconds, as in Date.now.
  now?: () => number;
  // Epoch milliseconds. Defaults to the start of this call.
  since?: number;
  // Supplies PATH, LANG and HOME.
  env?: NodeJS.ProcessEnv;
  // Applied after the hidden paths.
  mounts?: readonly string[];
  // Runs before the sandbox's start script.
  wrapper?: readonly string[];
  extraEnv?: Readonly<Record<string, string>>;
  onOutput?: (chunk: Buffer, stream: 'stdout' | 'stderr') => void;
  // Includes the sandbox handshake.
  onFd3?: (chunk: Buffer) => void;
  guard?: CommandGuard;
}

// Agent sessions load these files to run hooks and MCP servers outside the command sandbox.
export const AGENT_CONFIG = ['.claude', '.mcp.json', '.codex'] as const;
// The factory's Git calls can execute commands from Git config.
export const WATCHED_PATHS = ['.git', ...AGENT_CONFIG] as const;

// Reject dangling watched links because a mount cannot protect them from replacement.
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

export type Fingerprint = Map<string, string>;

// Filesystem errors are recorded in the fingerprint without throwing.
// Follow links only inside the real worktree path.
export function configFingerprint(cwd: string): Promise<Fingerprint> {
  return pathsFingerprint(cwd, WATCHED_PATHS);
}

export async function pathsFingerprint(cwd: string, names: readonly string[]): Promise<Fingerprint> {
  const found: Fingerprint = new Map();
  const seen = new Set<string>();
  for (const name of names) {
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

// Track visited real directories to stop symlink loops.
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

export function firstChange(before: Fingerprint, after: Fingerprint): string | undefined {
  return [...new Set([...before.keys(), ...after.keys()])].sort().find((path) => before.get(path) !== after.get(path));
}

export const NODE_HEAP_REASON = 'Node heap limit reached';
const HEAP_PREFIX = 'FATAL ERROR: ';
const HEAP_NEEDLE = 'JavaScript heap out of memory';

// Find V8's heap error across chunks without keeping an unbounded line.
// CR and LF both end a line. Latin-1 preserves byte boundaries.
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

// Put the configured heap cap last so it wins over the caller's cap.
export function nodeOptions(callers: string | undefined, heapMb: number | 'off'): string | undefined {
  if (heapMb === 'off') {
    return callers;
  }
  const flag = `--max-old-space-size=${heapMb}`;
  return callers === undefined || callers === '' ? flag : `${callers} ${flag}`;
}

export const configChangedReason = (path: string): string =>
  `the test run changed ${path}: the factory does not let a test run change .git, .claude, .mcp.json or .codex`;

// Build from an allowlist so factory settings and credentials do not enter the sandbox.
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

// Keep the first and last bytes within their limits, with an omitted-byte count between them.
// Trim to line boundaries where possible without discarding the entire retained segment.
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

// Strip ESC-prefixed CSI sequences and NUL, and normalize line endings.
export function cleanOutput(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, '').replace(/\r\n?/gu, '\n').replace(/\0/gu, '');
}

function sandboxError(stderr: string): string | undefined {
  const line = stderr.split('\n').map((entry) => entry.trim()).filter((entry) => entry !== '').at(-1);
  return line === undefined ? undefined : line.slice(0, 300);
}

// The local sandbox reports startup failures as unavailable and timeouts as failed.
// Cancellation returns aborted without a record. A supplied guard handles the run and can reject.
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
  if (run.guard !== undefined) {
    return run.guard.run(run);
  }
  // Defer the config import so the registry can read MAX_TEST_COMMAND_CHARS after initialization.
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
  // A bind would cover the target and leave the watched link replaceable.
  for (const name of WATCHED_PATHS) {
    if ((await lstat(join(cwd, name)).catch(() => undefined))?.isSymbolicLink() === true) {
      return finish({ exit_code: null, timed_out: false, outcome: 'failed', reason: `the test run did not start: ${name} is a link` });
    }
  }
  const before = await configFingerprint(cwd);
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

async function sandboxed(run: TestRun, cwd: string, hidden: readonly HiddenMount[], heapMb: number | 'off', limit: { clock: () => number; deadline: number }, finish: (fields: Ending) => TestsResult): Promise<TestsResult> {
  const output = new CommandOutput(run.onOutput);
  const end = await spawnCommandSandbox({
    args: bwrapArgs({ command: run.command, cwd, hidden, mounts: run.mounts, wrapper: run.wrapper }), cwd, env: runEnvironment(run, heapMb),
    deadline: limit.deadline, clock: limit.clock, signal: run.signal, onOutput: output.reader, ...(run.onFd3 !== undefined ? { onFd3: run.onFd3 } : {}),
  });
  if (end.aborted) {
    return { aborted: true };
  }
  const tail = output.tail();
  if (end.kind === 'spawn_error') {
    const missing = (end.error as NodeJS.ErrnoException).code === 'ENOENT';
    return finish({ exit_code: null, timed_out: false, outcome: 'unavailable', reason: missing ? 'bwrap is not installed' : `bwrap could not be started: ${end.error.message}`.slice(0, 300), ...tail });
  }
  if (end.timedOut) {
    return finish({ exit_code: null, timed_out: true, outcome: 'failed', ...tail });
  }
  if (!end.started) {
    const said = sandboxError(cleanOutput(end.earlyStderr));
    return finish({ exit_code: end.code, timed_out: false, outcome: 'unavailable', reason: `the sandbox did not start${said !== undefined ? `: ${said}` : end.code !== null ? ` (exit ${end.code})` : ''}`, ...tail });
  }
  return finish({ ...startedEnding(end.code, output.heapFailed()), ...tail });
}

export function startedEnding(code: number | null, heapFailed: boolean): Ending {
  if (code === 0) {
    return { exit_code: 0, timed_out: false, outcome: 'passed' };
  }
  if (code !== null && UNAVAILABLE_EXITS.includes(code)) {
    return { exit_code: code, timed_out: false, outcome: 'unavailable', reason: unavailableExitReason(code) };
  }
  return { exit_code: code, timed_out: false, outcome: 'failed', ...(heapFailed ? { reason: NODE_HEAP_REASON } : {}) };
}

export const unavailableExitReason = (code: number): string => (code === 127 ? 'the command was not found (exit 127)' : 'the command could not be executed (exit 126)');

export function runEnvironment(run: Pick<TestRun, 'env' | 'extraEnv'>, heapMb: number | 'off'): NodeJS.ProcessEnv {
  const { NODE_OPTIONS: callers, ...extraEnv } = run.extraEnv ?? {};
  const options = nodeOptions(callers, heapMb);
  return { ...testEnvironment(run.env), ...extraEnv, ...(options !== undefined ? { NODE_OPTIONS: options } : {}) };
}

// Scan each stream for heap errors before truncation can discard the fatal line.
export class CommandOutput {
  readonly #kept = new KeptOutput(MAX_TESTS_OUTPUT_HEAD_BYTES, MAX_TESTS_OUTPUT_BYTES);
  readonly #heap = { stdout: new HeapWatch(), stderr: new HeapWatch() };
  readonly reader: (chunk: Buffer, stream: 'stdout' | 'stderr') => void;

  constructor(onOutput?: (chunk: Buffer, stream: 'stdout' | 'stderr') => void) {
    this.reader = (chunk, stream) => {
      this.#heap[stream].push(chunk);
      this.#kept.push(chunk);
      onOutput?.(chunk, stream);
    };
  }

  heapFailed(): boolean {
    return this.#heap.stdout.found || this.#heap.stderr.found;
  }

  tail(): { output: string; output_truncated: boolean } {
    return { output: this.#kept.text(), output_truncated: this.#kept.truncated };
  }
}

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

export function failureText(record: Pick<TestsRecord, 'exit_code' | 'timed_out' | 'duration_ms' | 'reason'> & { github?: Pick<GithubRun, 'failed'> }): string {
  if (record.reason !== undefined) {
    return record.reason;
  }
  if (record.github?.failed !== undefined) {
    return `${record.github.failed} failed on GitHub`;
  }
  if (record.timed_out) {
    return `timed out after ${durationText(record.duration_ms)}`;
  }
  return record.exit_code === null ? `killed after ${durationText(record.duration_ms)}` : `exit ${record.exit_code}`;
}

// Keep whole lines where possible. Drop a partial leading character when slicing a long last line.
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

const longestTicks = (text: string): number => Math.max(0, ...[...text.matchAll(/`+/gu)].map((match) => match[0].length));

export function fence(text: string): string {
  return '`'.repeat(Math.max(3, longestTicks(text) + 1));
}

export function inlineCommand(command: string): string {
  const line = command.split(/\r?\n/u).map((part) => part.trim()).filter((part) => part !== '').join(' ');
  const ticks = '`'.repeat(longestTicks(line) + 1);
  const pad = line.startsWith('`') || line.endsWith('`') ? ' ' : '';
  return `${ticks}${pad}${line}${pad}${ticks}`;
}

export function testsFixContent(record: TestsRecord, moved = false): string {
  const { merged_into: merged, github } = record;
  const where = merged !== undefined ? `on your change merged into ${merged.ref} as it was at MR preparation (${merged.commit.slice(0, 12)})` : github !== undefined ? 'on your change' : 'on your worktree';
  const machine = github === undefined ? 'in a sandbox without network' : 'on GitHub\'s machines';
  const ending = github === undefined ? fixEnding(record) : `${failureText(record)} (${github.url}).`;
  const diff = merged === undefined ? '' : `\`git diff ${merged.base.slice(0, 12)} ${merged.commit.slice(0, 12)}\` shows what ${merged.ref} brought since`;
  const since = merged === undefined ? ''
    : moved ? ` Your worktree now stands on ${merged.ref} (${merged.commit.slice(0, 12)}) with your change merged in, uncommitted: the tree that failed. ${diff}; read a file again before you edit it.`
      : ` Your worktree is still on ${merged.base.slice(0, 12)}: ${diff}.`;
  return [
    `The factory ran the workspace's test command ${where}, ${machine}, and it failed: ${inlineCommand(record.command)}. ${ending}${since} Make the tests pass; do not weaken or skip a test to get there.`,
    '',
    ...fixOutput(record),
  ].join('\n');
}

export function fixEnding(record: TestsRecord): string {
  const ending = record.timed_out
    ? `It timed out after ${durationText(record.duration_ms)} and was stopped.`
    : record.exit_code === null
      ? `It was killed by a signal after ${durationText(record.duration_ms)}, before it exited.`
      : `It exited with ${record.exit_code}.`;
  return record.reason === undefined ? ending : `${ending} It failed because ${record.reason}.`;
}

export function fixOutput(record: TestsRecord): string[] {
  const tail = lastLines(record.output, FIX_TAIL_LINES, FIX_TAIL_BYTES);
  if (tail === '') {
    return ['The command wrote no output.'];
  }
  const marks = fence(tail);
  return [`The last lines of its output${record.output_truncated || tail !== record.output.replace(/\n+$/u, '') ? '' : ' (all of it)'}:`, '', `${marks}text`, tail, marks];
}

// Keep the command and failure reason out of the committed Checks line. They can expose host paths.
// Show an accepted run's original outcome.
export function checksLine(record: TestsRecord, kind: 'tests' | 'e2e'): string {
  const check = kind === 'e2e' ? 'End-to-end tests' : 'Tests';
  if (record.outcome === 'passed' && record.reused !== undefined) {
    return `- ${check}: passed in ${durationText(record.reused.duration_ms)} in an earlier run on the same tree; not run again.`;
  }
  if (record.outcome === 'passed') {
    return `- ${check}: passed in ${durationText(record.duration_ms)}.`;
  }
  const unavailable = record.outcome === 'unavailable' || (record.outcome === 'accepted_failing' && record.accepted_from === 'unavailable');
  return `- ${check}: ${unavailable ? 'could not run' : 'failed'}.`;
}

const isReusedRun = (value: unknown): value is ReusedRun => {
  const run = value as Partial<ReusedRun> | null;
  return typeof run === 'object' && run !== null && Number.isInteger(run.iteration) && typeof run.started_at === 'string' && typeof run.duration_ms === 'number' && Number.isFinite(run.duration_ms);
};

// Reuse only a pass with the same tree and exact command, including across iterations.
// If the selected record is itself a reuse, return the original run. Log and skip read failures.
// onHit receives the selected record before it can be overwritten.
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
