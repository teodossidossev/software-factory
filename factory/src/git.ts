// Runs the factory's Git commands without a shell and with a minimal inherited environment.
// Start Git only here so every call gets the safety settings. test/git.test.ts enforces this.
import { spawn } from 'node:child_process';
import type { Hash } from 'node:crypto';

// Git runs as the user outside the sandbox. Disable hooks and fsmonitor so it cannot run code
// from the checkout through those settings.
export const GIT_SAFETY_ARGS: readonly string[] = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];

const SAFE_VALUES: ReadonlyMap<string, string> = new Map([['core.hookspath', '/dev/null'], ['core.fsmonitor', 'false']]);

// Later config flags can override the safety settings, so scan the entire argument list.
// A subcommand such as switch can use -c for a branch name. Only guard the protected keys.
function gitArgs(args: string[]): string[] {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    let setting: string | undefined;
    let fromEnv = false;
    if (arg === '-c' || arg === '--config-env') {
      setting = args[index + 1];
      fromEnv = arg === '--config-env';
    } else if (arg.startsWith('--config-env=')) {
      setting = arg.slice('--config-env='.length);
      fromEnv = true;
    }
    if (setting === undefined) {
      continue;
    }
    const at = setting.indexOf('=');
    const key = (at < 0 ? setting : setting.slice(0, at)).toLowerCase();
    const safe = SAFE_VALUES.get(key);
    if (safe !== undefined && (fromEnv || at < 0 || setting.slice(at + 1) !== safe)) {
      throw new Error(`refusing a factory Git call that sets ${key}: hooks and fsmonitor stay off`);
    }
  }
  return [...GIT_SAFETY_ARGS, ...args];
}

export interface GitResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
  // The stdout limit was reached and Git was signalled.
  truncated: boolean;
}

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { GIT_OPTIONAL_LOCKS: '0' };
  // SSH_AUTH_SOCK lets `git fetch` reach an SSH remote with the user's agent.
  for (const name of ['PATH', 'HOME', 'LANG', 'SSH_AUTH_SOCK'] as const) {
    if (process.env[name] !== undefined) {
      env[name] = process.env[name];
    }
  }
  return env;
}

// Escalate a group stop to SIGKILL if Git's close event has not arrived.
export const GIT_KILL_AFTER_MS = 5_000;

// With a signal, send stop signals to the process group to reach children such as SSH.
// Without a signal, timeout and output limits target Git alone. The result follows Git's close.
export function runGit(
  cwd: string, args: string[], maxBytes = 1024 * 1024, timeoutMs?: number, env: Record<string, string> = {}, input?: string, signal?: AbortSignal,
): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const group = signal !== undefined;
    const child = spawn('git', gitArgs(args), {
      cwd, env: { ...gitEnv(), ...env }, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      // Use our own timer for a group because the spawn timeout stops only Git.
      ...(group ? { detached: true } : { timeout: timeoutMs, killSignal: 'SIGTERM' as const }),
    });
    const signalGroup = (name: NodeJS.Signals): void => {
      try {
        process.kill(-child.pid!, name);
      } catch { // Group gone or never started. Spawn errors arrive through the error event.
      }
    };
    let killTimer: NodeJS.Timeout | undefined;
    const stop = (): void => {
      if (!group) {
        child.kill('SIGTERM');
        return;
      }
      signalGroup('SIGTERM');
      killTimer ??= setTimeout(() => signalGroup('SIGKILL'), GIT_KILL_AFTER_MS);
    };
    const timer = group && timeoutMs !== undefined ? setTimeout(stop, timeoutMs) : undefined;
    const onAbort = stop;
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted === true) {
      onAbort();
    }
    const settle = (): void => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
    };
    if (input !== undefined) {
      // Git can close stdin early. Use its exit status instead of the broken pipe.
      child.stdin!.on('error', () => {});
      child.stdin!.end(input);
    }
    const chunks: Buffer[] = [];
    let length = 0;
    let truncated = false;
    let stderr = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      if (truncated) {
        return;
      }
      const room = maxBytes - length;
      chunks.push(chunk.subarray(0, room));
      length += Math.min(room, chunk.length);
      if (chunk.length >= room) {
        truncated = true;
        stop();
      }
    });
    child.stderr!.on('data', (chunk: Buffer) => {
      if (stderr.length < 4096) {
        stderr += chunk.toString('utf8');
      }
    });
    child.once('error', (error) => {
      settle();
      reject(error);
    });
    child.once('close', (code) => {
      settle();
      resolve({ code, stdout: Buffer.concat(chunks, length), stderr, truncated });
    });
  });
}

// Hash stdout as it arrives, with no output cap.
export function runGitToHash(cwd: string, args: string[], hash: Hash): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', gitArgs(args), { cwd, env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      hash.update(chunk);
    });
    child.stderr!.on('data', (chunk: Buffer) => {
      if (stderr.length < 4096) {
        stderr += chunk.toString('utf8');
      }
    });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stderr }));
  });
}

// Choose a separator byte that cannot split a UTF-8 character, such as 0x1e.
// Deliver a final nonempty record even if it has no separator.
// The run rejects with a callback error. A timeout that kills Git yields a null exit code.
export function streamGitRecords(
  cwd: string, args: string[], separator: number, onRecord: (record: string) => void, timeoutMs?: number, env: Record<string, string> = {},
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', gitArgs(args), { cwd, env: { ...gitEnv(), ...env }, stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs, killSignal: 'SIGTERM' });
    let rest: Buffer = Buffer.alloc(0);
    let stderr = '';
    let failed: unknown;
    child.stdout.on('data', (chunk: Buffer) => {
      if (failed !== undefined) {
        return;
      }
      let data = rest.length > 0 ? Buffer.concat([rest, chunk]) : chunk;
      let at = data.indexOf(separator);
      while (at >= 0 && failed === undefined) {
        const record = data.subarray(0, at).toString('utf8');
        data = data.subarray(at + 1);
        try {
          onRecord(record);
        } catch (error) {
          failed = error;
          child.kill('SIGTERM');
        }
        at = data.indexOf(separator);
      }
      rest = Buffer.from(data);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 4096) {
        stderr += chunk.toString('utf8');
      }
    });
    child.once('error', reject);
    child.once('close', (code) => {
      if (failed !== undefined) {
        reject(failed);
        return;
      }
      if (rest.length > 0) {
        try {
          onRecord(rest.toString('utf8'));
        } catch (error) {
          reject(error);
          return;
        }
      }
      resolve({ code, stderr });
    });
  });
}

export async function gitToplevel(cwd: string): Promise<string | undefined> {
  try {
    const result = await runGit(cwd, ['rev-parse', '--show-toplevel']);
    const top = result.stdout.toString('utf8').trim();
    return result.code === 0 && top !== '' ? top : undefined;
  } catch { // Git failed. Treat the worktree root as unknown.
    return undefined;
  }
}
