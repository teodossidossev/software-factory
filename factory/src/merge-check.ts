// Check a merge against the current base in a temporary worktree.
// Run outside the operation lock so stop and reset can cancel the check.
import { randomBytes } from 'node:crypto';
import { lstat, readdir, realpath, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { DEFAULT_TEST_TIMEOUT_MS } from './config.js';
import { pushedBranch } from './continues.js';
import { FactoryError } from './errors.js';
import { runGit } from './git.js';
import { type EventRecord, type Job, type JobMr, now } from './jobs.js';
import { gitFailure } from './mr.js';
import { pathDenials } from './sandbox-denials.js';
import { durationText, failureText, inlineCommand, lastLines, type ReusedRun, reusableRun, runTestCommand, type TestsRecord } from './test-command.js';
import { holdMergeCheckMark, type TestLane, takeTestLane } from './test-lane.js';
import { TESTS_RUNNER } from './execution/events.js';
import { GIT_LOCK_WAIT_MS, worktreeLocks } from './execution/landing-turn.js';
import { MergeCheckShadow } from './execution/test-result-hooks.js';
import type { JobStorePort, LivePort, LockPort, SettingsPort, StopPort } from './execution/ports.js';
import type { RunningReview } from './execution/shared.js';
import type { Workspace } from './registry.js';

export const MERGE_CHECK_OUTCOMES = ['passed', 'failed', 'conflict', 'timed_out', 'aborted'] as const;
export type MergeCheckOutcome = (typeof MERGE_CHECK_OUTCOMES)[number];

export const MERGE_CHECK_FAILED = 'mr_check_failed';

export const MERGE_CHECK_ROUNDS = 2;

export const MERGE_CHECK_PREFIX = '.merge-check-';
const RANDOM_BYTES = 6;
const RANDOM_HEX = new RegExp(`^[0-9a-f]{${RANDOM_BYTES * 2}}$`);

export const FAILURE_LINES = 20;
const OUTPUT_BYTES = 2048;
const CONFLICT_PATHS = 10;

export const GIT_TIMEOUT_MS = 120_000;
const CLEANUP_TIMEOUT_MS = 60_000;
// Use a signal independent of the check so cleanup runs after cancellation.
// runGit needs a signal to kill the whole process group on timeout.
const CLEANUP_SIGNAL = new AbortController().signal;

// Fix the identity and date so a retry can reproduce the commit.
export const MERGE_IDENTITY: Record<string, string> = {
  GIT_AUTHOR_DATE: '@0 +0000', GIT_COMMITTER_DATE: '@0 +0000',
  GIT_AUTHOR_NAME: 'Software Factory', GIT_AUTHOR_EMAIL: 'merge-check@software-factory.invalid',
  GIT_COMMITTER_NAME: 'Software Factory', GIT_COMMITTER_EMAIL: 'merge-check@software-factory.invalid',
};

// Disable automatic maintenance so it cannot start processes that outlive the check.
const MERGE_ARGS: readonly string[] = ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'merge', '--no-ff', '--no-edit', '--no-gpg-sign', '--no-verify-signatures'];

export type CheckWorktreeOptions = Pick<MergeCheckOptions, 'checkout' | 'worktreeRoot' | 'workspace' | 'ticket' | 'signal' | 'gitLocked' | 'cleanupLocked' | 'gitTimeoutMs'> & { prefix: string };

export function checkWorktreePath(options: CheckWorktreeOptions): string {
  return join(options.worktreeRoot, options.workspace, `${options.prefix}${options.ticket}-${randomBytes(RANDOM_BYTES).toString('hex')}`);
}

const userOf = (options: CheckWorktreeOptions): string => options.prefix.replace(/^\.+|-+$/gu, '').replaceAll('-', ' ');

// The shadow record uses these endings to distinguish failures without parsing messages.
export const MERGE_CHECK_ENDINGS = ['passed', 'command_failed', 'timeout', 'conflict', 'merge_failed', 'merge_timeout', 'setup_failed', 'unavailable', 'removal_failed'] as const;
export type MergeCheckEnding = (typeof MERGE_CHECK_ENDINGS)[number];

