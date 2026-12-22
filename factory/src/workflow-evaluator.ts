// The sequential evaluator of an effective workflow (src/workflow.ts): from the job's position,
// the result of the step there (if any) and the context, the next move. Pure: it reads its
// inputs, never changes them, and the same inputs give the same decision. Nothing in production
// calls it yet; the classic routing drives every job. Persistence and attempt ids are the
// caller's; a parallel group is a destination whole, its children and its join are
// src/workflow-parallel.ts's, which shares this file's edge selection and cap checks
// (WorkflowRouter).
//
// The order of the rules:
// 1. A result must belong to the position's step and attempt (else result_mismatch); a
//    needs_human result stops (result_needs_human), but at an advisory step: the paired
//    screenshots (action handler visual with its frozen action setting on_unavailable: evidence),
//    whose ordinary needs_human (no findings, outside a branch) advances to the next eligible node
//    when that is the evidence check (a replay's too, as the same inputs give the same decision).
// 2. A failure while the caller reports a provider limit waits until the reset; at or after it,
//    the manual policy stops (manual_reset) and the auto policy asks for a new attempt of the same
//    step, charging no counter. Provider limits come before the edges.
// 3. The first transition, in the workflow's order, from the step with the result's status (a
//    findings result with no blocker or major counts as a pass), whose when is true and whose
//    destination is eligible. Only blocking findings or a failure take a backward or self edge.
//    A selected edge with a cap (every backward and self one) stops when its uses reached the cap
//    or the cap's setting is not resolved; a backward or self traversal also stops when the job's
//    iterations reached limits.iterations, else it charges both counters once (back, or retry
//    onto itself). A forward edge, capped or not, charges nothing.
// 4. Without a transition a pass advances to the next eligible node in order, or completes
//    (to: null); blocking findings and failures stop (unhandled_result).
// 5. Without a result, the position's node if eligible, else the next eligible one (entry).
// A destination is resolved: a disabled step or one whose when is false or unknown is skipped, a
// sequential group enters its first eligible descendant, a parallel group is returned whole.
// Arrival at a human step stops (human_step). Every dispatch first checks the cost caps (the
// context's budget, a frozen fuse's effective caps, when given): a measured total at or above an
// enabled cap stops (cost_cap), then an enabled cap whose usage is incomplete (usage_incomplete). Stops, forward moves, skips and waits charge no counter.
//
// A command edge is a transition whose when reads a command fact (COMMAND_FACTS, at any depth of
// all, any and not): it answers the user's command, never a result alone, so every routing above
// and the parallel join pass it over. evaluateCommand alone takes them: a command is declared when
// a transition's when reads its fact; undeclared, the caller falls back to the classic command. A
// declared command sets its fact true and every other command fact false in a copy of the facts,
// then takes the first of the edges reading its fact, from the position's node, whose source result
// is the current attempt's and has the edge's status and whose when holds. A command edge is the
// user's (ADR 0005's 2026-11-16 amendment exempts user messages from the iteration limit): it takes
// a backward or self move on any result, passes no edge or iteration cap and charges neither counter;
// human steps and the cost stops apply as in 3. Every miss (undeclared, no current result, no edge
// that matches) falls back to the classic command, and writes nothing.
//
// Within a branch (the branch ID: a direct child of a parallel group, which the position's node
// lies in or is): only the edges whose destination lies in the branch, the branch itself
// included, are taken (capped self edges among them); the others wait for the join of the
// outermost group they leave. The default traversal ends at the branch's end: a pass there
// completes (to: null), the branch's own end, not the job's. Entry into a branch that is a step
// dispatches it without a new eligibility check: the group froze it at its entry
// (src/workflow-parallel.ts's planParallel); every later move checks eligibility as above.
import type { ResultFinding, ReviewResult } from './review-results.js';
import type { LimitProvider } from './usage-limit.js';
import type { EffectiveWorkflow } from './workflow.js';
import { type CapSource, effectiveCaps, type EffectiveCaps } from './workflow-budget.js';
import { type Conditions, effectiveStatus, evaluatePredicate, isBlocking, own, type ResultStatus, SKIPPED, stepEligible } from './workflow-conditions.js';
import { COMMAND_FACT_SET, COMMAND_FACTS, type CommandKind, isBackward, isCommandTransition, place, type Placed } from './workflow-graph.js';
import { type CapSetting, isGroup, type Node } from './workflow-schema.js';

