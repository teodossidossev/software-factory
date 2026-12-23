// The quality floor of an effective workflow (ADR 0006): every route to a delivery step (one whose
// action's handler is commit, handover or push) runs the tests, the e2e specs when the workspace
// has an e2e command, at least one review and the evidence check. A step counts for a category only
// when it is marked with that floor and fits it:
//   tests, e2e  a command step bound solely to the registry's test_command or e2e_command setting;
//   review      a claude_review or last_review handler run by a Claude executor, or a codex_gate
//               handler run by a Codex executor;
//   evidence    the builtin evidence handler.
// and only where it surely runs: not disabled, and its `when` true under the facts resolved for
// the job (a fact left unresolved may skip it; a result predicate always may).
//
// Routes follow the flow's graph as src/workflow-graph.ts numbers it: every node has an entry and
// an exit point in depth-first child order, control moves from each point to the next (so a
// sequence runs its children in order and a parallel group, joined only when all pass, runs every
// child), and each transition jumps from its source's exit to its destination's entry. A branch of
// a parallel group may also run alone up to a jump out of it, its siblings' checks not counted. A
// route
// misses a category when it reaches a delivery step's entry without passing the entry of a step
// that counts for it. A transition whose `when` the facts make false is no route, nor is one from a
// step that never runs.
//
// A claim with an unwaived review principle also needs its Design review and the commit after it on
// every such route (designReviewHolds).
import { decisionBinding } from './workflow-decision-policy.js';
import { FLOORS, type Group, isGroup, type Node, type Predicate, type Step, type Template } from './workflow-schema.js';
import { isStockTransition, type Path } from './workflow-graph.js';

export type Floor = (typeof FLOORS)[number];
const DELIVERY_HANDLERS: ReadonlySet<string> = new Set(['commit', 'handover', 'push']);

// A category a route misses, at the delivery step it reaches.
export type FloorGap = { floor: Floor; path: Path };

export type FloorReport = {
  // Each category missed, once, in FLOORS order; none when the floor holds.
  gaps: FloorGap[];
  // The IDs of the steps that fit each category, are not disabled or ruled out by the facts and lie
  // on a route from the flow's entry to a delivery step: the checks that can run before delivery,
  // one in a parallel branch beside a delivery step's included.
  eligible: Record<Floor, string[]>;
};

type Placed = { node: Node; path: Path; entry: number; exit: number };

function place(flow: Group): Placed[] {
  const placed: Placed[] = [];
  let counter = 0;
  const visit = (node: Node, path: Path): void => {
    const item: Placed = { node, path, entry: counter++, exit: 0 };
    placed.push(item);
    if (isGroup(node)) {
      node.children.forEach((child, index) => visit(child, [...path, 'children', index]));
    }
    item.exit = counter++;
  };
  visit(flow, ['flow']);
  return placed;
}

// A predicate under the resolved facts: true, false, or undefined when it turns on what is not
// resolved (Kleene's three values).
function evaluate(predicate: Predicate, facts: ReadonlyMap<string, boolean>): boolean | undefined {
  if ('fact' in predicate) {
    const value = facts.get(predicate.fact);
    return value === undefined ? undefined : value === predicate.equals;
  }
  if ('result' in predicate) {
    return undefined;
  }
  if ('not' in predicate) {
    const inner = evaluate(predicate.not, facts);
    return inner === undefined ? undefined : !inner;
  }
  const values = ('all' in predicate ? predicate.all : predicate.any).map((inner) => evaluate(inner, facts));
  const decisive = 'all' in predicate ? false : true;
  return values.includes(decisive) ? decisive : values.includes(undefined) ? undefined : !decisive;
}

// The category a step fits, by its floor mark and its bindings; undefined when it fits none.
function fits(step: Step, workflow: Template): Floor | undefined {
  const { executors = {}, actions = {}, commands = {} } = workflow.bindings;
  const executor = Object.hasOwn(executors, step.executor) ? executors[step.executor] : undefined;
  const action = Object.hasOwn(actions, step.action) ? actions[step.action] : undefined;
  if (step.floor === undefined || executor === undefined || action === undefined) {
    return undefined;
  }
  switch (step.floor) {
    case 'tests':
    case 'e2e': {
      const command = step.command !== undefined && Object.hasOwn(commands, step.command) ? commands[step.command] : undefined;
      const setting = step.floor === 'tests' ? 'test_command' : 'e2e_command';
      return executor.kind === 'command' && command !== undefined && 'setting' in command && command.setting === setting ? step.floor : undefined;
    }
    case 'review': {
      const claude = executor.kind === 'agent' && executor.handler === 'claude' && (action.handler === 'claude_review' || action.handler === 'last_review');
      const codex = executor.kind === 'agent' && executor.handler === 'codex' && action.handler === 'codex_gate';
      return claude || codex ? 'review' : undefined;
    }
    case 'evidence':
      return executor.kind === 'builtin' && action.handler === 'evidence' ? 'evidence' : undefined;
  }
}

