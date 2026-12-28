// The workspace's own steps that read the Task and the code before the first change (ADR 0006, Readers
// before Implement): which steps of a flow they are, the rules that they alone have, whether a job is
// still with them, and the words around their results.
// workflow-graph.ts asks this module, so nothing but types comes from there.
import type { Job } from './jobs.js';
import type { WorkflowCheckpointV1 } from './workflow-checkpoint-schema.js';
import { own } from './workflow-conditions.js';
import type { Path, Problem } from './workflow-graph.js';
import { type Group, isGroup, type Node, OWN_STEP_HANDLER, type Step, type Template } from './workflow-schema.js';

type Flow = Pick<Template, 'flow' | 'bindings'>;
export type Reader = { step: Step; path: Path };

const IMPLEMENT = 'implement';
const ONLY_ONE = 'Only one step with the action skill can stand after implement: name the skills of both in the skills of one step.';
const PLACE = 'A step with the action skill stands right before or right after implement in the job\'s own sequence: insert it with before: implement or after: implement.';
const WHERE = 'Write before: implement over a template with Implement in its job sequence.';
const ONLY_SKILL = 'Write action: skill for a step before implement.';
const NO_EDGE = 'No transition begins or ends at a step before implement: the job goes through them in their order.';
const NO_FIX = 'There is no change to fix before implement. Write findings: comments or findings: fail.';
const NO_WHEN = 'A step before implement takes no when: the steps before it have passed by then.';
// Around their results in the Implementer's first prompt. job-stream.ts finds the block by these.
export const EARLIER_OPEN = 'These are the results of the workflow steps before Implement.\n<earlier_steps>\n';
export const EARLIER_CLOSE = '\n</earlier_steps>';
export const INSERT_BEFORE = 'Add another reader with insert_before and before: implement.';

const handlerOf = ({ bindings }: Flow, node: Node | undefined): string | undefined => (
  node === undefined || isGroup(node) ? undefined : own(bindings.actions ?? {}, node.action)?.handler);

const sequenceOf = ({ flow }: Flow): readonly Node[] => (flow.kind === 'sequential' ? flow.children : []);

// Where the unbroken row of skill steps right before this place begins.
function rowStart(workflow: Flow, end: number): number {
  const children = sequenceOf(workflow);
  let start = end;
  while (start > 0 && handlerOf(workflow, children[start - 1]) === OWN_STEP_HANDLER) {
    start -= 1;
  }
  return start;
}

const isImplement = (workflow: Flow, node: Node): node is Step => handlerOf(workflow, node) === IMPLEMENT;

// The place of the Implement that the readers stand before, or -1. The walk passes by one that is off or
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

// Whether the job that stopped at iteration 0 was handed from these readers to the Implementer. The
// change to working names the decision that led to Implement: a passing visit of a reader. Before it a
// job names nothing or a visit at which a reader stopped it, and after it later decisions. Only a
// reader or the hand-over itself stops with own_step_failed, so that one needs no checkpoint.
export function handedOver({ workflow_decision: named, state, error }: Pick<Job, 'workflow_decision' | 'state' | 'error'>, readers: readonly Reader[], checkpoint: Results | undefined): boolean {
  if (named === undefined || (state === 'needs_human' && error?.code === 'own_step_failed')) {
    return false;
  }
  if (checkpoint === undefined) {
    return true;
  }
  const visit = named.startsWith('result:') ? named.slice('result:'.length) : '';
  const stepId = own(checkpoint.attempts, visit)?.stepId;
  if (stepId === undefined || !readers.some(({ step }) => step.id === stepId)) {
    return true;
  }
  const result = own(checkpoint.results, stepId);
  return result?.attempt === visit && result.status === 'pass';
}

// By the place alone, only for the warnings: they get a workflow whose template steps are switched off.
export const placedBefore = (workflow: Flow): Reader[] => rowBefore(workflow, sequenceOf(workflow).findIndex((node) => isImplement(workflow, node)));

// A missing findings means comments here, as in a workflow of own steps alone.
export function completeReaders(workflow: Flow): void {
  for (const { step } of readersBefore(workflow)) {
    step.findings ??= 'comments';
  }
}

export function readerProblems({ step, path }: Reader): Problem[] {
  return [
    ...(step.findings === 'fix' ? [{ path: [...path, 'findings'], message: NO_FIX }] : []),
    ...(step.when === undefined ? [] : [{ path: [...path, 'when'], message: NO_WHEN }]),
  ];
}

