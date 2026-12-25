// What more than one part of the job lifecycle uses: the report's size bound, the branch name and
// file helpers, the restart's check of the old branch, the gate's skip, and the runtime types of a job's session, of a running review, of
// Execution's options and of a Fix section's options (what the parts that write a Fix section
// pass). The data shapes are in ./dto.ts, the codes and refusals in ./errors.ts, the Implementer's
// text in ./prompts.ts and the tests event in ./events.ts.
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
import type { EngineSelector } from './workflow-dispatch.js';

export const MAX_REPORT_BYTES = 64 * 1024;

const MAX_SLUG = 40;

// Branch slug: the title lowercased, runs of other characters than a-z and 0-9 as "-", trimmed,
// at most 40 characters.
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
  } catch { // stat fails: the path does not exist
    return false;
  }
}

// How long sf restart waits for a remote to say whether the old branch was pushed.
const LS_REMOTE_TIMEOUT_MS = 30_000;

// Whether the old job's branch is to be deleted at restart: false when the checkout has no such
// branch; true when it has no commit beyond the job's base commit and was never pushed (no
// merge request, no upstream, no remote-tracking branch, on no configured remote); refused otherwise
// (restart_refused, with the reason). Only under the workspace's Git lock.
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
  // Every configured remote is asked: a push needs no upstream and no fetched
  // remote-tracking branch. One that cannot answer refuses: the branch may be on it.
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

// Whether the job's last iteration skipped the gate by its gate level: its gate-level.json
// says ran: false. Then the gate counts as absent, as with the gate off (the gate's status, the step
// a pause interrupts). A file that cannot be read counts as no decision.
export async function gateSkipped(jobs: JobStore, job: Job): Promise<boolean> {
  try {
    return (await jobs.readGateLevel(job.workspace, job.ticket, job.iteration))?.ran === false;
  } catch { // a file that cannot be read counts as no decision
    return false;
  }
}

export interface Live {
  workspace: Workspace;
  session: ImplementerSession;
  // The session's cwd: the job's worktree.
  cwd: string;
  // During MR preparation: the target's ref name, the files of a stopped rebase while the
  // conflict turn runs, the MR text turns the guard asked for (absent: 0), the previous error the
  // MR text turn's prompt carried, and whose rebase the conflict turn resolves (origin: MR
  // preparation's, or the move's onto the base), for a park on a usage limit (mr-limit.ts).
  mr?: { targetRef: string; conflicts?: string[]; guardTurns?: number; previousError?: string; origin?: 'mr' | 'move' };
}

// The reviewer name of MR preparation's dashboard capture among the running reviews
// (src/execution/dashboard-screenshots-step.ts).
export const DASHBOARD_SCREENSHOTS_RUNNER = 'dashboard_screenshots';
// The reviewer name of the paired screenshots' capture (src/execution/workflow-visual.ts).
export const VISUAL_RUNNER = 'visual';

// A review in progress, one at a time per job: a review round (src/round.ts: the Claude review and
// the gate of a joint round together, reviewer then Claude's, or the one of them that runs), the
// simplification pass, the run of the workspace's test command (tests), the e2e step's wait for
// the e2e lock and run of its e2e command (e2e), the dashboard's capture (dashboard_screenshots) or
// the paired screenshots' capture (visual); the iteration it reviews and what cancels it (one
// controller for both sessions of a round).
export interface RunningReview {
  reviewer: typeof REVIEWER | typeof GATE_REVIEWER | typeof SIMPLIFIER | typeof TESTS_RUNNER | typeof E2E_RUNNER | typeof DASHBOARD_SCREENSHOTS_RUNNER | typeof VISUAL_RUNNER;
  iteration: number;
  controller: AbortController;
}

export interface ExecutionOptions {
  // Runner mode (sf run): the one job this Execution runs. Without it the Execution is sf serve's,
  // which runs no turn and no review itself.
  runner?: { workspace: string; ticket: string };
  // How sf serve starts a runner; the default spawns `sf run`.
  launch?: Launch;
  // The /proc directory the sandbox's config lock check scans (LockScan.proc); the real
  // /proc without it. Only tests give another (TestHooks.procDir, src/test-hooks.ts).
  lockProc?: string;
  // The run queue's limit max_running, read at each start of the queue's own (sf serve reads it
  // from queue.json); without it, config.maxJobs.
  maxRunning?: () => Promise<number>;
  // sf serve: Setup's ticket archive (src/setup.ts archiveTicket), bound late as Setup is built after
  // the Execution: moves the ticket's active Task file to the archive and retires its finished job in
  // one lock acquisition; the retired job, if any. Without it the Archive retires the job alone.
  // landingId: the automatic landing's own Archive of a ticket it owns (src/execution/auto-land.ts).
  archiveTicket?: (workspace: string, ticket: string, landingId?: string) => Promise<Retired | undefined>;
  // The engine each job runs on (src/execution/workflow-dispatch.ts); without it jobEngine, which
  // answers classic. sf serve and the job's runner must be given the same selector.
  engine?: EngineSelector;
}

// The options of a Fix section (fix).
export interface FixOptions {
  // What else the Fix counts for (the gate's gate_fixes and gate_stalled).
  counts?: Partial<Pick<Job, 'gate_fixes' | 'gate_stalled'>>;
  ledger?: LedgerEntry[];
  fromStop?: boolean;
  title?: string;
  overLimit?: boolean;
  // The Fix of the user's Must fix on a resuming settle: written even at SF_MAX_ITERATIONS (the
  // limit stops the factory's own rounds), counted in fixes, recorded in the history as the user's.
  byUser?: boolean;
  // The Tests Fix, the E2E Fix or a merge's Conflict, from preparing_mr: no checkFix, the
  // transition's action is tests, written even at SF_MAX_ITERATIONS, and fixes is not counted
  // (TEST_FIX_ROUNDS bounds the Tests Fix, E2E_FIX_ROUNDS the E2E Fix; a Conflict counts nowhere).
  fromTests?: boolean;
  // Where the worktree goes before the turn (src/execution/onto-target.ts): saved with the Fix.
  onto?: Onto;
  // The automatic landing's recovery Fix (src/execution/auto-land-recovery.ts): from pushed, the
  // transition's action is recover_landing; from working (after its merge conflict turn) no state
  // changes; no checkFix, written even at SF_MAX_ITERATIONS, counted in fixes.
  fromLanding?: boolean;
}

// lstat of path; undefined when nothing is there, any other error thrown.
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

// The worktree's .software-factory/ as a folder of its own: anything else in its place (a link the
// Implementer made, a file) is unlinked, never followed, and the folder made, mode 0o700.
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
