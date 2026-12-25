// Whose landing a test run waits for, and the target it reads after it. A whole test run counts at its
// job's landing only while the target branch has not moved since the run's merge was made, so in a
// workspace that lands its jobs by itself the test step (src/execution/test-step.ts) waits for a job
// that is about to land, and then tests on the target with that job's change
// (landsNext: which runs; awaitLandings: the wait; targetNow: the target). RunLane is the test lane or the
// lane for GitHub's machines as a run holds it, one of them at a time, and ToldWaits says which of its
// waits a run tells; gitLockWithin bounds what a run and the merge check (src/merge-check.ts) wait for the
// workspace's Git lock while they hold a lane or the mark.
// About to land: another job of the workspace on its way from its pass to its merge (LANDING_STATES),
// without a conflict turn (its change goes back to review), of which one of these holds.
// - The test record of its current iteration passed at most LANDING_TURN_MS ago. Past that limit a job
//   whose landing has not begun holds nobody back: one that stopped on its way cannot block the others,
//   and two jobs that both test a passed iteration again wait for each other no longer than that.
// - Its automatic landing is under way, whatever its test record says: the landing record of its current
//   iteration (src/execution/auto-land.ts) is pending, which covers the push, the merge request, each
//   merge check and the merge. A record in another status holds nobody back: the wait for a second check,
//   a recovery, and all that follows the merge. A pending one counts for LANDING_UNDER_WAY_MS from its
//   ready_at, the job's readiness and not the claim (the record has no time of it), so a landing that
//   hangs does not block the others for ever. The job of a pending landing runs no tests, so it waits for
//   nobody here. A merge by hand has no such record.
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

// How long after its pass a job whose landing is not under way may hold the others back.
export const LANDING_TURN_MS = 10 * 60_000;
// How long after its job's readiness a landing under way may hold the others back.
export const LANDING_UNDER_WAY_MS = 60 * 60_000;
// How long a run waits between two looks.
export const LANDING_POLL_MS = 5000;
// How long the holder of a lane or of the mark waits for the workspace's Git lock (gitLockWithin):
// longer than any one turn that holds it (a push with its LFS objects, 12 minutes by src/mr.ts's limits).
// The save of a moved target (targetNow) waits for the job's operation lock as long.
export const GIT_LOCK_WAIT_MS = 15 * 60_000;
// What a call still waits once the ones before it used that up: enough to take a lock that is free.
const GIT_LOCK_LOOK_MS = 1000;

const LANDING_STATES: readonly JobState[] = ['preparing_mr', 'ready_for_human_review', 'pushed'];

// Whether at is at most limitMs before now. A time that cannot be read, or one after now (a clock set
// back), is not.
function inTurn(at: string, now: number, limitMs: number): boolean {
  const age = now - Date.parse(at);
  return age >= 0 && age <= limitMs;
}

// Whether record is the landing under way of the job's current iteration.
function underWay({ key, status, ready_at }: LandingRecord, job: Job, now: number): boolean {
  return status === 'pending' && key.workspace === job.workspace && key.ticket === job.ticket && key.created_at === job.created_at && key.iteration === job.iteration
    && inTurn(ready_at, now, LANDING_UNDER_WAY_MS);
}

// What landingBefore reads of the job store; the landing records lie beside its root, in the state directory.
type LandingJobs = Pick<JobStore, 'list' | 'readTests' | 'root'>;

// "<workspace>/<ticket>" of a job that lands before job, or undefined. A job list or a test record that
// cannot be read is logged and counts as none. A landing record that cannot be read counts as none too,
// and is not logged here: the pass of the automatic landing logs it. The landing records are read once at
// most, for the first job that its pass does not name.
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

// Waits until no other job of the workspace is about to land, looking again every LANDING_POLL_MS:
// true then, false when the signal ends the wait. onWait is told the job at every look that finds one;
// its rejection ends the wait with its error.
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

