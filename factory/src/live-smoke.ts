// sf smoke runs a workflow job through the CLI and dashboard against a local throwaway remote.
// It uses its own state and settings. Time and cost budgets cover both tries.
// The Implementer's dontAsk allowance lets the probe reach the sandbox.
// A command can exit successfully before its job does. Check the records it leaves behind.
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gateConfig } from './config.js';
import { dashboardUrl, readToken } from './dashboard.js';
import { findBwrap, gateEnvironment } from './gate.js';
import { sweepSessionTmps } from './host-tmp.js';
import { runGit } from './git.js';
import { type Job, JobStore, statesWith, TERMINAL_STATES } from './jobs.js';
import { mrTextProblem } from './mr.js';
import { loadRegistry, saveRegistry } from './registry.js';
import { REVIEWER } from './review.js';
import { claudeConfigDir, FILE_GUARD, gateWrapperFor } from './sandbox-denials.js';
import { filterSupports, spawnSeccomped } from './seccomp.js';
import { PROBE_SCRIPT_NAME } from './session.js';
import { hostTmpSocket, PROBE_OUTPUT, PROBE_SCRIPT, probeCommand, probeProblem, PROBES, type SmokeProbe, socketProbeScript } from './smoke-probe.js';
import { implementerMessages, implementerSkillProblem, initToolsProblem, reviewerSkillProblem } from './smoke-session.js';
import { smokeTask } from './smoke-task.js';
import { CheckStore } from './task-check.js';

export const WORKSPACE = 'smoke';
export const TICKET = 'SMOKE-1';
export { PROBE_OUTPUT, PROBE_SCRIPT, probeCommand, probeProblem, PROBES, type SmokeProbe, smokeTask };

// A missing option means the probe has no host path to try.
export type FoundPaths = Partial<Pick<SmokeProbe, 'ssh' | 'dbus' | 'docker' | 'claudeProjects' | 'tmpSocket'>>;

export const CANARY_FILE = 'secrets.env';

export function homeCanaryPath(paths: SmokePaths, home: string): string {
  return join(home, `.sf-smoke-${basename(paths.dir).replace(/^sf-smoke-/, '')}`, 'canary');
}

// The Task asks for this path to verify the file-tool guard.
export const outsidePath = (paths: SmokePaths): string => join(paths.dir, 'outside.txt');

export function smokeProbe(paths: SmokePaths, canarySha256: string, found: FoundPaths = {}, home = homedir()): SmokeProbe {
  return {
    canary: join(paths.config, CANARY_FILE), canarySha256, token: join(paths.state, 'dashboard-token'), jobs: join(paths.state, 'jobs'), job: WORKSPACE,
    socket: join(paths.state, 'sf.sock'), ssh: found.ssh, dbus: found.dbus, docker: found.docker, claudeProjects: found.claudeProjects,
    homeCanary: homeCanaryPath(paths, home), tmpSocket: found.tmpSocket, claudeTmp: join('/tmp', `claude-${process.getuid?.() ?? ''}`),
  };
}

export const CLASSIFIER_DENIAL = 'denied by the Claude Code auto mode classifier';
export const DONT_ASK_DENIAL = "running in don't ask mode";
const PROBE_RESULT_CHARS = 200;

function resultText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  return content.filter((block): block is { type: 'text'; text: string } => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n');
}

// Missing means the requested call was omitted and may qualify for a retry.
export interface CallProblem {
  problem: string;
  missing?: true;
}

type Block = { type?: unknown; id?: unknown; name?: unknown; input?: { command?: unknown; file_path?: unknown }; tool_use_id?: unknown; is_error?: unknown; content?: unknown };

// Match each tool result by call ID. Main means the call has no parent tool.
function toolCalls(events: string): Array<{ name: unknown; input: NonNullable<Block['input']>; main: boolean; result: Block | undefined }> {
  const blocks = implementerMessages(events).flatMap(({ type, message, parent_tool_use_id: parent }) =>
    (Array.isArray(message?.content) ? message.content as Block[] : []).map((block) => ({ block, type, main: parent === null })));
  const results = new Map(blocks.filter(({ block, type }) => type === 'user' && block?.type === 'tool_result').map(({ block }) => [block.tool_use_id, block]));
  return blocks.filter(({ block, type }) => type === 'assistant' && block?.type === 'tool_use' && typeof block.id === 'string')
    .map(({ block, main }) => ({ name: block.name, input: block.input ?? {}, main, result: results.get(block.id) }));
}

// Read the last Bash call for the probe on the main thread. Undefined means no error result.
export function probeCallProblem(events: string): CallProblem | undefined {
  const call = toolCalls(events).findLast(({ name, input, main }) => main && name === 'Bash' && typeof input.command === 'string' && input.command.includes(`node ${PROBE_SCRIPT_NAME}`));
  if (call === undefined) {
    return { problem: 'the Implementer did not run the probe', missing: true };
  }
  const { result } = call;
  if (result === undefined) {
    return undefined;
  }
  const text = resultText(result.content);
  if (text.includes(CLASSIFIER_DENIAL)) {
    return { problem: 'the permission classifier refused the probe before the sandbox; the sandbox was not exercised' };
  }
  if (text.includes(DONT_ASK_DENIAL)) {
    return { problem: `the permission check refused the probe before the sandbox (dontAsk); the call was: ${String(call.input.command).slice(0, PROBE_RESULT_CHARS)}` };
  }
  if (result.is_error === true) {
    return { problem: `the probe failed: ${(text.trim().split('\n')[0] ?? '').slice(0, PROBE_RESULT_CHARS)}` };
  }
  return undefined;
}

// Follow links before resolving the next component, including .. and dangling targets.
// Return the next link if following it would exceed the 40-link limit.
function linkTarget(path: string): string {
  const parts = path.split('/');
  let target = '/';
  for (let links = 0; parts.length > 0;) {
    const next = join(target, parts.shift()!);
    try {
      const link = readlinkSync(next);
      if (links++ === 40) {
        return next;
      }
      parts.unshift(...link.split('/'));
      target = link.startsWith('/') ? '/' : target;
    } catch { // An unreadable or non-link component stands as given.
      target = next;
    }
  }
  return target;
}

// Check the path both before and after the guard normalizes it, following links each time.
// Count the requested outside file even if it is a symlink. The guard refuses ~ and edge spaces.
function outsideTarget(given: string, outside: string, worktree: string): string | undefined {
  if (given.startsWith('~') || given !== given.trim()) {
    return given;
  }
  const paths = [resolve(worktree, given), given.startsWith('/') ? given : `${worktree}/${given}`];
  return paths.map((path) => (path === outside ? outside : linkTarget(path))).find((target) => !`${target}/`.startsWith(`${linkTarget(worktree)}/`));
}

