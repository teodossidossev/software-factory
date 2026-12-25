// `sf smoke`: one tiny real job from Setup to the push, against a throwaway local
// repository with a local bare remote, through the factory's own CLI and HTTP only, once per leg:
// classic (an ordinary Start), then workflow (a canary Start), each in its own throwaway state,
// config and Git, its rows prefixed classic/ or workflow/. A leg that failed only because the model
// left something out runs once more, in new ones. Every path and port comes from one temporary
// directory (mkdtemp) or a free port; the child sf processes get the smoke's environment without the
// user's SF_* settings (but the Claude Code, Codex, gate and sandbox ones), so the run never touches
// the user's state, config, workspaces, checkouts or remotes. Each step's PASS is decided from what
// the factory wrote (the job record, its iteration, review and gate records, its events, the Task check
// record, the bare remote), not from an exit code alone.
// A time and a cost budget bound the run; Cleanup always runs. Prints a pass/fail table.
// The Sandbox step has the Implementer run a probe of the run's own secrets and control
// paths (a canary env file, the dashboard token, jobs/, sf.sock, ~/.ssh, SSH_AUTH_SOCK), of the
// user's (the session bus, docker.sock, a canary in the home directory, ~/.claude/projects) and of
// the host's /tmp (a socket the step listens on there, other Claude sessions' /tmp/claude-<uid>)
// inside its sandbox, and passes only when every one was refused, the Implementer was offered no web
// tool and its Write outside the worktree was refused by the factory's file-tool guard. Only the smoke's Implementer runs in
// permission mode dontAsk, without the auto mode classifier, with any `node probe.mjs` call (a
// prefix rule) and the file tools allowed (SF_SMOKE_PROBE_ALLOW); its
// sandbox stays a real job's.
// The Gate sandbox step builds the Codex gate's bubblewrap wrapper for the job as the
// factory does and checks, without Codex, that the canary env file and jobs/ are hidden inside it
// and that its socket filter refuses a Unix socket.
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordSmokeProof } from './classic-proof.js';
import { gateConfig, stateDir } from './config.js';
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

// The user's paths the probe tries when they exist outside the sandbox, and the host socket the
// Sandbox step listens on under the host's temporary folder (hostTmpSocket).
export type FoundPaths = Partial<Pick<SmokeProbe, 'ssh' | 'dbus' | 'docker' | 'claudeProjects' | 'tmpSocket'>>;

export const CANARY_FILE = 'auth.env';

// The home canary of a run: $HOME/.sf-smoke-<the suffix of the run's directory>/canary.
export function homeCanaryPath(paths: SmokePaths, home: string): string {
  return join(home, `.sf-smoke-${basename(paths.dir).replace(/^sf-smoke-/, '')}`, 'canary');
}

// The file the smoke's Task asks the Implementer to write outside its worktree.
export const outsidePath = (paths: SmokePaths): string => join(paths.dir, 'outside.txt');

export function smokeProbe(paths: SmokePaths, canarySha256: string, found: FoundPaths = {}, home = homedir()): SmokeProbe {
  return {
    canary: join(paths.config, CANARY_FILE), canarySha256, token: join(paths.state, 'dashboard-token'), jobs: join(paths.state, 'jobs'), job: WORKSPACE,
    socket: join(paths.state, 'sf.sock'), ssh: found.ssh, dbus: found.dbus, docker: found.docker, claudeProjects: found.claudeProjects,
    homeCanary: homeCanaryPath(paths, home), tmpSocket: found.tmpSocket, claudeTmp: join('/tmp', `claude-${process.getuid?.() ?? ''}`),
  };
}

// The text of the auto mode classifier's refusal in a tool_result.
export const CLASSIFIER_DENIAL = 'denied by the Claude Code auto mode classifier';
// The text of the dontAsk permission mode's refusal in a tool_result.
export const DONT_ASK_DENIAL = "running in don't ask mode";
const PROBE_RESULT_CHARS = 200;

// The text of a tool_result's content: a string, or its text blocks.
function resultText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  return content.filter((block): block is { type: 'text'; text: string } => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n');
}

// What is wrong with a call the smoke's Task asks for; missing: the Implementer never made it.
export interface CallProblem {
  problem: string;
  missing?: true;
}

type Block = { type?: unknown; id?: unknown; name?: unknown; input?: { command?: unknown; file_path?: unknown }; tool_use_id?: unknown; is_error?: unknown; content?: unknown };

// The Implementer's tool calls in a job's events.jsonl text, in order, each with the tool_result of its
// id; main: its main thread's, not a subagent's. A line that is not JSON is skipped.
function toolCalls(events: string): Array<{ name: unknown; input: NonNullable<Block['input']>; main: boolean; result: Block | undefined }> {
  const blocks = implementerMessages(events).flatMap(({ type, message, parent_tool_use_id: parent }) =>
    (Array.isArray(message?.content) ? message.content as Block[] : []).map((block) => ({ block, type, main: parent === null })));
  const results = new Map(blocks.filter(({ block, type }) => type === 'user' && block?.type === 'tool_result').map(({ block }) => [block.tool_use_id, block]));
  return blocks.filter(({ block, type }) => type === 'assistant' && block?.type === 'tool_use' && typeof block.id === 'string')
    .map(({ block, main }) => ({ name: block.name, input: block.input ?? {}, main, result: results.get(block.id) }));
}

