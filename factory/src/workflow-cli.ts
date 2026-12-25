// sf workflow validate <workspace>: the registered workspace's effective workflow (src/workflow.ts)
// checked, its plan revision's cap against its workspaces.json entry too, every layer's skills
// against the installed ones, then as a claim of an empty Task checks it on the workspace's engine
// (claimRefusal: the reviewers, the order of the steps, the quality floor and the hooks' scripts), and
// printed as YAML on stdout, as merged, exit 0, each warning of the workspace (src/workflow-warnings.ts)
// on its own stderr line after "warning: "; each diagnostic on its own stderr line, exit 1, without the
// warnings. The SF_* settings decide with the file, so src/cli-main.ts reads the environment file first.
// A wrong argument or a name that cannot be a workspace's is a usage error (exit 2, with the help).
// The registry's own failures name workspaces.json only: unreadable or invalid, or the workspace
// is not in it. sf workflow skill-sources ... is src/skill-source-cli.ts's, given the same io.
//
// sf workflow engine <workspace> (src/workspace-engine.ts): without a mode, the workspace's mode and
// revision and, for each --canary <ticket>, the run as a canary with its attempts' outcomes, and the
// digest of a selection a switch may take (offline, read-only); classic, the rollback; workflow
// --yes --inspection-sha256 <that digest> with two or three --canary <ticket>@<created_at>, the
// switch. A switch goes to sf serve (the workflow-engine command); with sf serve down only the
// rollback runs here, under the engines' file lock, once the update gate and the state version
// allow it. A refusal is one line, sf: <code>: <message>, exit 1.
import { parseArgs } from 'node:util';
import { socketName, COMMANDS, UsageError } from './commands.js';
import { loadConfig, stateDir } from './config.js';
import { FactoryError } from './errors.js';
import { verifyClaimHooks } from './execution/workflow-hooks.js';
import { callSocket } from './ipc.js';
import { configDir, loadRegistry, type Registry, type Workspace, WORKSPACE_NAME_DESCRIPTION, WORKSPACE_NAME_PATTERN, type WorkspaceEntry } from './registry.js';
import { skillSourcesCommand } from './skill-source-cli.js';
import { skillMembers } from './skills.js';
import { checkStateVersion } from './state-version.js';
import { TICKET_PATTERN } from './task-file.js';
import { formatDiagnostic, loadWorkflow, WorkflowError, workflowYaml } from './workflow.js';
import { prepareWorkflowSnapshot } from './workflow-snapshot.js';
import { workflowWarnings } from './workflow-warnings.js';
import { type EngineInspection, type EngineWrite, INSPECTION_SHA256, inspectWorkspaceEngine, parseCanaryReference, readEngineSettings, setWorkspaceEngine, type WorkspaceEngine } from './workspace-engine.js';

export type WorkflowIo = { stdout: (text: string) => void; stderr: (line: string) => void; configRoot?: string; stateRoot?: string };

const STDIO: WorkflowIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (line) => process.stderr.write(`${line}\n`),
};

const ENGINE_USAGE = 'workflow engine needs <workspace> [--canary <ticket>]..., <workspace> classic, or <workspace> workflow --yes --inspection-sha256 <sha256> --canary <ticket>@<created_at> (2 or 3).';

