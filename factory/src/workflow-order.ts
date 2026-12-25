// Whether a job on the workflow engine can go through a workflow in the order that its settings files
// give it (orderProblems): src/workflow-snapshot.ts asks for it at a claim, at Preview and Save of the
// Workflow page and in sf workflow validate, so a file that no job can finish is refused before a job
// costs anything. Pure: it reads the settled workflow of each layer, the template's own first, and the
// facts of the quality floor.
//
// The engine runs the classic continuation after each step and knows there only some handlers; any other
// stops the job (workflow_route_unsupported, the #route of src/execution/workflow-dispatch-steps.ts).
// AFTER repeats those lists for a step that passed: each `expect` in src/execution/, with the steps that a
// gate passes through by itself (stepRan, src/execution/workflow-gate-reads.ts). The engine's lists stay
// where they are and judge the running job; a new place in the engine needs its row here. The lists after
// findings or a failed check hold fix alone and are not judged here.
//
// The walk is the way of a job in which every step passes. A sequential group is its children in order; a
// parallel group is one place that all its children share, whether they are on or not, as the engine
// judges it. A step on its own counts when it surely runs, is out when it surely does not, and is open when
// only the job knows (its when turns on a fact that is not known yet). A step that counts must be allowed
// after the last one that counted or after an open one since; an open step is never refused.
import { isDeepStrictEqual } from 'node:util';
import { type Conditions, evaluatePredicate, own, type Truth } from './workflow-conditions.js';
import type { Path } from './workflow-graph.js';
import { isGroup, type Node, type Step, type Template } from './workflow-schema.js';

// A problem at a path of the settled workflow. Its message holds a step's ID and no other value of a file.
export type OrderProblem = { path: Path; message: string };

// What a step that a person answers counts as, whatever its action: the job stops at it.
const PERSON = 'review_stop';

const REVIEWS = ['claude_review', 'codex_gate'];
const AFTER_CLEAN = ['clean', 'simplify', 'tests', 'e2e', 'mr_text'];
const AFTER_CHECKS = ['dashboard_screenshots', 'mr_text'];
const AFTER_CAPTURE = ['design_review', 'evidence', 'last_review_triage', 'commit'];
const AFTER_MR_TEXT = ['last_review', 'visual', ...AFTER_CAPTURE];
const AT_START = ['implement'];
// The handlers that may come after a step that passed, by its handler; none after one that is not here.
const AFTER: Readonly<Record<string, readonly string[]>> = {
  implement: ['skill', ...REVIEWS],
  fix: ['skill', ...REVIEWS],
  skill: REVIEWS,
  claude_review: ['clean'],
  codex_gate: ['clean'],
  clean: AFTER_CLEAN,
  simplify: AFTER_CLEAN,
  tests: AFTER_CHECKS,
  e2e: AFTER_CHECKS,
  dashboard_screenshots: ['mr_text'],
  mr_text: AFTER_MR_TEXT,
  visual: AFTER_CAPTURE,
  commit: ['handover'],
};
// The handlers between the merge request's text and the commit that a gate passes through by itself: the
// step before one still decides what comes after it. A gate also passes through clean and simplify, whose
// lists are the same, so they stand in AFTER.
const PASSED_THROUGH: ReadonlySet<string> = new Set(['last_review', 'design_review', 'evidence', 'last_review_triage']);
const after = (handler: string): readonly string[] => (PASSED_THROUGH.has(handler) ? AFTER_MR_TEXT : own(AFTER, handler) ?? []);

// What to write instead of an added step, by its handler; LEAVE_OUT for every other one.
const LEAVE_OUT = 'leave this step out.';
const LAST_REVIEW = 'to have the finished change read once more, name the skill at steps.last_review.skills.';
const OWN_CHECK = 'a job runs only the workspace\'s own commands, so put this check into test_command in workspaces.json.';
const INSTEAD: Readonly<Record<string, string>> = {
  claude_review: LAST_REVIEW,
  codex_gate: LAST_REVIEW,
  last_review: LAST_REVIEW,
  tests: OWN_CHECK,
  e2e: OWN_CHECK,
  implement: 'to give the Implementer a skill, name it at steps.implement.skills.',
  fix: 'what a review finds goes to the step fix by itself, so leave this step out.',
  [PERSON]: 'a job asks a person only where it stops and at the hand-over, so leave this step out; to be asked before the start, write planning.approval.mode: required.',
  simplify: 'to change how a job simplifies, set the fields of steps.simplify.',
  design_review: 'write after: mr_text.',
  visual: 'write after: last_review.',
};

