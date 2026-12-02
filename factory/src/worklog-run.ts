// One run of the daily worklog's proposal command: `<command> <YYYY-MM-DD>` without a shell, in
// the state directory's worklog/ folder, with the session environment of src/session.ts plus HOME,
// PATH and the factory's resolved SF_CONFIG_DIR and SF_STATE_DIR (no other SF_* variable), in a
// process group of its own that is killed whole at the timeout (15 minutes), an abort or the main
// process's exit; the run ends only once every process of the group is gone. Its
// stdout must be one JSON document, the proposal (src/worklog-store.ts PROPOSAL, version 1, for the
// date given), of any size: it goes to a file in worklog/, read once the run ended and then removed;
// its stderr's last 64 KB and the exit are the run's log. Every way it can fail is an
// outcome with the reason, never a throw.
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
// After the SIGTERM of the group, SIGKILL follows after this long; the run ends once the whole
// group is gone, or this long after the SIGKILL (the log then says a process did not end).
export const KILL_AFTER_MS = 5_000;
export const GROUP_WAIT_MS = 5_000;
// The run's log: the last this many bytes of stderr and the exit.
export const LOG_BYTES = 64 * 1024;

export type RunOutcome = { ok: true; proposal: Proposal; log: string } | { ok: false; reason: string; log: string };

export interface RunOptions {
  stateDir: string;
  configDir: string;
  timeoutMs?: number;
  // KILL_AFTER_MS by default (tests give a shorter one).
  killAfterMs?: number;
  signal?: AbortSignal;
  // Opens stdout's file at the path; openOutput by default (tests give one whose writes fail).
  output?: (path: string) => Promise<Writable>;
  env?: NodeJS.ProcessEnv;
}

// The command's environment: the sessions' (no SF_* variable), HOME, PATH and the factory's two
// directories as absolute paths (a relative one resolved against the factory's own working
// directory, as the factory reads it), so the command finds the same files from worklog/.
export function commandEnvironment(env: NodeJS.ProcessEnv, configDir: string, stateDir: string): Record<string, string> {
  return {
    ...sessionEnvironment(env), HOME: env.HOME || homedir(), PATH: env.PATH || '/usr/local/bin:/usr/bin:/bin',
    SF_CONFIG_DIR: resolvePath(configDir), SF_STATE_DIR: resolvePath(stateDir),
  };
}

// The text's last bytes, cut at a character's start, with a mark when something was cut.
function tail(text: string, bytes: number): string {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= bytes) {
    return text;
  }
  const mark = `[the log's start is cut: only its last ${Math.round(bytes / 1024)} KB are kept]\n`;
  let start = buffer.length - (bytes - Buffer.byteLength(mark));
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return mark + buffer.subarray(start).toString('utf8');
}

// The proposal of stdout for the date, or why it is none.
export function parseProposal(stdout: string, date: string): { ok: true; proposal: Proposal } | { ok: false; reason: string } {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch { // not JSON: the reason says so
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

// stdout's file: new (never over another), mode 0600.
async function openOutput(path: string): Promise<Writable> {
  return (await open(path, 'wx', 0o600)).createWriteStream();
}

// Runs the command for the date to its end (the whole process group gone) and returns the outcome.
export async function runProposal(command: string, date: string, options: RunOptions): Promise<RunOutcome> {
  const cwd = join(options.stateDir, WORKLOG_DIR);
  const timeoutMs = options.timeoutMs ?? RUN_TIMEOUT_MS;
  const killAfterMs = options.killAfterMs ?? KILL_AFTER_MS;
  // stdout's file in the worklog folder (mode 0600, opened before the command starts), read once
  // the run ended and then removed.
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
      } catch { // the group is gone already, or never started (the error event says so)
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
    // stdout goes whole to its file, so no output is cut and none of it is held in memory meanwhile.
    child.stdout!.pipe(out);
    // A write of the file that fails stops the run at once with that failure as its reason; stdout
    // is drained meanwhile, so the command never blocks on a full pipe until the timeout.
    out.once('error', (error: NodeJS.ErrnoException) => {
      stop(`The command's output could not be written to its file in the worklog folder (${error.code ?? error.message}); the run was stopped. Free space in the state directory or fix the folder, then run the day again.`);
      child.stdout!.unpipe(out);
      child.stdout!.resume();
    });
    child.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = tail(stderr + chunk, 2 * LOG_BYTES);
    });
    // The main process ended: what it left in its group goes too, so the run ends whole.
    child.once('exit', () => {
      signalGroup('SIGTERM');
      killTimer ??= setTimeout(() => signalGroup('SIGKILL'), killAfterMs);
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      spawnError = error;
    });
    // Whether a process of the group is still there (EPERM: there, but not ours to signal).
    const groupAlive = (): boolean => {
      try {
        process.kill(-child.pid!, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
      }
    };
    // Once no process of the group is left: the leader's exit sent SIGTERM and set SIGKILL after the
    // grace, so a process that ignores SIGTERM and closed its pipes is killed too; false when one is
    // still there GROUP_WAIT_MS after that.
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
    // The outcome once the group is gone and stdout's file is complete; the file is removed.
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
      // stdout's file is removed before the run ends; a removal that fails is logged.
      void outcome(code, signal)
        .catch((error: unknown): RunOutcome => ({ ok: false, reason: `The run failed inside the factory: ${error instanceof Error ? error.message : String(error)}`, log: '' }))
        .then(async (result) => {
          await rm(stdoutPath, { force: true }).catch((error: unknown) => console.error(error));
          resolve(result);
        });
    });
  });
}