// The job's place: the node, the attempt there (null before its first), the accepted backward
// and self traversals so far, and each edge's uses by its zero-based index in the workflow's
// transitions (sparse: a missing count is zero).
export interface WorkflowPosition {
  stepId: string;
  attempt: string | null;
  iterations: number;
  edgeUses: Readonly<Partial<Record<number, number>>>;
}

// A node's result: its status and findings, those of the unified step result.
// A skipped status: the step never ran (src/workflow-conditions.ts's SKIPPED). evidence: the bound
// result's own evidence, kept with the citations its after hooks added (src/workflow-hook-checkpoint.ts);
// absent on a result no hook touched.
export type WorkflowResult = { stepId: string; status: ResultStatus; evidence?: ReviewResult['evidence'] } & Pick<ReviewResult, 'attempt' | 'findings'>;

// A provider's measured total for the job (Claude in API-equivalent USD, Codex in input plus
// output tokens) and whether every attempt so far was measured.
export interface UsageTotal {
  total: number;
  complete: boolean;
}

// The providers' usage, each with its cost cap: Claude USD (limits.cost_usd), Codex tokens
// (limits.codex_tokens).
export type UsageKey = 'claude_usd' | 'codex_tokens';

// A provider limit the failed attempt hit: the absolute reset (ISO UTC) and the queue's policy.
export interface ProviderLimit {
  provider: LimitProvider;
  resets_at: string;
  policy: 'auto' | 'manual';
}

// What the caller knows beside the position and the result.
export interface WorkflowContext {
  // The facts and each node's latest result, sparse; the current result takes precedence.
  facts: Readonly<Record<string, boolean>>;
  results: Readonly<Record<string, WorkflowResult>>;
  // Each provider's usage through the current result.
  usage: Readonly<Record<UsageKey, UsageTotal>>;
  // Epoch milliseconds.
  now: number;
  // The caps' settings as the caller resolved them; a missing one, or a value that is not a
  // positive integer, leaves a cap naming it unresolved.
  edgeCapSettings: Readonly<Partial<Record<CapSetting, number>>>;
  providerLimit?: ProviderLimit;
  // The caps of the job's frozen budget fuse (src/workflow-budget.ts); absent: the workflow's absolute caps.
  budget?: EffectiveCaps;
}

// A transition by its ID and its zero-based index in the workflow's transitions.
export type EdgeRef = { edgeId: string; edgeIndex: number };

// Why a decision dispatches where it does; commit_conflict_review: a rebase conflict resolved at Commit
// goes back to review (src/execution/workflow-commit-conflict.ts), never decided by the evaluator.
export type DispatchRule = { kind: 'entry' } | { kind: 'sequential' } | { kind: 'complete' } | { kind: 'provider_reset' } | { kind: 'commit_conflict_review' } | ({ kind: 'edge' } & EdgeRef);

// Why the job stops for the user, with the edge or the usage it turns on.
export type StopReason =
  | { code: 'result_mismatch' | 'result_needs_human' | 'unhandled_result' | 'manual_reset' }
  | ({ code: 'human_step' } & Partial<EdgeRef>)
  | ({ code: 'edge_cap' | 'iteration_cap'; cap: number } & EdgeRef)
  | ({ code: 'unresolved_edge_cap' } & EdgeRef)
  | { code: 'cost_cap' | 'usage_incomplete'; usage: UsageKey }
  // An enriched cost stop: what reached which cap (a legacy one names the usage alone).
  | { code: 'cost_cap'; usage: UsageKey; provider: LimitProvider; measured_total: number; effective_cap: number; source: CapSource }
  // The E2E comparison's stops (src/workflow-e2e-baseline.ts): every failed spec failed at the frozen
  // target too, the target passed some but the workflow offers no further E2E Fix, or the
  // comparison proved nothing.
  | { code: 'e2e_baseline_reproduced' | 'e2e_baseline_no_fix' | 'e2e_baseline_inconclusive' };