// A step of the walk: its path, its handler and, for a step of the template, the step and the handler
// that the template gives it.
type Placed = { step: Step; path: Path; handler: string; was?: { step: Step; handler: string } | undefined };
// One place of the walk: a step on its own, or the steps of a parallel group.
type Place = { group: boolean; steps: Placed[] };
// Where the walk stands: the steps that counted last, or an open one, and what may come after them.
type Standing = { steps: readonly Placed[]; next: readonly string[] };

// A step's handler by the workflow's bindings; PERSON where its executor is a person.
function handlerOf({ bindings: { executors = {}, actions = {} } }: Template, step: Step): string {
  return own(executors, step.executor)?.kind === 'human' ? PERSON : own(actions, step.action)?.handler ?? '';
}

// The flow's places in order.
function placesOf(workflow: Template, template: ReadonlyMap<string, { step: Step; handler: string }>): Place[] {
  const places: Place[] = [];
  const visit = (node: Node, path: Path, group?: Place): void => {
    if (!isGroup(node)) {
      const placed: Placed = { step: node, path, handler: handlerOf(workflow, node), was: template.get(node.id) };
      if (group === undefined) {
        places.push({ group: false, steps: [placed] });
      } else {
        group.steps.push(placed);
      }
      return;
    }
    const shared = group ?? (node.kind === 'parallel' ? { group: true, steps: [] } : undefined);
    if (shared !== undefined && shared !== group) {
      places.push(shared);
    }
    node.children.forEach((child, index) => visit(child, [...path, 'children', index], shared));
  };
  visit(workflow.flow, ['flow']);
  return places.filter(({ steps }) => steps.length > 0);
}

// Whether a settings file added the step, or gave a step of the template another handler: such a step is
// at fault itself where it cannot stand, and where the step after it cannot. An action of another name
// with the template's handler runs as the template's does.
const isOwn = ({ handler, was }: Placed): boolean => was?.handler !== handler;
const otherWhen = ({ step, was }: Placed): boolean => was !== undefined && !isDeepStrictEqual(step.when, was.step.when);