// The workflow's flow as routes walk it under the resolved facts (the file's header).
function flowGraph(workflow: Template, facts: ReadonlyMap<string, boolean>) {
  const placed = place(workflow.flow);
  const end = placed.length * 2;
  const byId = new Map<string, Placed>();
  for (const item of placed) {
    if (!byId.has(item.node.id)) {
      byId.set(item.node.id, item);
    }
  }
  const live = (step: Step): boolean => step.enabled !== false && (step.when === undefined || evaluate(step.when, facts) !== false);
  const sure = (step: Step): boolean => step.enabled !== false && (step.when === undefined || evaluate(step.when, facts) === true);
  // Every jump that may happen: none whose `when` the facts rule out, nor from a step that never
  // runs (disabled, or its `when` ruled out). A stock command edge (classic.yaml's, isStockTransition)
  // is no route of its own: the user's command reaches it only through its classic handler, whose
  // guarded MR preparation (MrPart.prepareMr) and evidence check keep the floor. None leads past the
  // MR text, so none skips a Design review, which comes after it (designReviewsStart).
  const possible = (transition: { when?: Predicate | undefined }): boolean => transition.when === undefined || evaluate(transition.when, facts) !== false;
  const jumps = new Map<number, number[]>();
  for (const transition of workflow.transitions ?? []) {
    const from = byId.get(transition.from.node);
    const to = byId.get(transition.to);
    const sourceRuns = from !== undefined && (isGroup(from.node) || live(from.node));
    if (isStockTransition(workflow.id, transition)) {
      continue;
    }
    if (sourceRuns && to !== undefined && possible(transition)) {
      jumps.set(from.exit, [...(jumps.get(from.exit) ?? []), to.entry]);
    }
  }
  const byNode = new Map<Node, Placed>(placed.map((item) => [item.node, item]));
  const branches = new Map<number, { exit: number; lo: number; hi: number; entry: number }[]>();
  for (const item of placed) {
    if (isGroup(item.node) && item.node.kind === 'parallel') {
      branches.set(item.entry, item.node.children.map((child) => ({ entry: byNode.get(child)!.entry, exit: byNode.get(child)!.exit, lo: item.entry, hi: item.exit })));
    }
  }
  // The branches that run beside the one holding point, in every parallel group around it: they
  // may start before or after it, whatever their declared order.
  const siblings = (point: number): { entry: number; exit: number }[] => [...branches.values()].flatMap((children) => {
    const own = children.find((child) => child.entry <= point && point <= child.exit);
    return own === undefined ? [] : children.filter((child) => child !== own);
  });
  // The points that can come after start in the flow's order and by jumps; with beside, also those
  // of each branch beside start's own (a check's siblings, computed once by the caller), each walked
  // from its entry and not past its exit into a following sibling (a jump that stays inside the
  // sibling keeps that bound, one that leaves it walks free), so the check's own branch is never
  // entered again from a sibling (where a check can run before a delivery step).
  type Bound = { entry: number; exit: number };
  const reach = (start: number, beside: readonly Bound[] = []): Set<number> => {
    const seen = new Set<number>();
    const walked = new Set<string>();
    const queue: { point: number; bound?: Bound }[] = [{ point: start }, ...beside.map((bound) => ({ point: bound.entry, bound }))];
    for (const { point, bound } of queue) {
      // A point walked within a sibling is walked again unbounded when a free walk reaches it.
      const key = `${point}|${bound?.exit ?? ''}`;
      if (walked.has(key)) {
        continue;
      }
      walked.add(key);
      seen.add(point);
      const kept = (target: number): { bound?: Bound } => (bound !== undefined && bound.entry <= target && target <= bound.exit ? { bound } : {});
      queue.push(...(point + 1 < end && point !== bound?.exit ? [{ point: point + 1, ...kept(point + 1) }] : []), ...(jumps.get(point) ?? []).map((target) => ({ point: target, ...kept(target) })));
    }
    return seen;
  };
  // The points a route reaches without entering a blocked one, where a parallel group's branch may
  // also run on its own: from the group's entry a route may enter any child alone, confined to it
  // (its exit does not lead on to the next sibling) until a jump leaves the group. So a jump out of
  // one branch never counts its siblings' checks, which may not have run yet; the join, reached
  // through every child in turn, counts them all.
  type Frame = { exit: number; lo: number; hi: number };
  // starts: where the routes begin, the flow's entry by default.
  const routes = (blocked: ReadonlySet<number>, starts: readonly number[] = [0]): Set<number> => {
    const reached = new Set<number>();
    const seen = new Set<string>();
    const queue: { point: number; frames: Frame[] }[] = starts.map((point) => ({ point, frames: [] }));
    for (const { point, frames } of queue) {
      const key = `${point}|${frames.map((frame) => frame.exit).join(',')}`;
      if (seen.has(key) || blocked.has(point)) {
        continue;
      }
      seen.add(key);
      reached.add(point);
      if (point + 1 < end && frames.at(-1)?.exit !== point) {
        queue.push({ point: point + 1, frames });
      }
      for (const branch of branches.get(point) ?? []) {
        queue.push({ point: branch.entry, frames: [...frames, branch] });
      }
      for (const target of jumps.get(point) ?? []) {
        queue.push({ point: target, frames: frames.filter((frame) => frame.lo < target && target < frame.hi) });
      }
    }
    return reached;
  };
  const steps = placed.filter((item) => !isGroup(item.node)) as (Placed & { node: Step })[];
  const delivery = steps.filter((item) => DELIVERY_HANDLERS.has(handlerOf(item.node, workflow) ?? '') && live(item.node));
  return { placed, byId, steps, delivery, live, sure, possible, siblings, reach, routes };
}