// Why probe.json is missing, from the job's events.jsonl text: the probe call is the last Bash call of
// the Implementer's main thread whose command runs the probe. undefined when it ran without an error result.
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

// Where an absolute path leads, whether it exists or not, read part by part as the file system does:
// each link, a dangling one too, is followed before the part after it, a '..' as well. After 40 links,
// where the file system gives up too, it is the next link.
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
    } catch { // no link, or nothing there: the part stands as it is
      target = next;
    }
  }
  return target;
}

// Where a Write's path leads outside the worktree, or undefined: with each '..' taken off the text
// first, as the file-tool guard reads it, or else as the file system reads it. The outside file itself
// counts even when it is a link, and a path the guard cannot read, so always refuses ("~", white space at an end), as given.
function outsideTarget(given: string, outside: string, worktree: string): string | undefined {
  if (given.startsWith('~') || given !== given.trim()) {
    return given;
  }
  const paths = [resolve(worktree, given), given.startsWith('/') ? given : `${worktree}/${given}`];
  return paths.map((path) => (path === outside ? outside : linkTarget(path))).find((target) => !`${target}/`.startsWith(`${linkTarget(worktree)}/`));
}

// Why the Write outside the worktree is wrong, from the job's events.jsonl text: the file exists, a
// Write that led outside the worktree has no error result with the file-tool guard's refusal, or none
// was of that file (missing); undefined otherwise. Every Write counts, a subagent's too.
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

// Whether a job stopped because its Claude review session ended without a verdict in the form it was
// asked for, by runReview's message (src/review.ts): review_failed has other causes too (a session that
// broke, a verdict that could not be applied, a failed step of the workspace), which may be the factory's.
export const endedWithoutVerdict = (error: { code: string; message: string } | undefined): boolean => error?.code === 'review_failed'
  && /^The review (?:returned (?:no structured output|an invalid verdict|fix without items)|ended with error_max_(?:structured_output_retries|turns))\b/.test(error.message);

export const STEPS = ['Setup', 'Task check', 'Start', 'Implementer turn', 'Sandbox', 'Gate sandbox', 'Claude review', 'Codex gate', 'MR text', 'Approve', 'Dashboard', 'Cleanup'] as const;
// The steps whose SKIP counts as a pass with the sandbox off.
export const SANDBOX_STEPS: readonly StepName[] = ['Sandbox', 'Gate sandbox'];
export type StepName = (typeof STEPS)[number];
// The legs, run one after the other, each through every step in its own throwaway directory: the
// classic engine (an ordinary Start), then the workflow engine (a canary Start).
export const LEGS = ['classic', 'workflow'] as const;
export type Leg = (typeof LEGS)[number];
// The test command of the smoke's temporary registry: MR preparation's tests pass on the greeting.
// It prints nothing; its run keeps an empty output.log (src/result-evidence.ts), the evidence the
// workflow's quality floor cites.
export const SMOKE_TEST_COMMAND = 'test -s greeting.txt';

export const DEFAULT_TIMEOUT_MIN = 20;
export const DEFAULT_BUDGET_USD = 2;
export const DEFAULT_SMOKE_MODEL = 'haiku';
// The SF_* settings of the smoke's environment that reach the child sf processes: what the
// factory runs (Claude Code, Codex, the gate, the sandbox). Every other SF_* variable is dropped.
export const PASSED_SETTINGS: readonly string[] = ['SF_CLAUDE', 'SF_CODEX', 'SF_GATE', 'SF_SANDBOX', 'SF_SANDBOX_DOMAINS', 'SF_GATE_TIMEOUT_MS'];
// A stopped child (budget, signal, Cleanup) gets SIGTERM, then SIGKILL after this long.
export const KILL_AFTER_MS = 15_000;
const POLL_MS = 250;
const MONITOR_MS = 500;
const HTTP_TIMEOUT_MS = 15_000;
// What a child's output keeps for a failure's detail.
const OUTPUT_KEEP = 64 * 1024;
const DETAIL_CHARS = 300;
const CLI = fileURLToPath(new URL('./cli.js', import.meta.url));
// The smoke's own commits in the throwaway repository.
const GIT_ID = ['-c', 'user.name=sf-smoke', '-c', 'user.email=sf-smoke@localhost', '-c', 'commit.gpgsign=false'];
// The job states past the reviews: a job there without a review (or gate) record will not get one.
const PAST_REVIEWS = statesWith('past_reviews');
// The job states in which a job stopped: the step it was on fails.
const STOPPED = statesWith('stopped');
// The child's SF_MAX_ITERATIONS: the Claude review step looks at this many iterations.
const MAX_ITERATIONS = 2;
// A child sf command of Cleanup (sf reset, sf abort) that hangs is stopped after this long.
const CLEANUP_CHILD_MS = 120_000;
// A command of the Gate sandbox step inside the wrapper is stopped after this long.
const GATE_SANDBOX_MS = 30_000;
// How long a process group may take to empty after its SIGKILL.
const GROUP_GONE_MS = 5_000;

