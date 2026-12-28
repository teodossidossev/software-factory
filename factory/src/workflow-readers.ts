// The workspace's own steps before the first change (ADR 0006, Readers before Implement, and Commands
// and questions before Implement): readers of the Task and the code, commands and questions. This module
// says which steps of a flow they are, the rules that they alone have, whether a job is still with them,
// and the words around their results. In its names a reader is any step of that row.
// workflow-graph.ts asks this module, so nothing but types comes from there.
import type { Job } from './jobs.js';
import { sessionFileProblems } from './own-files.js';
import type { WorkflowCheckpointV1 } from './workflow-checkpoint-schema.js';
import { own } from './workflow-conditions.js';
import type { Path, Problem } from './workflow-graph.js';
import { type Group, isGroup, isOwnHandler, type Node, OWN_COMMAND_HANDLER, OWN_QUESTION_HANDLER, OWN_STEP_HANDLER, type Step, type Template, type WrittenStep } from './workflow-schema.js';

type Flow = Pick<Template, 'flow' | 'bindings'>;
export type Reader = { step: Step; path: Path };

const IMPLEMENT = 'implement';
// The handler that goes with each action of a step in the row. The kind of a step is its handler,
// whatever its action is called.
const KINDS: Readonly<Record<string, string>> = { skill: OWN_STEP_HANDLER, run: OWN_COMMAND_HANDLER, ask: OWN_QUESTION_HANDLER };
const actionOf = (handler: string): string | undefined => Object.keys(KINDS).find((action) => KINDS[action] === handler);

const ONLY_ONE = 'Only one step with the action skill can stand after implement: name the skills of both in the skills of one step.';
const PLACE = 'A step with the action skill stands right before or right after implement in the job\'s own sequence: insert it with before: implement or after: implement.';
const elsewhere = (action: string): string => `A step with the action ${action} stands before implement, with insert_before, or in a workflow that has the workspace's own steps alone (workflows/<workspace>/<id>.yaml).`;
const WHERE = 'Write before: implement over a template with Implement in its job sequence.';
const ONLY_KINDS = 'Write action: skill, run or ask for a step before implement.';
const NO_EDGE = 'No transition begins or ends at a step before implement: the job goes through them in their order.';
const NO_FIX = 'There is no change to fix before implement. Write findings: comments or findings: fail.';
const NO_WHEN = 'A step before implement takes no when: the steps before it have passed by then.';
// Around their results in the Implementer's first prompt. job-stream.ts finds the block by these.
export const EARLIER_OPEN = 'These are the results of the workflow steps before Implement.\n<earlier_steps>\n';
export const EARLIER_CLOSE = '\n</earlier_steps>';
export const INSERT_BEFORE = 'Add another step with insert_before and before: implement.';

const boundTo = ({ bindings }: Flow, action: string): string | undefined => own(bindings.actions ?? {}, action)?.handler;
const handlerOf = (workflow: Flow, node: Node | undefined): string | undefined => (node === undefined || isGroup(node) ? undefined : boundTo(workflow, node.action));

const sequenceOf = ({ flow }: Flow): readonly Node[] => (flow.kind === 'sequential' ? flow.children : []);

// Where the unbroken row of such steps right before this place begins.
function rowStart(workflow: Flow, end: number, belongs: (handler: string | undefined) => boolean = isOwnHandler): number {
  const children = sequenceOf(workflow);
  let start = end;
  while (start > 0 && belongs(handlerOf(workflow, children[start - 1]))) {
    start -= 1;
  }
  return start;
}

const isImplement = (workflow: Flow, node: Node): node is Step => handlerOf(workflow, node) === IMPLEMENT;

// The place of the Implement that the row stands before, or -1. The walk passes by one that is off or
// has a condition, so that one counts as none.
const implementPlace = (workflow: Flow): number =>
  sequenceOf(workflow).findIndex((node) => isImplement(workflow, node) && node.enabled !== false && node.when === undefined);

function rowBefore(workflow: Flow, end: number): Reader[] {
  const start = rowStart(workflow, end);
  return sequenceOf(workflow).slice(start, Math.max(start, end)).map((node, index) => ({ step: node as Step, path: ['flow', 'children', start + index] }));
}