// source: the position decided from; findings: the current result's, in their order;
// iterationDelta and incrementEdgeIndex: what the caller charges.
type DecisionBase = { source: WorkflowPosition; findings: ResultFinding[]; iterationDelta: 0 | 1; incrementEdgeIndex?: number };

export type WorkflowDecision = DecisionBase & (
  | { kind: 'advance'; to: string | null; rule: DispatchRule }
  | { kind: 'back' | 'retry'; to: string; rule: DispatchRule }
  | { kind: 'wait'; providerLimit: ProviderLimit }
  | { kind: 'needs_human'; at: string; reason: StopReason }
);

export type Transition = NonNullable<EffectiveWorkflow['transitions']>[number];

// A transition the router may take: its zero-based index in the workflow's transitions, its
// source node as placed and the source's result the edge reads.
export interface EdgeCandidate {
  transition: Transition;
  edgeIndex: number;
  from: Placed;
  result: WorkflowResult;
}

// The user's commands a workflow may route and their facts live with the graph's checks.
export { COMMAND_FACTS, COMMAND_KINDS, type CommandKind, readsFact } from './workflow-graph.js';

// What a command comes to: a decision of a command edge, or the classic command (fallback: undeclared,
// or declared with no edge that matches).
export type CommandEvaluation = { kind: 'decision'; decision: WorkflowDecision } | { kind: 'fallback' };

// Whether a transition is a command edge (any command fact), or reads the given command's fact.
export const isCommandEdge = (transition: Transition, kind?: CommandKind): boolean => isCommandTransition(transition, kind);

const isPositiveInteger = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

// Whether a placed node lies in another's subtree, the other itself included.
export const within = (node: Placed, ancestor: Placed): boolean => node.entry >= ancestor.entry && node.exit <= ancestor.exit;

// The node a move into this one dispatches: the step when eligible, a sequential group's first
// eligible descendant, a parallel group whole; undefined when there is none.
export function resolveNode(node: Node, conditions: Conditions): Node | undefined {
  if (!isGroup(node)) {
    return stepEligible(node, conditions) ? node : undefined;
  }
  if (node.kind === 'parallel') {
    return node;
  }
  for (const child of node.children) {
    const destination = resolveNode(child, conditions);
    if (destination !== undefined) {
      return destination;
    }
  }
  return undefined;
}

// The dispatch budget guard every dispatch shares (WorkflowRouter.dispatch, so the evaluator's and
// the parallel join's, and src/workflow-recovery.ts's before a replacement attempt): a measured
// total at or above an enabled cap stops (cost_cap), then an enabled cap whose usage is incomplete
// (usage_incomplete); undefined when dispatch may go on.
// The caps: budget's (the job's frozen fuse with its absolute caps, src/workflow-budget.ts's
// EffectiveCaps) when given, else the workflow's absolute caps. A cost_cap stop names the provider,
// the measured total, the effective cap and its source.
export function dispatchBudgetStop(workflow: EffectiveWorkflow, usage: WorkflowContext['usage'], budget?: EffectiveCaps): StopReason | undefined {
  const caps = (budget ?? effectiveCaps(workflow.limits, undefined)).caps;
  const enabled = (['claude_usd', 'codex_tokens'] as const).flatMap((key) => (caps[key] === null ? [] : [[key, caps[key]] as const]));
  const over = enabled.find(([key, cap]) => usage[key].total >= cap.cap);
  if (over !== undefined) {
    const [key, cap] = over;
    return { code: 'cost_cap', usage: key, provider: key === 'claude_usd' ? 'claude' : 'codex', measured_total: usage[key].total, effective_cap: cap.cap, source: cap.source };
  }
  const incomplete = enabled.find(([key]) => !usage[key].complete);
  return incomplete === undefined ? undefined : { code: 'usage_incomplete', usage: incomplete[0] };
}

