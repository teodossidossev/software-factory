// Shared helpers and runtime types for job execution.
import type { Stats } from 'node:fs';
import { lstat, mkdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { TASK_DIR } from '../task-file.js';
import { FactoryError } from '../errors.js';
import type { Onto } from '../fix-history.js';
import type { GATE_REVIEWER } from '../gate.js';
import { runGit } from '../git.js';
import type { Job, JobStore } from '../jobs.js';
import type { LedgerEntry, SIMPLIFIER } from '../ledger.js';
import type { Workspace } from '../registry.js';
import type { REVIEWER } from '../review.js';
import type { Launch } from '../runner.js';
import type { ImplementerSession } from '../session.js';
import type { Retired } from './dto.js';
import type { E2E_RUNNER, TESTS_RUNNER } from './events.js';

export const MAX_REPORT_BYTES = 64 * 1024;

const MAX_SLUG = 40;

export function slugify(title: string): string {
  const trim = (value: string): string => value.replace(/^-+|-+$/g, '');
  return trim(trim(title.toLowerCase().replace(/[^a-z0-9]+/g, '-')).slice(0, MAX_SLUG));
}

export function branchName(ticket: string, title: string): string {
  const slug = slugify(title);
  return slug === '' ? ticket : `${ticket}-${slug}`;
}

export async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch { // Treat any stat failure as absence.
    return false;
  }
}

const LS_REMOTE_TIMEOUT_MS = 30_000;

// Hold the workspace's Git lock. Return true to allow deletion. Return false if the local
// branch cannot be resolved. Throw restart_refused if a found branch cannot safely be deleted.
export async function restartableBranch(checkout: string, job: Job): Promise<boolean> {
  const ref = `refs/heads/${job.branch}`;
  if ((await runGit(checkout, ['rev-parse', '--verify', '--quiet', ref])).code !== 0) {
    return false;
  }
  const refuse = (reason: string): FactoryError => new FactoryError('restart_refused', `The restart was refused: ${reason}. Nothing was changed.`);
  if (job.base_commit === null) {
    throw refuse(`the branch ${job.branch} exists, but the job never created it (it has no base commit); rename or delete it by hand`);
  }
  const count = await runGit(checkout, ['rev-list', '--count', `${job.base_commit}..${ref}`]);
  const commits = Number(count.stdout.toString('utf8').trim());
  if (count.code !== 0 || !Number.isInteger(commits)) {
    throw refuse(`the commits of ${job.branch} beyond the base could not be counted (${count.stderr.trim().slice(0, 300)})`);
  }
  if (commits > 0) {
    throw refuse(`the branch ${job.branch} has ${commits} commit(s) beyond the base; push or delete it by hand first`);
  }
  if (job.mr !== null) {
    throw refuse(`the branch ${job.branch} has a merge request (#${job.mr.number})`);
  }
  const upstream = await runGit(checkout, ['config', '--get', `branch.${job.branch}.remote`]);
  if (upstream.code === 0 && upstream.stdout.toString('utf8').trim() !== '') {
    throw refuse(`the branch ${job.branch} has an upstream (${upstream.stdout.toString('utf8').trim()}): it was pushed`);
  }
  const tracking = (await runGit(checkout, ['for-each-ref', '--format=%(refname)', 'refs/remotes/'])).stdout.toString('utf8').split('\n')
    .filter((name) => name.endsWith(`/${job.branch}`));
  if (tracking.length > 0) {
    throw refuse(`the branch ${job.branch} was pushed (${tracking.map((name) => name.replace(/^refs\/remotes\//, '')).join(', ')})`);
  }
  // A push may leave no local tracking branch or upstream. Refuse restart if any remote
  // cannot be checked.
  const remotes = await runGit(checkout, ['remote']);
  if (remotes.code !== 0) {
    throw refuse(`the remotes of the checkout could not be listed (${remotes.stderr.trim().slice(0, 300)})`);
  }
  for (const name of remotes.stdout.toString('utf8').split('\n').map((line) => line.trim()).filter((line) => line !== '')) {
    const remote = await runGit(checkout, ['ls-remote', '--heads', name, ref], 64 * 1024, LS_REMOTE_TIMEOUT_MS);
    if (remote.code !== 0) {
      throw refuse(`the remote ${name} could not be asked whether ${job.branch} was pushed (${remote.code === null ? `no answer within ${LS_REMOTE_TIMEOUT_MS / 1000} s` : remote.stderr.trim().slice(0, 300)})`);
    }
    if (remote.stdout.toString('utf8').trim() !== '') {
      throw refuse(`the branch ${job.branch} is on the remote ${name}: it was pushed`);
    }
  }
  return true;
}

