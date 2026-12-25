// What a workspace's settings make a job meet later, said while it still costs nothing: sf workflow
// validate prints the warnings (src/workflow-cli.ts) and a claim writes them into its job's events.jsonl
// (src/execution/start.ts), so the job's Stream and sf watch show them. A warning refuses nothing: what it
// names can be put right while the job stands, and nothing decides by it.
import type { Job, JobStore } from './jobs.js';
import { messageAddress, workspaceMessages } from './landing-messages.js';
import type { Workspace } from './registry.js';
import { WorkflowError } from './workflow.js';
import type { WorkspaceEngine } from './workspace-engine.js';

// On the classic engine a job without the command goes on; on the workflow engine it stops at the check
// (NO_TEST_COMMAND of src/execution/workflow-dispatch-pickup.ts).
export const NO_TEST_COMMAND_WARNING = 'The workspace has no test_command in workspaces.json, the command that checks a change. A job writes its change and has it reviewed, then stops before the commit. Add the command, or take the change from the job\'s worktree yourself.';

// A message after the merge whose name has no address: step, the message's, and to, the name.
export const noAddressWarning = (step: string, to: string): string => `The step ${step} sends its message to the address in ${to}, but auth.env has no https address under that name. Add the line to auth.env.`;

// The warnings of a workspace for a job on the engine: the check command's, then one for each message after
// the merge without an address, in the file's order, on both engines. configRoot: the settings' folder.
export async function workflowWarnings(workspace: Pick<Workspace, 'name' | 'testCommand'>, engine: WorkspaceEngine, configRoot: string): Promise<readonly string[]> {
  const warnings = engine === 'workflow' && workspace.testCommand === undefined ? [NO_TEST_COMMAND_WARNING] : [];
  const messages = await workspaceMessages(workspace.name, configRoot).catch((error: unknown) => {
    if (error instanceof WorkflowError) { // the check beside the warnings refuses the file
      return [];
    }
    throw error;
  });
  for (const { step, to } of messages) {
    if (await messageAddress(to) === undefined) {
      warnings.push(noAddressWarning(step, to));
    }
  }
  return warnings;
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
