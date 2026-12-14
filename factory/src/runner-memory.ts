// The memory policy of a job's runner (sf run), set once at its start, before any job work.
// The runner raises its own oom_score_adj to 1000: the agents, commands and tests it starts inherit
// the value, so under memory pressure the kernel's OOM killer takes them before sf serve, which keeps
// its unit's value. A write that fails is one line in runner.log, and the job goes on.
// The heap cap: the job_node_heap_mb of the runner's own workspace entry in workspaces.json, read
// once here, becomes NODE_OPTIONS=--max-old-space-size=<MB> for the commands the job's agents start,
// for the runner's lifetime: in the environment of its Codex runs (gateEnvironment), and in the
// environment of its Claude Code sessions (sessionEnvironment) and their settings' env
// (jobSessionSettings), which Claude Code passes on to every command it runs. Claude Code itself is
// not capped: the SDK starts it without the NODE_OPTIONS of the environment it is given.
// Absent, or in a process that is not a runner, those environments have no NODE_OPTIONS. A
// registry that cannot be read leaves the cap out with one line in runner.log; the job's own reads
// of the workspace then fail as they always did. process.env is never changed.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { FactoryError } from './errors.js';
import { configDir, loadRegistry, WORKSPACE_NAME_PATTERN } from './registry.js';

export const OOM_SCORE_ADJ_PATH = '/proc/self/oom_score_adj';
export const RUNNER_OOM_SCORE_ADJ = 1000;

let nodeOptions: string | undefined;

// One line of runner.log (the runner's standard output), as the runner's registry reads log theirs.
export function runnerLog(line: string): void {
  console.log(`${new Date().toISOString()} runner ${process.pid}: ${line}`);
}

export interface RunnerMemoryOptions {
  // The file of the OOM score (tests: a temporary file); default /proc/self/oom_score_adj.
  oomScoreAdjPath?: string;
  // The registry's directory; default configDir().
  configDir?: string;
  // Where the failures go; default runnerLog.
  log?: (line: string) => void;
}

// The runner's start: the OOM score raised, then the workspace's heap cap read. Any failure of the
// write, and a registry that cannot be read (FactoryError), is one log line; any other error of the
// registry read is thrown.
export async function startRunnerMemory(workspace: string, options: RunnerMemoryOptions = {}): Promise<void> {
  const log = options.log ?? runnerLog;
  try {
    // Opened to append, never created or truncated: the kernel takes the one write; a stand-in file
    // keeps each write.
    const file = await open(options.oomScoreAdjPath ?? OOM_SCORE_ADJ_PATH, constants.O_WRONLY | constants.O_APPEND);
    try {
      await file.write(String(RUNNER_OOM_SCORE_ADJ));
    } catch (error) {
      // The write's failure is the one logged, not a later one of the close.
      await file.close().catch(() => undefined);
      throw error;
    }
    await file.close();
  } catch (error) {
    log(`the OOM score could not be raised to ${RUNNER_OOM_SCORE_ADJ} (${(error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : String(error))}); the job goes on`);
  }
  nodeOptions = undefined;
  let heapMb: number | undefined;
  try {
    const { workspaces } = await loadRegistry(options.configDir ?? configDir());
    // Own properties only, as resolveWorkspace reads them.
    heapMb = WORKSPACE_NAME_PATTERN.test(workspace) && Object.hasOwn(workspaces, workspace) ? workspaces[workspace]!.job_node_heap_mb : undefined;
  } catch (error) {
    if (!(error instanceof FactoryError)) {
      throw error;
    }
    log(`the Node heap cap of the job's agents is not set: ${error.message}`);
  }
  if (heapMb !== undefined) {
    nodeOptions = `--max-old-space-size=${heapMb}`;
  }
}

// The NODE_OPTIONS of the job's agent environments: the runner's heap cap, undefined without one.
export function jobNodeOptions(): string | undefined {
  return nodeOptions;
}
