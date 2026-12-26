// Set a per-process RLIMIT_DATA with prlimit. Set it before launching children so they
// inherit the hard limit. Linux counts allocated data memory even if it is untouched.
import { processMemoryMax } from './config.js';
import { type RunCommand, runCommand } from './service.js';

// Invalid settings throw before prlimit runs. Failures to set the limits only warn.
export async function limitProcesses(options: { env?: NodeJS.ProcessEnv; pid?: number; run?: RunCommand; log?: (line: string) => void } = {}): Promise<void> {
  const { env = process.env, pid = process.pid, run = runCommand, log = console.error } = options;
  const bytes = processMemoryMax(env);
  if (bytes === 'off') {
    return;
  }
  // Apply the data limit first so it takes effect even if the core limit is refused.
  // Keep the one-byte core limit. Linux uses that value to skip piped core dumps.
  // Zero can still hand the process's memory to a crash handler.
  const { code, stderr } = await run('prlimit', ['--pid', String(pid), `--data=${bytes}`, '--core=1'])
    .catch((error: unknown) => ({ code: null, stderr: error instanceof Error ? error.message : String(error) }));
  if (code !== 0) {
    log(`warning: the memory limit of each process (SF_PROCESS_MEMORY_MAX) could not be set in full: ${stderr.trim() || `prlimit ended with ${code}`}; sf serve goes on.`);
  }
}
