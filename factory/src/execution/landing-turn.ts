// Coordinates test lanes with automatic landing. A target move can invalidate tests on a merge,
// so eligible runs wait for likely landings and refresh the target. Expiring waits keep
// stalled landings or mutual waits from blocking tests indefinitely.
import { dirname } from 'node:path';
import { targetBranch } from '../continues.js';
import { pause } from '../host-lock.js';
import type { Job, JobState, JobStore } from '../jobs.js';
import { resolveTarget } from '../mr.js';
import type { CheckWorktreeOptions } from '../merge-check.js';
import { durationText } from '../test-command.js';
import { TEST_LANE_NAMES, type TestLane, type TestLaneOptions, takeTestLane } from '../test-lane.js';
import { type LandingRecord, listLandings } from './auto-land.js';
import type { JobStorePort, LivePort, LockPort, SettingsPort } from './ports.js';
import type { RunningReview } from './shared.js';
import type { TestLaunchSettings } from './workflow-command-settings.js';

// A recent pass can block tests before a landing is claimed. The other job's e2e command runs in
// this time too: a longer one lets the next job go on, and its merge check then finds the new target.
export const LANDING_TURN_MS = 10 * 60_000;
// Expire pending landings by ready_at because the record has no claim timestamp.
export const LANDING_UNDER_WAY_MS = 60 * 60_000;
export const LANDING_POLL_MS = 5000;
// Allow for up to 12 minutes of Git LFS and branch pushes (mr.ts). Use the same limit for saving
// a moved target under the operation lock.
export const GIT_LOCK_WAIT_MS = 15 * 60_000;
// Give a free lock a chance even after earlier calls spent the wait budget.
const GIT_LOCK_LOOK_MS = 1000;

const LANDING_STATES: readonly JobState[] = ['preparing_mr', 'ready_for_human_review', 'pushed'];

// A future timestamp can follow a clock rollback. It cannot hold up tests.
function inTurn(at: string, now: number, limitMs: number): boolean {
  const age = now - Date.parse(at);
  return age >= 0 && age <= limitMs;
}

// Pending covers push through merge and holds tests even without a recent pass.
// Retry waits, recovery and archiving cannot hold tests via this record.
function underWay({ key, status, ready_at }: LandingRecord, job: Job, now: number): boolean {
  return status === 'pending' && key.workspace === job.workspace && key.ticket === job.ticket && key.created_at === job.created_at && key.iteration === job.iteration
    && inTurn(ready_at, now, LANDING_UNDER_WAY_MS);
}

// Landing records live in the state directory beside the jobs directory.
type LandingJobs = Pick<JobStore, 'list' | 'readTests' | 'root'>;

// Returns workspace/ticket or undefined. Log unreadable jobs and tests. The landing pass
// reports unreadable landing records, which do not block tests here.
export async function landingBefore(jobs: LandingJobs, job: Pick<Job, 'workspace' | 'ticket'>, now: number = Date.now()): Promise<string | undefined> {
  const all = await jobs.list().catch((error: unknown) => (console.error(error), [] as Job[]));
  let landings: Awaited<ReturnType<typeof listLandings>> | undefined;
  for (const other of all) {
    if (other.workspace !== job.workspace || other.ticket === job.ticket || other.mr_conflict_turn || !LANDING_STATES.includes(other.state)) {
      continue;
    }
    const record = await jobs.readTests(other.workspace, other.ticket, other.iteration).catch((error: unknown) => (console.error(error), undefined));
    if (record?.outcome === 'passed' && inTurn(record.ended_at, now, LANDING_TURN_MS)) {
      return `${other.workspace}/${other.ticket}`;
    }
    landings ??= await listLandings(dirname(jobs.root));
    if (landings.records.some((landing) => underWay(landing.record, other, now))) {
      return `${other.workspace}/${other.ticket}`;
    }
  }
  return undefined;
}

// Returns false on cancellation. A rejection from onWait ends the wait.
export async function awaitLandings(jobs: LandingJobs, job: Pick<Job, 'workspace' | 'ticket'>, signal: AbortSignal, onWait: (first: string) => Promise<void>): Promise<boolean> {
  while (!signal.aborted) {
    const first = await landingBefore(jobs, job);
    if (first === undefined) {
      return !signal.aborted;
    }
    await onWait(first);
    await pause(LANDING_POLL_MS, signal);
  }
  return false;
}

