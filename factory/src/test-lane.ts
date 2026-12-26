// Serialize local suites and GitHub suites in independent lanes shared by all workspaces.
// The GitHub lane covers all runners available to the account.
// External scripts can take a lane with flock. A factory lock helper exits when its caller dies.
// Local tests check the merge mark before trying the lane. flock does not order waiters.
import { join } from 'node:path';
import { attemptLock, type HeldLock, heldLock, type LockLabel, type Locked, lockHolder, pause, readStart, untilAborted, writeLine } from './host-lock.js';

export const TEST_LANE_FILE = 'test-lane.lock';
export const TEST_LANE_MERGE_CHECK_FILE = 'test-lane-merge-check.lock';
export const TEST_LANE_GITHUB_FILE = 'test-lane-github.lock';
export const TEST_LANE_FAILED = 'test_lane_failed';
export const TEST_LANE_POLL_MS = 1000;
export const TEST_LANE_NAMES = { tests: 'the test lane', github: 'the lane for GitHub\'s machines' } as const;

const LABEL: LockLabel = { name: TEST_LANE_NAMES.tests, code: TEST_LANE_FAILED, log: 'test lane' };
const GITHUB_LABEL: LockLabel = { name: TEST_LANE_NAMES.github, code: TEST_LANE_FAILED, log: 'lane for GitHub\'s machines' };
const MERGE_CHECK_FIRST = 'a merge check, which goes first';

export interface TestLaneOptions {
  stateDir: string;
  // Written to the holder line shown to waiters.
  holder: string;
  // Local tests and merge checks share a lane. GitHub has its own.
  kind: 'tests' | 'merge_check' | 'github';
  // Aborting the wait resolves the take to undefined.
  signal: AbortSignal;
  // Called on the first wait and awaited unless the signal aborts.
  onWait: (holder: string) => void | Promise<void>;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  pollMs?: number;
}

export interface TestLane {
  // Clear any holder line while the lock is held so the next holder's line is safe.
  // Idempotent. Resolves after the lock helper exits.
  release(): Promise<void>;
}

interface Taking {
  lane: string;
  label: LockLabel;
  holder: string;
  signal: AbortSignal;
  onWait: (holder: string) => void | Promise<void>;
  env: NodeJS.ProcessEnv;
  now: () => number;
  pollMs: number;
}

// Abort returns undefined. Lock failures throw test_lane_failed.
// onWait and clock errors propagate after releasing any lock this take holds.
// If a lock error names a file, use <state dir>/filename to hide the host path.
export async function takeTestLane(options: TestLaneOptions): Promise<TestLane | undefined> {
  const { stateDir, holder, kind, signal, onWait, env = process.env, now = Date.now, pollMs = TEST_LANE_POLL_MS } = options;
  const github = kind === 'github';
  const taking: Taking = { lane: join(stateDir, github ? TEST_LANE_GITHUB_FILE : TEST_LANE_FILE), label: github ? GITHUB_LABEL : LABEL, holder, signal, onWait, env, now, pollMs };
  const mark = join(stateDir, TEST_LANE_MERGE_CHECK_FILE);
  return kind === 'merge_check' ? takeAsMergeCheck(taking, mark) : takeAsTests(taking, github ? undefined : mark);
}

