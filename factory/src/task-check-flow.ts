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
import { DEFAULT_BASE, fileExtends, hasTemplate, ownFileLabel, parseSource, readOverlayBytes, readOwnWorkflowBytes, settingsLabel, SHARED_BASE, SHARED_FILE } from './workflow-source.js';

const fileLine = (label: string, state: string): string => `workflow file: ${label} ${state}`;
const MISSING = 'missing';
const REFUSED = 'refused';
const digestOf = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

// A settings file, by its name in the folder: its digest, or the word for one that is not there or that
// cannot be read. bytes is there with a digest alone.
async function settingsState(configRoot: string, name: string): Promise<{ state: string; bytes?: Buffer }> {
  try {
    const bytes = await readOverlayBytes(configRoot, name);
    return bytes === undefined ? { state: MISSING } : { state: digestOf(bytes), bytes };
  } catch { // a link, no regular file, a second hard link or a failed read: the loader refuses the file too
    return { state: REFUSED };
  }
}

// The workspace's settings file: its state, and the workflow that it extends, when it names one.
async function settingsBase(configRoot: string, workspace: string): Promise<{ id: string | undefined; state: string }> {
  const { state, bytes } = await settingsState(configRoot, workspace);
  if (bytes === undefined) {
    return { id: undefined, state };
  }
  try {
    const id = valueAt(parseSource(settingsLabel(workspace), bytes.toString('utf8')).value, ['extends']);
    return { id: typeof id === 'string' && ID_PATTERN.test(id) ? id : undefined, state };
  } catch { // no YAML that the loader takes: the settings name no workflow, and the check and the start report the fault
    return { id: undefined, state };
  }
}

// The digest of the file with what it extends, or the word for one that cannot be read. Undefined means
// that the name counts as an installed template's.
async function ownState(configRoot: string, workspace: string, id: string): Promise<{ state: string; base?: unknown } | undefined> {
  let bytes: Buffer | undefined;
  try {
    bytes = await readOwnWorkflowBytes(configRoot, workspace, id);
  } catch { // a link, no regular file, a second hard link or a failed read: the loader refuses the file too
    return { state: REFUSED };
  }
  if (bytes !== undefined) {
    return { state: digestOf(bytes), base: fileExtends(ownFileLabel(workspace, id), bytes) };
  }
  // A look that fails counts as a template: the check and the start report that fault.
  return (await hasTemplate(id).catch(() => true)) ? undefined : { state: MISSING };
}

const sharedLine = async (configRoot: string): Promise<string> => fileLine(settingsLabel(SHARED_FILE), (await settingsState(configRoot, SHARED_FILE)).state);

// The files of the workspace's default, for a Task whose workflow starts from it: the settings file,
// the own workflow that it extends, and the shared settings where one of them or no settings file leads
// to them. Settings that name no workflow end the list: only without a file is there a default.
async function defaultLines(configRoot: string, workspace: string, { id, state }: { id: string | undefined; state: string }): Promise<string[]> {
  const line = fileLine(settingsLabel(workspace), state);
  if (id === undefined && state !== MISSING) {
    return [line];
  }
  const own = id === undefined || id === SHARED_BASE ? undefined : await ownState(configRoot, workspace, id);
  const shared = id === undefined || id === SHARED_BASE || own?.base === SHARED_BASE;
  return [line, ...(own === undefined ? [] : [fileLine(ownFileLabel(workspace, id!), own.state)]), ...(shared ? [await sharedLine(configRoot)] : [])];
}

// What the key of a plan check says of the workflow's files: the workspace's own workflow that the
// Task runs, then the settings file when it extends that workflow, then the shared settings when the
// own workflow holds differences from them. After an own workflow that the Task names and that starts
// from the default come the files of the default, each once. Empty for a Task on a template or on no
// workflow that can be told, and for a Workspace without its settings folder. Never throws for a file
// or a Task that is refused.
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
  const id = chosen ?? settings.id;
  if (id === undefined || id === SHARED_BASE) {
    return [];
  }
  const own = await ownState(configRoot, name, id);
  if (own === undefined) {
    return [];
  }
  const line = fileLine(ownFileLabel(name, id), own.state);
  if (chosen !== undefined && own.base === DEFAULT_BASE) {
    return [...new Set([line, ...await defaultLines(configRoot, name, settings)])];
  }
  return [line, ...(settings.id === id ? [fileLine(settingsLabel(name), settings.state)] : []), ...(own.base === SHARED_BASE ? [await sharedLine(configRoot)] : [])];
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