// A recorded skip counts as an absent gate, including for Pause and status.
export async function gateSkipped(jobs: JobStore, job: Job): Promise<boolean> {
  try {
    return (await jobs.readGateLevel(job.workspace, job.ticket, job.iteration))?.ran === false;
  } catch { // An unreadable gate-level file counts as no decision.
    return false;
  }
}

export interface Live {
  workspace: Workspace;
  session: ImplementerSession;
  cwd: string;
  // A missing guardTurns count means zero.
  mr?: { targetRef: string; guardTurns?: number };
}

export const DASHBOARD_SCREENSHOTS_RUNNER = 'dashboard_screenshots';
export const VISUAL_RUNNER = 'visual';

// A joint round shares one controller across both reviewers.
export interface RunningReview {
  reviewer: typeof REVIEWER | typeof GATE_REVIEWER | typeof SIMPLIFIER | typeof TESTS_RUNNER | typeof E2E_RUNNER | typeof DASHBOARD_SCREENSHOTS_RUNNER | typeof VISUAL_RUNNER;
  iteration: number;
  controller: AbortController;
}

export interface ExecutionOptions {
  // Without runner, this process delegates job turns and reviews to runners.
  runner?: { workspace: string; ticket: string };
  // Defaults to spawning sf run.
  launch?: Launch;
  // Tests can supply a /proc tree for the sandbox config lock scan.
  lockProc?: string;
  // Read at each queue start. Defaults to config.maxJobs.
  maxRunning?: () => Promise<number>;
  // Archive the Task and retire its job under one lock. Without this, Archive retires only
  // the job. landingId identifies the landing that owns the ticket.
  archiveTicket?: (workspace: string, ticket: string, landingId?: string) => Promise<Retired | undefined>;
}

export interface FixOptions {
  counts?: Partial<Pick<Job, 'gate_fixes' | 'gate_stalled'>>;
  ledger?: LedgerEntry[];
  fromStop?: boolean;
  title?: string;
  overLimit?: boolean;
  // A user Fix bypasses the review round limit, counts as a Fix, and is attributed to the user.
  byUser?: boolean;
  // Tests, E2E and Conflict fixes use the tests transition, bypass the review round limit
  // and leave fixes unchanged.
  fromTests?: boolean;
  // Save the worktree target with the Fix so replay moves it before the turn.
  onto?: Onto;
  // A landing recovery Fix bypasses the review round limit and counts as a Fix.
  // From pushed, it uses recover_landing. From working, it saves without a transition.
  fromLanding?: boolean;
}

// Return undefined only for ENOENT. Propagate other errors.
export async function lstatOrMissing(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

// Unlink a symlink at the Task directory before creating it so writes cannot follow it.
export async function ownTaskDir(worktree: string): Promise<string> {
  const dir = join(worktree, TASK_DIR);
  const info = await lstatOrMissing(dir);
  if (info?.isDirectory() === true) {
    return dir;
  }
  if (info !== undefined) {
    console.error(`replaced ${dir}: it was not a folder`);
    await unlink(dir);
  }
  await mkdir(dir, { mode: 0o700 });
  return dir;
}
