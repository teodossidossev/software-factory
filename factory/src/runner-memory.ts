// Set memory policy before the runner launches job work.
// Raise the OOM score adjustment inherited by runner children to favor keeping sf serve alive.
// Pass the workspace's heap cap through NODE_OPTIONS without changing process.env.
// The SDK drops NODE_OPTIONS when starting Claude Code, so session settings pass it to commands.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { FactoryError } from './errors.js';
import { configDir, loadRegistry, WORKSPACE_NAME_PATTERN } from './registry.js';

export const OOM_SCORE_ADJ_PATH = '/proc/self/oom_score_adj';
export const RUNNER_OOM_SCORE_ADJ = 1000;

let nodeOptions: string | undefined;

export function runnerLog(line: string): void {
  console.log(`${new Date().toISOString()} runner ${process.pid}: ${line}`);
}

export interface RunnerMemoryOptions {
  oomScoreAdjPath?: string;
  configDir?: string;
  log?: (line: string) => void;
}

// Log OOM adjustment failures and registry FactoryErrors and continue.
// Unexpected registry errors propagate.
export async function startRunnerMemory(workspace: string, options: RunnerMemoryOptions = {}): Promise<void> {
  const log = options.log ?? runnerLog;
  try {
    // Append so the test file keeps each write. The kernel applies each write as a new adjustment.
    const file = await open(options.oomScoreAdjPath ?? OOM_SCORE_ADJ_PATH, constants.O_WRONLY | constants.O_APPEND);
    try {
      await file.write(String(RUNNER_OOM_SCORE_ADJ));
    } catch (error) {
      // Keep the write error if closing fails too.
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
    // Exclude inherited entries such as constructor.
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

// Undefined means this process has no configured job heap cap.
export function jobNodeOptions(): string | undefined {
  return nodeOptions;
}
