// What a workspace's settings make a job meet later, said while it still costs nothing: sf workflow
// validate prints the warnings (src/workflow-cli.ts) and a claim writes them into its job's events.jsonl
// (src/execution/start.ts), so the job's Stream and sf watch show them. A warning refuses nothing: what it
// names can be put right while the job stands, and nothing decides by it.
import type { Job, JobStore } from './jobs.js';
import type { Workspace } from './registry.js';
import type { WorkspaceEngine } from './workspace-engine.js';

// On the classic engine a job without the command goes on; on the workflow engine it stops at the check
// (NO_TEST_COMMAND of src/execution/workflow-dispatch-pickup.ts).
export const NO_TEST_COMMAND_WARNING = 'The workspace has no test_command in workspaces.json, the command that checks a change. A job writes its change and has it reviewed, then stops before the commit. Add the command, or take the change from the job\'s worktree yourself.';

// The warnings of a workspace for a job on the engine. _configRoot: the settings' folder, for a warning
// that the workspace's own files decide; the one here is decided by the registry's entry alone.
export async function workflowWarnings(workspace: Pick<Workspace, 'name' | 'testCommand'>, engine: WorkspaceEngine, _configRoot: string): Promise<readonly string[]> {
  return engine === 'workflow' && workspace.testCommand === undefined ? [NO_TEST_COMMAND_WARNING] : [];
}

// Each warning as a start_warning line of the claimed job, at the claim's own time. A failure is logged and
// the start goes on.
export async function publishStartWarnings(jobs: Pick<JobStore, 'appendEvent'>, job: Pick<Job, 'workspace' | 'ticket' | 'created_at'>, workspace: Workspace, engine: WorkspaceEngine, configRoot: string): Promise<void> {
  try {
    for (const text of await workflowWarnings(workspace, engine, configRoot)) {
      await jobs.appendEvent(job.workspace, job.ticket, { ts: job.created_at, iteration: 0, type: 'start_warning', text });
    }
  } catch (error) {
    console.error(error);
  }
}
