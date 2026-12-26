// What a claim lets a Task change of its workspace's workflow, and what is the factory's own workspace's.
// Every claim (Start, the run queue's start, Restart) runs the workflow engine (src/execution/start.ts);
// the files that <state>/workspace-engines/ may hold are neither read nor written.
//
// The Task's rules: checkTaskOverrides, which the claim's snapshot asks of the files it froze, and
// checkRoutingNow, the routing on the files as they are at that moment, which Start asks before its
// snapshot and Restart three times: before its early probe's snapshot, once its runner has stopped,
// and right before the archive (src/execution/restart-retirement.ts).
import { FactoryError } from './errors.js';
import type { Workspace } from './registry.js';
import type { TaskOverride, TaskWorkflow } from './task-workflow.js';
import type { EffectiveWorkflow } from './workflow.js';

export type WorkspaceEngine = 'classic' | 'workflow';
// The factory's own workspace.
export const FACTORY_WORKSPACE = 'software-factory';

// Whether a workspace's dashboard changes carry screenshots: the factory's own, unless it is
// registered as a product.
export function screenshotsApply(workspace: Pick<Workspace, 'name' | 'product'>): boolean {
  return workspace.name === FACTORY_WORKSPACE && workspace.product !== true;
}

// The HTTP status of the claim's refusals that the dashboard's Start of a ticket answers with.
export const ENGINE_STATUS: Readonly<Record<string, number>> = { registry_invalid: 409, workflow_routing_variant: 409 };

// The steps of a flow, groups opened.
type FlowNode = { id: string; executor?: string; enabled?: boolean; skills?: string[]; children?: FlowNode[] };
const stepsOf = (node: FlowNode): FlowNode[] => (node.children === undefined ? [node] : node.children.flatMap(stepsOf));

// Whether a Task's override could decide whether the last review runs.
export const decidesLastReview = ({ step, field }: TaskOverride): boolean => step === 'last_review' && (field === 'skills' || field === 'enabled');

// The claim's rules on what a Task may change of the files' workflow (files: without the Task):
// checkLastReview on either engine, then checkRouting on a workflow claim. The claim's snapshot asks it
// of the files it has read and validated (src/workflow-snapshot.ts's validateClaim), so no snapshot
// holds a Task's choice that its own files refuse.
export function checkTaskOverrides(engine: WorkspaceEngine, task: TaskWorkflow, files: EffectiveWorkflow): void {
  checkLastReview(engine, task, files);
  if (engine === 'workflow') {
    checkRouting(task, files);
  }
}

// Only the workflow files decide whether the last review runs: refused (workflow_routing_variant) are
// the Task's skills for it, whatever their value, and on a classic claim its enabled where the files
// give the step a list and another enabled (absent: true), since the classic engine reads no enabled
// without one (src/skills.ts's stepLists). On a workflow claim enabled is checkRouting's to judge.
function checkLastReview(engine: WorkspaceEngine, { overrides }: TaskWorkflow, files: EffectiveWorkflow): void {
  const step = stepsOf(files.flow as FlowNode).find(({ id }) => id === 'last_review');
  const own = overrides.filter(decidesLastReview);
  const enabled = own.find(({ field }) => field === 'enabled')?.value;
  const refused = [
    ...(own.some(({ field }) => field === 'skills') ? ['last_review:skills'] : []),
    ...(engine === 'classic' && step?.skills !== undefined && enabled !== undefined && enabled !== (step.enabled !== false) ? ['last_review:enabled'] : []),
  ];
  if (refused.length > 0) {
    throw new FactoryError('workflow_routing_variant', `Only the workflow files decide whether the last review runs; remove ${refused.join(', ')} from the Task's overrides.`);
  }
}

// Whether the Task (content: its file's text) keeps to the routing of its workspace's files as they are
// now (the file's header says who asks). A front matter or a file with a fault (its skills are the
// snapshot's to check), and another template than the shared settings file's, is invalid_content. A Task
// that sets the last review's skills is left to the snapshot, which refuses it before the routing and
// after a fault of the files or of its other overrides.
export async function checkRoutingNow(workspace: string, content: string, configRoot: string): Promise<void> {
  const { loadWorkflow, otherTemplate, WorkflowError } = await import('./workflow.js');
  const { taskWorkflow } = await import('./task-workflow.js');
  const { taskLabel } = await import('./workflow-snapshot.js');
  const read = async (): Promise<[TaskWorkflow, EffectiveWorkflow]> => {
    const task = taskWorkflow(content);
    const { workflow, shared } = await loadWorkflow(workspace, configRoot);
    if (shared !== undefined && task.workflow !== undefined && task.workflow !== workflow.id) {
      throw otherTemplate(taskLabel(content), true);
    }
    return [task, workflow];
  };
  const [task, defaults] = await read().catch((error: unknown) => {
    throw error instanceof WorkflowError ? new FactoryError('invalid_content', error.message) : error;
  });
  if (!task.overrides.some((override) => decidesLastReview(override) && override.field === 'skills')) {
    checkRouting(task, defaults);
  }
}

// A workflow claim runs the workspace's routing: a Task whose workflow names another template, or
// whose overrides change a step's executor or turn an optional step on or off against the
// workspace's defaults (the files' workflow, without the Task), is refused (workflow_routing_variant).
// Model, effort and skills overrides are allowed: a step's skills never change the routing, but the
// last review's, which checkLastReview judges first.
function checkRouting(task: TaskWorkflow, defaults: EffectiveWorkflow): void {
  const steps = new Map(stepsOf(defaults.flow as FlowNode).map((step) => [step.id, step]));
  const changes = [
    ...(task.workflow !== undefined && task.workflow !== defaults.id ? ['workflow'] : []),
    ...task.overrides.filter(({ step, field, value }) => (field === 'executor' && value !== steps.get(step)?.executor)
      || (field === 'enabled' && value !== (steps.get(step)?.enabled !== false))).map(({ step, field }) => `${step}:${field}`),
  ];
  if (changes.length > 0) {
    throw new FactoryError('workflow_routing_variant', `A workflow claim runs the workspace's routing; the Task changes ${changes.join(', ')} (only model, effort and skills overrides are allowed).`);
  }
}
