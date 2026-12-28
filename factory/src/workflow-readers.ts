// The workspace's own steps beside Implement (ADR 0006, Readers before Implement, Commands and questions
// before Implement, Several readers after Implement, and Commands and questions after Implement): in
// front of it readers of the Task and the code, and behind it readers of the change, with commands and
// questions among both. This module says which steps of a flow they are, the rules that they alone have,
// where a settings file puts them, which of them follows on another, whether a job is still with those
// before Implement, and the words around their results. In its names a reader is any step of a row.
// workflow-graph.ts asks this module, so nothing but types comes from there.
import type { Job } from './jobs.js';
import { sessionFileProblems } from './own-files.js';
import type { WorkflowCheckpointV1 } from './workflow-checkpoint-schema.js';
import { type ConditionResult, type Conditions, effectiveStatus, own, stepEligible } from './workflow-conditions.js';
import type { Path, Problem } from './workflow-graph.js';
import { goesToFix, type Group, isGroup, isOwnHandler, type Node, OWN_COMMAND_HANDLER, OWN_QUESTION_HANDLER, OWN_STEP_HANDLER, type Step, type Template, type WrittenStep } from './workflow-schema.js';

type Flow = Pick<Template, 'flow' | 'bindings'>;
// The kind of a step is its handler, whatever its action is called.
export type Reader = { step: Step; path: Path; handler: string };

const IMPLEMENT = 'implement';
const FIX = 'fix';
// The handler that goes with each action of a step beside Implement.
const KINDS: Readonly<Record<string, string>> = { skill: OWN_STEP_HANDLER, run: OWN_COMMAND_HANDLER, ask: OWN_QUESTION_HANDLER };
const actionOf = (handler: string): string | undefined => Object.keys(KINDS).find((action) => KINDS[action] === handler);

const ONE_ROW = 'Put all the steps after implement in one row.';
const BEHIND_FIX = 'Put this step behind fix: between implement and fix stand only readers, commands and questions.';
const TOO_MANY = 'Too many steps stand after implement: one Fix has to name them all. Take some out.';
// What one Fix has room for when each step of the row has one line there. ROW_LINE_BYTES is the most that
// such a line takes beside the ID: how the step ended, the sign of a cut text and the line break. What the
// limit of a Fix has beyond ROW_BYTES is for the heading. shortText in execution/reader-fix.ts writes both.
export const ROW_BYTES = 64_000;
export const ROW_LINE_BYTES = 100;
const NO_ROW_EDGE = 'No transition begins or ends at a step of a row: remove it.';
const INSERT_AFTER = 'Add another step with insert_after and after: implement.';
const PLACE = 'A step with the action skill stands right before or right after implement in the job\'s own sequence: insert it with before: implement or after: implement.';
const elsewhere = (action: string): string => `A step with the action ${action} stands before or after implement, with insert_before or insert_after, or in a workflow that has the workspace's own steps alone (workflows/<workspace>/<id>.yaml).`;
const WHERE = 'Write before: implement over a template with Implement in its job sequence.';
const onlyKinds = (side: 'before' | 'after'): string => `Write action: skill, run or ask for a step ${side} implement.`;
const ONLY_KINDS = onlyKinds('before');
const NO_EDGE = 'No transition begins or ends at a step before implement: the job goes through them in their order.';
const NO_FIX = 'There is no change to fix before implement. Write findings: comments or findings: fail.';
const NO_WHEN = 'A step before implement takes no when: the steps before it have passed by then.';
// Around their results in the Implementer's first prompt. job-stream.ts finds the block by these.
export const EARLIER_OPEN = 'These are the results of the workflow steps before Implement.\n<earlier_steps>\n';
export const EARLIER_CLOSE = '\n</earlier_steps>';
const INSERT_BEFORE = 'Add another step with insert_before and before: implement.';

const boundTo = ({ bindings }: Flow, action: string): string | undefined => own(bindings.actions ?? {}, action)?.handler;
const handlerOf = (workflow: Flow, node: Node | undefined): string | undefined => (node === undefined || isGroup(node) ? undefined : boundTo(workflow, node.action));