export interface MergeCheckRun {
  base_commit: string;
  head_commit: string;
  outcome: MergeCheckOutcome;
  duration_ms: number;
  failure?: string;
  tree?: string;
  reused?: ReusedRun;
  ending?: MergeCheckEnding;
  command_reason?: string;
  timeout_reason?: string;
}

type RunEnding = Pick<MergeCheckRun, 'outcome' | 'failure' | 'tree' | 'reused' | 'ending' | 'command_reason' | 'timeout_reason'>;

interface Tips {
  base: string;
  head: string;
}

export interface MergeCheckOptions {
  checkout: string;
  worktreeRoot: string;
  workspace: string;
  ticket: string;
  base: string;
  branch: string;
  command: string;
  timeoutMs: number;
  signal: AbortSignal;
  hidden: (worktree: string) => Promise<readonly string[]>;
  gitLocked: <T>(work: () => Promise<T>) => Promise<T>;
  // Defaults to gitLocked. Cleanup must be able to acquire it after cancellation.
  cleanupLocked?: <T>(work: () => Promise<T>) => Promise<T>;
  // Milliseconds. Defaults to Date.now.
  now?: () => number;
  gitTimeoutMs?: number;
  lane?: MergeCheckLane;
  // Return a previous pass of this job for the same tree and command to skip rerunning tests.
  reusable?: (tree: string) => Promise<ReusedRun | undefined>;
  // Called before worktree creation. Returns a sink for test output chunks.
  onRound?: (worktree: string) => (chunk: Buffer) => void;
}

export interface MergeCheckLane {
  stateDir: string;
  holder: string;
  onWait: (holder: string) => void | Promise<void>;
  onSkip: (reason: string) => void | Promise<void>;
  // Defaults to process.env.
  env?: NodeJS.ProcessEnv;
}

interface LaneHold {
  held?: TestLane;
  skipped?: true;
}

