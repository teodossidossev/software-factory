// Validates the merged workflow against the settings checks for claiming an empty Task, and each of
// the workspace's own workflows against those for claiming a Task that names it.
// Claim validation uses the process's SF_* settings. The CLI loads the environment file first.
// Successful validation prints the merged YAML on stdout. Warnings and diagnostics go to stderr.
import { UsageError } from './commands.js';
import { loadConfig } from './config.js';
import { FactoryError } from './errors.js';
import { verifyClaimHooks } from './execution/workflow-hooks.js';
import { configDir, loadRegistry, type Registry, type Workspace, WORKSPACE_NAME_DESCRIPTION, WORKSPACE_NAME_PATTERN, type WorkspaceEntry } from './registry.js';
import { skillSourcesCommand } from './skill-source-cli.js';
import { skillMembers } from './skills.js';
import { taskWorkflow } from './task-workflow.js';
import { type BuiltWorkflow, type CapCheck, formatDiagnostic, type Layer, loadWorkflow, WorkflowError, workflowYaml } from './workflow.js';
import { place } from './workflow-graph.js';
import { ownWarnings } from './workflow-own.js';
import { ID_PATTERN, isGroup, type Template } from './workflow-schema.js';
import { prepareWorkflowSnapshot } from './workflow-snapshot.js';
import { isOwnId, listOwnWorkflows, OWN_NAME, ownFileLabel, readOwnWorkflow } from './workflow-source.js';
import { workflowWarnings } from './workflow-warnings.js';

export type WorkflowIo = { stdout: (text: string) => void; stderr: (line: string) => void; configRoot?: string };

const STDIO: WorkflowIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (line) => process.stderr.write(`${line}\n`),
};

