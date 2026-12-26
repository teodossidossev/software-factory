// Resolve a workspace's plan source and bind its Jira issue reader.
import { FactoryError } from './errors.js';
import { type ImportedIssue, importIssue, type IssueImportOptions, sameIssueImport, SETTINGS_CHANGED, SITE_DIFFERS } from './issue-import.js';
import { type IssueImportSettings, loadRegistry, WORKSPACE_NAME_PATTERN, workspaceIssueImport } from './registry.js';
import { loadWorkflow, WorkflowError } from './workflow.js';
import { type PlanningSource, planningSource } from './workflow-schema.js';

export interface PlanningSourceState {
  planning_source: PlanningSource;
  planning_problem: string | null;
}

// Use the registry's cap check. Only workflow diagnostics trigger the planner fallback.
// Workflow diagnostics can be shown to the user because they omit settings values.
export async function readPlanningSource(workspace: string, configRoot: string): Promise<PlanningSourceState> {
  try {
    const loaded = await loadWorkflow(workspace, configRoot, undefined, undefined, 'registry');
    return { planning_source: planningSource(loaded.workflow), planning_problem: null };
  } catch (error) {
    if (error instanceof WorkflowError) {
      return { planning_source: 'planner', planning_problem: error.message };
    }
    throw error;
  }
}

const SOURCE_WORDS: Readonly<Record<PlanningSource, string>> = { planner: 'a planner session', jira: 'a Jira issue' };

// Reject a stale form's source. If the workflow fails to load, only planner creation can proceed.
export async function createSource(workspace: string, configRoot: string, intent: PlanningSource | undefined): Promise<PlanningSource> {
  const state = await readPlanningSource(workspace, configRoot);
  if (state.planning_problem !== null) {
    if (intent === 'jira') {
      throw new FactoryError('invalid_content', state.planning_problem);
    }
    return 'planner';
  }
  if (intent !== undefined && intent !== state.planning_source) {
    throw new FactoryError('invalid_content', `Workspace "${workspace}" takes its plans from ${SOURCE_WORDS[state.planning_source]}, not from ${SOURCE_WORDS[intent]}; reload the page.`);
  }
  return state.planning_source;
}

// Refresh checks that the workflow loads. The saved Task determines the source.
export async function requireLoadingWorkflow(workspace: string, configRoot: string): Promise<void> {
  const state = await readPlanningSource(workspace, configRoot);
  if (state.planning_problem !== null) {
    throw new FactoryError('invalid_content', state.planning_problem);
  }
}

// Use the saved Jira site and the settings seen before the read when available.
export interface PlanExpectation {
  site?: string;
  settings?: IssueImportSettings;
}

// Refuse to save a plan if the Jira settings differ from those used to read the issue.
export async function planSettings(workspace: string, configRoot: string, expected: PlanExpectation = {}): Promise<IssueImportSettings> {
  const { workspaces } = await loadRegistry(configRoot);
  const entry = WORKSPACE_NAME_PATTERN.test(workspace) && Object.hasOwn(workspaces, workspace) ? workspaces[workspace] : undefined;
  if (entry === undefined) {
    throw new FactoryError('workspace_not_found', `Workspace "${workspace}" is not registered.`);
  }
  const settings = workspaceIssueImport(entry);
  if (settings === undefined) {
    throw new FactoryError('issue_import_off', `Workspace "${workspace}" does not import issues: set "issue_import" in workspaces.json.`);
  }
  if (expected.site !== undefined && settings.site !== expected.site) {
    throw new FactoryError('issue_import_refused', SITE_DIFFERS);
  }
  if (expected.settings !== undefined && !sameIssueImport(expected.settings, settings)) {
    throw new FactoryError('issue_import_refused', SETTINGS_CHANGED);
  }
  return settings;
}

// Only a plan read checks the expected site or settings before starting the issue session.
export interface IssueImporter {
  import(workspace: string, ticket: string): Promise<ImportedIssue>;
  plan(workspace: string, ticket: string, expected?: PlanExpectation): Promise<ImportedIssue>;
}

export function issueImporter(options: Pick<IssueImportOptions, 'configDir' | 'claudePath' | 'model'>, read: typeof importIssue = importIssue): IssueImporter {
  const bound = { configDir: options.configDir, claudePath: options.claudePath, model: options.model };
  return {
    import: (workspace, ticket) => read(workspace, ticket, bound),
    plan: (workspace, ticket, expected = {}) => read(workspace, ticket, {
      ...bound, ...(expected.site !== undefined ? { expectedSite: expected.site } : {}), ...(expected.settings !== undefined ? { expectedSettings: expected.settings } : {}),
    }),
  };
}