// Whether a run with these settings waits for the landings before it and reads the target itself: one
// in a lane and on the merge (the launch's own choice, else the registry's test_merged), in a
// workspace that lands its jobs by itself and has no e2e command (the registry as it is now; one that
// cannot be read counts as without), of a job that builds on no other ticket and is not a recovered
// landing, whose iteration has a commit_tree. A target still at the job's base counts too: the job
// before it has then not landed yet.
export async function landsNext({ store, settings }: { store: JobStorePort; settings: SettingsPort }, job: Job, launch: TestLaunchSettings): Promise<boolean> {
  if (!launch.lane || launch.merged === false || job.builds_on !== null || job.landing_recovery !== undefined) {
    return false;
  }
  // A record of the iteration that cannot be read has no tree; the run's own look at it (#tree) logs why.
  const meta = await store.jobs.readMeta(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  if (meta?.commit_tree === undefined) {
    return false;
  }
  const registry = await settings.resolve(job.workspace).catch(() => undefined);
  return registry?.autoLand === true && registry.e2eCommand === undefined && (launch.merged ?? registry.testMerged) === true;
}

// The target is known to have moved, but the job could not get it: no command may start on the old one.
// The message is the reason of the run that could not happen.
export class TargetNotSaved extends Error {}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

interface WaitLimit {
  waitMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

// The lock named what, waited for until signal aborts and at most waitMs over all calls of the function
// returned (none: without a limit; each call gets a moment, GIT_LOCK_LOOK_MS, however long the ones
// before it waited); take queues a turn on the lock. A wait that ends so rejects with why, and its turn,
// still queued, comes to nothing: work never runs later. Work that has begun is waited for, whatever
// comes, so that nothing it started outlives its caller.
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

// The workspace's Git lock with a limited wait (lockWithin): a process that never lets it go must not
// keep a run or a merge check, and with them a lane or the mark.
export function gitLockWithin(locks: Pick<LockPort, 'gitLocked'>, limit: WaitLimit): Pick<LockPort, 'gitLocked'> {
  const within = lockWithin('the workspace\'s Git lock', limit);
  return { gitLocked: <T>(workspace: string, work: () => Promise<T>) => within<T>((turn) => locks.gitLocked(workspace, turn), work) };
}

// The Git lock of a run's or a merge check's calls on its temporary worktree (CheckWorktreeOptions of
// src/merge-check.ts), each of the two waited for at most waitMs in all: signal ends every wait but the
// clean-up's, which a cancelled one still does.
export function worktreeLocks(locks: Pick<LockPort, 'gitLocked'>, workspace: string, signal: AbortSignal, waitMs: number | undefined): Required<Pick<CheckWorktreeOptions, 'gitLocked' | 'cleanupLocked'>> {
  const git = gitLockWithin(locks, { waitMs, signal });
  const cleanup = gitLockWithin(locks, { waitMs });
  return { gitLocked: (work) => git.gitLocked(workspace, work), cleanupLocked: (work) => cleanup.gitLocked(workspace, work) };
}

// What a run waits for: a job that lands first, the test lane, its turn on GitHub's machines, and GitHub
// itself, which starts the run there.
export type RunWait = 'landing' | 'lane' | 'turn' | 'github';

// The waits a run has told. It tells its first wait and no later one, unless it waited for its turn on
// GitHub's machines: that wait is told in any case, and so is every wait after it. None is told twice: a
// wait is the same when its holder's words are.
export class ToldWaits {
  readonly #told = new Set<string>();
  #turn = false;

  // Whether the run tells this wait for holder; it has told it then.
  tells(wait: RunWait, holder: string): boolean {
    if (this.#told.has(holder) || (this.#told.size > 0 && wait !== 'turn' && !this.#turn)) {
      return false;
    }
    this.#told.add(holder);
    this.#turn ||= wait === 'turn';
    return true;
  }

  // The run's next waits are told as those of a new run.
  clear(): void {
    this.#told.clear();
    this.#turn = false;
  }
}

// The two lanes a run takes: the test lane of this machine, or the one for GitHub's machines.
type LaneKind = keyof typeof TEST_LANE_NAMES;

// What a run's lanes need: where they are, the run's signal, and who is told of a wait (for the lane's
// holder in words) and of a skip.
export type RunLaneOptions = Pick<TestLaneOptions, 'stateDir' | 'signal'> & { onWait: (wait: RunWait, holder: string) => Promise<void>; onSkip: (reason: string) => Promise<void> };

// The holder line of GitHub's lane as its waiter tells it: a run's line is cut to its job.
const firstOnGithub = (line: string): string => `${line.replace(/(?: tests of iteration \d+)? \(pid \d+\) since \S+$/u, '')}, which tests on GitHub first`;

// The lane (src/test-lane.ts) one test run holds, from take to giveUp or letGo: the test lane or the one
// for GitHub's machines, never both. An abort lets it go at once, however long the run's clean-up then
// takes (the deletion of the branch on GitHub, the wait for the Git lock), except while it is busy: the
// run's command runs here, or its record and its event are written, which the next job must find.
export class RunLane {
  busy = false;
  readonly #job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>;
  readonly #options: RunLaneOptions;
  #held: TestLane | undefined;
  #kind: LaneKind = 'tests'; // The lane last taken.
  readonly #skipped = new Set<LaneKind>();

  constructor(job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>, options: RunLaneOptions) {
    this.#job = job;
    this.#options = options;
    options.signal.addEventListener('abort', () => void this.letGoAborted(), { once: true });
  }

  // Takes the kind's lane, once the one the run still holds is given up. Whether the run goes on: false
  // when an abort ended the wait. onWait is told who holds the lane, and its failure rejects. A lane is a
  // speed measure: one that cannot be taken (no usable flock) is told to onSkip, once for each lane, and
  // the run goes on without it.
  async take(kind: LaneKind): Promise<boolean> {
    const { onWait, onSkip, ...options } = this.#options;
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
      // An abort just before found no lane to let go.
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

  // The lane, when one is held, given up by a run that begins again or goes on without it; a release that
  // fails rejects.
  async giveUp(): Promise<void> {
    await this.#held?.release();
    this.#held = undefined;
  }

  // Lets the lane go for good, when it is held. The run's result stands whatever the release comes to: a
  // failure is logged.
  async letGo(): Promise<void> {
    const { workspace, ticket, iteration } = this.#job;
    await this.#held?.release().catch((error: unknown) => console.error(`${workspace}/${ticket}: ${TEST_LANE_NAMES[this.#kind]} could not be released after the run of iteration ${iteration}; its result stands: ${messageOf(error)}`));
  }

  // The same for an aborted run that is not busy.
  async letGoAborted(): Promise<void> {
    if (this.#options.signal.aborted && !this.busy) {
      await this.letGo();
    }
  }
}

// The target of the running test run's job read again from origin, in checkout, under the workspace's
// Git lock (gitLockWithin). One that moved is saved as the job's target_commit, under the operation lock
// (waited for as long at most) and only while the job is still in this run's step: a copy of job with it
// then. Job itself when the target did not move, when it cannot be read, the Git lock not free in time
// included (logged: the run goes on with the one the job has), and when the run was aborted, which the
// caller looks at first. Throws TargetNotSaved when a target that moved was not saved, the operation lock
// not free in time included.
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
  // The end of an aborted run is queued on the operation lock and waits there for the run: a run that
  // asked for the lock after its abort would wait for itself.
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
      // The whole error, which may name a host path, goes to the log only.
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
