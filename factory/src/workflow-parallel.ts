// The parallel groups of an effective workflow (src/workflow.ts): the plan of a group's entry,
// its join once every planned child settled, and the routing there. Pure, as the sequential
// evaluator (src/workflow-evaluator.ts) whose edge selection, cap checks and cost stops the join
// shares. Nothing in production calls it yet; attempt ids, their persistence and the execution
// of the children are the caller's.
//
// Entry: the group's direct children eligible at entry, frozen in declaration order (a step by
// its enabled and when, a sequential group when it has an eligible descendant, a parallel group
// always; src/workflow-conditions.ts). The caller gives each planned child one current attempt
// and evaluates each child within its branch (evaluateSequential with the child's ID, a nested
// group by its own join); settleBranch turns that decision into the child's result, with the
// findings of the branch's latest settled descendants.
//
// Join: a completion counts when it names the plan's group attempt and a planned child with its
// current attempt; any other is stale or foreign and ignored, and a child given a new attempt
// loses its earlier completion with its descendants. The latest counting completion per child
// stands. Until every planned child has one, the group is pending (the rest in plan order, after
// a failure too). Then the joined result, under the group's ID and attempt: the worst status
// (needs_human, fail, findings, pass; an empty group passes) and the children's findings in
// declaration order, each exact finding once.
//
// Routing at the join: a joined needs_human stops (result_needs_human). Else the group's own
// edges and the edges its subtree defers to it, together in the workflow's order: an edge whose
// source lies in one or more parallel groups and whose destination lies outside them waits for
// the join of the outermost of those groups. Each edge reads its own source's accepted result;
// the conditions read the accepted results of the subtree (not the context's for those nodes)
// and the joined result under the group's ID. Without an edge, blocking findings or a failure
// stop (unhandled_result) and a pass advances by the sequential order, which inside another
// group's branch ends at that branch's end (to: null). A command edge (src/workflow-evaluator.ts's
// isCommandEdge) is passed over here as in every result routing: only evaluateCommand takes one,
// at the group's attempt with the joined result. The join is no attempt: a provider limit
// in the context is a child's, waited for within its branch, and the join does not read it.
import type { ResultFinding } from './review-results.js';
import type { EffectiveWorkflow } from './workflow.js';
import { isBlocking, SKIPPED } from './workflow-conditions.js';
import {
  type EdgeCandidate, resolveNode, type WorkflowContext, type WorkflowDecision, type WorkflowPosition, type WorkflowResult, WorkflowRouter, within,
} from './workflow-evaluator.js';
import { place, type Placed } from './workflow-graph.js';
import { type Group, isGroup, type Status } from './workflow-schema.js';

// A parallel group's position, at one of its attempts.
export type ParallelPosition = WorkflowPosition & { attempt: string };

// The children a group's attempt runs, frozen at its entry, in declaration order.
export type ParallelPlan = Readonly<{
  groupId: string;
  groupAttempt: string;
  childIds: readonly string[];
}>;

// Each planned child's current attempt, by child ID.
export type ChildAttempts = Readonly<Record<string, string>>;

// A child's settled result within the group's attempt, with the latest settled result of each of
// its proper descendants within that child attempt (none for a step).
export type ParallelCompletion = Readonly<{
  groupAttempt: string;
  result: WorkflowResult;
  descendantResults: readonly WorkflowResult[];
}>;

export type ParallelPending = {
  kind: 'pending';
  outstanding: readonly { childId: string; attempt: string }[];
};

// The joined result, the accepted children's results each followed by its descendants' (for an
// enclosing join), and the decision at the join.
export type ParallelJoined = {
  kind: 'joined';
  result: WorkflowResult;
  descendantResults: readonly WorkflowResult[];
  decision: WorkflowDecision;
};

// The statuses from worst to best.
const WORST_FIRST: readonly Status[] = ['needs_human', 'fail', 'findings', 'pass'];

const copyResult = (result: WorkflowResult): WorkflowResult => ({ ...result, findings: result.findings.map((finding) => ({ ...finding })) });

// The flow's nodes by ID.
function placeAll(workflow: EffectiveWorkflow): Map<string, Placed> {
  return new Map(place(workflow.flow).map((placed) => [placed.node.id, placed]));
}

// A node by ID; throws for one the workflow does not have.
function placedIn(byId: ReadonlyMap<string, Placed>, id: string): Placed {
  const placed = byId.get(id);
  if (placed === undefined) {
    throw new Error(`The workflow has no node ${JSON.stringify(id)}.`);
  }
  return placed;
}

// The position's parallel group; throws for a node that is not one.
function parallelGroup(byId: ReadonlyMap<string, Placed>, position: ParallelPosition): Placed & { node: Group } {
  const placed = byId.get(position.stepId);
  if (placed === undefined || !isGroup(placed.node) || placed.node.kind !== 'parallel') {
    throw new Error(`The node ${JSON.stringify(position.stepId)} is not a parallel group of the workflow.`);
  }
  if (typeof position.attempt !== 'string') {
    throw new Error('A parallel group\'s position needs its attempt.');
  }
  return placed as Placed & { node: Group };
}

