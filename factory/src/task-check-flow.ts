// The workflow of a Task in its plan check. A check belongs to the files of the workspace's own
// workflow that the Task runs (ADR 0006, Which plan check counts). The check reads the workflow that a
// job of the Task would run, and asks a Task without an Implementer for its goal and its outcome
// (ADR 0006, A Task without code).
import { createHash } from 'node:crypto';
import { missingSkill } from './planning-skills.js';
import type { Redactor } from './redact.js';
import type { Workspace } from './registry.js';
import { taskWorkflow } from './task-workflow.js';
import { formatDiagnostic, loadWorkflow, WorkflowError } from './workflow.js';
import { handlerIn, place } from './workflow-graph.js';
import { questionLine } from './workflow-own.js';
import { valueAt } from './workflow-places.js';
import { ID_PATTERN, isGroup, OWN_QUESTION_HANDLER, plainShell, type Step, type Template } from './workflow-schema.js';
import { taskLabel } from './workflow-snapshot.js';
import { differencesExtend, hasTemplate, ownFileLabel, parseSource, readOverlayBytes, readOwnWorkflowBytes, settingsLabel, SHARED_BASE, SHARED_FILE } from './workflow-source.js';

const fileLine = (label: string, state: string): string => `workflow file: ${label} ${state}`;
const digestOf = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

// The workflow that the workspace's settings extend, and the line of the settings file.
async function settingsBase(configRoot: string, workspace: string): Promise<{ id: string; line: string } | undefined> {
  const label = settingsLabel(workspace);
  try {
    const bytes = await readOverlayBytes(configRoot, workspace);
    if (bytes === undefined) {
      return undefined;
    }
    const id = valueAt(parseSource(label, bytes.toString('utf8')).value, ['extends']);
    return typeof id === 'string' && ID_PATTERN.test(id) ? { id, line: fileLine(label, digestOf(bytes)) } : undefined;
  } catch { // refused, unreadable or no YAML: the settings name no workflow, and the check and the start report the fault
    return undefined;
  }
}

// Whether the file holds differences from the shared settings.
function extendsShared(label: string, bytes: Buffer): boolean {
  try {
    return differencesExtend(parseSource(label, bytes.toString('utf8')).value) === SHARED_BASE;
  } catch { // no YAML that the loader takes: the file extends nothing, and the check and the start report the fault
    return false;
  }
}

// The digest of the file, or the word for one that cannot be read. Undefined means that the name
// counts as an installed template's.
async function ownState(configRoot: string, workspace: string, id: string): Promise<{ state: string; shared: boolean } | undefined> {
  let bytes: Buffer | undefined;
  try {
    bytes = await readOwnWorkflowBytes(configRoot, workspace, id);
  } catch { // a link, no regular file, a second hard link or a failed read: the loader refuses the file too
    return { state: 'refused', shared: false };
  }
  if (bytes !== undefined) {
    return { state: digestOf(bytes), shared: extendsShared(ownFileLabel(workspace, id), bytes) };
  }
  // A look that fails counts as a template: the check and the start report that fault.
  return (await hasTemplate(id).catch(() => true)) ? undefined : { state: 'missing', shared: false };
}

async function sharedState(configRoot: string): Promise<string> {
  try {
    const bytes = await readOverlayBytes(configRoot, SHARED_FILE);
    return bytes === undefined ? 'missing' : digestOf(bytes);
  } catch { // a link, no regular file, a second hard link or a failed read: the loader refuses the file too
    return 'refused';
  }
}

// What the key of a plan check says of the workflow's files: the workspace's own workflow that the
// Task runs, then the settings file when it extends that workflow, then the shared settings when the
// own workflow holds differences from them. Empty for a Task on a template or on no workflow that can
// be told, and for a Workspace without its settings folder. Never throws for a file or a Task that is
// refused.
export async function workflowFileLines({ name, configRoot }: Pick<Workspace, 'name' | 'configRoot'>, task: string): Promise<string[]> {
  if (configRoot === undefined) {
    return [];
  }
  let chosen: string | undefined;
  try {
    chosen = taskWorkflow(task).workflow;
  } catch { // the Task's own lines are malformed: it runs no workflow, and the check and the start report the fault
    return [];
  }
  const settings = await settingsBase(configRoot, name);
  const id = chosen ?? settings?.id;
  if (id === undefined || id === SHARED_BASE) {
    return [];
  }
  const own = await ownState(configRoot, name, id);
  return own === undefined ? [] : [
    fileLine(ownFileLabel(name, id), own.state), ...(settings?.id === id ? [settings.line] : []), ...(own.shared ? [fileLine(settingsLabel(SHARED_FILE), await sharedState(configRoot))] : []),
  ];
}

const MAX_FAULT_CHARS = 1000;
const MAX_TEXT_CHARS = 200;

const refused = (reason: string): { error: string } => ({ error: `The Task's workflow cannot be used: ${reason}`.slice(0, MAX_FAULT_CHARS) });

// As JSON, which keeps the spaces and shows a line break. The text comes redacted, because the cut
// could leave part of a token.
function quoted(redacted: string): string {
  const shown = [...redacted];
  return JSON.stringify(shown.length > MAX_TEXT_CHARS ? `${shown.slice(0, MAX_TEXT_CHARS).join('')}…` : redacted);
}

function stepLine({ id, action, command, text, files, findings, skills = [], when }: Step, bindings: Template['bindings'], redactor: Redactor): string {
  const writes = files === undefined ? '' : `; it writes ${files.join(', ')}`;
  const does = handlerIn(bindings.actions, action) === OWN_QUESTION_HANDLER && typeof text === 'string' ? `the question ${quoted(questionLine(text, redactor))}, which a person answers with Yes or No`
    : command === undefined ? `a ${files === undefined ? 'read-only ' : ''}session with the skills ${skills.join(', ')}${writes}`
    : `the command ${quoted(redactor.freeText(plainShell(bindings, command) ?? command))}, with a read-only tree and no network${writes}`;
  return `${id}: ${does}${findings === 'fail' ? '; it fails when it asks for a change' : ''}${when === undefined ? '' : `; it runs only when ${JSON.stringify(when)}`}`;
}

export const workflowImplements = ({ flow, bindings }: Template): boolean =>
  place(flow).some(({ node }) => !isGroup(node) && node.enabled !== false && handlerIn(bindings.actions, node.action) === 'implement');

// One line for each enabled step, in the order of the flow. Undefined means that an Implementer works
// on the Task: the start of its job tells a skill that is not installed. Without one, a disabled
// step's list counts too, because the start refuses the job for it.
export async function stepsWithoutImplementer(workspace: string, task: string, configRoot: string, redactor: Redactor): Promise<{ steps: string[] | undefined } | { error: string }> {
  try {
    const { workflow, setIn } = await loadWorkflow(workspace, configRoot, taskWorkflow(task, taskLabel(task)));
    const placed = place(workflow.flow).flatMap(({ node, path }) => (isGroup(node) ? [] : [{ step: node, path }]));
    const enabled = placed.map(({ step }) => step).filter((step) => step.enabled !== false);
    if (workflowImplements(workflow)) {
      return { steps: undefined };
    }
    const missing = await missingSkill(placed.map(({ step, path }) => ({ names: step.skills ?? [], file: setIn([...path, 'skills']) ?? null, field: `${step.id}.skills` })));
    return missing === undefined ? { steps: enabled.map((step) => stepLine(step, workflow.bindings, redactor)) } : refused(missing);
  } catch (error) {
    if (error instanceof WorkflowError) {
      return refused(error.diagnostics.map(formatDiagnostic).join(' '));
    }
    throw error;
  }
}