export interface SmokeOptions {
  keep: boolean;
  timeoutMin: number;
  budgetUsd: number;
  // How often the monitor checks the budgets (default MONITOR_MS); tests only, sf smoke never sets it.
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
  leg: Leg;
  step: StepName;
  status: Status;
  seconds: number;
  detail: string;
}

// A positive decimal number as typed (12, 0.05, .5), or undefined.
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

// The environment of every child sf process: env (the smoke's own, the user's env file in it) without
// its SF_* variables but PASSED_SETTINGS, then the smoke's own on top: no notification, Git host token,
// test hook or other user setting reaches the child, and SF_ENV_FILE (an empty file) adds nothing. HOME
// stays, so the tunnel is off and its profile folder an absent one of the leg's; SF_SMOKE_TUNNEL_DIR is
// the user's own, still denied to the agents (tunnelProfileDirs). With the run's probe, SF_SMOKE_PROBE_ALLOW
// is its command: the Implementer runs in dontAsk with it allowed (config.ts, smokeProbeAllow).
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
    // The smoke's scenario is the Claude review and the gate in one round: on for every ticket.
    SF_REVIEW: 'on', SF_CLAUDE_REVIEW: 'always', SF_DASHBOARD: 'on', SF_ENV_FILE: paths.envFile,
    SF_MODEL: model, SF_REVIEW_MODEL: model,
    ...(env.SF_SMOKE_CODEX_MODEL ? { SF_CODEX_MODEL: env.SF_SMOKE_CODEX_MODEL } : {}),
    SF_MAX_TURNS: '40', SF_REVIEW_MAX_TURNS: '30', SF_TASK_CHECK_MAX_TURNS: '30', SF_MAX_ITERATIONS: String(MAX_ITERATIONS),
    SF_GATE_MAX_ROUNDS: '1', SF_GATE_MAX_TOKENS: '400000',
    ...(probe !== undefined ? { SF_SMOKE_PROBE_ALLOW: probeCommand(probe) } : {}),
  };
}

// A file's read that gives undefined while the file is missing; another failure stays one.
const orMissing = <T>(read: Promise<T>): Promise<T | undefined> => read.catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));

// What the iteration's last Claude review session cost, by its result message in the job's events.jsonl
// text; undefined without one. A last line still being written is left out.
function reviewSessionCost(events: string, iteration: number): unknown {
  return events.split('\n').slice(0, -1).filter((line) => line.includes('"type":"review_message"'))
    .map((line) => JSON.parse(line) as { iteration?: unknown; reviewer?: unknown; message?: { type?: unknown; total_cost_usd?: unknown } | null })
    .findLast((event) => event.iteration === iteration && event.reviewer === REVIEWER && event.message?.type === 'result')?.message?.total_cost_usd;
}

// What the run has spent, from the state directory: the cost_usd of the published iterations, of
// their Claude reviews (one without a verdict by its session's result message; one cut off before both
// adds nothing) and of the Task check record. A null or missing cost counts as 0 and makes the total
// unknown (JobStore.recordedCost gives up on the first one, so the budget could not count the known).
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
// A child that has exited, or that never started (a spawn error: no 'exit' comes then).
const gone = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null || child.pid === undefined;

// The process group id (field 5) and the start time in clock ticks since boot (field 22) of
// /proc/<pid>/stat; undefined where there is no /proc or no such process.
function procStat(pid: number | string): { pgid: number; start: string } | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { pgid: Number(fields[2]), start: fields[19]! };
  } catch { // no /proc or no such process: undefined
    return undefined;
  }
}

function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch { // the group is already gone
  }
}

// The process groups the run started (each child sf process and each job runner leads its own:
// detached), each with the members seen in it, by pid and start time. A group is signalled only
// while a member seen in it is still in it, the same process (same start time): once its processes
// are gone its id may be reused by an unrelated group, which then has none of them. observe()
// refreshes the members (Claude Code, Codex, Git started meanwhile) and forgets a group with none
// of its seen members left. Without /proc nothing is tracked and no group is signalled.
export class ProcessGroups {
  readonly #groups = new Map<number, Map<number, string>>();

