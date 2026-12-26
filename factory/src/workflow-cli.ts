// Validates the merged workflow against the settings checks for claiming an empty Task.
// Claim validation uses the process's SF_* settings. The CLI loads the environment file first.
// Successful validation prints the merged YAML on stdout. Warnings and diagnostics go to stderr.
import { UsageError } from './commands.js';
import { loadConfig } from './config.js';
import { FactoryError } from './errors.js';
import { verifyClaimHooks } from './execution/workflow-hooks.js';
import { configDir, loadRegistry, type Registry, type Workspace, WORKSPACE_NAME_DESCRIPTION, WORKSPACE_NAME_PATTERN, type WorkspaceEntry } from './registry.js';
import { skillSourcesCommand } from './skill-source-cli.js';
import { skillMembers } from './skills.js';
import { formatDiagnostic, loadWorkflow, WorkflowError, workflowYaml } from './workflow.js';
import { prepareWorkflowSnapshot } from './workflow-snapshot.js';
import { workflowWarnings } from './workflow-warnings.js';

export type WorkflowIo = { stdout: (text: string) => void; stderr: (line: string) => void; configRoot?: string };

const STDIO: WorkflowIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (line) => process.stderr.write(`${line}\n`),
};

// Validation returns 0 or 1. The CLI maps UsageError to exit 2 with help.
export async function workflowCommand(args: readonly string[], io: WorkflowIo = STDIO): Promise<number> {
  const [sub, workspace, ...extra] = args;
  if (sub === 'skill-sources') {
    return skillSourcesCommand(args.slice(1), io);
  }
  if (sub !== 'validate' || workspace === undefined || extra.length > 0) {
    throw new UsageError('workflow needs validate <workspace>.');
  }
  if (!WORKSPACE_NAME_PATTERN.test(workspace)) {
    throw new UsageError(`the workspace name must be ${WORKSPACE_NAME_DESCRIPTION}.`);
  }
  const configRoot = io.configRoot ?? configDir();
  let registry: Registry;
  try {
    registry = await loadRegistry(configRoot);
  } catch { // Hide registry failure details behind the fixed diagnostic below.
    io.stderr('workspaces.json: (root): Workspace registry is unreadable or invalid.');
    return 1;
  }
  if (!Object.hasOwn(registry.workspaces, workspace)) {
    io.stderr('workspaces.json: (root): Workspace is not registered.');
    return 1;
  }
  const entry = registry.workspaces[workspace]!;
  try {
    const { workflow } = await loadWorkflow(workspace, configRoot, undefined, undefined, { rounds: entry.plan_revision?.rounds }, () => skillMembers());
    const checked = await claimRefusal(workspace, entry, configRoot);
    if ('refused' in checked) {
      io.stderr(checked.refused);
      return 1;
    }
    for (const warning of await workflowWarnings(checked.workspace, configRoot)) {
      io.stderr(`warning: ${warning}`);
    }
    io.stdout(workflowYaml(workflow));
    return 0;
  } catch (error) {
    if (!(error instanceof WorkflowError)) {
      throw error;
    }
    for (const diagnostic of error.diagnostics) {
      io.stderr(formatDiagnostic(diagnostic));
    }
    return 1;
  }
}

async function claimRefusal(name: string, entry: WorkspaceEntry, configRoot: string): Promise<{ refused: string } | { workspace: Workspace }> {
  // Validate settings without resolving or inspecting the workspace checkouts.
  const workspace: Workspace = {
    name, readCheckout: entry.read_checkout, workCheckout: entry.read_checkout, ...(entry.test_command !== undefined ? { testCommand: entry.test_command } : {}),
    ...(entry.e2e_command !== undefined ? { e2eCommand: entry.e2e_command } : {}), ...(entry.last_review_skill !== undefined ? { lastReviewSkill: entry.last_review_skill } : {}),
  };
  const snapshot = await prepareWorkflowSnapshot(workspace, loadConfig(), '', undefined, configRoot, { members: () => skillMembers() });
  return verifyClaimHooks(snapshot, configRoot).then(() => ({ workspace }), (error: unknown) => {
    if (error instanceof FactoryError) {
      return { refused: error.message };
    }
    throw error;
  });
}
