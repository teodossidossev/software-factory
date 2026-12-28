// The workflows of every registered workspace, for the list on the dashboard and for the download of
// an own file. A row, its source and its bytes come from the same resolution. The reads take no lock.
import { workspaceNames } from './dashboard-workflow-choices.js';
import { configDir, loadRegistry } from './registry.js';
import { classifiedWorkflows, type TicketWorkflowChoice, type WorkflowSourceKind } from './ticket-workflows.js';
import { loadWorkflow } from './workflow.js';
import { ID_PATTERN } from './workflow-schema.js';
import { DEFAULT_BASE, fileExtends, hasTemplate, type OwnFile, ownFileLabel, parseSource, readOverlay, readOwnFile, settingsLabel, SHARED_BASE, SHARED_FILE } from './workflow-source.js';

// changed_at: when the own file changed, null when it cannot be read or there is none.
// exportable: the own file can be downloaded, also when it is no usable workflow.
// follows_shared: made the default from its row, this workflow has the shared settings under it.
// follows_default: the own file holds differences from the workspace's default, also when it cannot be
// used, so it cannot be the default itself.
export interface WorkflowListRow extends TicketWorkflowChoice {
  source: WorkflowSourceKind;
  changed_at: string | null;
  exportable: boolean;
  follows_shared: boolean;
  follows_default: boolean;
}

// rows is null when the folder of the workspace's own workflows could not be listed.
export interface WorkflowListPayload {
  workspaces: Array<{ workspace: string; rows: WorkflowListRow[] | null }>;
}

// Only an own file has bytes to send. A file that the checks refuse has none, and nothing stands in
// for it.
async function definitionFile(root: string, workspace: string, id: string, source: WorkflowSourceKind): Promise<OwnFile | undefined> {
  return source === 'own' ? readOwnFile(root, workspace, id).catch(() => undefined) : undefined; // Refused or unreadable: it has no download.
}

// Whether this workflow is the factory's template that the shared settings extend, while those settings
// exist. The settings that make it the default then extend them and not the template. own says that the
// ID is a file of the workspace, whatever template has its name. When the shared settings are there and
// their template cannot be told, it throws a WorkflowError with the loader's reason for a template.
export async function followsShared(root: string, id: string, own: boolean): Promise<boolean> {
  const text = own ? undefined : await readOverlay(root, SHARED_FILE);
  if (text === undefined) {
    return false;
  }
  const { extends: base } = (parseSource(settingsLabel(SHARED_FILE), text).value ?? {}) as { extends?: unknown };
  const known = typeof base === 'string' && base !== SHARED_BASE && ID_PATTERN.test(base) && await hasTemplate(base);
  return id === (known ? base : (await loadWorkflow(undefined, root, undefined, { shared: text })).id);
}

async function rowsOf(root: string, workspace: string): Promise<WorkflowListRow[]> {
  return Promise.all((await classifiedWorkflows(workspace, root)).map(async ({ choice, source }) => {
    const file = await definitionFile(root, workspace, choice.id, source);
    return {
      ...choice, source, changed_at: file?.changed.toISOString() ?? null, exportable: file !== undefined,
      follows_shared: await followsShared(root, choice.id, source !== 'template').catch(() => false), // Shared settings without a template that can be told: the row is as usable as without them.
      follows_default: file !== undefined && fileExtends(ownFileLabel(workspace, choice.id), file.bytes) === DEFAULT_BASE,
    };
  }));
}

export async function workflowList(root: string = configDir()): Promise<WorkflowListPayload> {
  const names = workspaceNames((await loadRegistry(root)).workspaces);
  return { workspaces: await Promise.all(names.map(async (workspace) => ({
    workspace, rows: await rowsOf(root, workspace).catch(() => null), // Its folder could not be listed.
  }))) };
}

// The bytes of the workspace's own workflow with this ID. Undefined means that the list offers no
// download for it.
export async function exportedWorkflow(workspace: string, id: string, root: string = configDir()): Promise<Buffer | undefined> {
  if (!workspaceNames((await loadRegistry(root)).workspaces).includes(workspace)) {
    return undefined;
  }
  const choices = await classifiedWorkflows(workspace, root).catch(() => []); // Its folder could not be listed: nothing in it can be sent.
  const row = choices.find(({ choice }) => choice.id === id);
  return row === undefined ? undefined : (await definitionFile(root, workspace, id, row.source))?.bytes;
}
