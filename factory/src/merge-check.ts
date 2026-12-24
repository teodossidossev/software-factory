// The merge check: before sf mr merge (and the dashboard's Merge) merges a job's merge request on
// the Git host, a workspace with a test command checks the change against its base as it is now.
// The factory fetches the base and the MR branch from origin, merges the branch's head into the
// base's commit with `git merge --no-ff --no-edit` in a temporary detached worktree
// (<worktreeRoot>/<workspace>/.merge-check-<ticket>-<random>), and runs the test command there in
// the sandbox of the job's own test runs (src/test-command.ts, with the path denials of a job
// session for that worktree). A run whose merge has the tree of an earlier pass of the job with the
// same command (its tests-<N>.json, up to the job's iteration) passes without the sandbox, the lane
// or the command; the fetch after it stays. With SF_TEST_LANE on, the first run to get to the test
// command takes the machine-wide test lane (src/test-lane.ts) as a merge check, ahead of waiting test
// steps, and holds it until the check ends, and the lane's mark until the merge has ended, so the landing
// comes before the next test step; the wait does not count toward the run's time limit. A conflict, a run
// that fails, times out or cannot run, or a sandbox that cannot be built refuses the merge
// (mr_check_failed); a base or a branch that moved on origin during a passing run is checked once more,
// and a second move refuses. The worktree is removed however a run ends; one that cannot be removed, or
// whose removal cannot be verified, refuses the merge, and so does a leftover of an earlier check that
// cannot be. Git runs through runGit (no hooks, no fsmonitor), the merge commit unsigned, under a fixed
// identity and without automatic maintenance, so no program of the repository's or of the user's Git
// config runs and no Git process outlives the check.
//
// MergeChecks wraps the merge of the job's merge request: the check runs outside the operation lock
// (it takes minutes), registered as the job's running review, so stop(), sf reset and abort cancel it
// (runner_stopping) as they cancel a test run, its Git calls and its test run killed; each check is
// one merge_checked event of the job, after the shadow results of its runs (one per run, each with
// its output log: src/execution/test-result-hooks.ts); the merge itself happens under the lock, only
// after a check that passed.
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

// How a run of the check ended: the tests passed on the merged result, failed (or could not run, or
// the check could not be set up), the merge conflicted, the run timed out, or it was cancelled.
export const MERGE_CHECK_OUTCOMES = ['passed', 'failed', 'conflict', 'timed_out', 'aborted'] as const;
export type MergeCheckOutcome = (typeof MERGE_CHECK_OUTCOMES)[number];

// The refusal of a merge whose check did not pass.
export const MERGE_CHECK_FAILED = 'mr_check_failed';

// The runs of one check at most: the first, and one more when origin moved during it.
export const MERGE_CHECK_ROUNDS = 2;

// The folder name of a check's worktree starts with this, then the ticket, "-" and RANDOM_HEX.
export const MERGE_CHECK_PREFIX = '.merge-check-';
const RANDOM_BYTES = 6;
const RANDOM_HEX = new RegExp(`^[0-9a-f]{${RANDOM_BYTES * 2}}$`);

// What a refusal quotes of a failure: its first lines; of a run's output, its last lines.
export const FAILURE_LINES = 20;
const OUTPUT_BYTES = 2048;
// The conflicting paths a refusal names at most.
const CONFLICT_PATHS = 10;

// The bound of each Git call of the check (the fetches, the worktree and its submodules, the merge),
// and of the test step's run on the merge (src/execution/test-step.ts: its commit too).
export const GIT_TIMEOUT_MS = 120_000;
// The bound of each Git call of a worktree's clean-up (remove, prune, list).
const CLEANUP_TIMEOUT_MS = 60_000;
// The signal of the clean-up's Git calls: never aborted (a cancelled check still cleans up), given
// so that runGit kills each one's whole process group at its timeout.
const CLEANUP_SIGNAL = new AbortController().signal;

// The merge's author, committer and fixed date, and those of the test step's commit of the change (the same
// merge is the same commit): only a temporary branch may take them out (execution/github-tests.ts).
export const MERGE_IDENTITY: Record<string, string> = {
  GIT_AUTHOR_DATE: '@0 +0000', GIT_COMMITTER_DATE: '@0 +0000',
  GIT_AUTHOR_NAME: 'Software Factory', GIT_AUTHOR_EMAIL: 'merge-check@software-factory.invalid',
  GIT_COMMITTER_NAME: 'Software Factory', GIT_COMMITTER_EMAIL: 'merge-check@software-factory.invalid',
};