export const readersBefore = (workflow: Flow): Reader[] => rowBefore(workflow, implementPlace(workflow));

export const runningReaders = (workflow: Flow): Reader[] => readersBefore(workflow).filter(({ step }) => step.enabled !== false);

type Results = Pick<WorkflowCheckpointV1, 'attempts' | 'results'>;

// Whether the job that stopped at iteration 0 was handed from the enabled steps of the row to the
// Implementer. A job names a decision when a command or a question starts, and at the change to working.
// The first name is the start or a visit of an earlier step, also one that passed. The hand-over names
// the passing visit of the last step, and after it come later decisions. A stop at a used-up budget
// stands under the decision before it. Only a step of the row or the hand-over itself stops with
// own_step_failed, so that one needs no checkpoint.
export function handedOver({ workflow_decision: named, state, error }: Pick<Job, 'workflow_decision' | 'state' | 'error'>, readers: readonly Reader[], checkpoint: Results | undefined): boolean {
  if (named === undefined || (state === 'needs_human' && error?.code === 'own_step_failed')) {
    return false;
  }
  if (checkpoint === undefined) {
    return true;
  }
  const decision = named.replace(/^budget:after:/u, '');
  if (decision === 'start' || decision === 'entry:start') {
    return false;
  }
  const visit = decision.startsWith('result:') ? decision.slice('result:'.length) : '';
  const stepId = own(checkpoint.attempts, visit)?.stepId;
  if (stepId === undefined || !readers.some(({ step }) => step.id === stepId)) {
    return true;
  }
  const result = own(checkpoint.results, stepId);
  return stepId === readers.at(-1)!.step.id && result?.attempt === visit && result.status === 'pass';
}

// By the place alone, only for the warnings: they get a workflow whose template steps are switched off.
export const placedBefore = (workflow: Flow): Reader[] => rowBefore(workflow, sequenceOf(workflow).findIndex((node) => isImplement(workflow, node)));

// A missing findings of a step that reads means comments here, as in a workflow of own steps alone.
export function completeReaders(workflow: Flow): void {
  for (const { step } of readersBefore(workflow)) {
    if (handlerOf(workflow, step) === OWN_STEP_HANDLER) {
      step.findings ??= 'comments';
    }
  }
}

// What a step of the row takes less than elsewhere. workflow-graph.ts refuses the files of a reader and
// of a question, and the fields that the kind of a step takes nowhere.
export function readerProblems({ step, path }: Reader, handler: string | undefined): Problem[] {
  return [
    ...(handler === OWN_STEP_HANDLER && step.findings === 'fix' ? [{ path: [...path, 'findings'], message: NO_FIX }] : []),
    ...(handler === OWN_COMMAND_HANDLER && step.files !== undefined ? sessionFileProblems(step.files, false).map(({ message }) => ({ path: [...path, 'files'], message })) : []),
    ...(step.when === undefined ? [] : [{ path: [...path, 'when'], message: NO_WHEN }]),
  ];
}

const idsIn = (node: Node): string[] => [node.id, ...(isGroup(node) ? node.children.flatMap(idsIn) : [])];

// The sequence leads from everything in front of Implement through the row, so with a step there no edge
// ends there or at the whole sequence. Every node in front counts, also one that is off or has a
// condition. An edge can begin at each of them but a step of the row.
export function readerEdgeProblems(workflow: Pick<Template, 'flow' | 'bindings' | 'transitions'>): Problem[] {
  const { flow, transitions = [] } = workflow;
  const ids = new Set(readersBefore(workflow).map(({ step }) => step.id));
  const entered = new Set(ids.size === 0 ? [] : [flow.id, ...sequenceOf(workflow).slice(0, implementPlace(workflow)).flatMap(idsIn)]);
  return transitions.flatMap(({ from, to }, index): Problem[] => [
    ...(ids.has(from.node) ? [{ path: ['transitions', index, 'from', 'node'], message: NO_EDGE }] : []),
    ...(entered.has(to) ? [{ path: ['transitions', index, 'to'], message: NO_EDGE }] : []),
  ]);
}

// No template binds run and ask, so their names say more than that the action is unknown.
export const unboundAction = (action: string): string => (action !== 'skill' && Object.hasOwn(KINDS, action) ? elsewhere(action) : 'Unknown action.');

