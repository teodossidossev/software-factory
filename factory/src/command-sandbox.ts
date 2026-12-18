// One run of a command in bubblewrap, as the test and e2e runners (src/test-command.ts) and the
// guarded workflow launch (src/execution/workflow-command-launch.ts) start it: bwrap spawned
// detached (its process group is the sandbox's, killed whole), stdout and stderr piped to the
// caller's reader as they come, the sandbox's handshake on fd 3 (the start script writes to it once
// every mount is made, then closes it), stdin given as a buffer or none, one deadline by the clock
// and the caller's cancellation, and the process group killed on either and when the runner's
// process exits (--die-with-parent covers a runner that is killed). The deadline is checked by the
// clock as well as by a timer: Node's timers stand still while the machine is suspended, so a run
// the machine slept through past its deadline ends within DEADLINE_CHECK_MS of the resume.
// This module knows processes; it knows nothing about records, jobs or what the command means.
import { spawn } from 'node:child_process';

// How often a run compares the clock with its deadline.
export const DEADLINE_CHECK_MS = 1000;

// The stderr a run keeps before its handshake, for the sandbox's own error (bwrap: …).
const EARLY_STDERR_BYTES = 4096;

// What one spawn is given: bwrap's path and arguments, the working directory, the whole environment,
// the deadline (ms of the clock), the clock, the signal that cancels it, the stdin bytes (none: an
// empty stdin), and the reader of the output, chunk by chunk, by its stream.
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
  // Told once when the handshake comes on fd 3.
  onStarted?: () => void;
  // Every chunk that comes on fd 3, raw, the handshake included (the e2e comparison's run at the
  // target reads its command's ending there, src/e2e-command.ts); any of them marks the start.
  onFd3?: (chunk: Buffer) => void;
}

// How a spawn ended: bwrap could not be spawned (its error), or it ended with an exit code or a
// signal; started: the handshake came on fd 3 (the command ran); timedOut: the deadline killed it;
// aborted: the signal did; earlyStderr: what stderr said before the handshake (at most 4 KiB).
export type SandboxEnd =
  | { kind: 'spawn_error'; error: Error; aborted: boolean }
  | { kind: 'exited'; code: number | null; signal: NodeJS.Signals | null; started: boolean; timedOut: boolean; aborted: boolean; earlyStderr: string };

// Runs bwrap once (the file's header). Never throws; resolves once the process group's leader has
// closed its streams, the timers cleared and the listeners removed.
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
      } catch { // the group is already gone
      }
    };
    const expire = (): void => {
      timedOut = true;
      killGroup();
    };
    // A timer of the time left at the spawn stays, for a clock that is set back; a clock set
    // forward past the deadline ends the run early, as a sleep would.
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
    // An abort while the caller prepared the sandbox fired before the listener.
    if (options.signal.aborted) {
      onAbort();
    }
    process.once('exit', killGroup);
    if (options.stdin !== undefined && child.stdin !== null) {
      // A command that does not read its input closes the pipe early: that is its business.
      child.stdin.on('error', () => undefined);
      child.stdin.end(options.stdin);
    }
    child.stdout!.on('data', (chunk: Buffer) => options.onOutput?.(chunk, 'stdout'));
    child.stderr!.on('data', (chunk: Buffer) => {
      options.onOutput?.(chunk, 'stderr');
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
    child.once('close', (code, signal) => done({ kind: 'exited', code, signal, started, timedOut, aborted, earlyStderr }));
  });
}