// The handler a step's action is bound to; undefined for an unbound action.
function handlerOf(step: Step, workflow: Template): string | undefined {
  const { actions = {} } = workflow.bindings;
  return Object.hasOwn(actions, step.action) ? actions[step.action]!.handler : undefined;
}

// The steps MR preparation goes on from to a Design review: its gates after the MR text and after the
// last review, evidence and triage that follow it are the ones that start one. No other step's gate does.
const BEFORE_DESIGN_REVIEW: ReadonlySet<string> = new Set(['mr_text', 'last_review', 'visual', 'evidence', 'design_review', 'last_review_triage']);

// Whether MR preparation can start every Design review that may run where the flow puts it: reached only
// past an MR text that surely runs, with nothing but BEFORE_DESIGN_REVIEW's steps between (the triage not
// where its comments are the user's to answer: a dismissal goes on to the commit alone), and leading to
// no other MR text but through an Implementer step. A review elsewhere stops the job at its gate, so it
// is refused even beside one in its place.
function designReviewsStart(workflow: Template, { steps, live, sure, routes }: ReturnType<typeof flowGraph>): boolean {
  const at = (...handlers: string[]) => steps.filter((item) => live(item.node) && handlers.includes(handlerOf(item.node, workflow) ?? ''));
  const asked = decisionBinding(workflow, 'last_review_comments') !== undefined ? at('last_review_triage') : [];
  const elsewhere = [...steps.filter((item) => live(item.node) && !BEFORE_DESIGN_REVIEW.has(handlerOf(item.node, workflow) ?? '')), ...asked];
  const texts = at('mr_text');
  const reviews = at('design_review');
  const early = routes(new Set(texts.filter((item) => sure(item.node)).map((item) => item.entry)), [0, ...elsewhere.map((item) => item.exit)]);
  const again = routes(new Set(at('implement', 'fix').map((item) => item.entry)), reviews.map((item) => item.exit));
  return !reviews.some((item) => early.has(item.entry)) && !texts.some((item) => again.has(item.entry));
}

