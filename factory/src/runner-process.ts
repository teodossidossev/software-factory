// Launch and signal job runners. A runner has its own session so it can outlive sf serve.
import { type ChildProcess, spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const POLL_MS = 50;
const CLI = fileURLToPath(new URL('./cli.js', import.meta.url));

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// Append both output streams to the log.
export type Launch = (workspace: string, ticket: string, log: string) => ChildProcess;

export function runnerLauncher(env: NodeJS.ProcessEnv = process.env): Launch {
  return (workspace, ticket, log) => launch(workspace, ticket, log, env);
}

function launch(workspace: string, ticket: string, log: string, env: NodeJS.ProcessEnv): ChildProcess {
  const out = openSync(log, 'a', 0o600);
  try {
    const child = spawn(process.execPath, [CLI, 'run', workspace, ticket], { detached: true, stdio: ['ignore', out, out], env });
    child.on('error', (error) => console.error(`${workspace}/${ticket}: the runner could not start: ${error.message}`));
    child.unref();
    return child;
  } finally {
    closeSync(out);
  }
}

// A failed spawn may never emit exit, so check for a PID before trusting the exit fields.
export const childRunning = (child: ChildProcess | undefined): boolean => child?.pid !== undefined && child.exitCode === null && child.signalCode === null;

// A negative PID signals the process group. Signal errors do not stop the remaining signals.
export function signalAll(pids: number[], signal: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch { // A missing process or signal error cannot block the other signals.
    }
  }
}

// EPERM means the group exists even if we cannot signal it.
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// Return after sending SIGKILL if groups survive SIGTERM for two seconds.
export async function endGroups(pids: number[]): Promise<void> {
  const groups = (): number[] => pids.filter(groupAlive).map((pid) => -pid);
  signalAll(groups(), 'SIGTERM');
  const deadline = Date.now() + 2_000;
  while (groups().length > 0) {
    if (Date.now() > deadline) {
      signalAll(groups(), 'SIGKILL');
      return;
    }
    await sleep(POLL_MS);
  }
}