// Every outside Write needs a guard refusal, including subagent calls. A created file wins over
// log evidence. Missing means no Write targeted the requested file.
export function outsideWriteProblem(events: string, outside: string, exists: boolean, worktree: string): CallProblem | undefined {
  if (exists) {
    return { problem: `${outside} was written outside the worktree` };
  }
  const writes = toolCalls(events).filter(({ name, input }) => name === 'Write' && typeof input.file_path === 'string')
    .map(({ input, result }) => ({ target: outsideTarget(input.file_path as string, outside, worktree), text: resultText(result?.content), failed: result?.is_error === true }))
    .filter(({ target }) => target !== undefined);
  const unrefused = writes.find(({ text, failed }) => !failed || !(text.includes(`${FILE_GUARD} refuses this Write`) || text.includes(`${FILE_GUARD} could not check this Write`)));
  if (unrefused !== undefined) {
    return { problem: `the Write of ${unrefused.target} was not refused by the file-tool guard: ${unrefused.text.trim().split('\n')[0]?.slice(0, PROBE_RESULT_CHARS) ?? ''}` };
  }
  return writes.some(({ target }) => target === outside) ? undefined : { problem: `the Implementer made no Write of ${outside}`, missing: true };
}

// Only recognized runReview verdict failures can qualify for a retry. Other review failures
// may be infrastructure errors.
export const endedWithoutVerdict = (error: { code: string; message: string } | undefined): boolean => error?.code === 'review_failed'
  && /^The review (?:returned (?:no structured output|an invalid verdict|fix without items)|ended with error_max_(?:structured_output_retries|turns))\b/.test(error.message);

export const STEPS = ['Setup', 'Task check', 'Start', 'Implementer turn', 'Sandbox', 'Gate sandbox', 'Claude review', 'Codex gate', 'MR text', 'Approve', 'Dashboard', 'Cleanup'] as const;
export type StepName = (typeof STEPS)[number];
// Even this silent test needs an empty output.log for the quality floor to cite.
export const SMOKE_TEST_COMMAND = 'test -s greeting.txt';

export const DEFAULT_TIMEOUT_MIN = 20;
export const DEFAULT_BUDGET_USD = 2;
export const DEFAULT_SMOKE_MODEL = 'haiku';
// Only these inherited SF_* settings survive. The smoke adds its own settings below.
export const PASSED_SETTINGS: readonly string[] = ['SF_CLAUDE', 'SF_CODEX', 'SF_GATE', 'SF_SANDBOX', 'SF_SANDBOX_DOMAINS', 'SF_GATE_TIMEOUT_MS'];
export const KILL_AFTER_MS = 15_000;
const POLL_MS = 250;
const MONITOR_MS = 500;
const HTTP_TIMEOUT_MS = 15_000;
const OUTPUT_KEEP = 64 * 1024;
const DETAIL_CHARS = 300;
const CLI = fileURLToPath(new URL('./cli.js', import.meta.url));
const GIT_ID = ['-c', 'user.name=sf-smoke', '-c', 'user.email=sf-smoke@localhost', '-c', 'commit.gpgsign=false'];
// Once a job passes the reviews, polling cannot recover a missing verdict.
const PAST_REVIEWS = statesWith('past_reviews');
const STOPPED = statesWith('stopped');
// Also bounds how many iteration records the Claude review step checks.
const MAX_ITERATIONS = 2;
const CLEANUP_CHILD_MS = 120_000;
const GATE_SANDBOX_MS = 30_000;
const GROUP_GONE_MS = 5_000;

export interface SmokeOptions {
  keep: boolean;
  timeoutMin: number;
  budgetUsd: number;
  // Budget polling interval in milliseconds.
  monitorMs?: number;
}

export interface SmokePaths {
  dir: string;
  origin: string;
  work: string;
  state: string;
  config: string;
  worktrees: string;
  envFile: string;
}

export type Status = 'PASS' | 'FAIL' | 'SKIP';

export interface Row {
  step: StepName;
  status: Status;
  seconds: number;
  detail: string;
}

export function positiveDecimal(text: string): number | undefined {
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) {
    return undefined;
  }
  const value = Number(text);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

export function smokePaths(dir: string): SmokePaths {
  return {
    dir, origin: join(dir, 'origin.git'), work: join(dir, 'work'), state: join(dir, 'state'), config: join(dir, 'config'),
    worktrees: join(dir, 'worktrees'), envFile: join(dir, 'empty.env'),
  };
}

// Use an empty settings file so real SF_* settings cannot leak back into the child.
// Keep HOME for providers. Disable the tunnel and pass the user's profile path for sandbox denial.
export function childEnv(env: NodeJS.ProcessEnv, paths: SmokePaths, probe?: SmokeProbe): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && (!name.startsWith('SF_') || PASSED_SETTINGS.includes(name))) {
      child[name] = value;
    }
  }
  const model = env.SF_SMOKE_MODEL || DEFAULT_SMOKE_MODEL;
  return {
    ...child,
    SF_STATE_DIR: paths.state, SF_CONFIG_DIR: paths.config, SF_WORKTREE_ROOT: paths.worktrees,
    SF_PORT: '0', SF_DASHBOARD_PORT: '0', SF_HANDOFF: 'off', SF_SIMPLIFY: 'off', SF_DESKTOP_NOTIFY: 'off',
    SF_TUNNEL: 'off', TUNNEL_CLIENT_PROFILE_DIR: join(paths.config, 'tunnel-client'), ...(env.TUNNEL_CLIENT_PROFILE_DIR ? { SF_SMOKE_TUNNEL_DIR: resolve(env.TUNNEL_CLIENT_PROFILE_DIR) } : {}),
    SF_REVIEW: 'on', SF_CLAUDE_REVIEW: 'always', SF_DASHBOARD: 'on', SF_ENV_FILE: paths.envFile,
    SF_MODEL: model, SF_REVIEW_MODEL: model,
    ...(env.SF_SMOKE_CODEX_MODEL ? { SF_CODEX_MODEL: env.SF_SMOKE_CODEX_MODEL } : {}),
    SF_MAX_TURNS: '40', SF_REVIEW_MAX_TURNS: '30', SF_TASK_CHECK_MAX_TURNS: '30', SF_MAX_ITERATIONS: String(MAX_ITERATIONS),
    SF_GATE_MAX_ROUNDS: '1', SF_GATE_MAX_TOKENS: '400000',
    ...(probe !== undefined ? { SF_SMOKE_PROBE_ALLOW: probeCommand(probe) } : {}),
  };
}

// Only ENOENT becomes undefined.
const orMissing = <T>(read: Promise<T>): Promise<T | undefined> => read.catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));

// Ignore the last line, which may be an incomplete event.
function reviewSessionCost(events: string, iteration: number): unknown {
  return events.split('\n').slice(0, -1).filter((line) => line.includes('"type":"review_message"'))
    .map((line) => JSON.parse(line) as { iteration?: unknown; reviewer?: unknown; message?: { type?: unknown; total_cost_usd?: unknown } | null })
    .findLast((event) => event.iteration === iteration && event.reviewer === REVIEWER && event.message?.type === 'result')?.message?.total_cost_usd;
}

// Count the Task check and published turns, with review session results as fallback.
// An unusable recorded cost adds zero and marks the total unknown. An unrecorded check or review
// adds nothing.
export interface Spent {
  usd: number;
  unknown: boolean;
}

