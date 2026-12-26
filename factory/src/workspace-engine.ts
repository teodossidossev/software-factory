// Checks whether Task overrides change routing set by the workspace workflow files.
import { FactoryError } from './errors.js';
import type { Workspace } from './registry.js';
import type { TaskOverride, TaskWorkflow } from './task-workflow.js';
import type { EffectiveWorkflow } from './workflow.js';

export const FACTORY_WORKSPACE = 'software-factory';

export function screenshotsApply(workspace: Pick<Workspace, 'name' | 'product'>): boolean {
  return workspace.name === FACTORY_WORKSPACE && workspace.product !== true;
}

export const ENGINE_STATUS: Readonly<Record<string, number>> = { registry_invalid: 409, workflow_routing_variant: 409 };

type FlowNode = { id: string; executor?: string; enabled?: boolean; children?: FlowNode[] };
const stepsOf = (node: FlowNode): FlowNode[] => (node.children === undefined ? [node] : node.children.flatMap(stepsOf));

export const decidesLastReview = ({ step, field }: TaskOverride): boolean => step === 'last_review' && (field === 'skills' || field === 'enabled');
const setsLastReviewSkills = ({ step, field }: TaskOverride): boolean => step === 'last_review' && field === 'skills';

// Use the claim's validated workflow without Task overrides so they cannot mask routing changes.
export function checkTaskOverrides(task: TaskWorkflow, files: EffectiveWorkflow): void {
  checkLastReview(task);
  checkRouting(task, files);
}

// An empty skills list can turn off the last review. Reject even matching Task skills overrides.
function checkLastReview(task: TaskWorkflow): void {
  if (task.overrides.some(setsLastReviewSkills)) {
    throw new FactoryError('workflow_routing_variant', 'Only the workflow files decide whether the last review runs; remove last_review:skills from the Task\'s overrides.');
  }
}

// Check routing against the files on disk without looking up installed skills.
// Skip routing if the Task sets last-review skills so the snapshot can report other faults first.
// Workflow diagnostics, including a shared template mismatch, become invalid_content.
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
  if (!task.overrides.some(setsLastReviewSkills)) {
    checkRouting(task, defaults);
  }
}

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
