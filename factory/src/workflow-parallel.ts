// Plan parallel branches and route their joined result without mutating the inputs.
// Freeze eligible children at entry. The caller allocates and persists their attempts.
import type { ResultFinding } from './review-results.js';
import type { EffectiveWorkflow } from './workflow.js';
import { isBlocking, SKIPPED } from './workflow-conditions.js';
import {
  type EdgeCandidate, resolveNode, type WorkflowContext, type WorkflowDecision, type WorkflowPosition, type WorkflowResult, WorkflowRouter, within,
} from './workflow-evaluator.js';
import { place, type Placed } from './workflow-graph.js';
import { currentResults } from './workflow-readers.js';
import { type Group, isGroup, type Status } from './workflow-schema.js';

export type ParallelPosition = WorkflowPosition & { attempt: string };

// Child IDs are frozen at entry and kept in declaration order.
export type ParallelPlan = Readonly<{
  groupId: string;
  groupAttempt: string;
  childIds: readonly string[];
}>;

export type ChildAttempts = Readonly<Record<string, string>>;

// Keep each settled descendant's latest result from this child attempt. A step has none.
export type ParallelCompletion = Readonly<{
  groupAttempt: string;
  result: WorkflowResult;
  descendantResults: readonly WorkflowResult[];
}>;

export type ParallelPending = {
  kind: 'pending';
  outstanding: readonly { childId: string; attempt: string }[];
};

// Descendant results include each accepted child followed by its descendants, for enclosing joins.
export type ParallelJoined = {
  kind: 'joined';
  result: WorkflowResult;
  descendantResults: readonly WorkflowResult[];
  decision: WorkflowDecision;
};

const WORST_FIRST: readonly Status[] = ['needs_human', 'fail', 'findings', 'pass'];

const copyResult = (result: WorkflowResult): WorkflowResult => ({ ...result, findings: result.findings.map((finding) => ({ ...finding })) });

function placeAll(workflow: EffectiveWorkflow): Map<string, Placed> {
  return new Map(place(workflow.flow).map((placed) => [placed.node.id, placed]));
}

function placedIn(byId: ReadonlyMap<string, Placed>, id: string): Placed {
  const placed = byId.get(id);
  if (placed === undefined) {
    throw new Error(`The workflow has no node ${JSON.stringify(id)}.`);
  }
  return placed;
}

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

export function planParallel(workflow: EffectiveWorkflow, position: ParallelPosition, context: WorkflowContext): ParallelPlan {
  const group = parallelGroup(placeAll(workflow), position);
  const conditions = { facts: context.facts, results: currentResults(workflow, context.results, context.attempts) };
  const childIds = group.node.children.filter((child) => resolveNode(child, conditions) !== undefined).map((child) => child.id);
  return { groupId: group.node.id, groupAttempt: position.attempt, childIds };
}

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

// Keep the first occurrence of an exact finding, including its source.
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

// Return the outermost parallel group the edge exits. Jumping back to a group from a descendant
// exits that group. A group's self edge stays inside it.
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

// Ignore completions outside the plan or current attempts. The last matching completion wins.
// Wait for every planned child, even after a failure. The empty plan passes.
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
  // If no child has a worse status than pass, a skipped child makes the join needs_human.
  const worst = WORST_FIRST.find((candidate) => childResults.some((child) => child.status === candidate)) ?? 'pass';
  const status = worst === 'pass' && childResults.some((child) => child.status === SKIPPED) ? 'needs_human' : worst;
  const result: WorkflowResult = { stepId: group.node.id, attempt: position.attempt, status, findings: distinctFindings(childResults) };
  const descendantResults = settled.flatMap((completion) => [completion.result, ...completion.descendantResults]).map(copyResult);
  return { kind: 'joined', result: copyResult(result), descendantResults, decision: joinDecision(workflow, byId, group, position, result, descendantResults, context) };
}

function joinDecision(
  workflow: EffectiveWorkflow,
  byId: ReadonlyMap<string, Placed>,
  group: Placed,
  position: ParallelPosition,
  result: WorkflowResult,
  accepted: readonly WorkflowResult[],
  context: WorkflowContext,
): WorkflowDecision {
  // Use only accepted results inside the group so stale results cannot select an edge.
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
    // Take an edge here if this is the outermost group it exits.
    // Edges from the group to itself or its descendants also route here.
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

// Only branch completion or a human stop settles the branch. Undefined means it is pending.
// Keep earlier findings when a later step passes. Use the current result over a stored descendant.
// Preserve the status of an unhandled result so the join can route it. Other stops need a human.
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