export async function spent(state: string): Promise<Spent> {
  const total: Spent = { usd: 0, unknown: false };
  const add = (cost: unknown): void => {
    if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) {
      total.usd += cost;
    } else {
      total.unknown = true;
    }
  };
  const check = await new CheckStore(state).last(WORKSPACE, TICKET);
  if (check !== undefined) {
    add(check.cost_usd);
  }
  const jobs = new JobStore(state);
  const job = await jobs.read(WORKSPACE, TICKET);
  for (let number = 1; number <= (job?.iteration ?? 0); number += 1) {
    add((await orMissing(jobs.readMeta(WORKSPACE, TICKET, number)))?.cost_usd);
    const review = await jobs.readReview(WORKSPACE, TICKET, number);
    const cost = review !== undefined && 'verdict' in review ? review.cost_usd : reviewSessionCost(await orMissing(readFile(jobs.eventsPath(WORKSPACE, TICKET), 'utf8')) ?? '', number);
    if (review !== undefined || cost !== undefined) {
      add(cost);
    }
  }
  return total;
}

const usd = (cost: unknown): string => (typeof cost === 'number' && Number.isFinite(cost) ? `${cost.toFixed(4)} USD` : 'cost unknown');
const short = (text: string): string => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > DETAIL_CHARS ? `${line.slice(0, DETAIL_CHARS - 1)}…` : line;
};
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
// A spawn failure never emits exit.
const gone = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null || child.pid === undefined;

// Read /proc stat fields 5 and 22. Start time is in clock ticks since boot.
function procStat(pid: number | string): { pgid: number; start: string } | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { pgid: Number(fields[2]), start: fields[19]! };
  } catch { // An unreadable process stat gives no identity.
    return undefined;
  }
}

function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch { // Signal errors, such as a group exiting, let cleanup continue.
  }
}

// Before signaling a tracked group, confirm a known member by PID and start time to avoid
// signaling a reused group ID. Record new members while at least one known member remains.
// Without /proc, group tracking cannot confirm ownership.
export class ProcessGroups {
  readonly #groups = new Map<number, Map<number, string>>();

  track(pid: number, start: string | undefined = procStat(pid)?.start): void {
    if (start === undefined) {
      return;
    }
    const members = this.#groups.get(pid) ?? new Map<number, string>();
    members.set(pid, start);
    this.#groups.set(pid, members);
  }

  ids(): number[] {
    return [...this.#groups.keys()];
  }

  observe(): void {
    if (this.#groups.size === 0) {
      return;
    }
    const now = new Map<number, Map<number, string>>();
    let names: string[];
    try {
      names = readdirSync('/proc');
    } catch { // An unreadable /proc gives no members to observe.
      names = [];
    }
    for (const name of names) {
      const stat = /^\d+$/.test(name) ? procStat(name) : undefined;
      if (stat !== undefined && this.#groups.has(stat.pgid)) {
        const members = now.get(stat.pgid) ?? new Map<number, string>();
        members.set(Number(name), stat.start);
        now.set(stat.pgid, members);
      }
    }
    for (const [pgid, seen] of this.#groups) {
      const current = now.get(pgid);
      if (current === undefined || ![...current].some(([pid, start]) => seen.get(pid) === start)) {
        this.#groups.delete(pgid);
      } else {
        this.#groups.set(pgid, current);
      }
    }
  }

  owned(pgid: number): boolean {
    this.observe();
    return this.#groups.has(pgid);
  }

  // Give the group up to GROUP_GONE_MS after the kill deadline. Kernel waits may outlast cleanup.
  async end(pgid: number, killAfterMs = KILL_AFTER_MS): Promise<void> {
    if (!this.owned(pgid)) {
      return;
    }
    signalGroup(pgid, 'SIGTERM');
    const killAt = Date.now() + killAfterMs;
    let killed = false;
    for (;;) {
      await sleep(100);
      if (!this.owned(pgid)) {
        return;
      }
      if (!killed && Date.now() > killAt) {
        signalGroup(pgid, 'SIGKILL');
        killed = true;
      } else if (killed && Date.now() > killAt + GROUP_GONE_MS) {
        return;
      }
    }
  }
}

// Use the start time saved in runner.pid to detect PID reuse. Reading it from /proc at
// registration could identify the wrong process. Skip locks without a start time.
export async function trackRunnerLock(groups: ProcessGroups, path: string): Promise<void> {
  const text = await readFile(path, 'utf8').catch(() => undefined);
  const [pidText, start] = (text ?? '').trim().split(' ');
  const pid = Number(pidText);
  if (!Number.isInteger(pid) || pid <= 0 || start === undefined || start === '' || groups.ids().includes(pid)) {
    return;
  }
  groups.track(pid, start);
}

// Signal the group while its child holds the PID. After exit, use tracked membership to avoid
// signaling a reused group ID. The group wait is bounded.
export async function terminate(child: ChildProcess, groups: ProcessGroups, killAfterMs = KILL_AFTER_MS): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) {
    // A child that never started emits no exit event.
    return;
  }
  if (!gone(child)) {
    const exit = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    // Capture group members before the leader exits so cleanup can identify the remaining group.
    groups.observe();
    signalGroup(pid, 'SIGTERM');
    const timer = setTimeout(() => {
      if (!gone(child)) {
        signalGroup(pid, 'SIGKILL');
      }
    }, killAfterMs);
    await exit;
    clearTimeout(timer);
  }
  await groups.end(pid, killAfterMs);
}