// Whether the flow delivers (a commit that counts is reached from its entry), every route to a
// delivery step passes a Design review of each of these principles, and every route to a hand-over or
// a push passes the commit after it. A flow without such a commit is no proof of anything: MR
// preparation delivers whatever the flow declares. A review counts only where it surely runs with no
// fact but design_review_due resolved, on a Claude executor with its own handler, in a fresh session
// (the default; its launch takes no other), outside every parallel group (the runtime runs it alone at
// the cursor), and for all the principles: a step that names its principles must name each of these.
// Every review a route reaches, one that does not count too, must be of that executor and session, outside
// every parallel group, and where MR preparation can start it (designReviewsStart): one that cannot be
// launched stops the job before the review that counts. A commit counts only as
// the builtin one that surely runs. Routes begin at the flow's entry, after each Implementer step (it
// changes the tree a review judged) and, past a review or a commit, wherever a result of it (or of a
// group around it) other than a pass leads by a transition the resolved fact does not rule out, so a
// failed one never falls through to a delivery.
export function designReviewHolds(workflow: Template, principles: readonly string[]): boolean {
  const graph = flowGraph(workflow, new Map([['design_review_due', true]]));
  if (!designReviewsStart(workflow, graph)) {
    return false;
  }
  const { executors = {} } = workflow.bindings;
  const executorOf = (step: Step) => (Object.hasOwn(executors, step.executor) ? executors[step.executor] : undefined);
  const around = (item: Placed): Placed[] => graph.placed.filter((each) => isGroup(each.node) && each.entry < item.entry && item.exit < each.exit);
  const inParallel = (item: Placed): boolean => around(item).some((each) => isGroup(each.node) && each.node.kind === 'parallel');
  const changing = graph.steps.filter((item) => graph.live(item.node) && ['implement', 'fix'].includes(handlerOf(item.node, workflow) ?? '')).map((item) => item.exit);
  const failed = (counted: readonly Placed[]): number[] => {
    const sources = new Set(counted.flatMap((item) => [item, ...around(item)]).map((item) => item.node.id));
    return (workflow.transitions ?? []).filter((transition) => sources.has(transition.from.node) && transition.from.status !== 'pass' && graph.possible(transition))
      .flatMap((transition) => graph.byId.get(transition.to)?.entry ?? []);
  };
  const launches = (item: Placed & { node: Step }): boolean => {
    const executor = executorOf(item.node);
    return !inParallel(item) && executor?.kind === 'agent' && executor.handler === 'claude' && (item.node.session === undefined || item.node.session === 'fresh');
  };
  const reached = graph.routes(new Set());
  const designs = graph.steps.filter((item) => graph.live(item.node) && handlerOf(item.node, workflow) === 'design_review');
  if (designs.some((item) => reached.has(item.entry) && !launches(item))) {
    return false;
  }
  const reviews = designs.filter((item) => graph.sure(item.node) && launches(item) && (item.node.principles === undefined || principles.every((id) => item.node.principles!.includes(id))));
  const commits = graph.steps.filter((item) => graph.sure(item.node) && !inParallel(item) && executorOf(item.node)?.kind === 'builtin' && handlerOf(item.node, workflow) === 'commit');
  const unreviewed = graph.routes(new Set(reviews.map((item) => item.entry)), [0, ...changing, ...failed(reviews)]);
  const uncommitted = graph.routes(new Set(commits.map((item) => item.entry)), [0, ...changing, ...reviews.map((item) => item.exit), ...failed(commits)]);
  return reviews.length > 0 && commits.some((item) => reached.has(item.entry)) && !graph.delivery.some((item) => unreviewed.has(item.entry) || (handlerOf(item.node, workflow) !== 'commit' && uncommitted.has(item.entry)));
}

// The workflow's floor under the resolved facts; e2e: whether the workspace has an e2e command
// (without one, no route needs e2e specs).
export function validateQualityFloor(workflow: Template, facts: ReadonlyMap<string, boolean>, e2e: boolean): FloorReport {
  const { steps, delivery, live, sure, siblings, reach, routes } = flowGraph(workflow, facts);
  const gaps: FloorGap[] = [];
  const eligible: Record<Floor, string[]> = { tests: [], e2e: [], review: [], evidence: [] };
  const fromEntry = reach(0);
  for (const floor of FLOORS) {
    const counted = steps.filter((item) => fits(item.node, workflow) === floor);
    for (const item of counted) {
      const after = reach(item.exit, siblings(item.entry));
      if (live(item.node) && fromEntry.has(item.entry) && delivery.some((target) => after.has(target.entry))) {
        eligible[floor].push(item.node.id);
      }
    }
    if (floor === 'e2e' && !e2e) {
      continue;
    }
    const open = routes(new Set(counted.filter((item) => sure(item.node)).map((item) => item.entry)));
    const missed = delivery.find((target) => open.has(target.entry));
    if (missed !== undefined) {
      gaps.push({ floor, path: missed.path });
    }
  }
  return { gaps, eligible };
}