export interface MergeCheck {
  outcome: MergeCheckOutcome;
  // The last run's base commit. Null if no run returned a result.
  base_commit: string | null;
  duration_ms: number;
  runs: MergeCheckRun[];
  refusal?: FactoryError;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const firstLines = (text: string): string => text.split('\n').slice(0, FAILURE_LINES).join('\n');

const cancelled = (): FactoryError => new FactoryError('runner_stopping', 'The merge check was cancelled; nothing was merged.');

// Fetch and resolve both refs under one lock so another factory fetch cannot change the tips.
async function fetchTips(options: MergeCheckOptions): Promise<Tips> {
  const baseRef = `refs/remotes/origin/${options.base}`;
  const headRef = `refs/remotes/origin/${options.branch}`;
  const args = ['fetch', '--no-recurse-submodules', 'origin', `+refs/heads/${options.base}:${baseRef}`, `+refs/heads/${options.branch}:${headRef}`];
  return options.gitLocked(async () => {
    const limit = options.gitTimeoutMs ?? GIT_TIMEOUT_MS;
    const fetched = await runGit(options.checkout, args, 1024 * 1024, limit, {}, undefined, options.signal);
    if (options.signal.aborted) {
      throw cancelled();
    }
    if (fetched.code !== 0) {
      const missing = /couldn't find remote ref (\S+)/i.exec(fetched.stderr)?.[1];
      if (missing === `refs/heads/${options.base}`) {
        throw new FactoryError('base_not_found', `The base "${options.base}" does not exist on origin; nothing was merged.`);
      }
      if (missing !== undefined) {
        throw new FactoryError('branch_missing', `The branch ${options.branch} is not on origin; nothing was merged.`);
      }
      throw new FactoryError('fetch_failed', fetched.code === null ? `git fetch origin did not finish within ${durationText(limit)}; nothing was merged.` : `${gitFailure(args, fetched)}.`);
    }
    const commits = await runGit(options.checkout, ['rev-parse', `${baseRef}^{commit}`, `${headRef}^{commit}`]);
    const [base, head] = commits.stdout.toString('utf8').trim().split('\n');
    if (commits.code !== 0 || base === undefined || head === undefined) {
      throw new FactoryError('fetch_failed', `The base ${options.base} or the branch ${options.branch} fetched from origin names no commit.`);
    }
    return { base, head };
  });
}

// Returns undefined on success.
export async function mergeHead(path: string, branch: string, head: string, signal: AbortSignal, timeoutMs: number): Promise<Pick<MergeCheckRun, 'outcome' | 'failure' | 'ending'> | undefined> {
  const args = [...MERGE_ARGS, head];
  const merged = await runGit(path, args, 1024 * 1024, timeoutMs, MERGE_IDENTITY, undefined, signal);
  if (merged.code === 0) {
    return undefined;
  }
  const unmerged = merged.code === null ? undefined : await runGit(path, ['diff', '--name-only', '--diff-filter=U', '-z'], 1024 * 1024, timeoutMs, {}, undefined, signal);
  if (signal.aborted) {
    return { outcome: 'aborted' };
  }
  const paths = unmerged?.code === 0 ? unmerged.stdout.toString('utf8').split('\0').filter((entry) => entry !== '') : [];
  if (paths.length > 0) {
    const named = paths.slice(0, CONFLICT_PATHS).join(', ');
    return { outcome: 'conflict', ending: 'conflict', failure: `${branch} conflicts with it in ${named}${paths.length > CONFLICT_PATHS ? ` and ${paths.length - CONFLICT_PATHS} more` : ''}` };
  }
  return merged.code === null
    ? { outcome: 'failed', ending: 'merge_timeout', failure: `the merge did not finish within ${durationText(timeoutMs)}` }
    : { outcome: 'failed', ending: 'merge_failed', failure: `the merge failed: ${gitFailure(args, merged)}` };
}

// If Git cannot resolve the tree, continue without reusing a test result.
export async function headTree(path: string, signal: AbortSignal, timeoutMs: number): Promise<string | undefined> {
  const args = ['rev-parse', '--verify', 'HEAD^{tree}'];
  try {
    const result = await runGit(path, args, 1024 * 1024, timeoutMs, {}, undefined, signal);
    const tree = result.stdout.toString('utf8').trim();
    if (result.code === 0 && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(tree)) {
      return tree;
    }
    if (!signal.aborted) {
      console.error(`the tree of ${path} is not known, so no earlier run is reused: ${result.code === null ? `git rev-parse did not finish within ${durationText(timeoutMs)}` : gitFailure(args, result)}`);
    }
  } catch (error) {
    if (!signal.aborted) {
      console.error(`the tree of ${path} is not known, so no earlier run is reused: ${messageOf(error)}`);
    }
  }
  return undefined;
}

function runEnding(record: TestsRecord): Pick<MergeCheckRun, 'outcome' | 'failure' | 'ending' | 'command_reason' | 'timeout_reason'> {
  const reason = record.reason === undefined ? {} : { command_reason: record.reason };
  if (record.outcome === 'passed') {
    return { outcome: 'passed', ending: 'passed', ...reason };
  }
  const command = inlineCommand(record.command);
  const how = record.outcome === 'unavailable' ? `${command} could not run (${record.reason ?? 'unknown reason'})` : `${command} failed (${failureText(record)})`;
  const tail = lastLines(record.output, FAILURE_LINES, OUTPUT_BYTES);
  const ending: MergeCheckEnding = record.timed_out ? 'timeout' : record.outcome === 'unavailable' ? 'unavailable' : 'command_failed';
  const timeout = record.timed_out ? { timeout_reason: `timed out after ${durationText(record.duration_ms)}` } : {};
  return { outcome: record.timed_out ? 'timed_out' : 'failed', failure: tail === '' ? how : `${how}:\n${tail}`, ending, ...reason, ...timeout };
}

// Treat only ENOENT as proof that the path is gone.
const present = (path: string): Promise<boolean> => lstat(path).then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT');

async function cleanupGit(options: CheckWorktreeOptions, args: string[], locked = options.cleanupLocked ?? options.gitLocked): Promise<{ failure?: string; stdout: string }> {
  try {
    const result = await locked(() => runGit(options.checkout, args, 4 * 1024 * 1024, CLEANUP_TIMEOUT_MS, {}, undefined, CLEANUP_SIGNAL));
    if (result.code !== 0 || result.truncated) {
      return { failure: result.code === null ? `git ${args[0]} ${args[1]} did not finish within ${durationText(CLEANUP_TIMEOUT_MS)}` : gitFailure(args, result), stdout: '' };
    }
    return { stdout: result.stdout.toString('utf8') };
  } catch (error) {
    return { failure: messageOf(error), stdout: '' };
  }
}

async function listedWorktrees(options: CheckWorktreeOptions, locked?: MergeCheckOptions['gitLocked']): Promise<{ failure?: string; paths: string[] }> {
  const listed = await cleanupGit(options, ['worktree', 'list', '--porcelain', '-z'], locked);
  if (listed.failure !== undefined) {
    return { failure: `the checkout's worktrees could not be listed: ${listed.failure}`, paths: [] };
  }
  return { paths: listed.stdout.split('\0').filter((field) => field.startsWith('worktree ')).map((field) => field.slice('worktree '.length)) };
}

// Never throws. Returns undefined only after verifying the worktree is gone from disk and Git.
export async function removeCheckWorktree(options: CheckWorktreeOptions, path: string): Promise<string | undefined> {
  const problems: string[] = [];
  await rm(path, { recursive: true, force: true }).catch((error: unknown) => problems.push(messageOf(error)));
  if (await present(path)) {
    const removed = await cleanupGit(options, ['worktree', 'remove', '--force', path]);
    if (removed.failure !== undefined) {
      problems.push(removed.failure);
    }
  }
  const pruned = await cleanupGit(options, ['worktree', 'prune']);
  if (pruned.failure !== undefined) {
    problems.push(pruned.failure);
  }
  // Git lists the real path even when the worktree root was reached through a symlink.
  const real = join(await realpath(dirname(path)).catch(() => dirname(path)), basename(path));
  const listed = await listedWorktrees(options);
  if (listed.failure !== undefined) {
    problems.push(listed.failure);
  }
  const left = (await present(path)) || listed.failure !== undefined || listed.paths.some((entry) => entry === path || entry === real);
  if (!left) {
    return undefined;
  }
  const failure = `the check's worktree ${path} could not be removed${problems.length > 0 ? `: ${problems.join('; ')}` : ''}`.slice(0, 500);
  console.error(`${userOf(options)} of ${options.workspace}/${options.ticket}: ${failure}`);
  return failure;
}

// Call only when no other run for this ticket and prefix is active.
// A crash can leave a worktree on disk, registered in Git, or both.
export async function removeLeftovers(options: CheckWorktreeOptions): Promise<string | undefined> {
  const folder = join(options.worktreeRoot, options.workspace);
  const start = `${options.prefix}${options.ticket}-`;
  const ours = (name: string): boolean => name.startsWith(start) && RANDOM_HEX.test(name.slice(start.length));
  let names: string[];
  try {
    names = await readdir(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return `${folder} could not be read: ${messageOf(error)}`;
    }
    names = [];
  }
  const listed = await listedWorktrees(options, options.gitLocked);
  if (listed.failure !== undefined) {
    return listed.failure;
  }
  const leftovers = new Set([...names, ...listed.paths.map((path) => basename(path))].filter(ours));
  for (const name of leftovers) {
    const failure = await removeCheckWorktree(options, join(folder, name));
    if (failure !== undefined) {
      return failure;
    }
  }
  return undefined;
}

export async function addCheckWorktree(options: CheckWorktreeOptions, path: string, commit: string): Promise<void> {
  const limit = options.gitTimeoutMs ?? GIT_TIMEOUT_MS;
  const step = async (cwd: string, args: string[]): Promise<void> => {
    const result = await runGit(cwd, args, 1024 * 1024, limit, {}, undefined, options.signal);
    if (options.signal.aborted) {
      throw cancelled();
    }
    if (result.code !== 0) {
      throw new Error(result.code === null ? `git ${args[0]} ${args[1]} did not finish within ${durationText(limit)}` : gitFailure(args, result));
    }
  };
  await options.gitLocked(async () => {
    await step(options.checkout, ['worktree', 'add', '--detach', path, commit]);
    if (await present(join(path, '.gitmodules'))) {
      await step(path, ['submodule', 'update', '--init', '--recursive']);
    }
  });
}

async function checkOnce(options: MergeCheckOptions & CheckWorktreeOptions, tips: Tips, hold: LaneHold): Promise<MergeCheckRun> {
  const clock = options.now ?? Date.now;
  const started = clock();
  const path = checkWorktreePath(options);
  const output = options.onRound?.(path);
  let ending: RunEnding;
  try {
    ending = await runIn(options, tips, path, hold, output);
  } finally {
    // On cancellation, release the test lane before waiting for the cleanup lock.
    const letGo = (): void => void (options.signal.aborted && hold.held?.release());
    options.signal.addEventListener('abort', letGo, { once: true });
    letGo();
    const left = await removeCheckWorktree(options, path).finally(() => options.signal.removeEventListener('abort', letGo));
    if (left !== undefined) {
      ending ??= { outcome: 'failed', ending: 'removal_failed', failure: left };
      if (ending.outcome === 'passed') {
        // Drop the reuse when cleanup invalidates a pass. Keep the tree and command reason.
        const { tree, command_reason: reason } = ending;
        ending = { outcome: 'failed', ending: 'removal_failed', failure: left, ...(tree !== undefined ? { tree } : {}), ...(reason !== undefined ? { command_reason: reason } : {}) };
      }
    }
  }
  const { outcome, failure, tree, reused, ending: how, command_reason: reason, timeout_reason: timeout } = ending;
  return {
    base_commit: tips.base, head_commit: tips.head, outcome, duration_ms: clock() - started,
    ...(failure !== undefined ? { failure } : {}), ...(tree !== undefined ? { tree } : {}), ...(reused !== undefined ? { reused } : {}),
    ...(how !== undefined ? { ending: how } : {}), ...(reason !== undefined ? { command_reason: reason } : {}), ...(timeout !== undefined ? { timeout_reason: timeout } : {}),
  };
}

// The test command's timeout excludes the lane wait. If taking the lane fails, report it
// once and run without the lane unless cancelled.
async function enterLane(options: MergeCheckOptions, hold: LaneHold): Promise<boolean> {
  const { lane, signal } = options;
  if (lane === undefined || hold.held !== undefined || hold.skipped === true) {
    return true;
  }
  try {
    hold.held = await takeTestLane({ kind: 'merge_check', stateDir: lane.stateDir, holder: lane.holder, signal, onWait: lane.onWait, ...(lane.env !== undefined ? { env: lane.env } : {}) });
    return hold.held !== undefined;
  } catch (error) {
    if (signal.aborted) {
      return false;
    }
    hold.skipped = true;
    try {
      await lane.onSkip(messageOf(error));
    } catch (failure) {
      console.error(`merge check of ${options.workspace}/${options.ticket}: the test lane's skip could not be told: ${messageOf(failure)}`);
    }
    return true;
  }
}

async function reusedFor(options: MergeCheckOptions, tree: string): Promise<ReusedRun | undefined> {
  try {
    return await options.reusable?.(tree);
  } catch (error) {
    console.error(`merge check of ${options.workspace}/${options.ticket}: no earlier run could be looked up for a reuse; the command runs: ${messageOf(error)}`);
    return undefined;
  }
}

async function runIn(options: MergeCheckOptions & CheckWorktreeOptions, tips: Tips, path: string, hold: LaneHold, output?: (chunk: Buffer) => void): Promise<RunEnding> {
  const { signal } = options;
  if (signal.aborted) {
    return { outcome: 'aborted' };
  }
  try {
    await addCheckWorktree(options, path, tips.base);
  } catch (error) {
    return signal.aborted ? { outcome: 'aborted' } : { outcome: 'failed', ending: 'setup_failed', failure: `the check's worktree could not be created: ${messageOf(error)}` };
  }
  if (signal.aborted) {
    return { outcome: 'aborted' };
  }
  const merged = await mergeHead(path, options.branch, tips.head, signal, options.gitTimeoutMs ?? GIT_TIMEOUT_MS);
  if (signal.aborted) {
    return { outcome: 'aborted' };
  }
  if (merged !== undefined) {
    return merged;
  }
  const tree = await headTree(path, signal, options.gitTimeoutMs ?? GIT_TIMEOUT_MS);
  // Keep the tree even when cancellation arrives after Git resolves it.
  const treeField = tree === undefined ? {} : { tree };
  if (signal.aborted) {
    return { outcome: 'aborted', ...treeField };
  }
  const reused = tree === undefined ? undefined : await reusedFor(options, tree);
  if (signal.aborted) {
    return { outcome: 'aborted', ...treeField };
  }
  if (reused !== undefined) {
    return { outcome: 'passed', ending: 'passed', ...treeField, reused };
  }
  let hidden: readonly string[];
  try {
    hidden = await options.hidden(path);
  } catch (error) {
    return { outcome: 'failed', ending: 'setup_failed', failure: `the sandbox could not be built: ${messageOf(error)}`.slice(0, 500), ...treeField };
  }
  if (!(await enterLane(options, hold)) || signal.aborted) {
    return { outcome: 'aborted', ...treeField };
  }
  const result = await runTestCommand({ command: options.command, cwd: path, hidden, timeoutMs: options.timeoutMs, signal, ...(output !== undefined ? { onOutput: output } : {}) });
  return result.aborted ? { outcome: 'aborted', ...treeField } : { ...runEnding(result.record), ...treeField };
}

function refusalOf(run: MergeCheckRun, base: string): FactoryError {
  if (run.outcome === 'aborted') {
    return cancelled();
  }
  return new FactoryError(MERGE_CHECK_FAILED, `The change fails on ${base} as it is now (${run.base_commit.slice(0, 12)}): ${firstLines(run.failure ?? run.outcome)}`);
}

// Fetch again after a pass, including a reused pass, to catch either ref moving.
// Fetch and test failures return refusals. A supplied clock must never throw.
export async function checkMerge(options: MergeCheckOptions): Promise<MergeCheck> {
  const clock = options.now ?? Date.now;
  const started = clock();
  const runs: MergeCheckRun[] = [];
  const done = (outcome: MergeCheckOutcome, refusal?: FactoryError): MergeCheck => ({
    outcome, base_commit: runs.at(-1)?.base_commit ?? null, duration_ms: clock() - started, runs, ...(refusal !== undefined ? { refusal } : {}),
  });
  const hold: LaneHold = {};
  const own = { ...options, prefix: MERGE_CHECK_PREFIX };
  try {
    const leftover = await removeLeftovers(own);
    if (leftover !== undefined && !options.signal.aborted) {
      return done('failed', new FactoryError(MERGE_CHECK_FAILED, `An earlier merge check of ${options.ticket} left a worktree that could not be removed (${leftover}); nothing was merged.`));
    }
    let tips = await fetchTips(options);
    for (let round = 1; ; round += 1) {
      const run = await checkOnce(own, tips, hold);
      runs.push(run);
      if (run.outcome !== 'passed') {
        return done(run.outcome, refusalOf(run, options.base));
      }
      const after = await fetchTips(options);
      if (after.base === tips.base && after.head === tips.head) {
        return done('passed');
      }
      if (round >= MERGE_CHECK_ROUNDS) {
        const moving = after.base !== tips.base ? `the base ${options.base}` : `the branch ${options.branch}`;
        return done('failed', new FactoryError(MERGE_CHECK_FAILED, `The change was checked, but ${moving} keeps moving on origin; merge again.`));
      }
      tips = after;
    }
  } catch (error) {
    if (options.signal.aborted) {
      return done('aborted', cancelled());
    }
    return done('failed', error instanceof FactoryError ? error : new FactoryError('fetch_failed', messageOf(error)));
  } finally {
    await hold.held?.release();
  }
}

// The outcome can reflect cancellation after the last run ended.
export function mergeCheckedEvent(iteration: number, check: MergeCheck, command: string, outcome: MergeCheckOutcome = check.outcome): EventRecord {
  const last = check.runs.at(-1);
  return {
    ts: now(), iteration, type: 'merge_checked', base_commit: check.base_commit, outcome, duration_ms: check.duration_ms,
    ...(last?.tree !== undefined ? { tree: last.tree } : {}), command, ...(last?.reused !== undefined ? { reused: last.reused } : {}),
  };
}

export function checkMergeable(job: Job, running: RunningReview | undefined): asserts job is Job & { mr: JobMr } {
  if (job.state !== 'pushed' || job.mr === null) {
    throw new FactoryError('invalid_state', `sf mr merge needs a pushed job with a merge request (sf mr create opens one); the job is ${job.state}${job.state === 'pushed' ? ' without one' : ''}.`);
  }
  if (job.mr.state !== 'open') {
    throw new FactoryError('invalid_state', `The merge request #${job.mr.number} is ${job.mr.state}; only an open one is merged.`);
  }
  if (running !== undefined) {
    throw new FactoryError('invalid_state', `A merge check is running for ${job.workspace}/${job.ticket}; wait for its end.`);
  }
}

export const OBSERVED_TAIL_LINES = 60;

// The tail comes from the last run and can be empty, even when there is a diagnostic.
export interface MergeCheckObservation {
  outcome: MergeCheckOutcome;
  diagnostic: string | undefined;
  outputTail: string[];
}

export interface MergeOptions {
  onOutcome?: (observed: MergeCheckObservation) => void | Promise<void>;
}

class LineTail {
  readonly #limit: number;
  #lines: string[] = [''];

