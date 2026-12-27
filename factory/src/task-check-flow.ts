// Who carries out a Task whose workflow has no Implementer. The plan check reads the workflow that a
// job of the Task would run, and asks such a Task for its goal and its outcome (ADR 0006, A Task
// without code).
import { missingSkill } from './planning-skills.js';
import { taskWorkflow } from './task-workflow.js';
import { formatDiagnostic, loadWorkflow, WorkflowError } from './workflow.js';
import { handlerIn, place } from './workflow-graph.js';
import { isGroup, type Step } from './workflow-schema.js';
import { taskLabel } from './workflow-snapshot.js';

const MAX_FAULT_CHARS = 1000;

const refused = (reason: string): { error: string } => ({ error: `The Task's workflow cannot be used: ${reason}`.slice(0, MAX_FAULT_CHARS) });

const stepLine = ({ id, skills = [], when }: Step): string =>
  `${id}: a read-only session with the skills ${skills.join(', ')}${when === undefined ? '' : `; it runs only when ${JSON.stringify(when)}`}`;

// One line for each enabled step, in the order of the flow. Undefined means that an Implementer works
// on the Task: the start of its job tells a skill that is not installed. Without one, a disabled
// step's list counts too, because the start refuses the job for it.
export async function stepsWithoutImplementer(workspace: string, task: string, configRoot: string): Promise<{ steps: string[] | undefined } | { error: string }> {
  try {
    const { workflow, setIn } = await loadWorkflow(workspace, configRoot, taskWorkflow(task, taskLabel(task)));
    const placed = place(workflow.flow).flatMap(({ node, path }) => (isGroup(node) ? [] : [{ step: node, path }]));
    const enabled = placed.map(({ step }) => step).filter((step) => step.enabled !== false);
    if (enabled.some((step) => handlerIn(workflow.bindings.actions, step.action) === 'implement')) {
      return { steps: undefined };
    }
    const missing = await missingSkill(placed.map(({ step, path }) => ({ names: step.skills ?? [], file: setIn([...path, 'skills']) ?? null, field: `${step.id}.skills` })));
    return missing === undefined ? { steps: enabled.map(stepLine) } : refused(missing);
  } catch (error) {
    if (error instanceof WorkflowError) {
      return refused(error.diagnostics.map(formatDiagnostic).join(' '));
    }
    throw error;
  }
}
