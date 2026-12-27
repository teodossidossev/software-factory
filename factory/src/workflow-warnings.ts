// Report settings that could cause trouble later in a job.
// Warnings are advisory and never decide whether a job can start or continue.
import type { Job, JobStore } from './jobs.js';
import { messageAddress, workspaceMessages } from './landing-messages.js';
import type { Workspace } from './registry.js';
import { type EffectiveWorkflow, WorkflowError } from './workflow.js';
import { handlerIn, place } from './workflow-graph.js';
import { isGroup } from './workflow-schema.js';

export const NO_TEST_COMMAND_WARNING = 'The workspace has no test_command in workspaces.json, the command that checks a change. A job writes its change and has it reviewed, then stops before the commit. Add the command, or take the change from the job\'s worktree yourself.';

export const noAddressWarning = (step: string, to: string): string => `The step ${step} sends its message to the address in ${to}, but there is no https address under that name in secrets.env or machine.env. Add the line to secrets.env.`;

const runsTests = ({ flow, bindings }: EffectiveWorkflow): boolean =>
  place(flow).some(({ node }) => !isGroup(node) && node.enabled !== false && handlerIn(bindings.actions, node.action) === 'tests');

// Warn first about a missing test command, when the job's workflow has a step that runs the tests.
// Then warn about messages without a usable HTTPS address, in file order. Those come from the
// workspace's settings, whichever workflow the job runs.
export async function workflowWarnings(workspace: Pick<Workspace, 'name' | 'testCommand'>, configRoot: string, workflow: EffectiveWorkflow): Promise<readonly string[]> {
  const warnings = workspace.testCommand === undefined && runsTests(workflow) ? [NO_TEST_COMMAND_WARNING] : [];
  const messages = await workspaceMessages(workspace.name, configRoot).catch((error: unknown) => {
    if (error instanceof WorkflowError) { // Workflow validation reports the file error separately.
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

// Timestamp warnings with the claim's creation time. Log failures and let the claim proceed.
export async function publishStartWarnings(jobs: Pick<JobStore, 'appendEvent'>, job: Pick<Job, 'workspace' | 'ticket' | 'created_at'>, workspace: Workspace, configRoot: string, workflow: EffectiveWorkflow): Promise<void> {
  try {
    for (const text of await workflowWarnings(workspace, configRoot, workflow)) {
      await jobs.appendEvent(job.workspace, job.ticket, { ts: job.created_at, iteration: 0, type: 'start_warning', text });
    }
  } catch (error) {
    console.error(error);
  }
}