// The problems of the settled workflow's order, in the order of the flow and one for each place of a file;
// none when a job can go through it. layers: the settled workflow of each layer, the template's own first
// and the one judged last; facts: the quality floor's of the one judged, here as they are after a step that
// passed (the review not for the user to do, no Fix due). A fact that is not among them only the job knows.
export function orderProblems(layers: readonly Template[], facts: ReadonlyMap<string, boolean>): OrderProblem[] {
  const workflow = layers.at(-1)!;
  // Each layer's steps by ID.
  const stepsOf = layers.map((layer) => new Map(placesOf(layer, new Map()).flatMap(({ steps }) => steps).map(({ step, handler }) => [step.id, { step, handler }])));
  const known: Conditions = { facts: { ...Object.fromEntries(facts), review_enabled: true, fix_due: false }, results: {} };
  const runs = ({ enabled, when }: Step): Truth => enabled !== false && (when === undefined || evaluatePredicate(when, known));
  const places = placesOf(workflow, stepsOf[0]!);
  // Each problem with the step that it names, as the walk finds them: a step's fault may show only later.
  const found: Array<OrderProblem & { at: Placed }> = [];
  // The place that counted last, the open steps since, and the steps of the template since that another
  // when of a settings file leaves out.
  let last: Standing = { steps: [], next: AT_START };
  let open: Standing[] = [];
  let skipped: Placed[] = [];
  const fits = (handler: string): boolean => [last, ...open].some(({ next }) => next.includes(handler));

  // Where a settings file gave the step what it runs, by the layer that did and the one before it: the
  // step's action where that layer named it, else what the layer bound differently, the action's handler or
  // executor or the kind of the executor.
  const actionPath = ({ step, path, handler }: Placed): Path => {
    const before = stepsOf.findLastIndex((steps) => {
      const at = steps.get(step.id);
      return at?.step.action !== step.action || at.handler !== handler;
    });
    if (stepsOf[before]?.get(step.id)?.step.action !== step.action) {
      return [...path, 'action'];
    }
    const [now, then] = [layers[before + 1]!, layers[before]!].map(({ bindings }) => own(bindings.actions ?? {}, step.action));
    return now?.handler !== then?.handler ? ['bindings', 'actions', step.action, 'handler']
      : now?.executor !== then?.executor ? ['bindings', 'actions', step.action, 'executor'] : ['bindings', 'executors', step.executor, 'kind'];
  };
  // An added step is told what to write instead where its own action is at fault; at a binding, which a later
  // file wrote for a step that it did not add, that binding is what to leave out, as for a step of the template.
  const atAction = (placed: Placed): OrderProblem & { at: Placed } => {
    const path = actionPath(placed);
    const { was, step: { id }, handler } = placed;
    return { at: placed, path, message: was === undefined && path[0] !== 'bindings' ? `No job can run the step ${id} here: ${own(INSTEAD, handler) ?? LEAVE_OUT}` : `No job can run the step ${id} with this action: leave its action out.` };
  };
  // The step of the template whose changed when is why a step cannot stand: the one left out that it may
  // follow, else the step itself, which would not run here as the template has it, else the first left out.
  const whenAtFault = (placed: Placed, group: boolean): Placed | undefined =>
    skipped.find(({ handler }) => after(handler).includes(placed.handler)) ?? (!group && otherWhen(placed) ? placed : skipped[0]);

  for (const { group, steps } of places) {
    const [first] = steps as [Placed, ...Placed[]];
    const truth = group || runs(first.step);
    if (truth === false) {
      if (first.step.enabled !== false && otherWhen(first)) {
        skipped.push(first);
      }
      continue;
    }
    if (truth === undefined) {
      if (fits(first.handler) && !PASSED_THROUGH.has(first.handler)) {
        open.push({ steps, next: after(first.handler) });
      }
      continue;
    }
    const misfits = steps.filter(({ handler }) => !fits(handler));
    found.push(...misfits.filter(isOwn).map(atAction));
    // A step that nobody gave another handler: what a settings file did before it or to its when is at fault.
    const blamed = misfits.find((placed) => !isOwn(placed));
    const culprit = blamed === undefined ? undefined : last.steps.find(isOwn);
    const conditional = blamed === undefined || culprit !== undefined ? undefined : whenAtFault(blamed, group);
    if (culprit !== undefined) {
      found.push(atAction(culprit));
    } else if (conditional !== undefined) {
      found.push({ at: conditional, path: [...conditional.path, 'when'], message: `A job needs the step ${conditional.step.id} as the template has it: leave its when out.` });
    } else if (blamed !== undefined) {
      found.push({ at: blamed, path: blamed.path, message: `No job can run the step ${blamed.step.id} here.` });
    }
    // The walk goes on so that one fault gives one line. A step refused for what a settings file made of it
    // stands as the template has it, where that may stand: what follows it is right then.
    const refusedOwn = (placed: Placed): boolean => misfits.includes(placed) && isOwn(placed);
    const standsAs = (placed: Placed): string => (refusedOwn(placed) && placed.was !== undefined ? placed.was.handler : placed.handler);
    const handler = standsAs(first);
    if (!group && !fits(handler) && (isOwn(first) || (culprit === undefined && (conditional ?? first) === first))) {
      continue; // refused at its own place: passed over
    }
    if (!group && fits(handler) && PASSED_THROUGH.has(handler)) {
      // The step before it still decides: of the places it may have come from, those that let it come.
      const lets = ({ next }: Standing): boolean => next.includes(handler);
      last = lets(last) ? last : { ...last, next: [] };
      open = open.filter(lets);
      continue;
    }
    // Every child of a group must let the next step come.
    const nexts = steps.map((placed) => after(standsAs(placed)));
    last = { steps: steps.filter((placed) => !refusedOwn(placed)), next: nexts[0]!.filter((each) => nexts.every((next) => next.includes(each))) };
    open = [];
    skipped = [];
  }
  // One place at fault for several steps, a binding that they share, is one problem: the first step's.
  return places.flatMap(({ steps }) => steps).flatMap((placed) => found.filter(({ at }) => at === placed))
    .filter(({ path }, index, all) => all.findIndex((other) => isDeepStrictEqual(other.path, path)) === index)
    .map(({ path, message }) => ({ path, message }));
}