// The children of the group eligible at entry, in declaration order, under the group's attempt.
export function planParallel(workflow: EffectiveWorkflow, position: ParallelPosition, context: WorkflowContext): ParallelPlan {
  const group = parallelGroup(placeAll(workflow), position);
  const conditions = { facts: context.facts, results: context.results };
  const childIds = group.node.children.filter((child) => resolveNode(child, conditions) !== undefined).map((child) => child.id);
  return { groupId: group.node.id, groupAttempt: position.attempt, childIds };
}

// Throws unless the plan is the group's at the position's attempt, its children the group's in
// declaration order, and childAttempts gives each of them, and only them, an attempt.
function checkPlan(group: Group, position: ParallelPosition, plan: ParallelPlan, childAttempts: ChildAttempts): void {
  if (plan.groupId !== group.id || plan.groupAttempt !== position.attempt) {
    throw new Error('The plan is not the group\'s at the position\'s attempt.');
  }
  const order = group.children.map((child) => child.id);
  let previous = -1;
  for (const childId of plan.childIds) {
    const index = order.indexOf(childId);
    if (index <= previous) {
      throw new Error(`The plan's child ${JSON.stringify(childId)} is not the group's next child in declaration order.`);
    }
    previous = index;
  }
  const keys = Object.keys(childAttempts);
  if (keys.length !== plan.childIds.length || plan.childIds.some((childId) => !Object.hasOwn(childAttempts, childId) || typeof childAttempts[childId] !== 'string')) {
    throw new Error('The child attempts must give each planned child, and only those, one attempt.');
  }
}

// Throws unless each descendant result names a distinct proper descendant of the child.
function checkDescendants(child: Placed, completion: ParallelCompletion, byId: ReadonlyMap<string, Placed>): void {
  const seen = new Set<string>();
  for (const descendant of completion.descendantResults) {
    const placed = byId.get(descendant.stepId);
    if (placed === undefined || placed === child || !within(placed, child) || seen.has(descendant.stepId)) {
      throw new Error(`The completion of ${JSON.stringify(child.node.id)} carries a result that is not one of its own descendants' latest.`);
    }
    seen.add(descendant.stepId);
  }
}

// The findings of the results in their order, each exact finding (severity, path, line, text and
// source) once, at its first occurrence.
function distinctFindings(results: readonly WorkflowResult[]): ResultFinding[] {
  const seen = new Set<string>();
  const findings: ResultFinding[] = [];
  for (const finding of results.flatMap((result) => result.findings)) {
    const key = JSON.stringify([finding.severity, finding.path, finding.line, finding.text, finding.source]);
    if (!seen.has(key)) {
      seen.add(key);
      findings.push({ severity: finding.severity, path: finding.path, line: finding.line, text: finding.text, source: finding.source });
    }
  }
  return findings;
}

// The outermost parallel group an edge leaves: of the parallel groups holding its source (the
// source itself included), the outermost one its destination lies outside of (an edge onto the
// group itself from inside leaves it; a group's edge onto itself or into its own subtree does
// not). Undefined when it leaves none.
function leaves(from: Placed, to: Placed, byId: ReadonlyMap<string, Placed>): Placed | undefined {
  for (const ancestor of from.ancestors) {
    if (!isGroup(ancestor) || ancestor.kind !== 'parallel') {
      continue;
    }
    const group = byId.get(ancestor.id)!;
    const inside = to === group ? from === group : within(to, group);
    if (!inside) {
      return group;
    }
  }
  return undefined;
}

// The branch of an enclosing parallel group the group lies in (the innermost one's child on the
// way, possibly the group itself); undefined outside every other parallel group.
function containingBranch(group: Placed): string | undefined {
  const ancestors = group.ancestors;
  for (let depth = ancestors.length - 2; depth >= 0; depth -= 1) {
    const ancestor = ancestors[depth]!;
    if (isGroup(ancestor) && ancestor.kind === 'parallel') {
      return ancestors[depth + 1]!.id;
    }
  }
  return undefined;
}