// Why such a step of a workflow with an Implementer stands in the wrong place. The step behind its row
// can be at fault for that, and for a reader the one before it, so a file that changed one of them is
// cited.
export function placeProblem(workflow: Flow, { step, path }: Reader): Problem {
  const children = sequenceOf(workflow);
  const at: Path = [...path, 'action'];
  const handler = handlerOf(workflow, step);
  const reads = handler === OWN_STEP_HANDLER;
  const message = reads ? PLACE : elsewhere(actionOf(handler ?? '') ?? step.action);
  const index = path.length === 3 ? Number(path.at(-1)) : -1;
  if (children[index] !== step) {
    return { path: at, message };
  }
  const next = children.findIndex((node, place) => place > index && !isOwnHandler(handlerOf(workflow, node)));
  const [previous, behind] = [children[index - 1], children[next]];
  const byPrevious: Path[] = !reads || previous === undefined || isGroup(previous) ? [] : [['flow', 'children', index - 1, 'action']];
  if (reads && handlerOf(workflow, children[rowStart(workflow, index, (each) => each === OWN_STEP_HANDLER) - 1]) === IMPLEMENT) {
    return { path: at, message: ONLY_ONE, alternatives: byPrevious };
  }
  return { path: at, message, alternatives: [
    ...byPrevious,
    ...(behind === undefined || isGroup(behind) ? [] : (handlerOf(workflow, behind) === IMPLEMENT ? ['enabled', 'when'] : ['action']).map((field) => ['flow', 'children', next, field])),
  ] };
}

type Bound = { action: string; handler: string | undefined };
export const kindsBefore = (workflow: Flow): ReadonlyMap<Step, Bound> => new Map(readersBefore(workflow).map(({ step }) => [step, { action: step.action, handler: handlerOf(workflow, step) }]));

// The steps of the row to which the changes of one file give another kind, by their action or by its
// binding. Each path is one in the settings files.
export function kindProblems(workflow: Flow, before: ReadonlyMap<Step, Bound>): Problem[] {
  return [...before].flatMap(([step, was]): Problem[] => {
    const handler = boundTo(workflow, step.action);
    if (handler === was.handler) {
      return [];
    }
    const binding: Path = ['bindings', 'actions', step.action, 'handler'];
    const action: Path = ['steps', step.id, 'action'];
    // An unbound action has no handler, so its name gives the step no other kind and there is no
    // binding to cite.
    if (handler === undefined) {
      return [{ path: action, message: ONLY_KINDS }];
    }
    if (isOwnHandler(handler)) {
      return [{ path: step.action === was.action ? binding : action, message: `The step ${step.id} stays a step with the action ${actionOf(was.handler ?? '')}: insert another one with insert_before.` }];
    }
    return [{ path: step.action === was.action || Object.hasOwn(KINDS, step.action) ? binding : action, message: ONLY_KINDS }];
  });
}

export type InsertBefore = { before: string; step: WrittenStep };

// Puts the steps of one file right before the Implement that counts, behind those of the files under it.
// adopted makes the step of an entry. A refused entry comes back with its path in insert_before, or with
// that of a binding, which can stand in a file below.
export function insertReaders({ flow, bindings }: { flow: Group; bindings: Template['bindings'] }, inserts: readonly InsertBefore[], adopted: (step: WrittenStep, at: Path) => Step): Problem[] {
  const workflow = { flow, bindings };
  return inserts.flatMap(({ before, step }, index): Problem[] => {
    const place = implementPlace(workflow);
    if (before !== IMPLEMENT || flow.children[place]?.id !== IMPLEMENT) {
      return [{ path: ['insert_before', index, 'before'], message: WHERE }];
    }
    const at: Path = ['insert_before', index, 'step'];
    const handler = boundTo(workflow, step.action);
    if (!isOwnHandler(handler)) {
      return [{ path: handler !== undefined && Object.hasOwn(KINDS, step.action) ? ['bindings', 'actions', step.action, 'handler'] : [...at, 'action'], message: ONLY_KINDS }];
    }
    flow.children.splice(place, 0, adopted(step, at));
    return [];
  });
}
