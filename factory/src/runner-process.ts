// How sf serve launches a detached job runner and signals it and its process group when it stops.
import { type ChildProcess, spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const POLL_MS = 50;
const CLI = fileURLToPath(new URL('./cli.js', import.meta.url));

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// Starts `sf run <workspace> <ticket>` detached from sf serve (its own session, so neither a
// Ctrl+C nor the end of sf serve reaches it), its output appended to log.
export type Launch = (workspace: string, ticket: string, log: string) => ChildProcess;

// The runner gets env (sf serve's environment by default, with the settings files loaded).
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

// Whether a child this process started is still running (a failed spawn has no pid).
export const childRunning = (child: ChildProcess | undefined): boolean => child?.pid !== undefined && child.exitCode === null && child.signalCode === null;

// Sends the signal to each pid (a negative one: its process group); one already gone is skipped.
export function signalAll(pids: number[], signal: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch { // the process is already gone
    }
  }
}

// Whether any process of the group led by pid is left.
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// Ends what is left of the process groups (SIGTERM, SIGKILL after 2 s).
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
