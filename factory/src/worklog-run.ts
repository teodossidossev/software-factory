// Runs the worklog proposal command without a shell in the state's worklog directory.
// Stdout must be one version 1 proposal for the requested date. Stderr and the exit form the log.
// The command gets its own process group so stop and cleanup can signal its descendants too.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import type { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { maskCredentials } from './digest.js';
import { sessionEnvironment } from './session.js';
import { PROPOSAL, type Proposal, WORKLOG_DIR } from './worklog-store.js';

export const RUN_TIMEOUT_MS = 15 * 60_000;
// Allow time for SIGTERM before sending SIGKILL. Log any process left after the group wait.
export const KILL_AFTER_MS = 5_000;
export const GROUP_WAIT_MS = 5_000;
export const LOG_BYTES = 64 * 1024;

export type RunOutcome = { ok: true; proposal: Proposal; log: string } | { ok: false; reason: string; log: string };

export interface RunOptions {
  stateDir: string;
  configDir: string;
  timeoutMs?: number;
  killAfterMs?: number;
  signal?: AbortSignal;
  output?: (path: string) => Promise<Writable>;
  env?: NodeJS.ProcessEnv;
}

// Of the SF_ variables, pass only SF_CONFIG_DIR and SF_STATE_DIR. Resolve both paths before
// changing the command's working directory so it reads the factory's files.
export function commandEnvironment(env: NodeJS.ProcessEnv, configDir: string, stateDir: string): Record<string, string> {
  return {
    ...sessionEnvironment(env), HOME: env.HOME || homedir(), PATH: env.PATH || '/usr/local/bin:/usr/bin:/bin',
    SF_CONFIG_DIR: resolvePath(configDir), SF_STATE_DIR: resolvePath(stateDir),
  };
}

function tail(text: string, bytes: number): string {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= bytes) {
    return text;
  }
  const mark = `[the log's start is cut: only its last ${Math.round(bytes / 1024)} KB are kept]\n`;
  let start = buffer.length - (bytes - Buffer.byteLength(mark));
  // Skip continuation bytes so the shortened log starts at a whole UTF-8 character.
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return mark + buffer.subarray(start).toString('utf8');
}

export function parseProposal(stdout: string, date: string): { ok: true; proposal: Proposal } | { ok: false; reason: string } {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch { // invalid JSON returns a proposal failure
    return { ok: false, reason: `The command's output is not one JSON document (${stdout.trim() === '' ? 'it printed nothing' : `it starts with "${stdout.trim().slice(0, 40)}"`}). It must print the proposal as JSON on stdout and anything else on stderr.` };
  }
  const parsed = PROPOSAL.safeParse(data);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 5).map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
    return { ok: false, reason: `The command's proposal is not valid (version 1, strict): ${issues.join('; ')}${parsed.error.issues.length > 5 ? `; and ${parsed.error.issues.length - 5} more` : ''}. Fix the command and run the day again.` };
  }
  if (parsed.data.date !== date) {
    return { ok: false, reason: `The command proposed ${parsed.data.date} when asked for ${date}. It must propose the date it gets as its argument.` };
  }
  return { ok: true, proposal: parsed.data };
}

async function openOutput(path: string): Promise<Writable> {
  return (await open(path, 'wx', 0o600)).createWriteStream();
}