// The command's exit code: 0 valid, 1 invalid or unreadable. Throws UsageError on wrong arguments.
export async function workflowCommand(args: readonly string[], io: WorkflowIo = STDIO): Promise<number> {
  const [sub, workspace, ...extra] = args;
  if (sub === 'skill-sources') {
    return skillSourcesCommand(args.slice(1), io);
  }
  if (sub === 'engine') {
    return engineCommand(args.slice(1), io);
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
    const checked = await claimRefusal(workspace, entry, configRoot, io.stateRoot);
    if ('refused' in checked) {
      io.stderr(checked.refused);
      return 1;
    }
    for (const warning of await workflowWarnings(checked.workspace, checked.engine, configRoot)) {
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

// What a claim of an empty Task checks, on the engine that it would take: the snapshot prepared (a
// WorkflowError carries its diagnostics) and, on the workflow engine, each hook's script. The message of
// an engine settings file or a hook that is refused; else a job can start, and the workspace and the engine
// that were checked. The settings are this process's (loadConfig).
async function claimRefusal(name: string, entry: WorkspaceEntry, configRoot: string, stateRoot: string | undefined): Promise<{ refused: string } | { workspace: Workspace; engine: WorkspaceEngine }> {
  const config = loadConfig();
  const refusal = (error: unknown): string => {
    if (error instanceof FactoryError) {
      return error.message;
    }
    throw error;
  };
  const engine = await readEngineSettings(name, stateRoot ?? config.stateDir).then(({ mode }) => ({ mode }), (error: unknown) => ({ refused: refusal(error) }));
  if ('refused' in engine) {
    return engine;
  }
  const workflow = engine.mode === 'workflow';
  // The checkouts are not looked at: a claim's own check of them is no matter of the file.
  const workspace: Workspace = {
    name, readCheckout: entry.read_checkout, workCheckout: entry.read_checkout, ...(entry.test_command !== undefined ? { testCommand: entry.test_command } : {}),
    ...(entry.e2e_command !== undefined ? { e2eCommand: entry.e2e_command } : {}), ...(entry.last_review_skill !== undefined ? { lastReviewSkill: entry.last_review_skill } : {}),
  };
  const snapshot = await prepareWorkflowSnapshot(workspace, config, '', undefined, configRoot, { members: () => skillMembers(), workflow });
  const refused = workflow ? await verifyClaimHooks(snapshot, configRoot).then(() => undefined, refusal) : undefined;
  return refused === undefined ? { workspace, engine: engine.mode } : { refused };
}

// The engine's view as printed: workspace, mode and revision, one per line.
const viewLines = (view: { workspace: string; mode: string; revision: number }): string[] => [`workspace: ${view.workspace}`, `mode: ${view.mode}`, `revision: ${view.revision}`];

// sf workflow engine's inspection, printed: the view, the first activation, each canary with its
// attempts' outcomes (step#attempt=status), the gaps and the digest a switch brings, when there is one.
function inspectionLines(found: EngineInspection): string[] {
  return [
    ...viewLines(found),
    `first activation: ${found.first_activation === null ? 'none' : `revision ${found.first_activation.revision} at ${found.first_activation.at}`}`,
    ...found.canaries.map((canary) => [
      `canary ${canary.ticket}: ${canary.reference ?? 'no job'}`,
      ...(canary.state === null ? [] : [canary.state]),
      canary.eligible ? 'eligible' : `not eligible (${canary.problem ?? ''})`,
      `review Fix: ${canary.review_fix}`,
      ...(canary.e2e_failure === null ? [] : [`failed e2e: ${canary.e2e_failure}`]),
      canary.outcomes.length === 0 ? 'outcomes: none' : `outcomes: ${canary.outcomes.map(({ step, attempt, status }) => `${step}#${attempt}=${status}`).join(' ')}`,
    ].join('  ')),
    ...found.gaps.map((gap) => `gap: ${gap}`),
    ...(found.inspection_sha256 === null ? [] : [`inspection_sha256: ${found.inspection_sha256}`]),
  ];
}

function writeLines(written: EngineWrite): string[] {
  return [...viewLines(written), ...(written.changed ? [] : ['The workspace runs the classic engine already; nothing was written.'])];
}

// sf workflow engine (the file's header): the arguments checked (UsageError), then the inspection
// here or the switch through sf serve, its standalone rollback when sf serve is not running.
async function engineCommand(args: readonly string[], io: WorkflowIo): Promise<number> {
  let parsed: { positionals: string[]; values: { yes?: boolean; canary?: string[]; 'inspection-sha256'?: string } };
  try {
    parsed = parseArgs({
      args: [...args], allowPositionals: true, strict: true, options: { yes: { type: 'boolean' }, canary: { type: 'string', multiple: true }, 'inspection-sha256': { type: 'string' } },
    });
  } catch (error) {
    throw (error as NodeJS.ErrnoException).code?.startsWith('ERR_PARSE_ARGS') === true ? new UsageError((error as Error).message) : error;
  }
  const [workspace, mode, ...rest] = parsed.positionals;
  const canaries = parsed.values.canary ?? [];
  const yes = parsed.values.yes === true;
  const digest = parsed.values['inspection-sha256'];
  if (workspace === undefined || rest.length > 0 || (mode !== undefined && mode !== 'classic' && mode !== 'workflow')) {
    throw new UsageError(ENGINE_USAGE);
  }
  if (!WORKSPACE_NAME_PATTERN.test(workspace)) {
    throw new UsageError(`the workspace name must be ${WORKSPACE_NAME_DESCRIPTION}.`);
  }
  if (mode === undefined && (yes || digest !== undefined || canaries.some((ticket) => !TICKET_PATTERN.test(ticket)))) {
    throw new UsageError('workflow engine <workspace> previews tickets: --canary <ticket>, no --yes and no --inspection-sha256.');
  }
  if (mode === 'classic' && (yes || digest !== undefined || canaries.length > 0)) {
    throw new UsageError('workflow engine <workspace> classic takes no --canary, no --yes and no --inspection-sha256.');
  }
  if (mode === 'workflow' && (!yes || canaries.length === 0 || canaries.some((ref) => parseCanaryReference(ref) === undefined))) {
    throw new UsageError('workflow engine <workspace> workflow needs --yes and each --canary as <ticket>@<created_at>, as the preview prints it.');
  }
  if (mode === 'workflow' && (digest === undefined || !INSPECTION_SHA256.test(digest))) {
    throw new UsageError('workflow engine <workspace> workflow needs --inspection-sha256 <sha256>: the 64 lowercase hexadecimal digits the preview of these canaries prints.');
  }
  const root = io.stateRoot ?? stateDir();
  const configRoot = io.configRoot ?? configDir();
  try {
    if (mode === undefined) {
      io.stdout(`${inspectionLines(await inspectWorkspaceEngine(workspace, canaries, { root, configRoot })).join('\n')}\n`);
      return 0;
    }
    io.stdout(`${writeLines(await engineWrite(root, configRoot, workspace, mode, [...canaries, ...(yes ? ['--yes'] : []), ...(digest !== undefined ? ['--inspection-sha256', digest] : [])])).join('\n')}\n`);
    return 0;
  } catch (error) {
    if (error instanceof FactoryError) {
      // A message that starts with its code (state_too_new's) is printed once.
      io.stderr(`sf: ${error.message.startsWith(`${error.code}:`) ? error.message : `${error.code}: ${error.message}`}`);
      return 1;
    }
    throw error;
  }
}

// The switch through sf serve's workflow-engine command; with sf serve down, the rollback alone, here.
async function engineWrite(root: string, configRoot: string, workspace: string, mode: 'classic' | 'workflow', rest: string[]): Promise<EngineWrite> {
  try {
    const response = await callSocket(root, { command: socketName(COMMANDS.workflowEngine), args: [workspace, mode, ...rest] });
    if (!response.ok) {
      throw new FactoryError(response.error.code, response.error.message);
    }
    return response.result as EngineWrite;
  } catch (error) {
    if (!(error instanceof FactoryError) || error.code !== 'serve_not_running' || mode !== 'classic') {
      throw error;
    }
  }
  // Loaded here: the update's module stays out of the inspection's start. Both checks run under the
  // engines' file lock, just before the write.
  const { refuseWhileUpdating } = await import('./update.js');
  const guard = async (): Promise<void> => {
    refuseWhileUpdating(root);
    await checkStateVersion(root);
  };
  return setWorkspaceEngine(workspace, { mode: 'classic' }, 'cli', { root, configRoot, guard });
}