// The group's state at its attempt: pending with the children still to settle, or joined with
// its result and the decision there (the file's header).
export function evaluateParallel(
  workflow: EffectiveWorkflow,
  position: ParallelPosition,
  plan: ParallelPlan,
  childAttempts: ChildAttempts,
  completions: readonly ParallelCompletion[],
  context: WorkflowContext,
): ParallelPending | ParallelJoined {
  const byId = placeAll(workflow);
  const group = parallelGroup(byId, position);
  checkPlan(group.node, position, plan, childAttempts);
  const accepted = new Map<string, ParallelCompletion>();
  for (const completion of completions) {
    const childId = completion.result.stepId;
    if (completion.groupAttempt !== plan.groupAttempt || !Object.hasOwn(childAttempts, childId) || completion.result.attempt !== childAttempts[childId]) {
      continue;
    }
    checkDescendants(byId.get(childId)!, completion, byId);
    accepted.set(childId, completion);
  }
  const outstanding = plan.childIds.filter((childId) => !accepted.has(childId)).map((childId) => ({ childId, attempt: childAttempts[childId]! }));
  if (outstanding.length > 0) {
    return { kind: 'pending', outstanding };
  }
  const settled = plan.childIds.map((childId) => accepted.get(childId)!);
  const childResults = settled.map((completion) => completion.result);
  // A skipped child (it never ran) is never a pass: a join of ran passes and skipped children needs a human.
  const worst = WORST_FIRST.find((candidate) => childResults.some((child) => child.status === candidate)) ?? 'pass';
  const status = worst === 'pass' && childResults.some((child) => child.status === SKIPPED) ? 'needs_human' : worst;
  const result: WorkflowResult = { stepId: group.node.id, attempt: position.attempt, status, findings: distinctFindings(childResults) };
  const descendantResults = settled.flatMap((completion) => [completion.result, ...completion.descendantResults]).map(copyResult);
  return { kind: 'joined', result: copyResult(result), descendantResults, decision: joinDecision(workflow, byId, group, position, result, descendantResults, context) };
}

// The decision at the join (the file's header).
function joinDecision(
  workflow: EffectiveWorkflow,
  byId: ReadonlyMap<string, Placed>,
  group: Placed,
  position: ParallelPosition,
  result: WorkflowResult,
  accepted: readonly WorkflowResult[],
  context: WorkflowContext,
): WorkflowDecision {
  // The context's results without the subtree's, then the accepted ones and the joined result.
  const results: Record<string, WorkflowResult> = {};
  for (const [id, stored] of Object.entries(context.results)) {
    const placed = byId.get(id);
    if (placed === undefined || !within(placed, group)) {
      results[id] = stored;
    }
  }
  for (const settled of accepted) {
    results[settled.stepId] = settled;
  }
  results[group.node.id] = result;
  const router = new WorkflowRouter(workflow, position, context, { facts: context.facts, results }, result.findings, containingBranch(group));
  if (result.status === 'needs_human') {
    return router.stop({ code: 'result_needs_human' });
  }
  const candidates: EdgeCandidate[] = [];
  for (const [edgeIndex, transition] of (workflow.transitions ?? []).entries()) {
    const from = placedIn(byId, transition.from.node);
    if (!within(from, group)) {
      continue;
    }
    const owner = leaves(from, placedIn(byId, transition.to), byId);
    const source = Object.hasOwn(results, from.node.id) ? results[from.node.id] : undefined;
    if ((owner === group || (owner === undefined && from === group)) && source !== undefined) {
      candidates.push({ transition, edgeIndex, from, result: source });
    }
  }
  const edge = router.selectEdge(candidates);
  if (edge !== undefined) {
    return edge;
  }
  if (isBlocking(result)) {
    return router.stop({ code: 'unhandled_result' });
  }
  return router.arrive(router.successor(group), { kind: 'sequential' });
}

// A branch's result (a direct child of a parallel group, at its attempt) from the decision of its
// latest evaluation within the branch (evaluateSequential with the branch's ID, or a nested
// group's join decision), the result that decision read and the latest settled result of each of
// the branch's proper descendants within its attempt (those the completion carries; none for a
// step); undefined while the branch goes on (an advance within it, a back, a retry or a wait).
// The branch's findings are the descendants' in the order given, with the result read in place
// of its node's entry (after them when it has none), each exact finding once: an earlier step's
// findings stay when a later one passes. A completion carries the last result's status (a pass
// when none ran); an unhandled result keeps its failure or blocking status for the join; every
// other stop for the user settles as needs_human. Each with the branch's findings.
export function settleBranch(
  branchId: string,
  attempt: string,
  decision: WorkflowDecision,
  result: WorkflowResult | undefined,
  descendantResults: readonly WorkflowResult[],
): WorkflowResult | undefined {
  const latest = result === undefined ? [...descendantResults] : descendantResults.map((settled) => (settled.stepId === result.stepId ? result : settled));
  if (result !== undefined && !latest.includes(result)) {
    latest.push(result);
  }
  const findings = distinctFindings(latest);
  if (decision.kind === 'advance' && decision.to === null) {
    return { stepId: branchId, attempt, status: result?.status ?? 'pass', findings };
  }
  if (decision.kind !== 'needs_human') {
    return undefined;
  }
  const status = decision.reason.code === 'unhandled_result' && result !== undefined ? result.status : 'needs_human';
  return { stepId: branchId, attempt, status, findings };
}
