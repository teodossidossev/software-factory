// The host-wide test lane: one workspace test suite at a time on the machine, a waiting merge check
// first. Two flock(2) locks of the factory's state directory, taken through host-lock.ts (so no
// helper of them outlives its taker, a SIGKILL included, and the coordinator's scripts can take
// the lane with `flock <file> <cmd>`):
// - the lane, <state dir>/test-lane.lock: a run holds it exclusively while it runs, with a holder
//   line `<holder> (pid <pid>) since <ISO time>` a waiter is told;
// - the mark, <state dir>/test-lane-merge-check.lock: each waiting merge check holds it shared,
//   without a holder line, from before its first attempt on the lane until it holds the lane (or
//   its wait ends any other way); a merge holds it so too, from before its check until it has ended or
//   is cancelled (holdMergeCheckMark).
// A tests taker probes the mark (one exclusive non-blocking attempt, let go at once) before each
// attempt on the lane, and does not try the lane while the mark is held: while a merge check
// waits, or a merge is not done, no test step takes the lane. flock(2) has no order among waiters,
// so merge checks have none among themselves, and test steps have none. A failure is a
// test_lane_failed error that names the file by its place in the state directory, never by its host path; log lines start with
// `test lane:`.
// This module knows processes and two files; it knows nothing about jobs.
import { join } from 'node:path';
import { attemptLock, type HeldLock, heldLock, type LockLabel, type Locked, lockHolder, pause, readStart, untilAborted, writeLine } from './host-lock.js';

export const TEST_LANE_FILE = 'test-lane.lock';
export const TEST_LANE_MERGE_CHECK_FILE = 'test-lane-merge-check.lock';
export const TEST_LANE_FAILED = 'test_lane_failed';
// How long a taker waits between two attempts.
export const TEST_LANE_POLL_MS = 1000;

const LABEL: LockLabel = { name: 'the test lane', code: TEST_LANE_FAILED, log: 'test lane' };
// What a tests taker that waits for the mark is told.
const MERGE_CHECK_FIRST = 'a merge check, which goes first';

export interface TestLaneOptions {
  // The factory's state directory, where the lane and the mark are.
  stateDir: string;
  // Who takes the lane, for the holder line a waiter reads.
  holder: string;
  // tests: a test step, which lets a waiting merge check go first; merge_check: a merge check.
  kind: 'tests' | 'merge_check';
  // Ends a wait: the take resolves undefined.
  signal: AbortSignal;
  // Called once, with the holder, at the first attempt that has to wait (a merge check's: on the
  // lane, while it holds the mark); awaited, unless the signal ends the wait first.
  onWait: (holder: string) => void | Promise<void>;
  // Where PATH comes from (default: process.env).
  env?: NodeJS.ProcessEnv;
  // The clock of the holder line's time (default: Date.now).
  now?: () => number;
  // How long to wait between two attempts (default: TEST_LANE_POLL_MS).
  pollMs?: number;
}

export interface TestLane {
  // Empties the holder line and lets the lane go; idempotent, it resolves once the helper ended.
  release(): Promise<void>;
}

interface Taking {
  lane: string;
  mark: string;
  holder: string;
  signal: AbortSignal;
  onWait: (holder: string) => void | Promise<void>;
  env: NodeJS.ProcessEnv;
  now: () => number;
  pollMs: number;
}

// Takes the test lane: resolves the lane once it is held, undefined when the signal ends the wait
// (or was aborted at the call). Rejects with test_lane_failed when flock is missing or fails, and
// with onWait's own error when onWait rejects, and with now's own error (a RangeError for a time
// that is not valid) when the holder line cannot be made, the lane let go; a merge check lets the
// mark go in every case.
export async function takeTestLane(options: TestLaneOptions): Promise<TestLane | undefined> {
  const { stateDir, holder, kind, signal, onWait, env = process.env, now = Date.now, pollMs = TEST_LANE_POLL_MS } = options;
  const taking: Taking = { lane: join(stateDir, TEST_LANE_FILE), mark: join(stateDir, TEST_LANE_MERGE_CHECK_FILE), holder, signal, onWait, env, now, pollMs };
  return kind === 'merge_check' ? takeAsMergeCheck(taking) : takeAsTests(taking);
}

// A test step: before each attempt on the lane, one exclusive probe of the mark, let go at once. A
// held mark (a merge check waits) means no attempt on the lane this round.
async function takeAsTests(taking: Taking): Promise<TestLane | undefined> {
  const { lane, mark, signal, env, pollMs } = taking;
  let told = false;
  for (;;) {
    if (signal.aborted) {
      return undefined;
    }
    const probe = await attemptLock(mark, { mode: 'exclusive', env, signal, label: LABEL });
    if (probe.kind === 'aborted') {
      return undefined;
    }
    let waitingFor: 'mark' | 'lane' = 'mark';
    if (probe.kind === 'locked') {
      await heldLock(mark, probe, { label: LABEL, line: false }).release();
      // An attempt started on an aborted signal would never see the abort.
      if (signal.aborted) {
        return undefined;
      }
      const attempt = await attemptLock(lane, { mode: 'exclusive', env, signal, label: LABEL });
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

// A merge check: holds the mark shared from before its first attempt on the lane until it holds
// the lane, or its wait ends any other way (abort, failure, onWait's rejection).
async function takeAsMergeCheck(taking: Taking): Promise<TestLane | undefined> {
  const { lane, mark, signal, env, pollMs } = taking;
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
        // An attempt started on an aborted signal would never see the abort.
        if (signal.aborted) {
          return undefined;
        }
        const attempt = await attemptLock(lane, { mode: 'exclusive', env, signal, label: LABEL });
        if (attempt.kind === 'aborted') {
          return undefined;
        }
        if (attempt.kind === 'locked') {
          // The finally lets the mark go, now the lane is held.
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

// Holds the mark shared, without the lane, until its release: no tests taker gets the lane meanwhile,
// while merge checks still do. A merge holds it from before its check until it has ended, so no test
// step starts between the two. Undefined when the signal ends the wait (a tests taker's probe holds the
// mark for a moment) or was aborted at the call; rejects with test_lane_failed as takeTestLane does.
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

// The lane this helper holds, its holder line written. A holder line that cannot be made (now throws
// or gives no valid time) lets the lane go before the take rejects with that error.
async function holdLane(taking: Taking, attempt: Locked): Promise<TestLane> {
  const { lane, holder, now } = taking;
  const held = heldLock(lane, attempt, { label: LABEL, line: true });
  let line: string;
  try {
    line = `${holder} (pid ${process.pid}) since ${new Date(now()).toISOString()}\n`;
  } catch (error) {
    await held.release();
    throw error;
  }
  await writeLine(lane, line, LABEL);
  return held;
}

// Tells the waiter who it waits for (told, or the lane's holder line when undefined) and waits for
// onWait: false when the signal ends the wait first.
async function tell(taking: Taking, told: string | undefined): Promise<boolean> {
  const { lane, signal, onWait } = taking;
  const holder = told ?? lockHolder(await readStart(lane, LABEL));
  if (signal.aborted) {
    return false;
  }
  return untilAborted(onWait, holder, signal);
}
