// Host-wide file locks also taken by scripts using flock. Use util-linux flock with
// --nonblock so a caller that dies leaves no waiting helper to take the lock later.
// With --no-fork, cat holds the lock until the caller's pipe closes, even on SIGKILL.
// Use util-linux 2.38 or later for --no-fork. The holder line is only for display.
import { type ChildProcess, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import { FactoryError } from './errors.js';
import { isAlive } from './pid-lock.js';

const CONFLICT_EXIT = 75;
const ANOTHER_PROCESS = 'another process';
const MAX_HOLDER_CODE_POINTS = 200;
const READ_BYTES = 4096;
const STDERR_TAIL_BYTES = 4096;

export interface LockLabel {
  name: string;
  code: string;
  log: string;
}

export type LockMode = 'exclusive' | 'shared';

export type Locked = { kind: 'locked'; helper: ChildProcess; exited: Promise<void> };
export type Attempt = Locked | { kind: 'held' } | { kind: 'aborted' };

export interface HeldLock {
  // Idempotent. Resolves after the helper exits.
  release(): Promise<void>;
}

export function lockHolder(text: string, alive: (pid: number) => boolean = isAlive): string {
  const line = (text.split('\n')[0] ?? '').replace(/\p{Cc}/gu, '').trim();
  const holder = [...line].slice(0, MAX_HOLDER_CODE_POINTS).join('');
  if (holder === '') {
    return ANOTHER_PROCESS;
  }
  const pid = /\(pid (\d+)\)/.exec(holder);
  if (pid !== null) {
    const n = Number(pid[1]);
    if (!Number.isSafeInteger(n) || n <= 0 || !alive(n)) {
      return ANOTHER_PROCESS;
    }
  }
  return holder;
}

// Clear the holder line before closing stdin, while the helper holds the lock.
// Skip the write if the helper has exited, since another process may hold the lock.
export function heldLock(file: string, { helper, exited }: Locked, { label, line }: { label: LockLabel; line: boolean }): HeldLock {
  let released: Promise<void> | undefined;
  return {
    release() {
      released ??= (async () => {
        if (line && helper.exitCode === null && helper.signalCode === null) {
          await writeLine(file, '', label);
        }
        helper.stdin?.end();
        await exited;
      })();
      return released;
    },
  };
}

// The caller must check for abort before calling. While acquiring, abort kills and reaps
// the helper. A successful attempt transfers responsibility for closing stdin to the caller.
// A missing or failed flock rejects with FactoryError using label.code.
export function attemptLock(
  file: string,
  { mode, env, signal, label }: { mode: LockMode; env: NodeJS.ProcessEnv; signal: AbortSignal; label: LockLabel },
): Promise<Attempt> {
  const helper = spawn(
    'flock',
    [`--${mode}`, '--nonblock', '--conflict-exit-code', String(CONFLICT_EXIT), '--no-fork', file, '/bin/sh', '-c', 'echo locked; exec cat >/dev/null'],
    { stdio: ['pipe', 'pipe', 'pipe'], env: env.PATH === undefined ? {} : { PATH: env.PATH } },
  );
  // Ignore EPIPE because the helper can exit before release.
  helper.stdin.on('error', () => undefined);
  let stderr = '';
  helper.stderr.setEncoding('utf8');
  helper.stderr.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-STDERR_TAIL_BYTES);
  });
  const exited = new Promise<void>((resolve) => helper.once('close', () => resolve()));
  return new Promise<Attempt>((resolve, reject) => {
    let stdout = '';
    let settled = false;
    const settle = (attempt: Attempt | FactoryError): void => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener('abort', onAbort);
      helper.stdout.removeListener('data', onData);
      if (attempt instanceof FactoryError) {
        reject(attempt);
      } else {
        resolve(attempt);
      }
    };
    const onAbort = (): void => {
      if (settled) {
        return;
      }
      helper.kill('SIGKILL');
      void exited.then(() => settle({ kind: 'aborted' }));
    };
    const onData = (chunk: string): void => {
      stdout += chunk;
      if (stdout.startsWith('locked\n') && !signal.aborted) {
        helper.stdout.resume();
        settle({ kind: 'locked', helper, exited });
      }
    };
    helper.stdout.setEncoding('utf8');
    helper.stdout.on('data', onData);
    signal.addEventListener('abort', onAbort, { once: true });
    // A failed kill emits an error too. Wait for close if the helper started.
    helper.on('error', (error: NodeJS.ErrnoException) => {
      if (helper.pid !== undefined) {
        return;
      }
      settle(lockFailed(label, error.code === 'ENOENT' ? 'flock (util-linux) is not installed' : `flock could not be started (${errorCode(error)})`));
    });
    helper.once('close', (code: number | null, killedBy: NodeJS.Signals | null) => {
      if (settled || signal.aborted) {
        return;
      }
      if (code === CONFLICT_EXIT) {
        settle({ kind: 'held' });
        return;
      }
      const line = stderr.trimEnd().split('\n').at(-1) ?? '';
      if (line !== '') {
        console.error(`${label.log}: ${line}`);
      }
      settle(lockFailed(label, code !== null ? `flock exited with ${code} on ${place(file)}` : `flock was killed by ${killedBy ?? 'a signal'} on ${place(file)}`));
    });
  });
}

function lockFailed(label: LockLabel, why: string): FactoryError {
  return new FactoryError(label.code, `${label.name} could not be taken: ${why}`);
}

// Keep host paths and raw flock errors out of user-facing messages.
function place(file: string): string {
  return `<state dir>/${basename(file)}`;
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? 'unknown error';
}

// Call with a live signal. Abort stops waiting for onWait, which can finish later.
// An onWait error before abort propagates.
export function untilAborted(onWait: (holder: string) => void | Promise<void>, holder: string, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => resolve(false);
    signal.addEventListener('abort', onAbort, { once: true });
    const done = (): void => signal.removeEventListener('abort', onAbort);
    (async () => onWait(holder))().then(
      () => {
        done();
        resolve(!signal.aborted);
      },
      (error: unknown) => {
        done();
        if (signal.aborted) {
          resolve(false);
        } else {
          reject(error);
        }
      },
    );
  });
}

export function pause(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

// The holder line is advisory. Log write failures while keeping the lock.
export async function writeLine(file: string, text: string, label: LockLabel): Promise<void> {
  try {
    const handle = await open(file, constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW);
    try {
      await handle.writeFile(text);
    } finally {
      await handle.close();
    }
  } catch (error) {
    console.error(`${label.log}: the holder line of ${place(file)} could not be written (${errorCode(error)})`);
  }
}

// On read failure, the waiter sees another process.
export async function readStart(file: string, label: LockLabel): Promise<string> {
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const buffer = Buffer.alloc(READ_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, READ_BYTES, 0);
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error(`${label.log}: the holder line of ${place(file)} could not be read (${errorCode(error)})`);
    }
    return '';
  }
}