const sequenceOf = ({ flow }: Flow): readonly Node[] => (flow.kind === 'sequential' ? flow.children : []);

// Where the unbroken row of such steps right before this place begins.
function rowStart(workflow: Flow, end: number): number {
  const children = sequenceOf(workflow);
  let start = end;
  while (start > 0 && isOwnHandler(handlerOf(workflow, children[start - 1]))) {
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
  return sequenceOf(workflow).slice(start, Math.max(start, end)).map((node, index) => ({ step: node as Step, path: ['flow', 'children', start + index], handler: handlerOf(workflow, node)! }));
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

// The files that a command beside Implement cannot leave. workflow-graph.ts refuses those of a reader and
// of a question, and the fields that the kind of a step takes nowhere.
export const commandFileProblems = ({ step, path, handler }: Reader): Problem[] =>
  (handler === OWN_COMMAND_HANDLER && step.files !== undefined ? sessionFileProblems(step.files, false).map(({ message }) => ({ path: [...path, 'files'], message })) : []);

// What a step before Implement takes less than elsewhere.
export function readerProblems(reader: Reader): Problem[] {
  const { step, path, handler } = reader;
  return [
    ...(handler === OWN_STEP_HANDLER && step.findings === 'fix' ? [{ path: [...path, 'findings'], message: NO_FIX }] : []),
    ...commandFileProblems(reader),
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

// The workspace's own steps after Implement. Two or more of them, also when some are off, make a row,
// which has rules of its own, and so does one command or one question alone. A single step that reads is
// in readers only right behind an Implement. apart holds those that stand elsewhere, between the other
// nodes from the Implement of the row to fix, and fix the step that the row stands before.
export type ReadersAfter = { row: boolean; implement?: string; readers: Reader[]; apart: Reader[]; between: Array<{ node: Node; path: Path }>; fix?: Step };

function ownStepsIn(workflow: Flow, node: Node, path: Path): Reader[] {
  const handler = handlerOf(workflow, node);
  return isGroup(node) ? node.children.flatMap((child, index) => ownStepsIn(workflow, child, [...path, 'children', index]))
    : isOwnHandler(handler) ? [{ step: node, path, handler: handler! }] : [];
}

// A step that reads asks for changes by its findings, a command or a question by its failure.
export const asksByFailure = ({ handler }: Pick<Reader, 'handler'>): boolean => handler !== OWN_STEP_HANDLER;
const asksForFix = (reader: Reader): boolean => !asksByFailure(reader) && goesToFix(reader.step);

const placeOf = ({ path }: Reader): number => (path.length === 3 ? Number(path[2]) : -1);

export function readersAfter(workflow: Flow): ReadersAfter {
  const children = sequenceOf(workflow);
  const first = children.findIndex((node) => isImplement(workflow, node));
  const before = new Set(readersBefore(workflow).map(({ step }) => step));
  const all = first < 0 ? [] : children.flatMap((node, index) => (index > first ? ownStepsIn(workflow, node, ['flow', 'children', index]) : [])).filter(({ step }) => !before.has(step));
  const top = all.filter((reader) => placeOf(reader) >= 0);
  if (all.length < 2 && !all.some(asksByFailure)) {
    const behind = top.length === 0 ? undefined : children[placeOf(top[0]!) - 1]!;
    return behind !== undefined && isImplement(workflow, behind) ? { row: false, implement: behind.id, readers: top, apart: [], between: [] } : { row: false, readers: [], apart: all, between: [] };
  }
  const isFix = (node: Node): node is Step => !isGroup(node) && node.id === FIX;
  const regions = children.flatMap((node, start) => {
    if (!isImplement(workflow, node)) {
      return [];
    }
    const end = children.findIndex((other, index) => index > start && (isImplement(workflow, other) || isFix(other)));
    const readers = top.filter((reader) => placeOf(reader) > start && (end < 0 || placeOf(reader) < end));
    return readers.length === 0 ? [] : [{ start, readers }];
  });
  const [region] = regions;
  if (region === undefined) {
    return { row: true, readers: [], apart: all, between: [] };
  }
  const { start } = region;
  const fixAt = children.findIndex((node, index) => index > start && isFix(node));
  const [head] = region.readers;
  // Without a fix the row ends where another node breaks it.
  const readers = fixAt >= 0 ? region.readers : region.readers.filter((reader, index) => placeOf(reader) === placeOf(head!) + index);
  const until = fixAt >= 0 ? fixAt : placeOf(readers.at(-1)!);
  const inRow = new Set(readers.map(({ step }) => step));
  return {
    row: true, implement: children[start]!.id, readers, apart: all.filter(({ step }) => !inRow.has(step)),
    between: children.flatMap((node, index) => (index > start && index < until && !top.some((reader) => placeOf(reader) === index) ? [{ node, path: ['flow', 'children', index] }] : [])),
    ...(fixAt < 0 ? {} : { fix: children[fixAt] as Step }),
  };
}

type Transition = NonNullable<Template['transitions']>[number];

const fixTransition = ({ id }: Pick<Step, 'id'>): Transition => ({ id: `${id}-fix`, from: { node: id, status: 'findings' }, to: FIX });

// The transitions from the findings of the readers after Implement to Fix, each with the place of its
// reader. No other step gets one.
export const fixTransitions = (workflow: Flow): Array<{ path: Path; transition: Transition }> =>
  readersAfter(workflow).readers.filter(asksForFix).map(({ step, path }) => ({ path, transition: fixTransition(step) }));

// The first step for which the Fix of the row has no room any more. One that is off counts too, as it does
// for the row. Only settings are held to this: a saved workflow with a longer row loads.
export function rowLengthProblems(workflow: Flow): Problem[] {
  const { row, readers } = readersAfter(workflow);
  let taken = 0;
  const over = row ? readers.find(({ step }) => (taken += step.id.length + ROW_LINE_BYTES) > ROW_BYTES) : undefined;
  return over === undefined ? [] : [{ path: [...over.path, 'action'], message: TOO_MANY }];
}

// The rules of a row's place and of the transitions at it. Only the loader's own transition leads from a
// step of the row, so nothing passes one by. A command or a question elsewhere is told by placeProblem.
export function rowProblems(workflow: Pick<Template, 'flow' | 'bindings' | 'transitions'>): Problem[] {
  const { row, readers, apart, between, fix } = readersAfter(workflow);
  if (!row) {
    return [];
  }
  const byId = new Map(readers.map((reader) => [reader.step.id, reader]));
  const generated = ({ id, from, to, when, cap }: Transition, reader: Reader): boolean => {
    const made = fixTransition(reader.step);
    return asksForFix(reader) && id === made.id && from.status === made.from.status && to === made.to && when === undefined && cap === undefined;
  };
  return [
    ...apart.filter((reader) => !asksByFailure(reader)).map(({ path }) => ({ path: [...path, 'action'], message: ONE_ROW })),
    ...between.map(({ node, path }) => (isGroup(node) ? { path: [...path, 'id'], message: BEHIND_FIX } : { path: [...path, 'action'], message: BEHIND_FIX, byInsert: true })),
    ...(fix !== undefined && fix.enabled !== false ? [] : readers.filter(({ step }) => step.enabled !== false)
      .map(({ step, path }) => ({ path: [...path, 'action'], message: `The step ${step.id} needs the step fix, which stands in the job's sequence behind the steps.` }))),
    ...(workflow.transitions ?? []).flatMap((transition, index): Problem[] => {
      const from = byId.get(transition.from.node);
      return [
        ...(from === undefined || generated(transition, from) ? [] : [{ path: ['transitions', index, 'from', 'node'], message: NO_ROW_EDGE }]),
        ...(byId.has(transition.to) ? [{ path: ['transitions', index, 'to'], message: NO_ROW_EDGE }] : []),
      ];
    }),
  ];
}

// A route back to Implement starts the row anew when that turn ends, so what a reader said before is
// left out. The attempts stand in the order in which they began.
export function currentResults<R extends { attempt: string }>(workflow: Flow, results: Readonly<Record<string, R>>, attempts: WorkflowCheckpointV1['attempts'] | undefined): Readonly<Record<string, R>> {
  const { row, implement, readers } = readersAfter(workflow);
  if (!row || attempts === undefined) {
    return results;
  }
  const visits = Object.keys(attempts);
  const ended = visits.findLastIndex((visit) => attempts[visit]!.stepId === implement && attempts[visit]!.disposition === 'completed');
  const old = new Set(readers.map(({ step }) => step.id).filter((id) => {
    const result = own(results, id);
    return result !== undefined && visits.indexOf(result.attempt) < ended;
  }));
  return old.size === 0 ? results : Object.fromEntries(Object.entries(results).filter(([id]) => !old.has(id)));
}

// No change is due inside the row, also behind a reader that asked for one.
export const insideRow = ({ facts, results }: Conditions): Conditions => ({ facts: { ...facts, fix_due: false }, results });

// How the row goes on behind the step at this place: those that would run by these results, in order, and
// those that asked for a change.
export function restOfRow({ readers }: ReadersAfter, at: number, conditions: Conditions): { left: Step[]; asked: Step[] } {
  const { results } = conditions;
  const inside = insideRow(conditions);
  const asks = (reader: Reader): boolean => {
    const result: ConditionResult | undefined = own(results, reader.step.id);
    return result !== undefined && (asksByFailure(reader) ? result.status === 'fail' : goesToFix(reader.step) && effectiveStatus(result) === 'findings');
  };
  return { left: readers.slice(at + 1).map(({ step }) => step).filter((step) => stepEligible(step, inside)), asked: readers.filter(asks).map(({ step }) => step) };
}

// No template binds run and ask, so their names say more than that the action is unknown.
export const unboundAction = (action: string): string => (action !== 'skill' && Object.hasOwn(KINDS, action) ? elsewhere(action) : 'Unknown action.');

// Why one of the workspace's own steps in a workflow with an Implementer stands in the wrong place. The
// step behind its row can be at fault for that, and for a reader the one before it, so a file that
// changed one of them is cited.
export function placeProblem(workflow: Flow, { step, path }: Pick<Reader, 'step' | 'path'>): Problem {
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
  return { path: at, message, alternatives: [
    ...byPrevious,
    ...(behind === undefined || isGroup(behind) ? [] : (handlerOf(workflow, behind) === IMPLEMENT ? ['enabled', 'when'] : ['action']).map((field) => ['flow', 'children', next, field])),
  ] };
}

type Bound = { action: string; handler: string; side: 'before' | 'after' };
export const kindsBeside = (workflow: Flow): ReadonlyMap<Step, Bound> => {
  const bound = (side: Bound['side']) => ({ step, handler }: Reader): [Step, Bound] => [step, { action: step.action, handler, side }];
  return new Map([...readersBefore(workflow).map(bound('before')), ...readersAfter(workflow).readers.map(bound('after'))]);
};

// The steps beside Implement to which the changes of one file give another kind, by their action or by
// its binding. Each path is one in the settings files. A reader after Implement that gets an action of
// another sort is told so by the checks of the result, as every step there is.
export function kindProblems(workflow: Flow, before: ReadonlyMap<Step, Bound>): Problem[] {
  return [...before].flatMap(([step, was]): Problem[] => {
    const handler = boundTo(workflow, step.action);
    if (handler === was.handler) {
      return [];
    }
    const binding: Path = ['bindings', 'actions', step.action, 'handler'];
    const action: Path = ['steps', step.id, 'action'];
    if (isOwnHandler(handler)) {
      return [{ path: step.action === was.action ? binding : action, message: `The step ${step.id} stays a step with the action ${actionOf(was.handler)}: insert another one with insert_${was.side}.` }];
    }
    const named = Object.hasOwn(KINDS, step.action);
    if (was.side === 'after' && was.handler === OWN_STEP_HANDLER && (step.action === was.action || !named)) {
      return [];
    }
    // An unbound action has no handler, so its name gives the step no other kind and there is no
    // binding to cite.
    return [{ path: handler !== undefined && (step.action === was.action || named) ? binding : action, message: onlyKinds(was.side) }];
  });
}

type InsertAfter = { after: string; step: Pick<Step, 'action'> };

// Why an entry of insert_after cannot name the step that it names: one before Implement takes nothing
// behind it, and a step of the row behind Implement comes in by the name of Implement alone.
function insertRefusals(workflow: Flow): (insert: InsertAfter, index: number) => Problem | undefined {
  const { readers, apart } = readersAfter(workflow);
  const before = new Set(readersBefore(workflow).map(({ step }) => step.id));
  const behind = new Set([...readers, ...apart].map(({ step }) => step.id));
  return ({ after, step: { action } }, index) => {
    const handler = boundTo(workflow, action);
    if (before.has(after) || (behind.has(after) && isOwnHandler(handler))) {
      return { path: ['insert_after', index, 'after'], message: before.has(after) ? INSERT_BEFORE : INSERT_AFTER };
    }
    return after === IMPLEMENT && action !== 'skill' && Object.hasOwn(KINDS, action) && !isOwnHandler(handler)
      ? { path: ['bindings', 'actions', action, 'handler'], message: onlyKinds('after') } : undefined;
  };
}

export type Anchor = { step: Step; siblings: Node[] };

// Takes the entries of insert_after of one file that go into the job, and puts them in their places when
// the whole file is read.
export class JobInserts {
  readonly #workflow: Flow;
  readonly #refusal: ReturnType<typeof insertRefusals>;
  readonly #following = new Map<Step, Step[]>();
  readonly #taken: Array<[InsertAfter, number]> = [];
  readonly #touched = new Set<Node[]>();

  constructor(workflow: Flow) {
    this.#workflow = workflow;
    this.#refusal = insertRefusals(workflow);
  }

  refused(insert: InsertAfter, index: number): Problem | undefined {
    return this.#refusal(insert, index);
  }

  take(anchor: Anchor, step: Step, index: number): void {
    this.#taken.push([{ after: anchor.step.id, step }, index]);
    this.#following.set(anchor.step, [...(this.#following.get(anchor.step) ?? []), step]);
    this.#touched.add(anchor.siblings);
  }

  // A step that comes in can be in one of the rows itself, and another entry can name it. Those entries
  // come back.
  place(): Problem[] {
    const arranged = placeInserts(this.#workflow, this.#following);
    for (const siblings of this.#touched) {
      siblings.splice(0, siblings.length, ...arranged(siblings));
    }
    const refusal = insertRefusals(this.#workflow);
    return this.#taken.flatMap(([insert, index]) => refusal(insert, index) ?? []);
  }
}

// Puts what one file inserts behind the steps that it names, in the order of the file and each insert
// with its own inserts behind it. following has the inserts of each step. A step of the workspace behind
// Implement goes to the end of the row that the files under this one made. It returns what gives the new
// order of some siblings, for the flow as it is before the first of them changes.
function placeInserts(workflow: Flow, following: ReadonlyMap<Step, readonly Step[]>): (siblings: readonly Node[]) => Node[] {
  const { readers, apart } = readersAfter(workflow);
  const standing = new Set<Node | undefined>([...readers, ...apart].map(({ step }) => step));
  const withInserts = (step: Step): Step[] => [step, ...(following.get(step) ?? []).flatMap(withInserts)];
  return (siblings) => {
    const placed: Node[] = [];
    let atEnd: Step[] = [];
    siblings.forEach((child, index) => {
      if (!standing.has(child)) {
        placed.push(...atEnd);
        atEnd = [];
      }
      placed.push(child);
      const inserts = isGroup(child) ? [] : following.get(child) ?? [];
      const toEnd = inserts.filter((step) => isImplement(workflow, child) && standing.has(siblings[index + 1]) && isOwnHandler(handlerOf(workflow, step)));
      placed.push(...inserts.filter((step) => !toEnd.includes(step)).flatMap(withInserts));
      atEnd.push(...toEnd.flatMap(withInserts));
    });
    return [...placed, ...atEnd];
  };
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
