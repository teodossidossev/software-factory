// A workspace's plan source and the issue read bound for it. The source is the effective workflow's
// planning.request.planning_source (src/workflow-schema.ts planningSource), loaded with the
// registry's cap check on either engine; a workflow that does not load is planner, with its
// diagnostics as the problem (they never quote a value). The issue read is one binding of
// src/issue-import.ts importIssue for Fill (the New ticket form's preview, read-only) and for the
// plan reads of Create and Refresh (src/setup-ticket.ts), which read the estimate on either engine
// and check the issue_import settings they read before (planSettings) again before the session.
import { FactoryError } from './errors.js';
import { type ImportedIssue, importIssue, type IssueImportOptions, sameIssueImport, SETTINGS_CHANGED, SITE_DIFFERS } from './issue-import.js';
import { type IssueImportSettings, loadRegistry, WORKSPACE_NAME_PATTERN, workspaceIssueImport } from './registry.js';
import { loadWorkflow, WorkflowError } from './workflow.js';
import { type PlanningSource, planningSource } from './workflow-schema.js';

// A workspace's plan source as its rows show it, and why its workflow does not load (null when it does).
export interface PlanningSourceState {
  planning_source: PlanningSource;
  planning_problem: string | null;
}

// The workspace's plan source (see the header). A failure that is not the workflow's is thrown.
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

// The source a Create acts on, for the form's intent (undefined: the workspace's): with a workflow
// that does not load, planner, and an explicit jira intent is invalid_content with the diagnostics;
// else the workspace's source, and another intent is invalid_content.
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

// A Refresh needs a workflow that loads (whatever source it names: the Task's saved source decides):
// invalid_content with the diagnostics otherwise.
export async function requireLoadingWorkflow(workspace: string, configRoot: string): Promise<void> {
  const state = await readPlanningSource(workspace, configRoot);
  if (state.planning_problem !== null) {
    throw new FactoryError('invalid_content', state.planning_problem);
  }
}

// What a plan read expects of the workspace's issue_import settings: site, a saved source's site;
// settings, the whole settings as read before (planSettings). Each is unchecked when absent.
export interface PlanExpectation {
  site?: string;
  settings?: IssueImportSettings;
}

// The workspace's issue_import settings as workspaces.json has them now: workspace_not_found for a
// name it does not hold, issue_import_off without an issue_import that is on, and
// issue_import_refused when the site is not the expected one (SITE_DIFFERS) or the settings are not
// the expected ones (SETTINGS_CHANGED: they changed while the issue was read).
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

// The issue read of a workspace: import is Fill's (the estimate on the workflow engine alone), plan
// the plan read's (the estimate on either engine; refused before any session when the workspace's
// settings are not the expected ones, as planSettings).
export interface IssueImporter {
  import(workspace: string, ticket: string): Promise<ImportedIssue>;
  plan(workspace: string, ticket: string, expected?: PlanExpectation): Promise<ImportedIssue>;
}

// The one binding of the issue read for sf serve: its settings folder, Claude Code and model.
export function issueImporter(options: Pick<IssueImportOptions, 'configDir' | 'claudePath' | 'model'>, read: typeof importIssue = importIssue): IssueImporter {
  const bound = { configDir: options.configDir, claudePath: options.claudePath, model: options.model };
  return {
    import: (workspace, ticket) => read(workspace, ticket, bound),
    plan: (workspace, ticket, expected = {}) => read(workspace, ticket, {
      ...bound, estimates: true, ...(expected.site !== undefined ? { expectedSite: expected.site } : {}), ...(expected.settings !== undefined ? { expectedSettings: expected.settings } : {}),
    }),
  };
}