// The routing every decision shares, for one position: the flow's nodes by ID, the conditions,
// the decision's copied fields (fresh containers, so no input is shared) and the branch, if any,
// whose end ends the default traversal. Edge selection, the cap checks, arrival and the cost
// stops are the sequential evaluator's and the parallel join's alike.
export class WorkflowRouter {
  readonly #workflow: EffectiveWorkflow;
  readonly #position: WorkflowPosition;
  readonly #context: WorkflowContext;
  readonly #conditions: Conditions;
  readonly #byId = new Map<string, Placed>();
  readonly #boundary: Placed | undefined;
  // Whether selectEdge may take command edges: evaluateCommand's router only.
  readonly #commands: boolean;
  readonly base: DecisionBase;

  // findings: the decision's, copied; boundary: the branch's ID; commands: command edges allowed
  // (evaluateCommand alone).
  constructor(workflow: EffectiveWorkflow, position: WorkflowPosition, context: WorkflowContext, conditions: Conditions, findings: readonly ResultFinding[], boundary?: string, commands = false) {
    this.#workflow = workflow;
    this.#position = position;
    this.#context = context;
    this.#conditions = conditions;
    this.#commands = commands;
    for (const placed of place(workflow.flow)) {
      this.#byId.set(placed.node.id, placed);
    }
    this.#boundary = boundary === undefined ? undefined : this.placed(boundary);
    this.base = { source: { ...position, edgeUses: { ...position.edgeUses } }, findings: findings.map((finding) => ({ ...finding })), iterationDelta: 0 };
  }

  // A node by ID; throws for one the workflow does not have.
  placed(id: string): Placed {
    const placed = this.#byId.get(id);
    if (placed === undefined) {
      throw new Error(`The workflow has no node ${JSON.stringify(id)}.`);
    }
    return placed;
  }

