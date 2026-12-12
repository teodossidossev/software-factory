// sf workflow validate <workspace>: the registered workspace's effective workflow (src/workflow.ts)
// checked and printed as YAML on stdout, exit 0; each diagnostic on its own stderr line, exit 1.
// A wrong argument or a name that cannot be a workspace's is a usage error (exit 2, with the help).
// The registry's own failures name workspaces.json only: unreadable or invalid, or the workspace
// is not in it. sf workflow skill-sources ... is src/skill-source-cli.ts's, given the same io.
import { UsageError } from './commands.js';
import { configDir, loadRegistry, type Registry, WORKSPACE_NAME_DESCRIPTION, WORKSPACE_NAME_PATTERN } from './registry.js';
import { skillSourcesCommand } from './skill-source-cli.js';
import { formatDiagnostic, loadWorkflow, WorkflowError, workflowYaml } from './workflow.js';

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
  try {
    io.stdout(workflowYaml((await loadWorkflow(workspace, configRoot)).workflow));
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
