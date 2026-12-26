// sf workflow validate <workspace>: the registered workspace's effective workflow (src/workflow.ts)
// checked, its plan revision's cap against its workspaces.json entry too, every layer's skills
// against the installed ones, then as a claim of an empty Task checks it (claimRefusal: the reviewers,
// the order of the steps, the quality floor and the hooks' scripts), and
// printed as YAML on stdout, as merged, exit 0, each warning of the workspace (src/workflow-warnings.ts)
// on its own stderr line after "warning: "; each diagnostic on its own stderr line, exit 1, without the
// warnings. The SF_* settings decide with the file, so src/cli-main.ts reads the environment file first.
// A wrong argument or a name that cannot be a workspace's is a usage error (exit 2, with the help).
// The registry's own failures name workspaces.json only: unreadable or invalid, or the workspace
// is not in it. sf workflow skill-sources ... is src/skill-source-cli.ts's, given the same io.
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

// The command's exit code: 0 valid, 1 invalid or unreadable. Throws UsageError on wrong arguments.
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
  } catch { // any failure of the registry is the one line below, without its details
    io.stderr('workspaces.json: (root): Workspace registry is unreadable or invalid.');
    return 1;
  }
  if (!Object.hasOwn(registry.workspaces, workspace)) {
    io.stderr('workspaces.json: (root): Workspace is not registered.');
    return 1;
  }
  const entry = registry.workspaces[workspace]!;
  try {
    // The plan revision's cap from the entry read above; each layer's skills are installed ones.
    const { workflow } = await loadWorkflow(workspace, configRoot, undefined, undefined, { rounds: entry.plan_revision?.rounds }, () => skillMembers());
    const checked = await claimRefusal(workspace, entry, configRoot);
    if ('refused' in checked) {
      io.stderr(checked.refused);
      return 1;
    }
    for (const warning of await workflowWarnings(checked.workspace, 'workflow', configRoot)) {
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

// What a claim of an empty Task checks: the snapshot prepared (a WorkflowError carries its diagnostics)
// and each hook's script. The message of a hook that is refused; else a job can start, and the workspace
// that was checked. The settings are this process's (loadConfig).
async function claimRefusal(name: string, entry: WorkspaceEntry, configRoot: string): Promise<{ refused: string } | { workspace: Workspace }> {
  // The checkouts are not looked at: a claim's own check of them is no matter of the file.
  const workspace: Workspace = {
    name, readCheckout: entry.read_checkout, workCheckout: entry.read_checkout, ...(entry.test_command !== undefined ? { testCommand: entry.test_command } : {}),
    ...(entry.e2e_command !== undefined ? { e2eCommand: entry.e2e_command } : {}), ...(entry.last_review_skill !== undefined ? { lastReviewSkill: entry.last_review_skill } : {}),
  };
  const snapshot = await prepareWorkflowSnapshot(workspace, loadConfig(), '', undefined, configRoot, { members: () => skillMembers(), workflow: true });
  return verifyClaimHooks(snapshot, configRoot).then(() => ({ workspace }), (error: unknown) => {
    if (error instanceof FactoryError) {
      return { refused: error.message };
    }
    throw error;
  });
}