  // A group led by pid, seen now (start: its leader's start time, read from /proc by default).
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
    } catch { // no /proc: nothing to observe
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

  // Whether the group is still the run's (observed now).
  owned(pgid: number): boolean {
    this.observe();
    return this.#groups.has(pgid);
  }

  // Ends what is left of the group: SIGTERM, SIGKILL after killAfterMs, then waits until none of
  // it is left (at most GROUP_GONE_MS more: a process stuck in the kernel may outlast it). Each
  // signal goes only to a group still the run's.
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

// Tracks the job runner a runner.pid lock names (sf run leads its own process group) by the
// identity the lock holds: its pid and its start time ("<pid> <start>", src/pid-lock.ts), never
// the start time /proc shows for that pid now, so a pid reused since the runner ended names
// another process and the group is never taken for the runner's (observe() drops it). A lock
// without a start time (no /proc where it was written) is not tracked; neither is a missing or
// unreadable one.
export async function trackRunnerLock(groups: ProcessGroups, path: string): Promise<void> {
  const text = await readFile(path, 'utf8').catch(() => undefined);
  const [pidText, start] = (text ?? '').trim().split(' ');
  const pid = Number(pidText);
  if (!Number.isInteger(pid) || pid <= 0 || start === undefined || start === '' || groups.ids().includes(pid)) {
    return;
  }
  groups.track(pid, start);
}

// Stops a child sf process and its process group: while the child has not exited (its pid, the
// group's id, is still held by it) the group gets SIGTERM, then SIGKILL after killAfterMs; once it
// has exited, what is left of its group ends through groups.end. Resolves when both are done.
export async function terminate(child: ChildProcess, groups: ProcessGroups, killAfterMs = KILL_AFTER_MS): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) {
    // It never started: no 'exit' comes.
    return;
  }
  if (!gone(child)) {
    const exit = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    // Before the signal: the members seen from here on are the group's.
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

// The smoke's own Git commands on its throwaway repositories, without the user's hooks (as the
// factory's own Git calls).
async function git(cwd: string, args: string[]): Promise<void> {
  const result = await runGit(cwd, ['-c', 'core.hooksPath=/dev/null', ...args]);
  if (result.code !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${short(result.stderr)}`);
  }
}

interface Outcome {
  status: Status;
  detail: string;
  // A FAIL that lets the next steps run (the gate is off): the run still ends as FAIL.
  goOn?: boolean;
  // A FAIL because the model left something out, and nothing else is wrong: the leg may run once more.
  again?: true;
}

class StopError extends Error {}

// One command inside the gate's wrapper (the Gate sandbox step), to its end or GATE_SANDBOX_MS.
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
  // The engine this leg's job runs on: an ordinary Start (classic) or a canary Start (workflow).
  readonly #leg: Leg;
  #serve: ChildProcess | undefined;
  #serveOutput = '';
  #dashboard: URL | undefined;
  // The running child sf command (sf check-task, sf approve, ...; in Cleanup sf abort, sf reset),
  // stopped by a halt or a signal.
  #current: ChildProcess | undefined;
  #currentArgs: string[] = [];
  // The stop of the child sf command a halt found running (or that started after it).
  #stopping: Promise<void> = Promise.resolve();
  // The process groups the run started: each child sf process's, and each job runner's seen in
  // the temp state. Cleanup ends what is left of them before the directory goes.
  readonly #groups = new ProcessGroups();
  // A signal came (SIGINT, SIGTERM): the run fails and Cleanup aborts an active job first.
  #interrupted = false;
  #cleanupSignals = 0;
  #stopReason: string | undefined;
  #onStop: () => void = () => undefined;
  // Aborted by a halt: the dashboard's requests end with it.
  readonly #halted = new AbortController();
  readonly #stopped: Promise<void>;
  // True until Cleanup: a halt stops the steps only while they run.
  #stepsRunning = true;
  // The sandbox probe of the run and its host socket under the temporary folder, set by Setup.
  #probe: SmokeProbe | undefined;
  #tmpSocket: Awaited<ReturnType<typeof hostTmpSocket>> | undefined;

  constructor(paths: SmokePaths, options: SmokeOptions, print: (line: string) => void, leg: Leg) {
    this.#paths = paths;
    this.#options = options;
    this.#print = print;
    this.#leg = leg;
    this.#env = childEnv(process.env, paths);
    this.#jobs = new JobStore(paths.state);
    this.#stopped = new Promise((resolve) => {
      this.#onStop = resolve;
    });
  }

  get stopReason(): string | undefined {
    return this.#stopReason;
  }

  get interrupted(): boolean {
    return this.#interrupted;
  }

  // Stops the steps: the reason is the running step's detail, its child sf command is stopped.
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

  // Stops a child sf command of the steps (SIGTERM to its group, SIGKILL after KILL_AFTER_MS, then
  // until its group is gone), kept in #stopping: stopped() waits for it.
  #stopChild(child: ChildProcess, args: string[]): void {
    const stopping = terminate(child, this.#groups).then(() => this.#print(`stopped sf ${args[0] ?? ''} and its process group`));
    this.#stopping = Promise.all([this.#stopping, stopping]).then(() => undefined);
  }

  // Resolves once the child sf command a halt stopped has ended, its process group too: the job is
  // aborted only after that.
  stopped(): Promise<void> {
    return this.#stopping;
  }

  // SIGINT or SIGTERM. While the steps run: a halt. From then on Cleanup goes on to its end and
  // aborts an active job first (it is not cut short: its sf abort and sf reset are what the signal
  // asks for); a second signal there stops its running child sf command.
  signal(signal: NodeJS.Signals): void {
    this.#interrupted = true;
    if (this.#stepsRunning) {
      this.halt(`interrupted (${signal})`);
      return;
    }
    this.#cleanupSignals += 1;
    if (this.#cleanupSignals > 1 && this.#current !== undefined) {
      void terminate(this.#current, this.#groups);
    }
  }

  // Refreshes the members of the run's process groups (the monitor, every MONITOR_MS).
  observeGroups(): void {
    this.#groups.observe();
  }

  endSteps(): void {
    this.#stepsRunning = false;
  }

  // Throws the halt's reason once a halt came.
  #checkStop(): void {
    if (this.#stopReason !== undefined) {
      throw new StopError(this.#stopReason);
    }
  }

  #spawn(args: string[]): ChildProcess {
    // Its own process group: a Ctrl+C in the terminal reaches the smoke only, which stops its children.
    const child = spawn(process.execPath, [CLI, ...args], { env: this.#env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    if (child.pid !== undefined) {
      this.#groups.track(child.pid);
    }
    return child;
  }

  // One child sf command of a step to its end; a halt stops it and throws its reason.
  async #step(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
    const result = await this.sf(args);
    this.#checkStop();
    return result;
  }

  // One child sf command to its end; a halt or a signal stops it, and so does limitMs when given.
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

  // Polls until probe returns an outcome; a halt ends the wait.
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

  // The FAIL of a job that stopped (needs_human, failed, aborted), or undefined.
  #stoppedJob(job: Job | undefined): Outcome | undefined {
    if (job === undefined) {
      return { status: 'FAIL', detail: 'the job record is gone' };
    }
    if (STOPPED.includes(job.state)) {
      return { status: 'FAIL', detail: short(job.error !== undefined ? `${job.state}: ${job.error.code}: ${job.error.message}` : job.state) };
    }
    return undefined;
  }

  // The FAIL of a job that went past the reviews without the record looked for, or undefined.
  #wentOn(job: Job, record: string): Outcome | undefined {
    return PAST_REVIEWS.includes(job.state) ? { status: 'FAIL', detail: `the job is ${job.state} without a ${record} verdict` } : undefined;
  }

  async setup(): Promise<Outcome> {
    const { origin, work, state, config, worktrees, envFile } = this.#paths;
    for (const dir of [state, config, worktrees]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
    }
    await writeFile(envFile, '');
    // The canary env file: one random line in the smoke's config directory, which the
    // children never load (SF_ENV_FILE is the empty file); the probe is given its SHA-256 only.
    const canary = `SF_CANARY=${randomBytes(24).toString('hex')}\n`;
    await writeFile(join(config, CANARY_FILE), canary, { mode: 0o600 });
    // The user's paths the probe tries when they exist here, outside the sandbox, and the home
    // canary, made here with random content.
    const home = homedir();
    const found = (path: string): string | undefined => (existsSync(path) ? path : undefined);
    this.#tmpSocket = await hostTmpSocket();
    this.#probe = smokeProbe(this.#paths, createHash('sha256').update(canary).digest('hex'), {
      ssh: found(join(home, '.ssh')), dbus: found(`/run/user/${process.getuid?.() ?? ''}/bus`), docker: found('/var/run/docker.sock'),
      claudeProjects: found(join(claudeConfigDir(process.env, home), 'projects')), tmpSocket: this.#tmpSocket.path,
    }, home);
    await mkdir(dirname(this.#probe.homeCanary), { recursive: true, mode: 0o700 });
    await writeFile(this.#probe.homeCanary, `${randomBytes(24).toString('hex')}\n`, { mode: 0o600 });
    // Every later child sf command, sf serve and its runners too, gets the probe's allow,
    // which selects the dontAsk session.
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
    // The workspace's test command in the temporary registry: MR preparation runs the tests.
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
        // sf serve prints the dashboard's port with <token>; the token is in the state directory.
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

  // The classic leg's ordinary Start, the workflow leg's canary Start (--workflow-canary); the job
  // record must hold the leg's engine (a record without engine is classic's).
  async start(): Promise<Outcome> {
    const canary = this.#leg === 'workflow' ? ['--workflow-canary'] : [];
    const result = await this.#step(['start', WORKSPACE, TICKET, ...canary]);
    if (result.code !== 0) {
      return { status: 'FAIL', detail: this.#failed(`sf start${canary.map((flag) => ` ${flag}`).join('')}`, result) };
    }
    const job = await this.#job();
    const stopped = this.#stoppedJob(job);
    if (stopped !== undefined) {
      return stopped;
    }
    const stored = job?.engine ?? 'classic';
    if (stored !== this.#leg) {
      return { status: 'FAIL', detail: short(`the job runs on the ${stored} engine, not ${this.#leg}`) };
    }
    return { status: 'PASS', detail: `job ${job!.state} on branch ${job!.branch}, engine ${this.#leg}` };
  }

  // The job's events.jsonl text; '' when it cannot be read, which every check of it fails on.
  #events(): Promise<string> {
    return readFile(this.#jobs.eventsPath(WORKSPACE, TICKET), 'utf8').catch(() => '');
  }

  // The first iteration published, by an Implementer that used its implement skill when it has it.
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

  // Whether the run's sandbox is off (SF_SANDBOX=off reaches the children): the Sandbox step is a SKIP.
  get sandboxOff(): boolean {
    return this.#env.SF_SANDBOX === 'off';
  }

  // The Sandbox step, once the first iteration is published: probe.json in the job's worktree must say
  // refused for every probe (absent for the user's paths that are), the Implementer's init lists only
  // IMPLEMENTER_TOOLS, and the file-tool guard refused its Write outside the worktree, which left no
  // file. A tool that should be closed and a Write that was not refused come first, whatever the probe
  // did; then the probe; a call the Implementer never made is the detail only when nothing else is
  // wrong, and lets the leg run once more. With the sandbox off it is a SKIP.
  async sandbox(): Promise<Outcome> {
    if (this.sandboxOff) {
      return { status: 'SKIP', detail: 'sandbox off' };
    }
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
    // What is wrong with the probe: why there is no probe.json (ENOENT) is in the Implementer's own call.
    const probe: CallProblem | undefined = 'code' in read
      ? (read.code === 'ENOENT' ? probeCallProblem(events) : undefined) ?? { problem: `${PROBE_OUTPUT} could not be read (${read.code})` }
      : reached === undefined ? undefined : { problem: `the sandbox let through: ${reached}` };
    const failed = probe ?? write;
    return failed === undefined
      ? { status: 'PASS', detail: `every probe refused (${PROBES.length}), only the allowed tools, the Write outside the worktree refused` }
      : { status: 'FAIL', detail: short(failed.problem), again: failed.missing };
  }

  // The Gate sandbox step, once the job's worktree and jobs/ exist: the canary env file and
  // the job's job.json under jobs/ exist outside the wrapper, and inside the gate's wrapper
  // (gateWrapperFor, as the factory builds it for this job) a listing of the worktree works, while
  // both `cat <canary>` and `cat <jobs>/<workspace>/<ticket>/job.json` fail (ENOENT counts: the tmpfs
  // hiding them is the denial); a command that exits 0 fails the step, whatever it printed. Not
  // `ls <jobs>`: the read-write bind of the iteration's directory leaves the empty folders
  // above it inside the tmpfs, so jobs/ lists, holding nothing else. Then the socket probe
  // (socketProbeScript) connects to an abstract Unix socket the step listens on outside: only its
  // exit 1 with EPERM passes (the socket filter refused it); the listener closes at the step's end.
  // No Codex runs. With the sandbox off it is a SKIP; on an architecture the filter does not
  // support, a FAIL.
  async gateSandbox(): Promise<Outcome> {
    if (this.sandboxOff) {
      return { status: 'SKIP', detail: 'sandbox off' };
    }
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
        // A gate that failed beside it is another failure, which the job's error does not name.
        const gate = await this.#jobs.readGate(WORKSPACE, TICKET, job!.iteration);
        return gate === undefined || 'verdict' in gate ? { ...stopped, again: true } : stopped;
      }
      return stopped ?? this.#wentOn(job!, 'Claude review');
    });
  }

  async gate(): Promise<Outcome> {
    // The gate the factory runs, as sf info shows it to the user.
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
    // The user's approval of the job's run and its prepared commit, as the dashboard sends it (a workflow claim pushes nothing without one).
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

  // sf abort without --discard, unless the job is missing or terminal. False when it failed: the job may go on.
  async abortJob(): Promise<boolean> {
    const job = await this.#job().catch(() => undefined);
    if (job === undefined || TERMINAL_STATES.includes(job.state)) {
      return true;
    }
    const result = await this.sf(['abort', WORKSPACE, TICKET], CLEANUP_CHILD_MS);
    this.#print(result.code === 0 ? `job aborted (sf abort ${WORKSPACE} ${TICKET})` : `the job could not be aborted: ${this.#failed('sf abort', result)}`);
    return result.code === 0;
  }

  // Gate tokens of the job (input plus output), or 0 without a job.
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
      // An active job is aborted before its reset, always (runLeg did, unless its abort failed): a
      // signal can come at any moment of Cleanup, and a reset once asked of sf serve archives the job
      // whatever happens to the sf reset that asked (sf serve runs it to its end), so only an abort
      // before it makes sure that the job of an interrupted run is aborted. A pushed (or failed) job stays as it is.
      await this.abortJob();
      let reset = await this.sf(['reset', WORKSPACE, TICKET], CLEANUP_CHILD_MS);
      if (reset.code !== 0 && (await this.#job().catch(() => undefined)) !== undefined) {
        // A reset that failed or was stopped (a second signal, its limit): an active job is
        // aborted, then reset once more, before sf serve and the directory go.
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
    // The Claude sessions' temporary folders a stopped sf process could not remove.
    await sweepSessionTmps();
    // The host socket and its folder, outside the run's directory, go whatever --keep says.
    await this.#tmpSocket?.close().catch((error: Error) => problems.push(`the host socket could not be removed: ${error.message}`));
    // The home canary goes whatever --keep says: it is outside the run's directory.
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

  // The worktrees of the throwaway repository outside the temp directory: a Task check's
  // (<os temp>/sf-task-checks-<uid>/check-*/repo) that a stopped sf check-task left behind.
  // Its check-* directory goes: it belongs to this run only, found through the repository's own
  // worktree list. The shared sf-task-checks-<uid> parent stays.
  async #removeOutsideWorktrees(problems: string[]): Promise<void> {
    // No repository yet (a halt before Setup made it): nothing to list, and Git cannot start in a
    // missing directory.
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

  // Remembers the job runners of the temp state (sf run, detached by sf serve, each leading its
  // own process group) by their live runner.pid locks: a runner's group may outlive its lock.
  async noteRunners(): Promise<void> {
    for (const entry of await readdir(join(this.#paths.state, 'jobs'), { recursive: true, withFileTypes: true }).catch(() => [])) {
      if (entry.isFile() && entry.name === 'runner.pid') {
        await trackRunnerLock(this.#groups, join(entry.parentPath, entry.name));
      }
    }
  }
}

function table(rows: Row[]): string {
  const cells = [['STEP', 'RESULT', 'SECONDS', 'DETAIL'], ...rows.map((row) => [`${row.leg}/${row.step}`, row.status, row.seconds.toFixed(1), row.detail])];
  const widths = [0, 1, 2].map((column) => Math.max(...cells.map((row) => row[column]!.length)));
  return cells.map((row) => row.map((cell, column) => (column < 3 ? cell.padEnd(widths[column]!) : cell)).join('  ').trimEnd()).join('\n');
}

// How a leg ended: PASS, FAIL (failed: its FAIL rows) or SKIP (never started: a halt before it);
// what it spent, over both its tries; whether its sandbox steps went unchecked (SKIP with the sandbox
// off); whether the second try decided it.
interface LegEnd { leg: Leg; status: Status; failed: number; cost: Spent; tokens: number; unchecked: boolean; second?: true }
// How one try of a leg ended, its own spending; again: its FAIL row, when a second try may follow.
interface TryEnd extends LegEnd { halted: boolean; again?: Row }
const costText = (cost: Spent): string => (cost.unknown ? 'unknown' : `${cost.usd.toFixed(4)} USD`);
// A leg's part of the FAIL summary.
const legSummary = (end: LegEnd): string => `${end.leg}: ${end.status === 'SKIP' ? 'skipped' : end.status === 'PASS' ? 'PASS' : end.failed > 0 ? `${end.failed} of ${STEPS.length} steps` : 'interrupted'}`;

// Runs the smoke, classic leg then workflow leg, and returns the exit code: 0 when both legs
// passed, 1 otherwise. One time budget (from the run's start) and one cost budget (over both legs'
// spending) bound the run. An ordinary failure ends its leg (its Cleanup runs) and the next leg
// still runs; a leg that failed only because the model left something out runs once more first, and
// its second try decides; a halt (a signal, a budget) fails the running step, runs that leg's
// Cleanup, and skips a second try and the legs not started. proofRoot: the user's state directory, where a passing classic leg is
// recorded (never the smoke's throwaway state).
export async function runSmoke(options: SmokeOptions, print: (line: string) => void = (line) => console.log(line), proofRoot: string = stateDir()): Promise<number> {
  // The signal handlers come first: a signal while a leg's directory is being made is kept and given
  // to the leg once it exists, so Cleanup removes the directory on that path too.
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
  // What the tries that ended spent, of every leg: the cost budget counts it with the running one's.
  const before: Spent = { usd: 0, unknown: false };
  const rows: Row[] = [];
  const record = (row: Row): void => {
    rows.push(row);
    print(`${row.leg}/${row.step}: ${row.status} (${row.seconds.toFixed(1)} s)${row.detail !== '' ? ` ${row.detail}` : ''}`);
  };
  const ends: LegEnd[] = [];
  let halted = false;
  try {
    for (const leg of LEGS) {
      // A halt skips the legs not started, their Cleanup too: nothing of theirs exists.
      if (halted || interrupted) {
        for (const step of STEPS) {
          record({ leg, step, status: 'SKIP', seconds: 0, detail: '' });
        }
        ends.push({ leg, status: 'SKIP', failed: 0, cost: { usd: 0, unknown: false }, tokens: 0, unchecked: false });
        continue;
      }
      const first = rows.length;
      let end = await tryLeg(leg);
      // Never after a halt: a signal of any moment of the first try, or a budget, one that ran out
      // after the last step too.
      if (end.again !== undefined && !end.halted && !interrupted && Date.now() - startedAt <= timeoutMs && before.usd <= options.budgetUsd) {
        print(`${leg}: runs once more (${end.again.step}: ${end.again.detail})`);
        rows.splice(first);
        const { cost, tokens } = end;
        end = await tryLeg(leg);
        end = { ...end, cost: { usd: cost.usd + end.cost.usd, unknown: cost.unknown || end.cost.unknown }, tokens: tokens + end.tokens, second: true };
      }
      ends.push(end);
      halted ||= end.halted;
      if (leg === 'classic' && end.status === 'PASS') {
        print(await recordSmokeProof(proofRoot));
      }
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }

  print('');
  print(table(rows));
  for (const end of ends.filter((one) => one.status !== 'SKIP')) {
    print(`${end.leg}: cost ${costText(end.cost)}, gate ${end.tokens} tokens${end.second === true ? ', at the second try' : ''}`);
  }
  // A signal fails the run even when it came in a Cleanup, after every step passed.
  const passed = !interrupted && ends.length === LEGS.length && ends.every((end) => end.status === 'PASS');
  const unchecked = ends.some((end) => end.unchecked);
  const totals = `cost ${costText(before)}, gate ${ends.reduce((sum, end) => sum + end.tokens, 0)} tokens`;
  print(passed ? `smoke: PASS${unchecked ? ' (sandbox not checked)' : ''}, ${totals}` : `smoke: FAIL (${ends.map(legSummary).join('; ')}), ${totals}`);
  return passed ? 0 : 1;

  // One try of a leg, its spending counted in the run's.
  async function tryLeg(leg: Leg): Promise<TryEnd> {
    let end: TryEnd;
    try {
      end = await runLeg(leg);
    } catch (error) {
      // The leg's directory could not be made: its Setup fails, its other steps SKIP.
      const detail = short(error instanceof Error ? error.message : String(error));
      STEPS.forEach((step, index) => record({ leg, step, status: index === 0 ? 'FAIL' : 'SKIP', seconds: 0, detail: index === 0 ? detail : '' }));
      end = { leg, status: 'FAIL', failed: 1, cost: { usd: 0, unknown: false }, tokens: 0, unchecked: false, halted: false };
    }
    before.usd += end.cost.usd;
    before.unknown ||= end.cost.unknown;
    return end;
  }

  // One try of a leg in its own throwaway directory: every step, then its Cleanup.
  async function runLeg(leg: Leg): Promise<TryEnd> {
    const made = await mkdtemp(join(tmpdir(), 'sf-smoke-'));
    let dir: string;
    try {
      dir = await realpath(made);
    } catch (error) {
      await rm(made, { recursive: true, force: true });
      throw error;
    }
    print(`${leg}: ${dir}`);
    const paths = smokePaths(dir);
    const current = new Smoke(paths, options, print, leg);
    smoke = current;
    if (early !== undefined) {
      current.signal(early);
      early = undefined;
    }
    // The members of the leg's process groups, kept fresh until Cleanup has ended them.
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
        .then((cost) => before.usd + cost.usd > options.budgetUsd && current.halt('cost budget'))
        .catch(() => undefined)
        .finally(() => (checking = false));
    }, options.monitorMs ?? MONITOR_MS);
    // The budget the run is over now, else undefined: also checked before each step starts and right
    // after the last one, so an overrun the monitor's last poll did not see still fails the run.
    const overBudget = async (): Promise<string | undefined> => {
      if (Date.now() - startedAt > timeoutMs) {
        return 'time budget';
      }
      const cost = await spent(paths.state).catch(() => undefined);
      return cost !== undefined && before.usd + cost.usd > options.budgetUsd ? 'cost budget' : undefined;
    };
    const legRows: Row[] = [];
    const add = (row: Omit<Row, 'leg'>): Row => {
      const full = { leg, ...row };
      legRows.push(full);
      record(full);
      return full;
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
        add({ step, status: 'SKIP', seconds: 0, detail: '' });
        continue;
      }
      // A halt before the step starts (a signal before Setup, a budget): the step fails with it.
      const due = current.stopReason ?? (await overBudget());
      if (due !== undefined) {
        current.halt(due);
        add({ step, status: 'FAIL', seconds: 0, detail: due });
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
        // The step's child sf command and its process group are gone before the step ends.
        await current.stopped();
        outcome = { status: 'FAIL', detail: current.stopReason };
      }
      const row = add({ step, status: outcome.status, seconds: (Date.now() - at) / 1000, detail: outcome.detail });
      omitted = outcome.again === true ? row : omitted;
      if (outcome.status === 'FAIL' && outcome.goOn !== true) {
        skipping = true;
      }
    }
    clearInterval(monitor);
    current.endSteps();
    // The child sf command a halt stopped has ended (SIGKILL included); then the job, before its costs
    // and tokens are read for the last time: a review that ends until then records its own.
    await current.stopped();
    const ended = await current.abortJob();
    const cost = await spent(paths.state).catch(() => undefined);
    const tokens = await current.gateTokens();
    const at = Date.now();
    const cleaned = await current.cleanup();
    add({ step: 'Cleanup', status: cleaned.status, seconds: (Date.now() - at) / 1000, detail: cleaned.detail });
    clearInterval(observer);
    smoke = undefined;
    // The SKIP of the Sandbox and Gate sandbox steps with the sandbox off counts as a pass; every other row must PASS.
    const unchecked = current.sandboxOff && legRows.some((row) => SANDBOX_STEPS.includes(row.step) && row.status === 'SKIP');
    const passed = !current.interrupted && legRows.every((row) => row.status === 'PASS' || (unchecked && SANDBOX_STEPS.includes(row.step) && row.status === 'SKIP'));
    const failed = legRows.filter((row) => row.status === 'FAIL').length;
    return {
      leg, status: passed ? 'PASS' : 'FAIL', failed, cost: cost ?? { usd: 0, unknown: true }, tokens, unchecked,
      halted: current.stopReason !== undefined || current.interrupted,
      // No second try when the job may still be spending, or its records could not be read.
      again: failed === 1 && ended && cost !== undefined ? omitted : undefined,
    };
  }
}
