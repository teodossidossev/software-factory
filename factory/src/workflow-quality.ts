// Check every delivery route against ADR 0006, "Quality floor".
// A check earns credit only if it must run. A jump out of a parallel branch can skip its siblings.
import { decisionBinding } from './workflow-decision-policy.js';
import { FLOORS, type Group, isGroup, type Node, type Predicate, type Step, type Template } from './workflow-schema.js';
import { isStockTransition, type Path } from './workflow-graph.js';

export type Floor = (typeof FLOORS)[number];
const DELIVERY_HANDLERS: ReadonlySet<string> = new Set(['commit', 'handover', 'push']);

export type FloorGap = { floor: Floor; path: Path };

export type FloorReport = {
  // The first gap per category, in FLOORS order.
  gaps: FloorGap[];
  // Checks that may run before delivery, including in a sibling of the delivery branch.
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

// Undefined means the resolved facts cannot decide the predicate.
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
  const possible = (transition: { when?: Predicate | undefined }): boolean => transition.when === undefined || evaluate(transition.when, facts) !== false;
  const jumps = new Map<number, number[]>();
  for (const transition of workflow.transitions ?? []) {
    const from = byId.get(transition.from.node);
    const to = byId.get(transition.to);
    const sourceRuns = from !== undefined && (isGroup(from.node) || live(from.node));
    // Stock command handlers preserve the floor checks. Their edges land before the MR text,
    // so they cannot bypass Design review either.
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
  // Siblings can run in either order, including across nested parallel groups.
  const siblings = (point: number): { entry: number; exit: number }[] => [...branches.values()].flatMap((children) => {
    const own = children.find((child) => child.entry <= point && point <= child.exit);
    return own === undefined ? [] : children.filter((child) => child !== own);
  });
  type Bound = { entry: number; exit: number };
  // A sibling walk stops at its exit so it cannot fall through to the check's own branch.
  // A jump outside the sibling removes that bound.
  const reach = (start: number, beside: readonly Bound[] = []): Set<number> => {
    const seen = new Set<number>();
    const walked = new Set<string>();
    const queue: { point: number; bound?: Bound }[] = [{ point: start }, ...beside.map((bound) => ({ point: bound.entry, bound }))];
    for (const { point, bound } of queue) {
      // Revisit a point without the sibling's exit bound so the walk can reach later steps.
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
  type Frame = { exit: number; lo: number; hi: number };
  // Walk every child in order for the join. Also walk each branch alone, since a jump out can
  // happen before a sibling's check. A branch walked alone cannot fall through at its exit.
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

function handlerOf(step: Step, workflow: Template): string | undefined {
  const { actions = {} } = workflow.bindings;
  return Object.hasOwn(actions, step.action) ? actions[step.action]!.handler : undefined;
}

const BEFORE_DESIGN_REVIEW: ReadonlySet<string> = new Set(['mr_text', 'last_review', 'visual', 'evidence', 'design_review', 'last_review_triage']);

// Only MR preparation can launch a Design review. If the user dismisses last-review comments,
// triage goes straight to Commit. Another MR text requires Implement or Fix after Design review.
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

// Every delivery route needs a passing Design review for all the principles and then a Commit
// before hand-over or push (ADR 0006, "Principles and proof").
export function designReviewHolds(workflow: Template, principles: readonly string[]): boolean {
  const graph = flowGraph(workflow, new Map([['design_review_due', true]]));
  if (!designReviewsStart(workflow, graph)) {
    return false;
  }
  const { executors = {} } = workflow.bindings;
  const executorOf = (step: Step) => (Object.hasOwn(executors, step.executor) ? executors[step.executor] : undefined);
  const around = (item: Placed): Placed[] => graph.placed.filter((each) => isGroup(each.node) && each.entry < item.entry && item.exit < each.exit);
  const inParallel = (item: Placed): boolean => around(item).some((each) => isGroup(each.node) && each.node.kind === 'parallel');
  // Implement and Fix can change the tree the review judged.
  const changing = graph.steps.filter((item) => graph.live(item.node) && ['implement', 'fix'].includes(handlerOf(item.node, workflow) ?? '')).map((item) => item.exit);
  // After a non-pass jump from a Design review, Commit or enclosing group, require a new pass.
  const failed = (counted: readonly Placed[]): number[] => {
    const sources = new Set(counted.flatMap((item) => [item, ...around(item)]).map((item) => item.node.id));
    return (workflow.transitions ?? []).filter((transition) => sources.has(transition.from.node) && transition.from.status !== 'pass' && graph.possible(transition))
      .flatMap((transition) => graph.byId.get(transition.to)?.entry ?? []);
  };
  // The runner starts Design review alone at the cursor, so a parallel child cannot launch it.
  const launches = (item: Placed & { node: Step }): boolean => {
    const executor = executorOf(item.node);
    return !inParallel(item) && executor?.kind === 'agent' && executor.handler === 'claude' && (item.node.session === undefined || item.node.session === 'fresh');
  };
  const reached = graph.routes(new Set());
  const designs = graph.steps.filter((item) => graph.live(item.node) && handlerOf(item.node, workflow) === 'design_review');
  // Even an extra review must be launchable or the cursor stops there.
  if (designs.some((item) => reached.has(item.entry) && !launches(item))) {
    return false;
  }
  const reviews = designs.filter((item) => graph.sure(item.node) && launches(item) && (item.node.principles === undefined || principles.every((id) => item.node.principles!.includes(id))));
  const commits = graph.steps.filter((item) => graph.sure(item.node) && !inParallel(item) && executorOf(item.node)?.kind === 'builtin' && handlerOf(item.node, workflow) === 'commit');
  const unreviewed = graph.routes(new Set(reviews.map((item) => item.entry)), [0, ...changing, ...failed(reviews)]);
  const uncommitted = graph.routes(new Set(commits.map((item) => item.entry)), [0, ...changing, ...reviews.map((item) => item.exit), ...failed(commits)]);
  // Require a reachable Commit even if there is no hand-over or push to check.
  return reviews.length > 0 && commits.some((item) => reached.has(item.entry)) && !graph.delivery.some((item) => unreviewed.has(item.entry) || (handlerOf(item.node, workflow) !== 'commit' && uncommitted.has(item.entry)));
}

// Require e2e only when the workspace has an e2e command.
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
