// Runs one command in a detached bubblewrap process group so cancellation can kill the group.
// Pass --die-with-parent in the arguments to cover abrupt termination of the runner.
import { spawn } from 'node:child_process';

export const DEADLINE_CHECK_MS = 1000;

const EARLY_STDERR_BYTES = 4096;

// Both deadline and clock() use milliseconds.
export interface SandboxSpawn {
  bwrap?: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  deadline: number;
  clock: () => number;
  signal: AbortSignal;
  stdin?: Buffer;
  onOutput?: (chunk: Buffer, stream: 'stdout' | 'stderr') => void;
  // Called on the first fd 3 chunk.
  onStarted?: () => void;
  // Includes the handshake. The e2e target also sends its command's outcome on fd 3.
  onFd3?: (chunk: Buffer) => void;
}

// started means we received the handshake that the setup script sends after mounting.
export type SandboxEnd =
  | { kind: 'spawn_error'; error: Error; aborted: boolean }
  | { kind: 'exited'; code: number | null; signal: NodeJS.Signals | null; started: boolean; timedOut: boolean; aborted: boolean; earlyStderr: string };

// Spawn errors emitted by the child are returned as results.
export function spawnCommandSandbox(options: SandboxSpawn): Promise<SandboxEnd> {
  return new Promise((resolve) => {
    let started = false;
    let timedOut = false;
    let aborted = false;
    let earlyStderr = '';
    const child = spawn(options.bwrap ?? 'bwrap', options.args, {
      cwd: options.cwd, env: options.env, stdio: [options.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe', 'pipe'], detached: true,
    });
    const killGroup = (): void => {
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch { // The group may have exited before the signal arrived.
      }
    };
    const expire = (): void => {
      timedOut = true;
      killGroup();
    };
    // The timer covers a clock set back. Poll the clock to catch a deadline passed during
    // suspend or a forward clock jump.
    const timer = setTimeout(expire, Math.max(0, options.deadline - options.clock()));
    const check = setInterval(() => {
      if (options.clock() >= options.deadline) {
        expire();
      }
    }, DEADLINE_CHECK_MS);
    const onAbort = (): void => {
      aborted = true;
      killGroup();
    };
    options.signal.addEventListener('abort', onAbort, { once: true });
    // Catch an abort that fired before the listener was attached.
    if (options.signal.aborted) {
      onAbort();
    }
    process.once('exit', killGroup);
    if (options.stdin !== undefined && child.stdin !== null) {
      // A command can close stdin before reading the whole buffer.
      child.stdin.on('error', () => undefined);
      child.stdin.end(options.stdin);
    }
    child.stdout!.on('data', (chunk: Buffer) => options.onOutput?.(chunk, 'stdout'));
    child.stderr!.on('data', (chunk: Buffer) => {
      options.onOutput?.(chunk, 'stderr');
      // Keep whole decoded chunks, so the final chunk can take the text past the threshold.
      if (!started && earlyStderr.length < EARLY_STDERR_BYTES) {
        earlyStderr += chunk.toString('utf8');
      }
    });
    (child.stdio[3] as NodeJS.ReadableStream).on('data', (chunk: Buffer) => {
      if (!started) {
        started = true;
        options.onStarted?.();
      }
      options.onFd3?.(chunk);
    });
    let settled = false;
    const done = (end: SandboxEnd): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearInterval(check);
      options.signal.removeEventListener('abort', onAbort);
      process.off('exit', killGroup);
      resolve(end);
    };
    child.once('error', (error) => done({ kind: 'spawn_error', error, aborted }));
    // Wait for the streams to close so the result includes output buffered at process exit.
    child.once('close', (code, signal) => done({ kind: 'exited', code, signal, started, timedOut, aborted, earlyStderr }));
  });
}