// The merge itself: no automatic gc or maintenance, which would start Git processes that outlive the
// check; unsigned, without a signature check, whatever the user's config says.
const MERGE_ARGS: readonly string[] = ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'merge', '--no-ff', '--no-edit', '--no-gpg-sign', '--no-verify-signatures'];

// What the helpers of a temporary worktree use (the merge check's, and the test step's run on the
// merge, src/execution/test-step.ts): the check's options they read, and prefix, the start of the
// folder's name (MERGE_CHECK_PREFIX for the merge check), followed by the ticket, "-" and RANDOM_HEX.
export type CheckWorktreeOptions = Pick<MergeCheckOptions, 'checkout' | 'worktreeRoot' | 'workspace' | 'ticket' | 'signal' | 'gitLocked' | 'cleanupLocked' | 'gitTimeoutMs'> & { prefix: string };

// The folder of a new temporary worktree: <worktreeRoot>/<workspace>/<prefix><ticket>-<RANDOM_HEX>.
export function checkWorktreePath(options: CheckWorktreeOptions): string {
  return join(options.worktreeRoot, options.workspace, `${options.prefix}${options.ticket}-${randomBytes(RANDOM_BYTES).toString('hex')}`);
}

// What a log line calls the user of a temporary worktree: its prefix without the dots and dashes at
// its ends, in words ("merge check").
const userOf = (options: CheckWorktreeOptions): string => options.prefix.replace(/^\.+|-+$/gu, '').replaceAll('-', ' ');

// How a run ended, told apart where its outcome is not (the shadow record reads it, never failure's
// text): passed (a reuse too), the test command failed, timed out or could not run (unavailable),
// the merge conflicted, failed or ran past the Git timeout, the worktree or the sandbox could not be
// set up, or the worktree could not be removed after the run.
export const MERGE_CHECK_ENDINGS = ['passed', 'command_failed', 'timeout', 'conflict', 'merge_failed', 'merge_timeout', 'setup_failed', 'unavailable', 'removal_failed'] as const;
export type MergeCheckEnding = (typeof MERGE_CHECK_ENDINGS)[number];

// One run of the check: the base's commit it merged into, the MR branch's head it merged, how it
// ended, how long it took, and why it did not pass (failed, conflict, timed_out); the merge's tree
// when it is known, and the earlier run of the job it took over instead of running (reused). ending:
// how it ended, absent for a cancelled run; command_reason: the test command's own reason, when it
// ran and gave one (why it could not run, a watched path it changed); timeout_reason: how long the
// command ran before its timeout, when it timed out (failure names the command's own reason first).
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

// How a run's steps ended: what runIn decides of a run.
type RunEnding = Pick<MergeCheckRun, 'outcome' | 'failure' | 'tree' | 'reused' | 'ending' | 'command_reason' | 'timeout_reason'>;

// The commits of the base and of the MR branch on origin.
interface Tips {
  base: string;
  head: string;
}

export interface MergeCheckOptions {
  // The workspace's work checkout: its origin, and where the worktree is registered.
  checkout: string;
  worktreeRoot: string;
  workspace: string;
  ticket: string;
  base: string;
  branch: string;
  command: string;
  timeoutMs: number;
  signal: AbortSignal;
  // The paths hidden in the run's sandbox, for the check's worktree.
  hidden: (worktree: string) => Promise<readonly string[]>;
  // The workspace's Git lock, around each Git call on the checkout.
  gitLocked: <T>(work: () => Promise<T>) => Promise<T>;
  // The same around the removal of a worktree, which a cancelled check still does (default: gitLocked).
  cleanupLocked?: <T>(work: () => Promise<T>) => Promise<T>;
  // The clock of the durations, in ms (default: Date.now).
  now?: () => number;
  // The bound of each fetch and of the merge (default: GIT_TIMEOUT_MS).
  gitTimeoutMs?: number;
  // The machine-wide test lane (src/test-lane.ts), taken as a merge check the first time a run gets
  // to its test command and held until the check ends; none: the check runs without it.
  lane?: MergeCheckLane;
  // The earlier run of the job that passed on a tree with the check's command (reusableRun of
  // src/test-command.ts): a run whose merge has that tree passes without the sandbox, the lane or the
  // command. None: every run runs the command.
  reusable?: (tree: string) => Promise<ReusedRun | undefined>;
  // Told as each run starts, with the worktree it runs in: what it returns reads the run's test
  // command output as it comes (the shadow record's log of the run).
  onRound?: (worktree: string) => (chunk: Buffer) => void;
}