  constructor(limit: number) {
    this.#limit = limit;
  }

  push(chunk: Buffer): void {
    const parts = chunk.toString('utf8').split('\n');
    this.#lines[this.#lines.length - 1] += parts[0]!;
    this.#lines.push(...parts.slice(1));
    if (this.#lines.length > this.#limit + 1) {
      this.#lines = this.#lines.slice(-(this.#limit + 1));
    }
  }

  lines(): string[] {
    const all = this.#lines.at(-1) === '' ? this.#lines.slice(0, -1) : this.#lines;
    return all.slice(-this.#limit);
  }
}

export interface MergeCheckPorts {
  store: JobStorePort;
  locks: LockPort;
  sessions: LivePort;
  settings: SettingsPort;
  stop: StopPort;
}

export class MergeChecks {
  readonly #ports: MergeCheckPorts;

  constructor(ports: MergeCheckPorts) {
    this.#ports = ports;
  }

  // Prepare and merge share one lock acquisition when there is no test command. Otherwise
  // reacquire it after testing and give merge the tested head. Call onOutcome after writing
  // any merge_checked event and before merge or refusal. An observer error only gets logged.
  async merge<P, T>(workspaceName: string, ticket: string, prepare: (job: Job & { mr: JobMr }) => Promise<P>, merge: (job: Job & { mr: JobMr }, prepared: P, head: string | undefined) => Promise<T>, options: MergeOptions = {}): Promise<T> {
    const { store, locks, sessions, settings, stop } = this.#ports;
    const key = `${workspaceName}/${ticket}`;
    type Started = { checked: false; merged: T } | { checked: true; job: Job; workspace: Workspace; command: string; prepared: P; running: RunningReview };
    const started = await locks.locked(async (): Promise<Started> => {
      const job = await store.job(workspaceName, ticket);
      checkMergeable(job, sessions.reviews.get(key));
      const workspace = await settings.resolve(workspaceName);
      const prepared = await prepare(job);
      if (workspace.testCommand === undefined) {
        return { checked: false, merged: await merge(job, prepared, undefined) };
      }
      if (stop.isStopping()) {
        throw new FactoryError('runner_stopping', 'The factory is stopping; no merge check starts.');
      }
      const running: RunningReview = { reviewer: TESTS_RUNNER, iteration: job.iteration, controller: new AbortController() };
      sessions.reviews.set(key, running);
      return { checked: true, job, workspace, command: workspace.testCommand, prepared, running };
    });
    if (!started.checked) {
      return started.merged;
    }
    const { job, workspace, command, prepared, running, running: { controller: { signal } } } = started;
    const { config } = settings;
    const lane: MergeCheckLane | undefined = config.testLane === true ? {
      stateDir: config.stateDir, holder: `${workspaceName}/${ticket} merge check`,
      onWait: (holder) => this.#note(job, { type: 'merge_check_waiting', holder }),
      onSkip: (reason) => this.#note(job, { type: 'merge_check_lane_skipped', reason }),
    } : undefined;
    // Hold the mark through the merge so local test steps defer to it. On cancellation,
    // release the mark without waiting for cleanup.
    const mark = lane && await holdMergeCheckMark({ stateDir: lane.stateDir, signal }).catch((error: unknown) => (
      console.error(`merge check of ${key}: the test lane's mark could not be taken; the check goes on without it: ${messageOf(error)}`), undefined));
    signal.addEventListener('abort', () => void mark?.release(), { once: true });
    const shadow = new MergeCheckShadow();
    let tail = new LineTail(OBSERVED_TAIL_LINES);
    const onRound = (worktree: string): ((chunk: Buffer) => void) => {
      const recorded = shadow.onRound(worktree);
      const own = (tail = new LineTail(OBSERVED_TAIL_LINES));
      return (chunk) => {
        recorded(chunk);
        own.push(chunk);
      };
    };
    const observe = async (observed: MergeCheckObservation): Promise<void> => {
      try {
        await options.onOutcome?.(observed);
      } catch (error) {
        console.error(`merge check of ${key}: its observer failed: ${messageOf(error)}`);
      }
    };
    let outcome: { check: MergeCheck } | { error: unknown };
    try {
      const check = await checkMerge({
        checkout: workspace.workCheckout, worktreeRoot: config.worktreeRoot, workspace: workspaceName, ticket, base: job.base, branch: pushedBranch(job), command,
        timeoutMs: config.testTimeoutMs ?? DEFAULT_TEST_TIMEOUT_MS, signal,
        // Bound the Git lock wait when the lane is enabled so a stuck lock cannot strand it.
        ...worktreeLocks(locks, workspaceName, signal, lane && GIT_LOCK_WAIT_MS),
        hidden: async (worktree) => (await pathDenials({
          session: 'job', workspace: workspaceName, checkout: workspace.workCheckout, worktree, stateDir: config.stateDir, worktreeRoot: config.worktreeRoot,
        })).sandbox.denyRead,
        ...(lane !== undefined ? { lane } : {}),
        reusable: (tree) => reusableRun((n) => store.jobs.readTests(workspaceName, ticket, n), job.iteration, tree, command),
        onRound,
      });
      outcome = { check };
    } catch (error) {
      outcome = { error };
    }
    return locks.locked(async () => {
      const ours = sessions.reviews.get(key) === running;
      if (ours) {
        sessions.reviews.delete(key);
      }
      const aborted = !ours || signal.aborted;
      if ('error' in outcome) {
        await observe({ outcome: aborted ? 'aborted' : 'failed', diagnostic: aborted ? undefined : messageOf(outcome.error), outputTail: tail.lines() });
        throw aborted ? cancelled() : outcome.error;
      }
      // A reset can replace the job during the check. Write only to the same run, with any
      // shadow results first.
      const current = await store.jobs.read(workspaceName, ticket);
      if (current !== undefined && current.created_at === job.created_at) {
        if (!aborted) {
          await shadow.record(store.jobs, current, outcome.check);
        }
        await store.jobs.appendEvent(workspaceName, ticket, mergeCheckedEvent(current.iteration, outcome.check, command, aborted ? 'aborted' : outcome.check.outcome));
      }
      await observe({
        outcome: aborted ? 'aborted' : outcome.check.outcome, diagnostic: aborted ? undefined : outcome.check.refusal?.message, outputTail: tail.lines(),
      });
      if (aborted) {
        throw cancelled();
      }
      if (outcome.check.refusal !== undefined) {
        throw outcome.check.refusal;
      }
      if (current === undefined || current.created_at !== job.created_at) {
        throw cancelled();
      }
      checkMergeable(current, undefined);
      return merge(current, prepared, outcome.check.runs.at(-1)!.head_commit);
    }).finally(() => mark?.release());
  }

  // Under the lock, verify that a reset has not replaced the run before writing its note.
  async #note(job: Job, note: { type: 'merge_check_waiting'; holder: string } | { type: 'merge_check_lane_skipped'; reason: string }): Promise<void> {
    const { store, locks } = this.#ports;
    try {
      await locks.locked(async () => {
        const current = await store.jobs.read(job.workspace, job.ticket);
        if (current !== undefined && current.created_at === job.created_at) {
          await store.jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration: current.iteration, ...note });
        }
      });
    } catch (error) {
      console.error(`merge check of ${job.workspace}/${job.ticket}: the ${note.type} event could not be written: ${messageOf(error)}`);
    }
  }
}
