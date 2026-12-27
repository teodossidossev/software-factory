import { FactoryError } from './errors.js';
import { stepName } from './plan-steps.js';
import { skillMembers } from './skills.js';
import { workflowImplements } from './task-check-flow.js';
import { loadWorkflow } from './workflow.js';
import { place } from './workflow-graph.js';
import { ID_PATTERN, isGroup, MAX_DESCRIPTION_CHARS, type Template } from './workflow-schema.js';
import { CLASSIC, listOwnWorkflows } from './workflow-source.js';

export interface TicketWorkflowChoice {
  id: string;
  description: string;
  code: boolean;
  default: boolean;
  problem: string | null;
}

const unavailable = 'This workflow could not be loaded. Run sf workflow validate for details.';
// Like the claim of a job: with the installed skills, so a list that names another one is refused,
// and without the check of the plan revision's rounds, which stops no job.
const installed = () => skillMembers();
const homeOf = (workspace: string, root: string) => loadWorkflow(workspace, root, undefined, undefined, undefined, installed);
const otherOf = (workspace: string, root: string, id: string, members?: typeof installed) => loadWorkflow(workspace, root, { label: 'New ticket', workflow: id, overrides: [] }, undefined, undefined, members);

function descriptionOf(workflow: Template): string {
  if (workflow.description !== undefined) return workflow.description;
  const names = place(workflow.flow).flatMap(({ node }) => isGroup(node) || node.enabled === false
    ? [] : [node.title ?? stepName(node.id)]).join(', ');
  return names.length <= MAX_DESCRIPTION_CHARS ? names : `${names.slice(0, MAX_DESCRIPTION_CHARS - 1)}…`;
}

export async function ticketWorkflows(workspace: string, root: string): Promise<TicketWorkflowChoice[]> {
  const { ids, misnamed } = await listOwnWorkflows(root, workspace);
  const home = await homeOf(workspace, root).catch(() => undefined);
  // Without readable settings of the workspace none can be used, and none is the usual one.
  const usual = home?.workflow.id;
  const rows = await Promise.all([...new Set([usual ?? CLASSIC, CLASSIC, ...ids])].map(async (id): Promise<TicketWorkflowChoice> => {
    const choice = { id, description: '', code: false, default: id === usual };
    if (home === undefined) return { ...choice, problem: unavailable };
    try {
      // The settings loaded with the installed skills, so only a skill of this workflow can be missing.
      const usable = choice.default ? home : await otherOf(workspace, root, id, installed).catch(() => undefined);
      const { workflow } = usable ?? await otherOf(workspace, root, id);
      return {
        ...choice, description: descriptionOf(workflow), code: workflowImplements(workflow),
        problem: usable === undefined ? 'This workflow names a skill that is not installed.' : null,
      };
    } catch { // A malformed or unreadable choice is disabled while its siblings stay available.
      return { ...choice, problem: unavailable };
    }
  }));
  return [...rows, ...misnamed.map(({ file }) => ({
    id: file.split('/').at(-1)!, description: '', code: false, default: false, problem: home === undefined ? unavailable : 'This workflow file has an invalid name.',
  }))];
}

type SelectedWorkflow = { code: true; header?: string } | { code: false; header: string };

export async function resolveTicketWorkflow(workspace: string, root: string, id: string, hasOutcome: boolean): Promise<SelectedWorkflow> {
  let usual: string;
  let code: boolean;
  try {
    if (!ID_PATTERN.test(id)) throw new Error('Invalid workflow ID');
    const home = await homeOf(workspace, root);
    usual = home.workflow.id;
    code = workflowImplements((id === usual ? home : await otherOf(workspace, root, id, installed)).workflow);
  } catch { // An unavailable definition or skill leaves the caller's draft unsaved.
    throw new FactoryError('ticket_workflow_changed', 'The selected workflow changed or is unavailable. Choose a workflow again.');
  }
  if (code === hasOutcome) {
    throw new FactoryError('ticket_workflow_changed', 'The selected workflow needs a different form. Choose a workflow again.');
  }
  return code ? { code, ...(id === usual ? {} : { header: id }) } : { code, header: id };
}