// Validation returns 0 or 1. The CLI maps UsageError to exit 2 with help.
export async function workflowCommand(args: readonly string[], io: WorkflowIo = STDIO): Promise<number> {
  const [sub, workspace, id, ...extra] = args;
  if (sub === 'skill-sources') {
    return skillSourcesCommand(args.slice(1), io);
  }
  if (sub !== 'validate' || workspace === undefined || extra.length > 0) {
    throw new UsageError('workflow needs validate <workspace> [<id>].');
  }
  if (!WORKSPACE_NAME_PATTERN.test(workspace)) {
    throw new UsageError(`the workspace name must be ${WORKSPACE_NAME_DESCRIPTION}.`);
  }
  if (id !== undefined && !ID_PATTERN.test(id)) {
    throw new UsageError('the workflow ID must begin with a small letter and use small letters, digits, _ and -.');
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
  const validation = new Validation(workspace, registry.workspaces[workspace]!, configRoot, io.stderr);
  const documents = id === undefined ? await validation.all() : await validation.one(id);
  if (documents === undefined) {
    return 1;
  }
  io.stdout(documents.join('---\n'));
  return 0;
}

const members = (): ReturnType<typeof skillMembers> => skillMembers();
const missing = (file: string): WorkflowError => new WorkflowError([{ file, path: '(root)', message: 'The file does not exist.' }]);

// A copy in which the steps of the base are off. Every step keeps its place, so that it can be cited.
function withoutSteps(workflow: Template, base: Template): Template {
  const known = new Set(place(base.flow).map(({ node }) => node.id));
  const copy = structuredClone(workflow);
  for (const { node } of place(copy.flow)) {
    if (!isGroup(node) && known.has(node.id)) {
      node.enabled = false;
    }
  }
  return copy;
}

// Every method that returns documents gives none after a refusal, which is then on stderr.
class Validation {
  readonly #workspace: Workspace;
  readonly #entry: WorkspaceEntry;
  readonly #configRoot: string;
  readonly #stderr: (line: string) => void;
  readonly #told = new Set<string>();
  #refused = false;

  constructor(name: string, entry: WorkspaceEntry, configRoot: string, stderr: (line: string) => void) {
    // Validate settings without resolving or inspecting the workspace checkouts.
    this.#workspace = {
      name, readCheckout: entry.read_checkout, workCheckout: entry.read_checkout, ...(entry.test_command !== undefined ? { testCommand: entry.test_command } : {}),
      ...(entry.e2e_command !== undefined ? { e2eCommand: entry.e2e_command } : {}), ...(entry.last_review_skill !== undefined ? { lastReviewSkill: entry.last_review_skill } : {}),
    };
    this.#entry = entry;
    this.#configRoot = configRoot;
    this.#stderr = stderr;
  }

  async one(id: string): Promise<string[] | undefined> {
    const document = await this.#attempt(async () => {
      if (!isOwnId(id)) {
        throw new WorkflowError([{ file: this.#label(id), path: '(root)', message: OWN_NAME }]);
      }
      // Only an absent file is told before the settings. The claim's check reports any other fault.
      const absent = await readOwnWorkflow(this.#configRoot, this.#workspace.name, id).then((source) => source === undefined, (error: unknown) => {
        if (error instanceof WorkflowError) {
          return false;
        }
        throw error;
      });
      if (absent) {
        throw missing(this.#label(id));
      }
      return this.#own(id, this.#caps());
    });
    return document === undefined ? undefined : [document];
  }

  async all(): Promise<string[] | undefined> {
    const settings = await this.#attempt(() => this.#load(''));
    if (settings === undefined) {
      // No Task can start, so of the own files only their names are judged.
      await this.#ids().catch((error: unknown) => {
        if (!(error instanceof WorkflowError)) {
          throw error;
        }
      });
      return undefined;
    }
    const documents = [await this.#attempt(() => this.#settings())];
    const accepted = documents[0] !== undefined;
    for (const id of await this.#attempt(() => this.#ids()) ?? []) {
      if (settings.own !== true || this.#label(id) !== settings.template) {
        documents.push(await this.#attempt(() => this.#own(id)));
      } else if (!accepted) {
        // The load has checked the file by itself too. A claim that names it would only repeat the
        // refusal of the settings, so the warnings are those of the file without them.
        this.#warnOwn(settings, settings.complete === true ? 'template' : 'own');
      }
    }
    return this.#refused ? undefined : documents.filter((document) => document !== undefined);
  }

  #label(id: string): string {
    return ownFileLabel(this.#workspace.name, id);
  }

  async #ids(): Promise<string[]> {
    const { ids, misnamed } = await listOwnWorkflows(this.#configRoot, this.#workspace.name);
    if (misnamed.length > 0) {
      this.#refuse(misnamed.map(formatDiagnostic));
    }
    return ids;
  }

  // The rounds of the settings' plan revision, for the documents that ask for them. No claim does.
  #caps(): CapCheck {
    return { rounds: this.#entry.plan_revision?.rounds };
  }

  async #settings(): Promise<string> {
    const loaded = await this.#load('', this.#caps());
    await this.#claim('', loaded);
    return workflowYaml(loaded.workflow);
  }

  // A job never runs planning or landing, so the document of a workflow that a Task names has none.
  // Pass caps unless the settings' own document asked for them. Only a file of differences is asked.
  async #own(id: string, caps?: CapCheck): Promise<string> {
    const task = `---\nworkflow: ${id}\n---\n`;
    const loaded = await this.#load(task, caps);
    if (loaded.own !== true) { // Removed since it was found, so the name means a template.
      throw missing(this.#label(id));
    }
    await this.#claim(task, loaded);
    const { planning: _planning, landing: _landing, ...workflow } = loaded.workflow;
    return workflowYaml(workflow);
  }

  #load(task: string, caps?: CapCheck): Promise<BuiltWorkflow> {
    return loadWorkflow(this.#workspace.name, this.#configRoot, taskWorkflow(task), undefined, caps, members);
  }

  // Warn only of a workflow that a claim takes.
  async #claim(task: string, loaded: BuiltWorkflow): Promise<void> {
    await verifyClaimHooks(await prepareWorkflowSnapshot(this.#workspace, loadConfig(), task, undefined, this.#configRoot, { members }), this.#configRoot);
    for (const warning of await workflowWarnings(this.#workspace, this.#configRoot, loaded.workflow)) {
      this.#tell(`warning: ${warning}`);
    }
    if (loaded.own === true) {
      this.#warnOwn(loaded);
    }
  }

  // Warn of the workflow up to the given layer. Own steps are those that a complete definition has,
  // or that the own file or the settings over it insert. A file over the default has only those that it
  // inserts itself, whatever the default is.
  #warnOwn(loaded: BuiltWorkflow, upTo?: Layer): void {
    const layers = loaded.layers();
    const { workflow, cite } = layers.find(({ layer }) => layer === upTo) ?? layers.at(-1)!;
    const under = (above: Layer): Template | undefined => layers[layers.findIndex(({ layer }) => layer === above) - 1]?.workflow;
    const base = under('over_default') ?? (loaded.complete === true ? undefined : under('own'));
    for (const warning of ownWarnings(base === undefined ? workflow : withoutSteps(workflow, base), cite)) {
      this.#tell(`warning: ${formatDiagnostic(warning)}`);
    }
  }

  // The settings are read for every document, so the same line would come for each.
  #tell(line: string): void {
    if (!this.#told.has(line)) {
      this.#told.add(line);
      this.#stderr(line);
    }
  }

  #refuse(lines: readonly string[]): void {
    this.#refused = true;
    lines.forEach((line) => this.#tell(line));
  }

  // A hook that a claim refuses is invalid_content. Any other error, a wrong SF_* setting among them,
  // is no fault of a workflow and ends the command.
  async #attempt<T>(check: () => Promise<T>): Promise<T | undefined> {
    try {
      return await check();
    } catch (error) {
      if (error instanceof WorkflowError) {
        this.#refuse(error.diagnostics.map(formatDiagnostic));
      } else if (error instanceof FactoryError && error.code === 'invalid_content') {
        this.#refuse([error.message]);
      } else {
        throw error;
      }
      return undefined;
    }
  }
}
