// The host-wide e2e lock: one e2e run at a time on the machine, across all jobs, because two runs
// on one backend break each other. It is an exclusive flock(2) lock on one file of the factory's
// state directory (<state dir>/e2e.lock, the caller passes the path), taken through host-lock.ts,
// so the coordinator's own scripts take the same lock with `flock <file> <cmd>`, and each side
// waits for the other; no helper of it outlives its caller. A taker whose attempt finds the file
// held tries again every pollMs, and tells its waiter the holder line once. A failure is an
// e2e_lock_failed error that names the lock by its place in the state directory, never by its host
// path; log lines start with `e2e lock:`.
// This module knows processes and one file; it knows nothing about jobs.
import { attemptLock, heldLock, type LockLabel, lockHolder, pause, readStart, untilAborted, writeLine } from './host-lock.js';

export { lockHolder } from './host-lock.js';

export const E2E_LOCK_FILE = 'e2e.lock';
export const E2E_LOCK_FAILED = 'e2e_lock_failed';
// How long a taker waits between two attempts on a held lock.
export const E2E_LOCK_POLL_MS = 1000;

const LABEL: LockLabel = { name: 'the e2e lock', code: E2E_LOCK_FAILED, log: 'e2e lock' };

export interface E2eLockOptions {
  // The lock file: <state dir>/e2e.lock.
  file: string;
  // Who takes the lock, for the holder line a waiter reads.
  holder: string;
  // Ends a wait: the take resolves undefined.
  signal: AbortSignal;
  // Called once, with the holder, at the first attempt that finds the lock held; awaited, unless the
  // signal ends the wait first.
  onWait?: (holder: string) => void | Promise<void>;
  // Where PATH comes from (default: process.env).
  env?: NodeJS.ProcessEnv;
  // The clock of the holder line's time (default: Date.now).
  now?: () => number;
  // How long to wait between two attempts (default: E2E_LOCK_POLL_MS).
  pollMs?: number;
}

export interface E2eLock {
  // Empties the holder line and lets the lock go; idempotent, it resolves once the helper ended.
  release(): Promise<void>;
}

// Takes the e2e lock: resolves the lock once it is held, undefined when the signal ends the wait
// (or was aborted at the call). Rejects with e2e_lock_failed when flock is missing or fails, and
// with onWait's own error when onWait rejects.
export async function takeE2eLock(options: E2eLockOptions): Promise<E2eLock | undefined> {
  const { file, holder, signal, onWait, env = process.env, now = Date.now, pollMs = E2E_LOCK_POLL_MS } = options;
  let told = false;
  for (;;) {
    if (signal.aborted) {
      return undefined;
    }
    const attempt = await attemptLock(file, { mode: 'exclusive', env, signal, label: LABEL });
    if (attempt.kind === 'aborted') {
      return undefined;
    }
    if (attempt.kind === 'locked') {
      await writeLine(file, `${holder} (pid ${process.pid}) since ${new Date(now()).toISOString()}\n`, LABEL);
      return heldLock(file, attempt, { label: LABEL, line: true });
    }
    if (!told) {
      told = true;
      const text = await readStart(file, LABEL);
      if (signal.aborted) {
        return undefined;
      }
      if (onWait !== undefined && !(await untilAborted(onWait, lockHolder(text), signal))) {
        return undefined;
      }
    }
    if (!(await pause(pollMs, signal))) {
      return undefined;
    }
  }
}