const idsIn = (node: Node): string[] => [node.id, ...(isGroup(node) ? node.children.flatMap(idsIn) : [])];

// The sequence leads from everything in front of Implement through the readers, so with a reader no edge
// ends there or at the whole sequence. Every node in front counts, also one that is off or has a
// condition. An edge can begin at each of them but a reader.
export function readerEdgeProblems(workflow: Pick<Template, 'flow' | 'bindings' | 'transitions'>): Problem[] {
  const { flow, transitions = [] } = workflow;
  const ids = new Set(readersBefore(workflow).map(({ step }) => step.id));
  const entered = new Set(ids.size === 0 ? [] : [flow.id, ...sequenceOf(workflow).slice(0, implementPlace(workflow)).flatMap(idsIn)]);
  return transitions.flatMap(({ from, to }, index): Problem[] => [
    ...(ids.has(from.node) ? [{ path: ['transitions', index, 'from', 'node'], message: NO_EDGE }] : []),
    ...(entered.has(to) ? [{ path: ['transitions', index, 'to'], message: NO_EDGE }] : []),
  ]);
}

// Why a skill step of a workflow with an Implementer stands in the wrong place. The step before it
// and the one behind its row can be at fault for that, so a file that changed one of them is cited.
export function placeProblem(workflow: Flow, { step, path }: Reader): Problem {
  const children = sequenceOf(workflow);
  const at: Path = [...path, 'action'];
  const index = path.length === 3 ? Number(path.at(-1)) : -1;
  if (children[index] !== step) {
    return { path: at, message: PLACE };
  }
  const next = children.findIndex((node, place) => place > index && handlerOf(workflow, node) !== OWN_STEP_HANDLER);
  const [previous, behind] = [children[index - 1], children[next]];
  const byPrevious: Path[] = previous === undefined || isGroup(previous) ? [] : [['flow', 'children', index - 1, 'action']];
  if (handlerOf(workflow, children[rowStart(workflow, index) - 1]) === IMPLEMENT) {
    return { path: at, message: ONLY_ONE, alternatives: byPrevious };
  }
  return { path: at, message: PLACE, alternatives: [
    ...byPrevious,
    ...(behind === undefined || isGroup(behind) ? [] : (handlerOf(workflow, behind) === IMPLEMENT ? ['enabled', 'when'] : ['action']).map((field) => ['flow', 'children', next, field])),
  ] };
}

// A file can give a step of insert_before another action, or that action another handler. Such a step is
// no reader, so the rules of a reader do not reach it. Where it has the action skill, the binding of that
// name is at fault.
export function insertedProblems(workflow: Flow, fromInsertBefore: (path: Path) => boolean): Problem[] {
  return sequenceOf(workflow).flatMap((node, index): Problem[] => {
    const path: Path = ['flow', 'children', index];
    if (isGroup(node) || handlerOf(workflow, node) === OWN_STEP_HANDLER || !fromInsertBefore(path)) {
      return [];
    }
    const binding: Path = ['bindings', 'actions', node.action, 'handler'];
    return [node.action === OWN_STEP_HANDLER ? { path: binding, message: ONLY_SKILL } : { path: [...path, 'action'], message: ONLY_SKILL, alternatives: [binding] }];
  });
}

export type InsertBefore = { before: string; step: Step };

// Puts the readers of one file right before the Implement that counts, behind those of the files under it.
// The entries that it refuses come back with their path inside insert_before.
export function insertReaders({ flow, bindings }: { flow: Group; bindings: Template['bindings'] }, inserts: readonly InsertBefore[], adopted: (step: Step, index: number) => Step): Problem[] {
  const workflow = { flow, bindings };
  return inserts.flatMap(({ before, step }, index): Problem[] => {
    const place = implementPlace(workflow);
    if (before !== IMPLEMENT || flow.children[place]?.id !== IMPLEMENT) {
      return [{ path: [index, 'before'], message: WHERE }];
    }
    const handler = handlerOf(workflow, step);
    // insertedProblems names the binding of the action skill.
    if (handler !== OWN_STEP_HANDLER && (step.action !== OWN_STEP_HANDLER || handler === undefined)) {
      return [{ path: [index, 'step', 'action'], message: ONLY_SKILL }];
    }
    flow.children.splice(place, 0, adopted(step, index));
    return [];
  });
}