// The test lane of a check: where it is, who takes it, what a wait is told (its holder), and what a
// lane that cannot be taken is told (why; the check then runs without it); each awaited.
export interface MergeCheckLane {
  stateDir: string;
  holder: string;
  onWait: (holder: string) => void | Promise<void>;
  onSkip: (reason: string) => void | Promise<void>;
  // Where flock's PATH comes from (default: process.env).
  env?: NodeJS.ProcessEnv;
}

// The lane of one check, across its runs: held from its grant until the check ends, or skipped once
// a take failed.
interface LaneHold {
  held?: TestLane;
  skipped?: true;
}

// A check as a whole (its merge_checked event): how it ended (failed too when the fetch failed or
// origin kept moving), the base's commit of its last run (null when no run started), and how long it
// took; its runs, and why the merge is refused (none when it passed).
export interface MergeCheck {
  outcome: MergeCheckOutcome;
  base_commit: string | null;
  duration_ms: number;
  runs: MergeCheckRun[];
  refusal?: FactoryError;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// The first lines of a text.
const firstLines = (text: string): string => text.split('\n').slice(0, FAILURE_LINES).join('\n');

// The refusal of a check that was cancelled: nothing is merged.
const cancelled = (): FactoryError => new FactoryError('runner_stopping', 'The merge check was cancelled; nothing was merged.');

// Fetches the base and the MR branch from origin into their remote-tracking refs, in one fetch that
// the check's cancellation stops, and reads their commits.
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

// Merges head into the worktree's detached base: undefined when it merged, else a conflict with the
// paths, a failure of Git itself, or aborted when the signal cancelled the listing of the paths.
// Each Git call is bounded by timeoutMs and stopped by signal.
export async function mergeHead(path: string, branch: string, head: string, signal: AbortSignal, timeoutMs: number): Promise<Pick<MergeCheckRun, 'outcome' | 'failure' | 'ending'> | undefined> {
  const args = [...MERGE_ARGS, head];
  const merged = await runGit(path, args, 1024 * 1024, timeoutMs, MERGE_IDENTITY, undefined, signal);
  if (merged.code === 0) {
    return undefined;
  }
  // The conflicting paths, under the same bound and cancellation as the merge.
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

// The tree of the worktree's HEAD after a merge (`git rev-parse HEAD^{tree}`), bounded by timeoutMs
// and stopped by signal as the merge is; undefined, logged with why, when Git does not name one.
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
    // A cancelled run says nothing of its tree.
    if (!signal.aborted) {
      console.error(`the tree of ${path} is not known, so no earlier run is reused: ${messageOf(error)}`);
    }
  }
  return undefined;
}

// How a run of the test command ended, as a run of the check; its ending (a timeout first) and the
// command's own reason and a timeout's kept apart.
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

// Whether something is at path; anything but "not there" (ENOENT) counts as there.
const present = (path: string): Promise<boolean> => lstat(path).then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT');

// A clean-up Git call on the checkout, under the workspace's Git lock as locked takes it: its failure, or undefined.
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

// The worktrees the checkout has registered, by path; the failure when Git cannot list them.
async function listedWorktrees(options: CheckWorktreeOptions, locked?: MergeCheckOptions['gitLocked']): Promise<{ failure?: string; paths: string[] }> {
  const listed = await cleanupGit(options, ['worktree', 'list', '--porcelain', '-z'], locked);
  if (listed.failure !== undefined) {
    return { failure: `the checkout's worktrees could not be listed: ${listed.failure}`, paths: [] };
  }
  return { paths: listed.stdout.split('\0').filter((field) => field.startsWith('worktree ')).map((field) => field.slice('worktree '.length)) };
}

// Removes a check's worktree, every step tried whatever the one before did: its folder, then
// `git worktree remove --force` (when the folder is still there) and prune; then it checks that the
// folder is gone and the checkout lists no such worktree. Returns why it may still be there (on
// disk, registered, or not known because a step or the check itself failed), or undefined once it is
// known to be gone. Never throws.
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
  // Git records the worktree by its real path.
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