// Use the current registry for landing eligibility. Even a target at the job's base can move
// while an earlier job lands.
export async function landsNext({ store, settings }: { store: JobStorePort; settings: SettingsPort }, job: Job, launch: TestLaunchSettings): Promise<boolean> {
  if (!launch.lane || launch.merged === false || job.builds_on !== null || job.landing_recovery !== undefined) {
    return false;
  }
  const meta = await store.jobs.readMeta(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  if (meta?.commit_tree === undefined) {
    return false;
  }
  const registry = await settings.resolve(job.workspace).catch(() => undefined);
  return registry?.autoLand === true && (launch.merged ?? registry.testMerged) === true;
}

// Stop the test when the target moved but could not be saved.
export class TargetNotSaved extends Error {}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

interface WaitLimit {
  waitMs?: number | undefined; // Omit for an unlimited wait.
  signal?: AbortSignal | undefined;
}

// Share waitMs across calls. Allow at least GIT_LOCK_LOOK_MS before each timeout.
// A queued callback skips work after timeout or cancellation. Started work can finish after abort.
function lockWithin(what: string, { waitMs, signal }: WaitLimit): <T>(take: (turn: () => Promise<T | undefined>) => Promise<T | undefined>, work: () => Promise<T>) => Promise<T> {
  let waited = 0;
  return <T>(take: (turn: () => Promise<T | undefined>) => Promise<T | undefined>, work: () => Promise<T>) => new Promise<T>((resolve, reject) => {
    const since = Date.now();
    let waiting = true;
    let gone = false;
    let timer: NodeJS.Timeout | undefined;
    const settle = (): void => {
      if (waiting) {
        waiting = false;
        waited += Date.now() - since;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
    };
    const leave = (why: string): void => {
      gone = true;
      settle();
      reject(new Error(why));
    };
    const onAbort = (): void => leave(`the wait for ${what} was cancelled`);
    if (signal?.aborted === true) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    if (waitMs !== undefined) {
      timer = setTimeout(() => leave(`${what} was not free within ${durationText(waitMs)}`), Math.max(waitMs - waited, GIT_LOCK_LOOK_MS));
    }
    take(async () => {
      if (gone) {
        return undefined;
      }
      settle();
      return work();
    }).then((value) => resolve(value as T), reject).finally(settle);
  });
}

// Bound the wait so a stuck Git lock cannot strand a test lane or merge-check mark.
export function gitLockWithin(locks: Pick<LockPort, 'gitLocked'>, limit: WaitLimit): Pick<LockPort, 'gitLocked'> {
  const within = lockWithin('the workspace\'s Git lock', limit);
  return { gitLocked: <T>(workspace: string, work: () => Promise<T>) => within<T>((turn) => locks.gitLocked(workspace, turn), work) };
}

// Give cleanup its own wait budget and let it run after cancellation.
export function worktreeLocks(locks: Pick<LockPort, 'gitLocked'>, workspace: string, signal: AbortSignal, waitMs: number | undefined): Required<Pick<CheckWorktreeOptions, 'gitLocked' | 'cleanupLocked'>> {
  const git = gitLockWithin(locks, { waitMs, signal });
  const cleanup = gitLockWithin(locks, { waitMs });
  return { gitLocked: (work) => git.gitLocked(workspace, work), cleanupLocked: (work) => cleanup.gitLocked(workspace, work) };
}

export type RunWait = 'landing' | 'lane' | 'turn' | 'github';

// Report the first wait and any GitHub turn, skipping duplicate holders across all wait types.
// Later waits can be reported once a GitHub turn has been reported.
export class ToldWaits {
  readonly #told = new Set<string>();
  #turn = false;

  tells(wait: RunWait, holder: string): boolean {
    if (this.#told.has(holder) || (this.#told.size > 0 && wait !== 'turn' && !this.#turn)) {
      return false;
    }
    this.#told.add(holder);
    this.#turn ||= wait === 'turn';
    return true;
  }

  clear(): void {
    this.#told.clear();
    this.#turn = false;
  }
}

type LaneKind = keyof typeof TEST_LANE_NAMES;

export type RunLaneOptions = Pick<TestLaneOptions, 'stateDir' | 'signal'> & { onWait: (wait: RunWait, holder: string) => Promise<void>; onSkip: (reason: string) => Promise<void> };

const firstOnGithub = (line: string): string => `${line.replace(/(?: tests of iteration \d+)? \(pid \d+\) since \S+$/u, '')}, which tests on GitHub first`;

// Abort can release the lane before cleanup. Set busy during the local command and record and
// event writes so the next run can see the result.
export class RunLane {
  busy = false;
  readonly #job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>;
  readonly #options: RunLaneOptions;
  #held: TestLane | undefined;
  #kind: LaneKind = 'tests';
  readonly #skipped = new Set<LaneKind>();

  constructor(job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>, options: RunLaneOptions) {
    this.#job = job;
    this.#options = options;
    options.signal.addEventListener('abort', () => void this.letGoAborted(), { once: true });
  }

  // A lane failure calls onSkip once per lane and allows the run to proceed without it.
  // Cancellation while acquiring a lane returns false. onWait errors propagate unless cancelled.
  async take(kind: LaneKind): Promise<boolean> {
    const { onWait, onSkip, ...options } = this.#options;
    // Release the held lane before waiting for another so other runs can take it.
    await this.giveUp();
    if (this.#skipped.has(kind)) {
      return true;
    }
    this.#kind = kind;
    let waitFailed = false;
    try {
      this.#held = await takeTestLane({
        ...options, kind, holder: `${this.#job.workspace}/${this.#job.ticket} tests of iteration ${this.#job.iteration}`, onWait: async (holder) => {
          try {
            await (kind === 'github' ? onWait('turn', firstOnGithub(holder)) : onWait('lane', holder));
          } catch (error) {
            waitFailed = true;
            throw error;
          }
        },
      });
      // Abort may finish before #held is assigned. Release the lane if that happened.
      await this.letGoAborted();
      return this.#held !== undefined && !options.signal.aborted;
    } catch (error) {
      if (options.signal.aborted) {
        return false;
      }
      if (waitFailed) {
        throw error;
      }
      this.#skipped.add(kind);
      await onSkip(messageOf(error));
      return true;
    }
  }

  // A release failure rejects so a run cannot move on to another lane.
  async giveUp(): Promise<void> {
    await this.#held?.release();
    this.#held = undefined;
  }

  // Log release failures and keep the run's result.
  async letGo(): Promise<void> {
    const { workspace, ticket, iteration } = this.#job;
    await this.#held?.release().catch((error: unknown) => console.error(`${workspace}/${ticket}: ${TEST_LANE_NAMES[this.#kind]} could not be released after the run of iteration ${iteration}; its result stands: ${messageOf(error)}`));
  }

  async letGoAborted(): Promise<void> {
    if (this.#options.signal.aborted && !this.busy) {
      await this.letGo();
    }
  }
}