// Probe the merge mark before each local lane attempt. A held mark defers the attempt.
// Release the probe first so a merge can mark itself while the tests wait for the lane.
async function takeAsTests(taking: Taking, mark: string | undefined): Promise<TestLane | undefined> {
  const { lane, label, signal, env, pollMs } = taking;
  let told = false;
  for (;;) {
    if (signal.aborted) {
      return undefined;
    }
    const probe = mark === undefined ? undefined : await attemptLock(mark, { mode: 'exclusive', env, signal, label });
    if (probe?.kind === 'aborted') {
      return undefined;
    }
    let waitingFor: 'mark' | 'lane' = 'mark';
    if (probe?.kind !== 'held') {
      if (mark !== undefined && probe !== undefined) {
        await heldLock(mark, probe, { label, line: false }).release();
      }
      // Check again after releasing the probe. An attached listener cannot see an earlier abort.
      if (signal.aborted) {
        return undefined;
      }
      const attempt = await attemptLock(lane, { mode: 'exclusive', env, signal, label });
      if (attempt.kind === 'aborted') {
        return undefined;
      }
      if (attempt.kind === 'locked') {
        return holdLane(taking, attempt);
      }
      waitingFor = 'lane';
    }
    if (!told) {
      told = true;
      if (!(await tell(taking, waitingFor === 'mark' ? MERGE_CHECK_FIRST : undefined))) {
        return undefined;
      }
    }
    if (!(await pause(pollMs, signal))) {
      return undefined;
    }
  }
}

// Keep the shared mark until the lane is held or the wait ends, even on error.
async function takeAsMergeCheck(taking: Taking, mark: string): Promise<TestLane | undefined> {
  const { lane, signal, env, pollMs } = taking;
  let marked: HeldLock | undefined;
  let told = false;
  try {
    for (;;) {
      if (signal.aborted) {
        return undefined;
      }
      if (marked === undefined) {
        const attempt = await attemptLock(mark, { mode: 'shared', env, signal, label: LABEL });
        if (attempt.kind === 'aborted') {
          return undefined;
        }
        if (attempt.kind === 'locked') {
          marked = heldLock(mark, attempt, { label: LABEL, line: false });
        }
      }
      if (marked !== undefined) {
        // Check again after taking the mark so the lane attempt cannot miss an earlier abort.
        if (signal.aborted) {
          return undefined;
        }
        const attempt = await attemptLock(lane, { mode: 'exclusive', env, signal, label: LABEL });
        if (attempt.kind === 'aborted') {
          return undefined;
        }
        if (attempt.kind === 'locked') {
          return await holdLane(taking, attempt);
        }
        if (!told) {
          told = true;
          if (!(await tell(taking, undefined))) {
            return undefined;
          }
        }
      }
      if (!(await pause(pollMs, signal))) {
        return undefined;
      }
    }
  } finally {
    await marked?.release();
  }
}

// Hold the shared mark from before the merge check through the merge to keep tests from starting
// in the gap between them.
// Merge checks can share the mark. Abort while waiting returns undefined.
export async function holdMergeCheckMark(options: Pick<TestLaneOptions, 'stateDir' | 'signal' | 'env' | 'pollMs'>): Promise<TestLane | undefined> {
  const { stateDir, signal, env = process.env, pollMs = TEST_LANE_POLL_MS } = options;
  const mark = join(stateDir, TEST_LANE_MERGE_CHECK_FILE);
  while (!signal.aborted) {
    const attempt = await attemptLock(mark, { mode: 'shared', env, signal, label: LABEL });
    if (attempt.kind === 'locked') {
      return heldLock(mark, attempt, { label: LABEL, line: false });
    }
    if (attempt.kind === 'held') {
      await pause(pollMs, signal);
    }
  }
  return undefined;
}

// Release the lane if the clock throws or returns an invalid time.
async function holdLane(taking: Taking, attempt: Locked): Promise<TestLane> {
  const { lane, label, holder, now } = taking;
  const held = heldLock(lane, attempt, { label, line: true });
  // Other processes read this line for display. Only flock decides who holds the lane.
  let line: string;
  try {
    line = `${holder} (pid ${process.pid}) since ${new Date(now()).toISOString()}\n`;
  } catch (error) {
    await held.release();
    throw error;
  }
  await writeLine(lane, line, label);
  return held;
}

async function tell(taking: Taking, told: string | undefined): Promise<boolean> {
  const { lane, label, signal, onWait } = taking;
  const holder = told ?? lockHolder(await readStart(lane, label));
  if (signal.aborted) {
    return false;
  }
  return untilAborted(onWait, holder, signal);
}