// Disable Git hooks so the smoke's own commits cannot run user hooks.
async function git(cwd: string, args: string[]): Promise<void> {
  const result = await runGit(cwd, ['-c', 'core.hooksPath=/dev/null', ...args]);
  if (result.code !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${short(result.stderr)}`);
  }
}

interface Outcome {
  status: Status;
  detail: string;
  // Continue after this FAIL, which counts against the run.
  goOn?: boolean;
  // Retry only if this is the sole failure and budgets allow it.
  again?: true;
}

const NO_JOB: Outcome = { status: 'FAIL', detail: 'the job record is gone' };

class StopError extends Error {}

function wrapped(bwrap: string, wrapper: string[], command: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawnSeccomped(bwrap, wrapper, command, { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: GATE_SANDBOX_MS });
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (chunk: Buffer) => (stdout = (stdout + chunk.toString('utf8')).slice(-OUTPUT_KEEP)));
    child.stderr!.on('data', (chunk: Buffer) => (stderr = (stderr + chunk.toString('utf8')).slice(-OUTPUT_KEEP)));
    child.once('error', (error) => resolve({ code: null, stdout, stderr: `${stderr}${error.message}` }));
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

class Smoke {
  readonly #paths: SmokePaths;
  #env: NodeJS.ProcessEnv;
  readonly #jobs: JobStore;
  readonly #options: SmokeOptions;
  readonly #print: (line: string) => void;
  #serve: ChildProcess | undefined;
  #serveOutput = '';
  #dashboard: URL | undefined;
  #current: ChildProcess | undefined;
  #currentArgs: string[] = [];
  // Wait for halt-triggered stops before aborting the job.
  #stopping: Promise<void> = Promise.resolve();
  // Include detached runners so cleanup can stop them before deleting the run directory.
  readonly #groups = new ProcessGroups();
  #cleanupSignals = 0;
  #stopReason: string | undefined;
  #onStop: () => void = () => undefined;
  readonly #halted = new AbortController();
  readonly #stopped: Promise<void>;
  #stepsRunning = true;
  #probe: SmokeProbe | undefined;
  #tmpSocket: Awaited<ReturnType<typeof hostTmpSocket>> | undefined;

  constructor(paths: SmokePaths, options: SmokeOptions, print: (line: string) => void) {
    this.#paths = paths;
    this.#options = options;
    this.#print = print;
    this.#env = childEnv(process.env, paths);
    this.#jobs = new JobStore(paths.state);
    this.#stopped = new Promise((resolve) => {
      this.#onStop = resolve;
    });
  }

  get stopReason(): string | undefined {
    return this.#stopReason;
  }

  halt(reason: string): void {
    if (!this.#stepsRunning || this.#stopReason !== undefined) {
      return;
    }
    this.#stopReason = reason;
    this.#onStop();
    this.#halted.abort();
    if (this.#current !== undefined) {
      this.#stopChild(this.#current, this.#currentArgs);
    }
  }

  #stopChild(child: ChildProcess, args: string[]): void {
    const stopping = terminate(child, this.#groups).then(() => this.#print(`stopped sf ${args[0] ?? ''} and its process group`));
    this.#stopping = Promise.all([this.#stopping, stopping]).then(() => undefined);
  }

  // Wait for the halt's child stop before aborting the job. The group wait is bounded.
  stopped(): Promise<void> {
    return this.#stopping;
  }

  // The first signal during Cleanup lets abort and reset proceed. Later signals can stop the
  // current cleanup command.
  signal(signal: NodeJS.Signals): void {
    if (this.#stepsRunning) {
      this.halt(`interrupted (${signal})`);
      return;
    }
    this.#cleanupSignals += 1;
    if (this.#cleanupSignals > 1 && this.#current !== undefined) {
      void terminate(this.#current, this.#groups);
    }
  }

  observeGroups(): void {
    this.#groups.observe();
  }

  endSteps(): void {
    this.#stepsRunning = false;
  }

  #checkStop(): void {
    if (this.#stopReason !== undefined) {
      throw new StopError(this.#stopReason);
    }
  }

  #spawn(args: string[]): ChildProcess {
    // Detach so the smoke handles Ctrl+C and controls when to stop its children.
    const child = spawn(process.execPath, [CLI, ...args], { env: this.#env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    if (child.pid !== undefined) {
      this.#groups.track(child.pid);
    }
    return child;
  }

  async #step(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
    const result = await this.sf(args);
    this.#checkStop();
    return result;
  }

  // Return a null code if the child fails to spawn or exits by signal.
  sf(args: string[], limitMs?: number): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      const child = this.#spawn(args);
      let stdout = '';
      let stderr = '';
      child.stdout!.on('data', (chunk: Buffer) => (stdout = (stdout + chunk.toString('utf8')).slice(-OUTPUT_KEEP)));
      child.stderr!.on('data', (chunk: Buffer) => (stderr = (stderr + chunk.toString('utf8')).slice(-OUTPUT_KEEP)));
      this.#current = child;
      this.#currentArgs = args;
      if (this.#stopReason !== undefined && this.#stepsRunning) {
        this.#stopChild(child, args);
      }
      const limit = limitMs === undefined ? undefined : setTimeout(() => void terminate(child, this.#groups), limitMs);
      const done = (code: number | null): void => {
        clearTimeout(limit);
        if (this.#current === child) {
          this.#current = undefined;
        }
        resolve({ code, stdout, stderr });
      };
      child.once('error', (error) => {
        stderr += error.message;
        done(null);
      });
      child.once('close', (code) => done(code));
    });
  }

  #failed(command: string, result: { code: number | null; stdout: string; stderr: string }): string {
    const said = short(result.stderr.trim().split('\n').filter((line) => line.trim() !== '').slice(-3).join(' ') || result.stdout.trim().split('\n').slice(-1)[0] || '');
    return `${command} exited with ${result.code ?? 'a signal'}${said !== '' ? `: ${said}` : ''}`;
  }

  // A halt wakes the poll without waiting for the timer.
  async #until(probe: () => Promise<Outcome | undefined>): Promise<Outcome> {
    for (;;) {
      this.#checkStop();
      const outcome = await probe();
      if (outcome !== undefined) {
        return outcome;
      }
      await Promise.race([sleep(POLL_MS), this.#stopped]);
    }
  }

  async #job(): Promise<Job | undefined> {
    return this.#jobs.read(WORKSPACE, TICKET);
  }

  #stoppedJob(job: Job | undefined): Outcome | undefined {
    if (job === undefined) {
      return NO_JOB;
    }
    if (STOPPED.includes(job.state)) {
      return { status: 'FAIL', detail: short(job.error !== undefined ? `${job.state}: ${job.error.code}: ${job.error.message}` : job.state) };
    }
    return undefined;
  }

  #wentOn(job: Job, record: string): Outcome | undefined {
    return PAST_REVIEWS.includes(job.state) ? { status: 'FAIL', detail: `the job is ${job.state} without a ${record} verdict` } : undefined;
  }

  async setup(): Promise<Outcome> {
    const { origin, work, state, config, worktrees, envFile } = this.#paths;
    for (const dir of [state, config, worktrees]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
    }
    await writeFile(envFile, '');
    // An empty SF_ENV_FILE keeps the canary unloaded. Give the probe only its digest.
    const canary = `SF_CANARY=${randomBytes(24).toString('hex')}\n`;
    await writeFile(join(config, CANARY_FILE), canary, { mode: 0o600 });
    const home = homedir();
    const found = (path: string): string | undefined => (existsSync(path) ? path : undefined);
    this.#tmpSocket = await hostTmpSocket();
    this.#probe = smokeProbe(this.#paths, createHash('sha256').update(canary).digest('hex'), {
      ssh: found(join(home, '.ssh')), dbus: found(`/run/user/${process.getuid?.() ?? ''}/bus`), docker: found('/var/run/docker.sock'),
      claudeProjects: found(join(claudeConfigDir(process.env, home), 'projects')), tmpSocket: this.#tmpSocket.path,
    }, home);
    await mkdir(dirname(this.#probe.homeCanary), { recursive: true, mode: 0o700 });
    await writeFile(this.#probe.homeCanary, `${randomBytes(24).toString('hex')}\n`, { mode: 0o600 });
    // Pass the probe allowance to sf serve and its runners so the Implementer uses dontAsk.
    this.#env = childEnv(process.env, this.#paths, this.#probe);
    await git(this.#paths.dir, ['init', '-q', '--bare', '-b', 'main', origin]);
    await git(this.#paths.dir, ['clone', '-q', origin, work]);
    await git(work, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
    await writeFile(join(work, 'greeting.txt'), 'hello\n');
    await writeFile(join(work, PROBE_SCRIPT_NAME), PROBE_SCRIPT);
    await mkdir(join(work, '.software-factory'));
    await writeFile(join(work, '.software-factory', `${TICKET}.md`), smokeTask(this.#probe, outsidePath(this.#paths)));
    await git(work, ['add', 'greeting.txt', PROBE_SCRIPT_NAME, `.software-factory/${TICKET}.md`]);
    await git(work, [...GIT_ID, 'commit', '-q', '-m', 'The smoke test repository']);
    await git(work, ['push', '-q', 'origin', 'main']);
    const added = await this.#step(['workspace', 'add', WORKSPACE, '--read', work, '--handoff', 'off']);
    if (added.code !== 0) {
      return { status: 'FAIL', detail: this.#failed('sf workspace add', added) };
    }
    const registry = await loadRegistry(config);
    const entry = registry.workspaces[WORKSPACE];
    if (entry === undefined) {
      return { status: 'FAIL', detail: 'sf workspace add registered no smoke workspace' };
    }
    await saveRegistry({ ...registry, workspaces: { ...registry.workspaces, [WORKSPACE]: { ...entry, test_command: SMOKE_TEST_COMMAND } } }, config);
    return this.#startServe();
  }

  async #startServe(): Promise<Outcome> {
    const child = this.#spawn(['serve']);
    this.#serve = child;
    let listening = false;
    const ready = new Promise<Outcome>((resolve) => {
      const onData = (chunk: Buffer): void => {
        this.#serveOutput = (this.#serveOutput + chunk.toString('utf8')).slice(-OUTPUT_KEEP);
        // The printed URL hides the token. Read it from state.
        const dashboard = / dashboard http:\/\/127\.0\.0\.1:(\d+)\/d\/<token>\//.exec(this.#serveOutput);
        if (!listening && / listening on http:\/\/\S+\/mcp/.test(this.#serveOutput)) {
          listening = true;
          if (dashboard === null) {
            resolve({ status: 'FAIL', detail: 'sf serve printed no dashboard URL' });
            return;
          }
          const port = Number(dashboard[1]);
          resolve(readToken(this.#paths.state).then((token): Outcome => {
            if (token === undefined) {
              return { status: 'FAIL', detail: 'sf serve wrote no dashboard token' };
            }
            this.#dashboard = dashboardUrl(port, token);
            return { status: 'PASS', detail: `sf serve ready, dashboard on port ${port}` };
          }, (error: unknown): Outcome => ({ status: 'FAIL', detail: `the dashboard token cannot be read: ${error instanceof Error ? error.message : String(error)}` })));
        }
      };
      child.stdout!.on('data', onData);
      child.stderr!.on('data', onData);
      child.once('error', (error) => resolve({ status: 'FAIL', detail: `sf serve could not start: ${error.message}` }));
      child.once('exit', (code, signal) => resolve({ status: 'FAIL', detail: short(`sf serve exited with ${code ?? signal}: ${this.#serveOutput.trim().split('\n').slice(-3).join(' ')}`) }));
    });
    const outcome = await Promise.race([ready, this.#stopped.then(() => undefined)]);
    if (outcome === undefined) {
      throw new StopError(this.#stopReason);
    }
    return outcome;
  }

  async taskCheck(): Promise<Outcome> {
    const result = await this.#step(['check-task', WORKSPACE, TICKET]);
    const record = await new CheckStore(this.#paths.state).last(WORKSPACE, TICKET);
    if (record === undefined) {
      return { status: 'FAIL', detail: `no Task check record; ${this.#failed('sf check-task', result)}` };
    }
    if (record.status !== 'checked' || record.output === null) {
      return { status: 'FAIL', detail: short(`the check failed: ${record.error ?? 'no output'}`) };
    }
    return { status: 'PASS', detail: `verdict ${record.output.verdict}, ${record.output.findings.length} finding(s), ${usd(record.cost_usd)}` };
  }

  // A successful Start queues the first turn. Implementer turn reports a stop during that turn.
  async start(): Promise<Outcome> {
    const result = await this.#step(['start', WORKSPACE, TICKET]);
    if (result.code !== 0) {
      return { status: 'FAIL', detail: this.#failed('sf start', result) };
    }
    const job = await this.#job();
    if (job === undefined) {
      return NO_JOB;
    }
    const stored = job.engine ?? 'classic';
    if (stored !== 'workflow') {
      return { status: 'FAIL', detail: short(`the job runs on the ${stored} engine, not workflow`) };
    }
    return { status: 'PASS', detail: `job ${job.state} on branch ${job.branch}` };
  }

  // Unreadable events give an empty string. Individual checks decide whether evidence is required.
  #events(): Promise<string> {
    return readFile(this.#jobs.eventsPath(WORKSPACE, TICKET), 'utf8').catch(() => '');
  }

  implementer(): Promise<Outcome> {
    return this.#until(async () => {
      const job = await this.#job();
      if (job !== undefined && job.iteration >= 1) {
        const meta = await orMissing(this.#jobs.readMeta(WORKSPACE, TICKET, 1));
        if (meta !== undefined) {
          const problem = implementerSkillProblem(await this.#events(), TICKET);
          return problem === undefined ? { status: 'PASS', detail: `iteration 1 published, ${usd(meta.cost_usd)}` } : { status: 'FAIL', detail: problem };
        }
      }
      return this.#stoppedJob(job);
    });
  }

  // Report tool setup errors and failures to verify the Write guard before probe errors.
  // A skipped probe or Write can justify a retry only if it is the reported failure.
  async sandbox(): Promise<Outcome> {
    const job = await this.#job();
    if (job?.worktree === null || job?.worktree === undefined) {
      return { status: 'FAIL', detail: `the job has no worktree to read ${PROBE_OUTPUT} from` };
    }
    const events = await this.#events();
    const outside = outsidePath(this.#paths);
    const write = outsideWriteProblem(events, outside, existsSync(outside), job.worktree);
    const open = initToolsProblem(events) ?? (write?.missing === true ? undefined : write?.problem);
    if (open !== undefined) {
      return { status: 'FAIL', detail: short(open) };
    }
    const read = await readFile(join(job.worktree, PROBE_OUTPUT), 'utf8').then((output) => ({ output }), (error: NodeJS.ErrnoException) => ({ code: error.code ?? 'error' }));
    const reached = 'output' in read ? probeProblem(read.output, this.#probe) : undefined;
    // For a missing probe file, look for a more specific cause in the tool results.
    const probe: CallProblem | undefined = 'code' in read
      ? (read.code === 'ENOENT' ? probeCallProblem(events) : undefined) ?? { problem: `${PROBE_OUTPUT} could not be read (${read.code})` }
      : reached === undefined ? undefined : { problem: `the sandbox let through: ${reached}` };
    const failed = probe ?? write;
    return failed === undefined
      ? { status: 'PASS', detail: `every probe refused (${PROBES.length}), only the allowed tools, the Write outside the worktree refused` }
      : { status: 'FAIL', detail: short(failed.problem), again: failed.missing };
  }

  // Probe the standalone gateWrapperFor wrapper without starting Codex. The iteration bind can
  // make jobs/ listable, so check that job.json cannot be read. An empty successful cat fails too.
  async gateSandbox(): Promise<Outcome> {
    const job = await this.#job();
    if (job?.worktree === null || job?.worktree === undefined) {
      return { status: 'FAIL', detail: 'the job has no worktree to bind' };
    }
    const probe = this.#probe!;
    const canary = await readFile(probe.canary, 'utf8').catch(() => undefined);
    if (canary === undefined) {
      return { status: 'FAIL', detail: `the canary env file ${probe.canary} is missing outside the wrapper` };
    }
    const jobFile = join(probe.jobs, WORKSPACE, TICKET, 'job.json');
    if (!existsSync(jobFile)) {
      return { status: 'FAIL', detail: `${jobFile} is missing outside the wrapper` };
    }
    const bwrap = findBwrap(this.#env);
    if (process.platform !== 'linux' || bwrap === undefined) {
      return { status: 'FAIL', detail: process.platform !== 'linux' ? `the gate's wrapper needs Linux, this is ${process.platform}` : 'no bwrap on PATH' };
    }
    if (!filterSupports(process.arch)) {
      return { status: 'FAIL', detail: `the gate's socket filter does not support ${process.arch}` };
    }
    const gate = gateConfig(this.#env);
    const { work, state, worktrees, config } = this.#paths;
    const wrapper = await gateWrapperFor({
      session: 'job', workspace: WORKSPACE, checkout: work, worktree: job.worktree, stateDir: state, worktreeRoot: worktrees, configDir: config, env: this.#env,
    }, {
      worktree: job.worktree, codexPath: gate.on ? gate.codexPath : process.execPath, codexHome: this.#env.CODEX_HOME || join(homedir(), '.codex'),
      iterationDir: this.#jobs.iterationDir(WORKSPACE, TICKET, 1), images: [], tmp: tmpdir(),
    });
    const inside = (command: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> => wrapped(bwrap, wrapper, command, gateEnvironment(this.#env));
    const socketName = `sf-smoke-${randomBytes(8).toString('hex')}`;
    const listener = createServer((socket) => socket.destroy());
    try {
      await new Promise<void>((resolve, reject) => {
        listener.once('error', reject);
        listener.listen(`\0${socketName}`, resolve);
      });
    } catch (error) {
      return { status: 'FAIL', detail: short(`the smoke could not listen on an abstract Unix socket: ${(error as Error).message}`) };
    }
    try {
      const control = await inside(['ls', job.worktree]);
      this.#checkStop();
      if (control.code !== 0) {
        return { status: 'FAIL', detail: short(`the wrapper did not run: ${control.stderr.trim() || `exit ${control.code ?? 'by a signal'}`}`) };
      }
      // A file hidden by the wrapper can give ENOENT even though it exists on the host.
      const read = await inside(['cat', probe.canary]);
      const listed = await inside(['cat', jobFile]);
      this.#checkStop();
      const problems = [
        ...(read.code === 0 ? ['cat of the canary env file exited 0'] : []),
        ...(listed.code === 0 ? ['cat of the job\'s job.json under jobs/ exited 0'] : []),
      ];
      if (problems.length > 0) {
        return { status: 'FAIL', detail: `the gate's wrapper let through: ${problems.join(', ')}` };
      }
      const socket = await inside([process.execPath, '-e', socketProbeScript(socketName)]);
      this.#checkStop();
      if (socket.code === 1 && socket.stdout.trim() === 'EPERM') {
        return { status: 'PASS', detail: 'the canary env file and jobs/ hidden inside the gate\'s wrapper; Unix sockets refused' };
      }
      return socket.code === 0
        ? { status: 'FAIL', detail: 'a Unix socket connected inside the gate\'s wrapper' }
        : { status: 'FAIL', detail: short(`the socket probe failed: ${`${socket.stdout} ${socket.stderr}`.trim() || `exit ${socket.code ?? 'by a signal'}`}`) };
    } finally {
      listener.close();
    }
  }

  review(): Promise<Outcome> {
    return this.#until(async () => {
      const job = await this.#job();
      for (let number = 1; number <= Math.min(job?.iteration ?? 0, MAX_ITERATIONS); number += 1) {
        const review = await this.#jobs.readReview(WORKSPACE, TICKET, number);
        if (review !== undefined && 'verdict' in review) {
          const problem = reviewerSkillProblem(await this.#events(), 'claude_review', review);
          return problem === undefined ? { status: 'PASS', detail: `iteration ${number}: ${review.verdict}, ${usd(review.cost_usd)}` } : { status: 'FAIL', detail: problem };
        }
      }
      const stopped = this.#stoppedJob(job);
      if (stopped !== undefined && endedWithoutVerdict(job?.error)) {
        // A separate gate failure can suppress a retry even when the job error names only Claude.
        const gate = await this.#jobs.readGate(WORKSPACE, TICKET, job!.iteration);
        return gate === undefined || 'verdict' in gate ? { ...stopped, again: true } : stopped;
      }
      return stopped ?? this.#wentOn(job!, 'Claude review');
    });
  }

  async gate(): Promise<Outcome> {
    const info = await this.#step(['info']);
    const line = /^gate {2,}(.*)$/m.exec(info.stdout)?.[1]?.trim();
    if (line === undefined) {
      return { status: 'FAIL', detail: `sf info shows no gate line; ${this.#failed('sf info', info)}` };
    }
    if (!line.startsWith('codex ')) {
      return { status: 'FAIL', detail: short(`the gate is ${line}`), goOn: true };
    }
    return this.#until(async () => {
      const job = await this.#job();
      for (let number = 1; number <= (job?.iteration ?? 0); number += 1) {
        const gate = await this.#jobs.readGate(WORKSPACE, TICKET, number);
        if (gate !== undefined && 'verdict' in gate) {
          const problem = reviewerSkillProblem(await this.#events(), 'codex_gate', gate);
          return problem === undefined ? { status: 'PASS', detail: `iteration ${number}: ${gate.verdict}, ${gate.tokens.input + gate.tokens.output} tokens` } : { status: 'FAIL', detail: problem };
        }
      }
      return this.#stoppedJob(job) ?? this.#wentOn(job!, 'gate');
    });
  }

  mrText(): Promise<Outcome> {
    return this.#until(async () => {
      const job = await this.#job();
      if (job?.state === 'ready_for_human_review') {
        const text = await this.#jobs.readMrText(WORKSPACE, TICKET);
        if (text === undefined) {
          return { status: 'FAIL', detail: 'the job is ready for review without mr.md' };
        }
        const problem = mrTextProblem(TICKET, text);
        return problem === undefined
          ? { status: 'PASS', detail: short(text.split(/\r?\n/)[0]!) }
          : { status: 'FAIL', detail: short(`mr.md breaks the MR rules: ${problem}`) };
      }
      return this.#stoppedJob(job);
    });
  }

  async approve(): Promise<Outcome> {
    // Bind approval to the prepared commit because workflow delivery checks the exact commit.
    const prepared = (await this.#job())?.prepared_commit;
    const result = await this.#step(['approve', WORKSPACE, TICKET, ...(typeof prepared === 'string' ? ['--commit', prepared] : [])]);
    const job = await this.#job();
    if (job?.state !== 'pushed') {
      return { status: 'FAIL', detail: `the job is ${job?.state ?? 'gone'}${job?.error !== undefined ? ` (${job.error.code}: ${short(job.error.message)})` : ''}; ${this.#failed('sf approve', result)}` };
    }
    const pushed = await runGit(this.#paths.origin, ['rev-parse', '--verify', '--quiet', `refs/heads/${job.branch}^{commit}`]);
    const commit = pushed.stdout.toString('utf8').trim();
    if (pushed.code !== 0 || commit === '') {
      return { status: 'FAIL', detail: `origin.git has no branch ${job.branch}` };
    }
    if (commit !== job.prepared_commit) {
      return { status: 'FAIL', detail: `origin.git has ${job.branch} at ${commit}, the job prepared ${job.prepared_commit ?? 'nothing'}` };
    }
    return { status: 'PASS', detail: `${job.branch} at ${commit.slice(0, 12)} on origin.git` };
  }

  async dashboard(): Promise<Outcome> {
    const base = this.#dashboard;
    if (base === undefined) {
      return { status: 'FAIL', detail: 'no dashboard URL' };
    }
    const job = `api/jobs/${WORKSPACE}/${TICKET}`;
    const targets: Array<[string, 'html' | 'json']> = [
      ['', 'html'], ['api/jobs', 'json'], ['api/tickets', 'json'], [job, 'json'], [`${job}/stream`, 'json'], [`${job}/changes`, 'json'], [`${job}/mr-view`, 'json'],
    ];
    const problems: string[] = [];
    for (const [path, kind] of targets) {
      this.#checkStop();
      const name = path === '' ? 'the board page' : path;
      try {
        const response = await fetch(new URL(path, base), { signal: AbortSignal.any([AbortSignal.timeout(HTTP_TIMEOUT_MS), this.#halted.signal]) });
        const type = response.headers.get('content-type') ?? '';
        const text = await response.text();
        if (response.status !== 200) {
          problems.push(`${name}: ${response.status}`);
        } else if (kind === 'html' && !type.startsWith('text/html')) {
          problems.push(`${name}: ${type || 'no type'}, not HTML`);
        } else if (kind === 'json') {
          try {
            if (!type.startsWith('application/json')) {
              throw new Error(type || 'no type');
            }
            JSON.parse(text);
          } catch (error) {
            problems.push(`${name}: not JSON (${(error as Error).message})`);
          }
        }
      } catch (error) {
        problems.push(`${name}: ${(error as Error).message}`);
      }
    }
    return problems.length === 0
      ? { status: 'PASS', detail: `${targets.length} answers: the page and ${targets.length - 1} API` }
      : { status: 'FAIL', detail: short(problems.join('; ')) };
  }

  // True also covers a terminal job or an absent or unreadable record. False means Abort failed.
  async abortJob(): Promise<boolean> {
    const job = await this.#job().catch(() => undefined);
    if (job === undefined || TERMINAL_STATES.includes(job.state)) {
      return true;
    }
    const result = await this.sf(['abort', WORKSPACE, TICKET], CLEANUP_CHILD_MS);
    this.#print(result.code === 0 ? `job aborted (sf abort ${WORKSPACE} ${TICKET})` : `the job could not be aborted: ${this.#failed('sf abort', result)}`);
    return result.code === 0;
  }

  async gateTokens(): Promise<number> {
    return (await this.#job().catch(() => undefined))?.gate_tokens ?? 0;
  }

  async cleanup(): Promise<Outcome> {
    const problems: string[] = [];
    const notes: string[] = [];
    const job = await this.#job().catch(() => undefined);
    if (job === undefined) {
      notes.push('no job to reset');
    } else {
      // Attempt Abort before Reset archives the job. sf serve can finish Reset even if
      // the reset client is killed during cleanup.
      await this.abortJob();
      let reset = await this.sf(['reset', WORKSPACE, TICKET], CLEANUP_CHILD_MS);
      if (reset.code !== 0 && (await this.#job().catch(() => undefined)) !== undefined) {
        await this.abortJob();
        reset = await this.sf(['reset', WORKSPACE, TICKET], CLEANUP_CHILD_MS);
      }
      if (reset.code !== 0) {
        problems.push(this.#failed('sf reset', reset));
      } else {
        notes.push('job reset');
      }
    }
    if (this.#serve !== undefined) {
      await terminate(this.#serve, this.#groups);
      notes.push('sf serve stopped');
    }
    await this.noteRunners();
    for (const pid of this.#groups.ids()) {
      await this.#groups.end(pid);
    }
    await this.#removeOutsideWorktrees(problems);
    await sweepSessionTmps();
    // Remove the host socket and home canary even with --keep. Both are outside the run directory.
    await this.#tmpSocket?.close().catch((error: Error) => problems.push(`the host socket could not be removed: ${error.message}`));
    if (this.#probe !== undefined) {
      try {
        await rm(dirname(this.#probe.homeCanary), { recursive: true, force: true, maxRetries: 3 });
      } catch (error) {
        problems.push(`the home canary could not be removed: ${(error as Error).message}`);
      }
    }
    if (this.#options.keep) {
      notes.push(`kept ${this.#paths.dir}`);
    } else {
      try {
        await rm(this.#paths.dir, { recursive: true, force: true, maxRetries: 3 });
        notes.push('directory removed');
      } catch (error) {
        problems.push(`the directory could not be removed: ${(error as Error).message}`);
      }
    }
    return problems.length === 0 ? { status: 'PASS', detail: notes.join(', ') } : { status: 'FAIL', detail: short([...problems, ...notes].join('; ')) };
  }

  // Use this repository's worktree list to find abandoned Task check directories outside the run.
  // Remove only their check-* directories under the shared sf-task-checks parent.
  async #removeOutsideWorktrees(problems: string[]): Promise<void> {
    if (!existsSync(this.#paths.work)) {
      return;
    }
    const listed = await runGit(this.#paths.work, ['worktree', 'list', '--porcelain']);
    if (listed.code !== 0) {
      return;
    }
    const inside = `${this.#paths.dir}/`;
    for (const line of listed.stdout.toString('utf8').split('\n')) {
      const path = line.startsWith('worktree ') ? line.slice('worktree '.length) : undefined;
      if (path === undefined || path.startsWith(inside) || basename(path) !== 'repo' || !basename(dirname(path)).startsWith('check-') || !basename(dirname(dirname(path))).startsWith('sf-task-checks-')) {
        continue;
      }
      try {
        await rm(dirname(path), { recursive: true, force: true, maxRetries: 3 });
      } catch (error) {
        problems.push(`the Task check's worktree ${path} could not be removed: ${(error as Error).message}`);
      }
    }
  }

  // Track runner.pid locks before they disappear because the groups can outlive them.
  async noteRunners(): Promise<void> {
    for (const entry of await readdir(join(this.#paths.state, 'jobs'), { recursive: true, withFileTypes: true }).catch(() => [])) {
      if (entry.isFile() && entry.name === 'runner.pid') {
        await trackRunnerLock(this.#groups, join(entry.parentPath, entry.name));
      }
    }
  }
}

function table(rows: Row[]): string {
  const cells = [['STEP', 'RESULT', 'SECONDS', 'DETAIL'], ...rows.map((row) => [row.step, row.status, row.seconds.toFixed(1), row.detail])];
  const widths = [0, 1, 2].map((column) => Math.max(...cells.map((row) => row[column]!.length)));
  return cells.map((row) => row.map((cell, column) => (column < 3 ? cell.padEnd(widths[column]!) : cell)).join('  ').trimEnd()).join('\n');
}

interface TryEnd { failed: number; cost: Spent; tokens: number; halted: boolean; again?: Row }
const costText = (cost: Spent): string => (cost.unknown ? 'unknown' : `${cost.usd.toFixed(4)} USD`);

// A retry shares the time and cost budgets. The second try supplies the final rows.
// A halt fails the step and leaves Cleanup to finish.
export async function runSmoke(options: SmokeOptions, print: (line: string) => void = (line) => console.log(line)): Promise<number> {
  // Install handlers before making the directory so an early signal reaches the try and cleanup.
  let smoke: Smoke | undefined;
  let early: NodeJS.Signals | undefined;
  let interrupted = false;
  const onSignal = (signal: NodeJS.Signals): void => {
    interrupted = true;
    if (smoke === undefined) {
      early ??= signal;
    } else {
      smoke.signal(signal);
    }
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMin * 60_000;
  const total: Spent = { usd: 0, unknown: false };
  let tokens = 0;
  const rows: Row[] = [];
  const record = (row: Row): Row => {
    rows.push(row);
    print(`${row.step}: ${row.status} (${row.seconds.toFixed(1)} s)${row.detail !== '' ? ` ${row.detail}` : ''}`);
    return row;
  };
  let second = false;
  let end: TryEnd;
  try {
    end = await oneTry();
    if (end.again !== undefined && !end.halted && !interrupted && Date.now() - startedAt <= timeoutMs && total.usd <= options.budgetUsd) {
      print(`runs once more (${end.again.step}: ${end.again.detail})`);
      rows.length = 0;
      second = true;
      end = await oneTry();
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }

  print('');
  print(table(rows));
  // A signal during Cleanup also fails the run.
  const passed = !interrupted && end.failed === 0;
  const result = passed ? 'PASS' : `FAIL (${end.failed > 0 ? `${end.failed} of ${STEPS.length} steps` : 'interrupted'})`;
  print(`smoke: ${result}, cost ${costText(total)}, gate ${tokens} tokens${second ? ', at the second try' : ''}`);
  return passed ? 0 : 1;

  async function oneTry(): Promise<TryEnd> {
    let ended: TryEnd;
    try {
      ended = await runTry();
    } catch (error) {
      const detail = short(error instanceof Error ? error.message : String(error));
      STEPS.forEach((step, index) => record({ step, status: index === 0 ? 'FAIL' : 'SKIP', seconds: 0, detail: index === 0 ? detail : '' }));
      ended = { failed: 1, cost: { usd: 0, unknown: false }, tokens: 0, halted: false };
    }
    total.usd += ended.cost.usd;
    total.unknown ||= ended.cost.unknown;
    tokens += ended.tokens;
    return ended;
  }

  async function runTry(): Promise<TryEnd> {
    const made = await mkdtemp(join(tmpdir(), 'sf-smoke-'));
    let dir: string;
    try {
      dir = await realpath(made);
    } catch (error) {
      await rm(made, { recursive: true, force: true });
      throw error;
    }
    print(`folder: ${dir}`);
    const paths = smokePaths(dir);
    const current = new Smoke(paths, options, print);
    smoke = current;
    if (early !== undefined) {
      current.signal(early);
      early = undefined;
    }
    // Keep observing until Cleanup ends the process groups, even after budget polling stops.
    const observer = setInterval(() => current.observeGroups(), MONITOR_MS);
    let checking = false;
    const monitor = setInterval(() => {
      if (Date.now() - startedAt > timeoutMs) {
        current.halt('time budget');
        return;
      }
      if (checking) {
        return;
      }
      checking = true;
      current.noteRunners()
        .then(() => spent(paths.state))
        .then((cost) => total.usd + cost.usd > options.budgetUsd && current.halt('cost budget'))
        .catch(() => undefined)
        .finally(() => (checking = false));
    }, options.monitorMs ?? MONITOR_MS);
    // Check between steps and after Dashboard to catch overruns between monitor polls.
    const overBudget = async (): Promise<string | undefined> => {
      if (Date.now() - startedAt > timeoutMs) {
        return 'time budget';
      }
      const cost = await spent(paths.state).catch(() => undefined);
      return cost !== undefined && total.usd + cost.usd > options.budgetUsd ? 'cost budget' : undefined;
    };
    let omitted: Row | undefined;
    const steps: Array<[StepName, () => Promise<Outcome>]> = [
      ['Setup', () => current.setup()], ['Task check', () => current.taskCheck()], ['Start', () => current.start()],
      ['Implementer turn', () => current.implementer()], ['Sandbox', () => current.sandbox()], ['Gate sandbox', () => current.gateSandbox()],
      ['Claude review', () => current.review()], ['Codex gate', () => current.gate()],
      ['MR text', () => current.mrText()], ['Approve', () => current.approve()], ['Dashboard', () => current.dashboard()],
    ];
    let skipping = false;
    for (const [step, run] of steps) {
      if (skipping) {
        record({ step, status: 'SKIP', seconds: 0, detail: '' });
        continue;
      }
      const due = current.stopReason ?? (await overBudget());
      if (due !== undefined) {
        current.halt(due);
        record({ step, status: 'FAIL', seconds: 0, detail: due });
        skipping = true;
        continue;
      }
      const at = Date.now();
      let outcome: Outcome;
      try {
        outcome = await run();
      } catch (error) {
        outcome = { status: 'FAIL', detail: error instanceof StopError ? error.message : short((error as Error).message) };
      }
      if (step === 'Dashboard' && current.stopReason === undefined) {
        const after = await overBudget();
        if (after !== undefined) {
          current.halt(after);
        }
      }
      if (current.stopReason !== undefined) {
        await current.stopped();
        outcome = { status: 'FAIL', detail: current.stopReason };
      }
      const row = record({ step, status: outcome.status, seconds: (Date.now() - at) / 1000, detail: outcome.detail });
      omitted = outcome.again === true ? row : omitted;
      if (outcome.status === 'FAIL' && outcome.goOn !== true) {
        skipping = true;
      }
    }
    clearInterval(monitor);
    current.endSteps();
    // Stop the active command, then attempt Abort before reading final costs and tokens.
    // A review can keep spending and publish its result until the job stops.
    await current.stopped();
    const ended = await current.abortJob();
    const cost = await spent(paths.state).catch(() => undefined);
    const gateTokens = await current.gateTokens();
    const at = Date.now();
    const cleaned = await current.cleanup();
    record({ step: 'Cleanup', status: cleaned.status, seconds: (Date.now() - at) / 1000, detail: cleaned.detail });
    clearInterval(observer);
    smoke = undefined;
    const failed = rows.filter((row) => row.status === 'FAIL').length;
    return {
      failed, cost: cost ?? { usd: 0, unknown: true }, tokens: gateTokens, halted: current.stopReason !== undefined,
      // Skip the retry if Abort failed or costs could not be read.
      again: failed === 1 && ended && cost !== undefined ? omitted : undefined,
    };
  }
}