  resolve(node: Node): Node | undefined {
    return resolveNode(node, this.#conditions);
  }

  // The first candidate, in the given order, that matches: its result has the edge's status, a
  // backward or self edge only on a blocking result, its when true, its destination eligible.
  // The decision it leads to (a stop at its cap, the iteration cap or a human step included);
  // undefined when none matches. Backward and self are judged by the edge's own endpoints, and
  // only the selected edge is charged, at its own index. A command edge is passed over unless the
  // router was built for a command.
  selectEdge(candidates: Iterable<EdgeCandidate>): WorkflowDecision | undefined {
    for (const { transition, edgeIndex, from, result } of candidates) {
      const command = isCommandEdge(transition);
      if ((!this.#commands && command) || effectiveStatus(result) !== transition.from.status) {
        continue;
      }
      const to = this.placed(transition.to);
      const backward = isBackward(from, to);
      if ((backward && !command && !isBlocking(result)) || (transition.when !== undefined && evaluatePredicate(transition.when, this.#conditions) !== true)) {
        continue;
      }
      const destination = this.resolve(to.node);
      if (destination === undefined) {
        continue;
      }
      const edge: EdgeRef = { edgeId: transition.id, edgeIndex };
      if (command) {
        // The user's command (ADR 0005's 2026-11-16 amendment): no cap, no counter; the cost caps stay.
        if (!backward) {
          return this.arrive(destination, { kind: 'edge', ...edge });
        }
        if (this.#isHumanStep(destination)) {
          return this.stop({ code: 'human_step', ...edge }, destination.id);
        }
        return this.dispatch({ ...this.base, kind: transition.to === transition.from.node ? 'retry' : 'back', to: destination.id, rule: { kind: 'edge', ...edge } });
      }
      const cap = this.capStop(transition, edgeIndex, backward);
      if (cap !== undefined) {
        return this.stop(cap);
      }
      if (!backward) {
        return this.arrive(destination, { kind: 'edge', ...edge });
      }
      const iterations = this.#workflow.limits.iterations;
      if (iterations !== null && this.#position.iterations >= iterations) {
        return this.stop({ code: 'iteration_cap', ...edge, cap: iterations });
      }
      if (this.#isHumanStep(destination)) {
        return this.stop({ code: 'human_step', ...edge }, destination.id);
      }
      const kind = transition.to === transition.from.node ? 'retry' : 'back';
      return this.dispatch({ ...this.base, kind, to: destination.id, rule: { kind: 'edge', ...edge }, iterationDelta: 1, incrementEdgeIndex: edgeIndex });
    }
    return undefined;
  }

  // The cap stop of an edge about to be traversed: every capped edge, and every backward or self
  // one (which a valid workflow caps), stops when its cap's setting is not resolved or its uses
  // reached the cap; undefined when it may be traversed. A null cap (a command edge's alone, which
  // never comes here) counts as unresolved.
  capStop(transition: Transition, edgeIndex: number, backward: boolean): StopReason | undefined {
    if (!backward && (transition.cap === undefined || transition.cap === null)) {
      return undefined;
    }
    const edge: EdgeRef = { edgeId: transition.id, edgeIndex };
    const cap = transition.cap === undefined || transition.cap === null ? undefined : typeof transition.cap === 'number' ? transition.cap : own(this.#context.edgeCapSettings, transition.cap.setting);
    if (!isPositiveInteger(cap)) {
      return { code: 'unresolved_edge_cap', ...edge };
    }
    if ((own(this.#position.edgeUses, edgeIndex) ?? 0) >= cap) {
      return { code: 'edge_cap', ...edge, cap };
    }
    return undefined;
  }

  // A forward arrival: completion without a destination, a stop at a human step, else a dispatch
  // once the cost caps allow it.
  arrive(destination: Node | undefined, rule: DispatchRule): WorkflowDecision {
    if (destination === undefined) {
      return { ...this.base, kind: 'advance', to: null, rule: { kind: 'complete' } };
    }
    if (this.#isHumanStep(destination)) {
      return this.stop({ code: 'human_step', ...(rule.kind === 'edge' ? { edgeId: rule.edgeId, edgeIndex: rule.edgeIndex } : {}) }, destination.id);
    }
    return this.dispatch({ ...this.base, kind: 'advance', to: destination.id, rule });
  }

  // The dispatching decision, or the cost stop that comes before it.
  dispatch(decision: WorkflowDecision): WorkflowDecision {
    const cost = dispatchBudgetStop(this.#workflow, this.#context.usage, this.#context.budget);
    return cost === undefined ? decision : this.stop(cost);
  }

  // A stop for the user, at the position's node unless another is named.
  stop(reason: StopReason, at: string = this.#position.stepId): WorkflowDecision {
    return { ...this.base, kind: 'needs_human', at, reason };
  }

  // The first eligible node after this one in order, leaving finished sequences outward;
  // undefined at the flow's end or the branch's. A node inside a parallel group, outside the
  // branch, has no successor here (throws): its group's join decides what follows.
  successor(placed: Placed): Node | undefined {
    let node = placed.node;
    for (let depth = placed.ancestors.length - 2; depth >= 0; depth -= 1) {
      if (node === this.#boundary?.node) {
        return undefined;
      }
      const parent = placed.ancestors[depth] as Node;
      if (!isGroup(parent) || parent.kind === 'parallel') {
        throw new Error(`The node ${JSON.stringify(node.id)} is inside a parallel group, whose join decides what follows.`);
      }
      for (const sibling of parent.children.slice(parent.children.indexOf(node) + 1)) {
        const destination = this.resolve(sibling);
        if (destination !== undefined) {
          return destination;
        }
      }
      node = parent;
    }
    return undefined;
  }

  // Whether a node is a step of a human executor.
  #isHumanStep(node: Node): boolean {
    return !isGroup(node) && own(this.#workflow.bindings.executors ?? {}, node.executor)?.kind === 'human';
  }
}

// One sequential evaluation: the inputs, the conditions with the current result over the stored
// one, and the router.
// The action handler of a step node (undefined for a group or an unbound action).
function handlerOf(workflow: EffectiveWorkflow, node: Node): string | undefined {
  const actions = workflow.bindings.actions ?? {};
  return isGroup(node) || !Object.hasOwn(actions, node.action) ? undefined : actions[node.action]!.handler;
}

// Whether a step is advisory (rule 1): the paired screenshots, bound to the visual handler with
// the frozen action setting on_unavailable: evidence.
function advisory(workflow: EffectiveWorkflow, node: Node): boolean {
  const actions = workflow.bindings.actions ?? {};
  return !isGroup(node) && handlerOf(workflow, node) === 'visual' && actions[node.action]!.settings?.on_unavailable === 'evidence';
}

class Evaluation {
  readonly #workflow: EffectiveWorkflow;
  readonly #position: WorkflowPosition;
  readonly #result: WorkflowResult | undefined;
  readonly #context: WorkflowContext;
  readonly #router: WorkflowRouter;
  readonly #branch: Placed | undefined;

  constructor(workflow: EffectiveWorkflow, position: WorkflowPosition, result: WorkflowResult | undefined, context: WorkflowContext, branchId: string | undefined) {
    this.#workflow = workflow;
    this.#position = position;
    this.#result = result;
    this.#context = context;
    const results: Record<string, WorkflowResult> = { ...context.results };
    if (result !== undefined) {
      results[result.stepId] = result;
    }
    this.#router = new WorkflowRouter(workflow, position, context, { facts: context.facts, results }, result?.findings ?? [], branchId);
    this.#branch = branchId === undefined ? undefined : this.#router.placed(branchId);
  }

  // The decision, by the rules in the order of the file's header.
  decide(): WorkflowDecision {
    const router = this.#router;
    const here = router.placed(this.#position.stepId);
    const branch = this.#branch;
    if (branch !== undefined) {
      const parent = branch.ancestors.at(-2);
      if (parent === undefined || !isGroup(parent) || parent.kind !== 'parallel') {
        throw new Error(`The branch ${JSON.stringify(branch.node.id)} is not a child of a parallel group.`);
      }
      if (!within(here, branch)) {
        throw new Error(`The node ${JSON.stringify(here.node.id)} is not in the branch ${JSON.stringify(branch.node.id)}.`);
      }
    }
    const result = this.#result;
    if (result === undefined) {
      // A step that is the branch itself was planned by its eligibility at the group's entry.
      const planned = here === branch && !isGroup(here.node);
      return router.arrive(planned ? here.node : router.resolve(here.node) ?? router.successor(here), { kind: 'entry' });
    }
    if (result.stepId !== this.#position.stepId || result.attempt !== this.#position.attempt) {
      return router.stop({ code: 'result_mismatch' });
    }
    if (result.status === 'needs_human') {
      // An advisory step (rule 1's exception) goes on to the evidence check after it instead.
      const next = advisory(this.#workflow, here.node) && result.findings.length === 0 && this.#branch === undefined ? router.successor(here) : undefined;
      return next !== undefined && handlerOf(this.#workflow, next) === 'evidence' ? router.arrive(next, { kind: 'sequential' }) : router.stop({ code: 'result_needs_human' });
    }
    if (result.status === SKIPPED) {
      // A step that never ran neither advances nor takes an edge.
      return router.stop({ code: 'unhandled_result' });
    }
    const limit = this.#context.providerLimit;
    if (result.status === 'fail' && limit !== undefined) {
      return this.#providerLimited(limit);
    }
    const edge = router.selectEdge(this.#candidates(here, result));
    if (edge !== undefined) {
      return edge;
    }
    if (isBlocking(result)) {
      return router.stop({ code: 'unhandled_result' });
    }
    return router.arrive(router.successor(here), { kind: 'sequential' });
  }

  // The transitions from the position's node in the workflow's order, within the branch when
  // there is one.
  *#candidates(here: Placed, result: WorkflowResult): Iterable<EdgeCandidate> {
    for (const [edgeIndex, transition] of (this.#workflow.transitions ?? []).entries()) {
      if (transition.from.node !== here.node.id) {
        continue;
      }
      if (this.#branch !== undefined && !within(this.#router.placed(transition.to), this.#branch)) {
        continue;
      }
      yield { transition, edgeIndex, from: here, result };
    }
  }

  // The provider-limited failure: wait before the reset; at or after it, stop or a new attempt.
  #providerLimited(limit: ProviderLimit): WorkflowDecision {
    const reset = Date.parse(limit.resets_at);
    if (Number.isNaN(reset)) {
      throw new Error('The provider limit\'s resets_at is not a valid time.');
    }
    const router = this.#router;
    if (this.#context.now < reset) {
      return { ...router.base, kind: 'wait', providerLimit: { ...limit } };
    }
    if (limit.policy === 'manual') {
      return router.stop({ code: 'manual_reset' });
    }
    return router.dispatch({ ...router.base, kind: 'retry', to: this.#position.stepId, rule: { kind: 'provider_reset' } });
  }
}

// The next move from the position, given the result of its step's attempt (undefined at entry,
// before the attempt) and the context; with a branch ID, the move within that branch of a
// parallel group (the header's last paragraph). Throws for a branch that is not a parallel
// group's child or does not hold the position's node.
export function evaluateSequential(workflow: EffectiveWorkflow, position: WorkflowPosition, result: WorkflowResult | undefined, context: WorkflowContext, branchId?: string): WorkflowDecision {
  return new Evaluation(workflow, position, result, context, branchId).decide();
}

// The user's command at the position (the file's header): the decision of the first command edge of
// it from the position's node whose source result (context.results, the current attempt's only) has
// the edge's status and whose when holds; fallback for every miss (no transition reads its fact, no
// current result, no edge matches), which the caller hands to the classic command. from: a result
// of an earlier node the stop at the position stands for (the quality floor's stop, for MR
// preparation's checks): the command edges of that node are matched on it instead, the decision's
// source still the position.
export function evaluateCommand(workflow: EffectiveWorkflow, position: WorkflowPosition, kind: CommandKind, context: WorkflowContext, from?: WorkflowResult): CommandEvaluation {
  if (!Object.hasOwn(COMMAND_FACTS, kind)) {
    throw new Error(`The command ${JSON.stringify(kind)} is not one a workflow routes.`);
  }
  const transitions = workflow.transitions ?? [];
  if (!transitions.some((transition) => isCommandEdge(transition, kind))) {
    return { kind: 'fallback' };
  }
  const facts: Record<string, boolean> = { ...context.facts };
  for (const fact of COMMAND_FACT_SET) {
    facts[fact] = false;
  }
  facts[COMMAND_FACTS[kind]] = true;
  const stored = own(context.results, position.stepId);
  const atPosition = stored !== undefined && position.attempt !== null && stored.attempt === position.attempt ? stored : undefined;
  if (atPosition === undefined) {
    return { kind: 'fallback' };
  }
  const current = from ?? atPosition;
  const router = new WorkflowRouter(workflow, position, { ...context, facts }, { facts, results: context.results }, current.findings, undefined, true);
  const here = router.placed(current.stepId);
  const candidates: EdgeCandidate[] = [];
  for (const [edgeIndex, transition] of transitions.entries()) {
    if (transition.from.node === current.stepId && isCommandEdge(transition, kind)) {
      candidates.push({ transition, edgeIndex, from: here, result: current });
    }
  }
  const decision = router.selectEdge(candidates);
  return decision === undefined ? { kind: 'fallback' } : { kind: 'decision', decision };
}
