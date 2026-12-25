// The memory limit of each single process (SF_PROCESS_MEMORY_MAX): sf serve sets it on itself with
// prlimit (util-linux) before it starts any other program. Whatever it starts inherits the limit and
// cannot raise it: the runners, the agents, their commands in the sandbox, the tests. So a process that
// runs away with the memory fails alone, and the other jobs and sf serve go on. The kernel counts, for
// each process by itself, the private writable memory it asked for, used or not (RLIMIT_DATA).
import { processMemoryMax } from './config.js';
import { type RunCommand, runCommand } from './service.js';

// Sets the limit on pid, by default this process. off sets nothing. An invalid setting throws
// (invalid_config) before anything runs; a prlimit that is missing or fails is one line in log, and
// the caller goes on.
export async function limitProcesses(options: { env?: NodeJS.ProcessEnv; pid?: number; run?: RunCommand; log?: (line: string) => void } = {}): Promise<void> {
  const { env = process.env, pid = process.pid, run = runCommand, log = console.error } = options;
  const bytes = processMemoryMax(env);
  if (bytes === 'off') {
    return;
  }
  // --data first: where only the core limit is refused, the memory limit holds. --core=1: a process
  // at the limit aborts, and the kernel would first hand all its memory to the program that keeps
  // crash dumps. 1 byte is the kernel's sign for "no dump"; 0 does not stop a dump to a program.
  // runCommand rejects where spawn itself throws (E2BIG): one more prlimit that cannot be started.
  const { code, stderr } = await run('prlimit', ['--pid', String(pid), `--data=${bytes}`, '--core=1'])
    .catch((error: unknown) => ({ code: null, stderr: error instanceof Error ? error.message : String(error) }));
  if (code !== 0) {
    log(`warning: the memory limit of each process (SF_PROCESS_MEMORY_MAX) could not be set in full: ${stderr.trim() || `prlimit ended with ${code}`}; sf serve goes on.`);
  }
}