// Use the saved target if the read fails. Throw TargetNotSaved if a known move cannot be saved.
// The caller must check cancellation before using the returned job.
export async function targetNow({ store, locks, sessions, gitLockWaitMs = GIT_LOCK_WAIT_MS }: { store: JobStorePort; locks: LockPort; sessions: LivePort; gitLockWaitMs?: number }, job: Job, checkout: string, running: RunningReview): Promise<Job> {
  const { workspace, ticket } = job;
  const { signal } = running.controller;
  let moved: string;
  try {
    moved = (await gitLockWithin(locks, { waitMs: gitLockWaitMs, signal }).gitLocked(workspace, () => resolveTarget(checkout, targetBranch(job)))).commit;
  } catch (error) {
    if (!signal.aborted) {
      console.error(`${workspace}/${ticket}: the target of the tests of iteration ${job.iteration} could not be read again; they go on with the one the job has: ${messageOf(error)}`);
    }
    return job;
  }
  // Abort queues settlement on the operation lock. It waits for this run, so taking the lock
  // here after abort would deadlock.
  if (moved === job.target_commit || signal.aborted) {
    return job;
  }
  const notSaved = (why: string): TargetNotSaved => new TargetNotSaved(`${targetBranch(job)} moved to ${moved.slice(0, 12)}, but ${why}; the test command did not run`);
  const save = async (): Promise<Job> => {
    try {
      const current = await store.jobs.read(workspace, ticket);
      if (signal.aborted) {
        return job;
      }
      if (sessions.reviews.get(`${workspace}/${ticket}`) !== running || current?.created_at !== job.created_at || current.state !== 'preparing_mr' || current.iteration !== job.iteration) {
        throw notSaved('the job is no longer in this step');
      }
      await store.jobs.write({ ...current, target_commit: moved });
      return { ...job, target_commit: moved };
    } catch (error) {
      if (error instanceof TargetNotSaved) {
        throw error;
      }
      // Keep host paths out of the stop message by logging the full error here.
      console.error(`${workspace}/${ticket}: the new target ${moved} of iteration ${job.iteration} could not be saved: ${messageOf(error)}`);
      throw notSaved(`it could not be saved as the job's target (${(error as NodeJS.ErrnoException | undefined)?.code ?? 'see the job\'s log'})`);
    }
  };
  return lockWithin('the job\'s operation lock', { waitMs: gitLockWaitMs, signal })<Job>((turn) => locks.locked(turn), save).catch((error: unknown) => {
    if (signal.aborted) {
      return job;
    }
    throw error instanceof TargetNotSaved ? error : notSaved(messageOf(error));
  });
}
