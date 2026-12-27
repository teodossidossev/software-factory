// The workflows of every registered workspace, for the list on the dashboard and for the download of
// an own file. A row, its source and its bytes come from the same resolution. The reads take no lock.
import { workspaceNames } from './dashboard-workflow-choices.js';
import { configDir, loadRegistry } from './registry.js';
import { classifiedWorkflows, type TicketWorkflowChoice, type WorkflowSourceKind } from './ticket-workflows.js';
import { type OwnFile, readOwnFile } from './workflow-source.js';

// changed_at: when the own file changed, null when it cannot be read or there is none.
// exportable: the own file can be downloaded, also when it is no usable workflow.
export interface WorkflowListRow extends TicketWorkflowChoice {
  source: WorkflowSourceKind;
  changed_at: string | null;
  exportable: boolean;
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

async function rowsOf(root: string, workspace: string): Promise<WorkflowListRow[]> {
  return Promise.all((await classifiedWorkflows(workspace, root)).map(async ({ choice, source }) => {
    const file = await definitionFile(root, workspace, choice.id, source);
    return { ...choice, source, changed_at: file?.changed.toISOString() ?? null, exportable: file !== undefined };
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