// Removes the worktrees of the ticket's checks (their folders start with options.prefix) that an
// sf serve stopped mid-check left behind, on disk or only registered. Only one check of a job runs
// at a time, so any found is a leftover.
// Returns why one may still be there (or the folder or the checkout's worktrees could not be read),
// or undefined.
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

// Creates the check's detached worktree at commit, with its submodules, under the workspace's Git
// lock; the check's cancellation and the Git timeout stop each call with all it started (the
// checkout's filters, the submodules' fetch). Throws why it could not.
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

// One run: a detached worktree at the base's commit, the merge of the head, the test command in the
// sandbox; the worktree removed however it ends. A worktree that cannot be removed fails a run that
// passed; a cancelled one stays aborted.
async function checkOnce(options: MergeCheckOptions & CheckWorktreeOptions, tips: Tips, hold: LaneHold): Promise<MergeCheckRun> {
  const clock = options.now ?? Date.now;
  const started = clock();
  const path = checkWorktreePath(options);
  const output = options.onRound?.(path);
  let ending: RunEnding;
  try {
    ending = await runIn(options, tips, path, hold, output);
  } finally {
    // The command has ended: a cancelled check's lane goes at once, however long the removal waits for the Git lock.
    const letGo = (): void => void (options.signal.aborted && hold.held?.release());
    options.signal.addEventListener('abort', letGo, { once: true });
    letGo();
    const left = await removeCheckWorktree(options, path).finally(() => options.signal.removeEventListener('abort', letGo));
    if (left !== undefined) {
      ending ??= { outcome: 'failed', ending: 'removal_failed', failure: left };
      if (ending.outcome === 'passed') {
        // Nothing of the pass stands, a reuse neither; the merge's tree and the command's reason stay known.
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

// Takes the check's test lane the first time a run gets to its test command: false when the check
// was cancelled during the wait. A take that rejects lets the check go on without the lane, onSkip
// told once (its own failure logged); SF_TEST_TIMEOUT_MS starts after the wait, at runTestCommand.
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

// The earlier run a run whose merge has tree takes over (options.reusable), or undefined: none
// given, none found, or a lookup that failed (logged; the command runs).
async function reusedFor(options: MergeCheckOptions, tree: string): Promise<ReusedRun | undefined> {
  try {
    return await options.reusable?.(tree);
  } catch (error) {
    console.error(`merge check of ${options.workspace}/${options.ticket}: no earlier run could be looked up for a reuse; the command runs: ${messageOf(error)}`);
    return undefined;
  }
}

// The steps of a run in its worktree at path, until one does not pass or the check is cancelled:
// the worktree, the merge, its tree, then a reuse (an earlier pass of the job on that tree with the
// check's command) or the sandbox, the lane and the command (its output to output, when given).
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
  // Every ending from here on, a cancelled one too, names the merge's tree, when it is known.
  const treeField = tree === undefined ? {} : { tree };
  if (signal.aborted) {
    return { outcome: 'aborted', ...treeField };
  }
  // Only a run whose own tree is known looks one up.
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

// The refusal of a run that did not pass.
function refusalOf(run: MergeCheckRun, base: string): FactoryError {
  if (run.outcome === 'aborted') {
    return cancelled();
  }
  return new FactoryError(MERGE_CHECK_FAILED, `The change fails on ${base} as it is now (${run.base_commit.slice(0, 12)}): ${firstLines(run.failure ?? run.outcome)}`);
}

// The check: runs until one does not pass, or one passes with origin unchanged after it, at most
// MERGE_CHECK_ROUNDS. Never throws: a fetch that fails is the refusal, and a cancellation, wherever
// it comes, is aborted (runner_stopping).
export async function checkMerge(options: MergeCheckOptions): Promise<MergeCheck> {
  const clock = options.now ?? Date.now;
  const started = clock();
  const runs: MergeCheckRun[] = [];
  const done = (outcome: MergeCheckOutcome, refusal?: FactoryError): MergeCheck => ({
    outcome, base_commit: runs.at(-1)?.base_commit ?? null, duration_ms: clock() - started, runs, ...(refusal !== undefined ? { refusal } : {}),
  });
  const hold: LaneHold = {};
  // The check's own temporary worktrees: .merge-check-<ticket>-<random>.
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
    // The lane, held across both rounds, is let go however the check ends.
    await hold.held?.release();
  }
}

// The merge_checked event of a check with command, with how it ended for the merge (aborted when it
// was cancelled after its last step), and of its last run the merge's tree, when known, and the
// earlier run it took over, when it was reused.
export function mergeCheckedEvent(iteration: number, check: MergeCheck, command: string, outcome: MergeCheckOutcome = check.outcome): EventRecord {
  const last = check.runs.at(-1);
  return {
    ts: now(), iteration, type: 'merge_checked', base_commit: check.base_commit, outcome, duration_ms: check.duration_ms,
    ...(last?.tree !== undefined ? { tree: last.tree } : {}), command, ...(last?.reused !== undefined ? { reused: last.reused } : {}),
  };
}

// Refuses a merge unless the job is pushed with an open merge request and no check of it runs.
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

// The ports a merge with its check uses.
// The lines of a run's output an observer of a check is given at most: its last ones.
export const OBSERVED_TAIL_LINES = 60;

// What an observer of a check (MergeChecks.merge's onOutcome) is told once it ended: how it ended
// (aborted for a cancellation), the refusal's message or the error's (none for a pass), and the last
// OBSERVED_TAIL_LINES lines of its last run's test command output, apart from the refusal's own
// FAILURE_LINES (empty when the command printed nothing or did not run).
export interface MergeCheckObservation {
  outcome: MergeCheckOutcome;
  diagnostic: string | undefined;
  outputTail: string[];
}

// MergeChecks.merge's options: the observer told how the check ended.
export interface MergeOptions {
  onOutcome?: (observed: MergeCheckObservation) => void | Promise<void>;
}

// The last lines of a run's output as it comes: every chunk appended, only the last limit complete
// or partial lines kept (no line is cut).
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

  // Merges the job's merge request: prepare (under the lock, before any check) and merge (under the
  // lock, given what prepare returned and the head the check tested, undefined without a check).
  // Without a test command, both in one lock acquisition, as before the check existed. options.onOutcome
  // (the automatic landing's) is told how a check ended, under the lock, after its merge_checked event
  // and before a refusal is thrown or the merge starts; a check that threw is failed with the error's
  // message, a cancelled one aborted. An observer that throws is logged; the merge goes on as it would.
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
    // The lane's mark, held until the merge has ended or was refused: no test step takes the lane between the
    // check and the merge. A cancelled check merges nothing: its mark goes at once, whatever its end waits for.
    const mark = lane && await holdMergeCheckMark({ stateDir: lane.stateDir, signal }).catch((error: unknown) => (
      console.error(`merge check of ${key}: the test lane's mark could not be taken; the check goes on without it: ${messageOf(error)}`), undefined));
    signal.addEventListener('abort', () => void mark?.release(), { once: true });
    const shadow = new MergeCheckShadow();
    // The output of the check's last run, for the observer: each run starts a new tail.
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
        // A cancellation ends the check's waits for the Git lock; with the lane on they have a limit too.
        ...worktreeLocks(locks, workspaceName, signal, lane && GIT_LOCK_WAIT_MS),
        hidden: async (worktree) => (await pathDenials({
          session: 'job', workspace: workspaceName, checkout: workspace.workCheckout, worktree, stateDir: config.stateDir, worktreeRoot: config.worktreeRoot,
        })).sandbox.denyRead,
        ...(lane !== undefined ? { lane } : {}),
        // A pass of this job on the merge's tree with the same command, up to its iteration.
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
      // A cancellation comes first, whatever else the check met.
      const aborted = !ours || signal.aborted;
      if ('error' in outcome) {
        await observe({ outcome: aborted ? 'aborted' : 'failed', diagnostic: aborted ? undefined : messageOf(outcome.error), outputTail: tail.lines() });
        throw aborted ? cancelled() : outcome.error;
      }
      // The event goes to the job the check started on; one that reset archived gets none. The
      // shadow results of a check that was not cancelled go first (never thrown).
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

  // A note of a running check about the test lane (it waits, or runs without it), written as its
  // merge_checked event is: under the lock, only to the job the check started on, with that job's
  // iteration. A note that cannot be written is logged; the check goes on.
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
