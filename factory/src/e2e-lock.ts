// Two E2E runs can interfere on the same backend. They must use the same e2e.lock path.
// External scripts can take it with flock.
import { attemptLock, heldLock, type LockLabel, lockHolder, pause, readStart, untilAborted, writeLine } from './host-lock.js';

export { lockHolder } from './host-lock.js';

export const E2E_LOCK_FILE = 'e2e.lock';
export const E2E_LOCK_FAILED = 'e2e_lock_failed';
export const E2E_LOCK_POLL_MS = 1000;

const LABEL: LockLabel = { name: 'the e2e lock', code: E2E_LOCK_FAILED, log: 'e2e lock' };

export interface E2eLockOptions {
  // Use e2e.lock in the factory state directory so scripts and jobs contend on the same file.
  file: string;
  holder: string;
  signal: AbortSignal;
  // Wait for this callback on the first contention. On abort it may finish after the wait ends.
  onWait?: (holder: string) => void | Promise<void>;
  // Supplies PATH for flock.
  env?: NodeJS.ProcessEnv;
  // Clock in epoch milliseconds for the holder line.
  now?: () => number;
  pollMs?: number;
}

export interface E2eLock {
  // Idempotent. Waits for the helper to exit.
  release(): Promise<void>;
}

// Returns undefined if the wait is aborted. Lock failures use e2e_lock_failed.
// If onWait fails before abort, its error propagates.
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