// Command and proposal failures return a RunOutcome. A synchronous spawn error can reject.
export async function runProposal(command: string, date: string, options: RunOptions): Promise<RunOutcome> {
  const cwd = join(options.stateDir, WORKLOG_DIR);
  const timeoutMs = options.timeoutMs ?? RUN_TIMEOUT_MS;
  const killAfterMs = options.killAfterMs ?? KILL_AFTER_MS;
  const stdoutPath = join(cwd, `.stdout-${date}-${randomUUID()}.tmp`);
  let out: Writable;
  try {
    await mkdir(cwd, { recursive: true, mode: 0o700 });
    out = await (options.output ?? openOutput)(stdoutPath);
  } catch (error) {
    return { ok: false, reason: `The command's output file could not be made in the worklog folder (${(error as NodeJS.ErrnoException).code ?? (error as Error).message}); the command did not run.`, log: '' };
  }
  return new Promise<RunOutcome>((resolve) => {
    let stderr = '';
    let stopped: string | undefined;
    let spawnError: NodeJS.ErrnoException | undefined;
    const child = spawn(command, [date], {
      cwd, env: commandEnvironment(options.env ?? process.env, options.configDir, options.stateDir),
      stdio: ['ignore', 'pipe', 'pipe'], detached: true, shell: false,
    });
    const signalGroup = (name: NodeJS.Signals): void => {
      try {
        process.kill(-child.pid!, name);
      } catch { // a missing or inaccessible group cannot be signaled
      }
    };
    let killTimer: NodeJS.Timeout | undefined;
    const stop = (why: string): void => {
      stopped ??= why;
      signalGroup('SIGTERM');
      killTimer ??= setTimeout(() => signalGroup('SIGKILL'), killAfterMs);
    };
    const timer = setTimeout(() => stop(`The command did not end within ${Math.round(timeoutMs / 60_000)} minutes and was stopped. Make it faster, or look at its log for where it hangs.`), timeoutMs);
    const onAbort = (): void => stop('The run was stopped: sf serve stopped while the command ran. Run the day again.');
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted === true) {
      onAbort();
    }
    // Spool stdout whole to disk so the command can produce large proposals.
    child.stdout!.pipe(out);
    // Drain stdout after a file error so the command can exit even with output left to send.
    out.once('error', (error: NodeJS.ErrnoException) => {
      stop(`The command's output could not be written to its file in the worklog folder (${error.code ?? error.message}); the run was stopped. Free space in the state directory or fix the folder, then run the day again.`);
      child.stdout!.unpipe(out);
      child.stdout!.resume();
    });
    child.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = tail(stderr + chunk, 2 * LOG_BYTES);
    });
    // Signal the leader's group on exit so descendants holding its pipes cannot stall cleanup.
    child.once('exit', () => {
      signalGroup('SIGTERM');
      killTimer ??= setTimeout(() => signalGroup('SIGKILL'), killAfterMs);
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      spawnError = error;
    });
    // EPERM means the group exists even if we cannot signal it.
    const groupAlive = (): boolean => {
      try {
        process.kill(-child.pid!, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
      }
    };
    // Check the group after its pipes close because a descendant can run with no open pipes.
    const groupGone = async (): Promise<boolean> => {
      const deadline = Date.now() + killAfterMs + GROUP_WAIT_MS;
      while (child.pid !== undefined && groupAlive()) {
        if (Date.now() > deadline) {
          return false;
        }
        await new Promise((resolveWait) => setTimeout(resolveWait, 50));
      }
      return true;
    };
    // A surviving group adds a log warning. Wait for stdout to finish before reading it.
    const outcome = async (code: number | null, signal: NodeJS.Signals | null): Promise<RunOutcome> => {
      const gone = await groupGone();
      clearTimeout(killTimer);
      const written = await finished(out).then(() => undefined, (error: NodeJS.ErrnoException) => error);
      const exit = spawnError !== undefined ? `[not started: ${spawnError.code ?? spawnError.message}]` : code !== null ? `[exit code ${code}]` : `[ended by ${signal}]`;
      const left = gone ? '' : '[a process of the command\'s group did not end after SIGKILL]\n';
      const log = maskCredentials(tail(`${stderr}${stderr === '' || stderr.endsWith('\n') ? '' : '\n'}${exit}\n${left}`, LOG_BYTES));
      if (spawnError !== undefined) {
        return { ok: false, reason: `The command could not be started (${spawnError.code ?? spawnError.message}). Set "worklog.command" to an executable file.`, log };
      }
      if (stopped !== undefined) {
        return { ok: false, reason: stopped, log };
      }
      if (code !== 0) {
        return { ok: false, reason: `The command ${code === null ? `was ended by ${signal}` : `exited with code ${code}`}; its log says why. Fix it and run the day again.`, log };
      }
      let stdout: string;
      try {
        if (written !== undefined) {
          throw written;
        }
        stdout = await readFile(stdoutPath, 'utf8');
      } catch (error) {
        return { ok: false, reason: `The command's output could not be kept or read whole (${(error as NodeJS.ErrnoException).code ?? (error as Error).message}); nothing of it is used. Run the day again.`, log };
      }
      const parsed = parseProposal(stdout, date);
      return parsed.ok ? { ok: true, proposal: parsed.proposal, log } : { ok: false, reason: parsed.reason, log };
    };
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      // Try to remove the temporary output before returning. Log a cleanup failure.
      void outcome(code, signal)
        .catch((error: unknown): RunOutcome => ({ ok: false, reason: `The run failed inside the factory: ${error instanceof Error ? error.message : String(error)}`, log: '' }))
        .then(async (result) => {
          await rm(stdoutPath, { force: true }).catch((error: unknown) => console.error(error));
          resolve(result);
        });
    });
  });
}
