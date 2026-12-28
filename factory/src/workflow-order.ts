// Check the order of handlers on passing routes in a settled workflow.
// Match the runtime's expect lists and the handlers its gate runs before resuming the route.
import { isDeepStrictEqual } from 'node:util';
import { type Conditions, evaluatePredicate, own, type Truth } from './workflow-conditions.js';
import { ownSequence, type Path } from './workflow-graph.js';
import { readersBefore } from './workflow-readers.js';
import { isGroup, type Node, OWN_HANDLERS, type Step, type Template } from './workflow-schema.js';

// Messages identify the step without quoting setting values.
export type OrderProblem = { path: Path; message: string };

const PERSON = 'review_stop';

const REVIEWS = ['claude_review', 'codex_gate'];
const AFTER_CLEAN = ['clean', 'simplify', 'tests', 'e2e', 'mr_text'];
const AFTER_CHECKS = ['dashboard_screenshots', 'mr_text'];
const AFTER_CAPTURE = ['design_review', 'evidence', 'last_review_triage', 'commit'];
const AFTER_MR_TEXT = ['last_review', 'visual', ...AFTER_CAPTURE];
const AT_START = ['implement'];
// The workspace's own steps between Implement and the reviews, of every kind.
const AFTER_IMPLEMENT = [...OWN_HANDLERS, ...REVIEWS];
const AFTER: Readonly<Record<string, readonly string[]>> = {
  implement: AFTER_IMPLEMENT,
  fix: ['skill', ...REVIEWS],
  ...Object.fromEntries(OWN_HANDLERS.map((handler) => [handler, AFTER_IMPLEMENT])),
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
// At a pass-through step, the preceding handler's allowed successors remain in effect.
const PASSED_THROUGH: ReadonlySet<string> = new Set(['last_review', 'design_review', 'evidence', 'last_review_triage']);
const after = (handler: string): readonly string[] => (PASSED_THROUGH.has(handler) ? AFTER_MR_TEXT : own(AFTER, handler) ?? []);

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

type Placed = { step: Step; path: Path; handler: string; was?: { step: Step; handler: string } | undefined };
// A parallel group counts as one place, including disabled children.
type Place = { group: boolean; steps: Placed[] };
type Standing = { steps: readonly Placed[]; next: readonly string[] };

function handlerOf({ bindings: { executors = {}, actions = {} } }: Template, step: Step): string {
  return own(executors, step.executor)?.kind === 'human' ? PERSON : own(actions, step.action)?.handler ?? '';
}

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

// Another alias for the same handler preserves the template's route. A changed handler can be
// blamed for its own position or for blocking the next step.
const isOwn = ({ handler, was }: Placed): boolean => was?.handler !== handler;
const otherWhen = ({ step, was }: Placed): boolean => was !== undefined && !isDeepStrictEqual(step.when, was.step.when);

// Pass settled layers from template to final workflow to locate the source of each fault.
// Outside parallel groups, an unknown condition leaves a step optional for the order check.
export function orderProblems(layers: readonly Template[], facts: ReadonlyMap<string, boolean>): OrderProblem[] {
  const workflow = layers.at(-1)!;
  // One walk runs the workspace's own steps in the order they have.
  if (ownSequence(workflow)) return [];
  const stepsOf = layers.map((layer) => new Map(placesOf(layer, new Map()).flatMap(({ steps }) => steps).map(({ step, handler }) => [step.id, { step, handler }])));
  const known: Conditions = { facts: { ...Object.fromEntries(facts), review_enabled: true, fix_due: false }, results: {} };
  const runs = ({ enabled, when }: Step): Truth => enabled !== false && (when === undefined || evaluatePredicate(when, known));
  const places = placesOf(workflow, stepsOf[0]!);
  const found: Array<OrderProblem & { at: Placed }> = [];
  // Track skipped template steps whose changed conditions may explain a later error.
  let last: Standing = { steps: [], next: AT_START };
  let open: Standing[] = [];
  let skipped: Placed[] = [];
  const fits = (handler: string): boolean => [last, ...open].some(({ next }) => next.includes(handler));

  // Cite the binding when it changed the step's handler without changing its action name.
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
  const atAction = (placed: Placed): OrderProblem & { at: Placed } => {
    const path = actionPath(placed);
    const { was, step: { id }, handler } = placed;
    return { at: placed, path, message: was === undefined && path[0] !== 'bindings' ? `No job can run the step ${id} here: ${own(INSTEAD, handler) ?? LEAVE_OUT}` : `No job can run the step ${id} with this action: leave its action out.` };
  };
  // Prefer blaming a skipped step that would allow this handler, then this step's own condition.
  const whenAtFault = (placed: Placed, group: boolean): Placed | undefined =>
    skipped.find(({ handler }) => after(handler).includes(placed.handler)) ?? (!group && otherWhen(placed) ? placed : skipped[0]);

  // The way from the entry to Implement leads through its readers, so they change nothing for the rest.
  const readers = new Set(readersBefore(workflow).map(({ step }) => step));

  for (const { group, steps } of places) {
    const [first] = steps as [Placed, ...Placed[]];
    if (readers.has(first.step)) {
      continue;
    }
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
    // Use the template handler for a refused override so its successors can be checked in context.
    const refusedOwn = (placed: Placed): boolean => misfits.includes(placed) && isOwn(placed);
    const standsAs = (placed: Placed): string => (refusedOwn(placed) && placed.was !== undefined ? placed.was.handler : placed.handler);
    const handler = standsAs(first);
    if (!group && !fits(handler) && (isOwn(first) || (culprit === undefined && (conditional ?? first) === first))) {
      continue;
    }
    if (!group && fits(handler) && PASSED_THROUGH.has(handler)) {
      // Keep only the predecessors that could reach this pass-through step.
      const lets = ({ next }: Standing): boolean => next.includes(handler);
      last = lets(last) ? last : { ...last, next: [] };
      open = open.filter(lets);
      continue;
    }
    // A parallel successor must be allowed after every child.
    const nexts = steps.map((placed) => after(standsAs(placed)));
    last = { steps: steps.filter((placed) => !refusedOwn(placed)), next: nexts[0]!.filter((each) => nexts.every((next) => next.includes(each))) };
    open = [];
    skipped = [];
  }
  // When several steps share a fault at one path, report the first in flow order.
  return places.flatMap(({ steps }) => steps).flatMap((placed) => found.filter(({ at }) => at === placed))
    .filter(({ path }, index, all) => all.findIndex((other) => isDeepStrictEqual(other.path, path)) === index)
    .map(({ path, message }) => ({ path, message }));
}
