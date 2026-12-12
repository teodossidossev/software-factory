// The sequential evaluator of an effective workflow (src/workflow.ts): from the job's position,
// the result of the step there (if any) and the context, the next move. Pure: it reads its
// inputs, never changes them, and the same inputs give the same decision. Nothing in production
// calls it yet; the classic routing drives every job. Persistence and attempt ids are the
// caller's; a parallel group is a destination whole, its children and its join are not evaluated
// here.
//
// The order of the rules:
// 1. A result must belong to the position's step and attempt (else result_mismatch); a
//    needs_human result stops (result_needs_human).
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
// Arrival at a human step stops (human_step). Every dispatch first checks the cost caps: a
// measured total at or above an enabled cap stops (cost_cap), then an enabled cap whose usage is
// incomplete (usage_incomplete). Stops, forward moves, skips and waits charge no counter.
import type { ResultFinding, ReviewResult } from './review-results.js';
import type { LimitProvider } from './usage-limit.js';
import type { EffectiveWorkflow } from './workflow.js';
import { type Conditions, effectiveStatus, evaluatePredicate, isBlocking, own, stepEligible } from './workflow-conditions.js';
import { isBackward, place, type Placed } from './workflow-graph.js';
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
export type WorkflowResult = { stepId: string } & Pick<ReviewResult, 'attempt' | 'status' | 'findings'>;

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
}

// A transition by its ID and its zero-based index in the workflow's transitions.
export type EdgeRef = { edgeId: string; edgeIndex: number };

// Why a decision dispatches where it does.
export type DispatchRule = { kind: 'entry' } | { kind: 'sequential' } | { kind: 'complete' } | { kind: 'provider_reset' } | ({ kind: 'edge' } & EdgeRef);

// Why the job stops for the user, with the edge or the usage it turns on.
export type StopReason =
  | { code: 'result_mismatch' | 'result_needs_human' | 'unhandled_result' | 'manual_reset' }
  | ({ code: 'human_step' } & Partial<EdgeRef>)
  | ({ code: 'edge_cap' | 'iteration_cap'; cap: number } & EdgeRef)
  | ({ code: 'unresolved_edge_cap' } & EdgeRef)
  | { code: 'cost_cap' | 'usage_incomplete'; usage: UsageKey };

// source: the position decided from; findings: the current result's, in their order;
// iterationDelta and incrementEdgeIndex: what the caller charges.
type DecisionBase = { source: WorkflowPosition; findings: ResultFinding[]; iterationDelta: 0 | 1; incrementEdgeIndex?: number };

export type WorkflowDecision = DecisionBase & (
  | { kind: 'advance'; to: string | null; rule: DispatchRule }
  | { kind: 'back' | 'retry'; to: string; rule: DispatchRule }
  | { kind: 'wait'; providerLimit: ProviderLimit }
  | { kind: 'needs_human'; at: string; reason: StopReason }
);

const isPositiveInteger = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

// One evaluation: the inputs, the flow's nodes by ID, the conditions with the current result over
// the stored one, and the fields every decision copies (fresh containers, so no input is shared).
class Evaluation {
  readonly #workflow: EffectiveWorkflow;
  readonly #position: WorkflowPosition;
  readonly #result: WorkflowResult | undefined;
  readonly #context: WorkflowContext;
  readonly #byId = new Map<string, Placed>();
  readonly #conditions: Conditions;
  readonly #base: DecisionBase;

  constructor(workflow: EffectiveWorkflow, position: WorkflowPosition, result: WorkflowResult | undefined, context: WorkflowContext) {
    this.#workflow = workflow;
    this.#position = position;
    this.#result = result;
    this.#context = context;
    for (const placed of place(workflow.flow)) {
      this.#byId.set(placed.node.id, placed);
    }
    const results: Record<string, WorkflowResult> = { ...context.results };
    if (result !== undefined) {
      results[result.stepId] = result;
    }
    this.#conditions = { facts: context.facts, results };
    this.#base = { source: { ...position, edgeUses: { ...position.edgeUses } }, findings: [...(result?.findings ?? [])], iterationDelta: 0 };
  }

  // The decision, by the rules in the order of the file's header.
  decide(): WorkflowDecision {
    const here = this.#placed(this.#position.stepId);
    const result = this.#result;
    if (result === undefined) {
      return this.#arrive(this.#resolve(here.node) ?? this.#successor(here), { kind: 'entry' });
    }
    if (result.stepId !== this.#position.stepId || result.attempt !== this.#position.attempt) {
      return this.#stop({ code: 'result_mismatch' });
    }
    if (result.status === 'needs_human') {
      return this.#stop({ code: 'result_needs_human' });
    }
    const limit = this.#context.providerLimit;
    if (result.status === 'fail' && limit !== undefined) {
      return this.#providerLimited(limit);
    }
    const status = effectiveStatus(result);
    const blocking = isBlocking(result);
    const transitions = this.#workflow.transitions ?? [];
    for (const [edgeIndex, transition] of transitions.entries()) {
      if (transition.from.node !== here.node.id || transition.from.status !== status) {
        continue;
      }
      const to = this.#placed(transition.to);
      const backward = isBackward(here, to);
      if ((backward && !blocking) || (transition.when !== undefined && evaluatePredicate(transition.when, this.#conditions) !== true)) {
        continue;
      }
      const destination = this.#resolve(to.node);
      if (destination === undefined) {
        continue;
      }
      const edge: EdgeRef = { edgeId: transition.id, edgeIndex };
      // Every capped edge, and every backward or self one (which a valid workflow caps), checks
      // its cap before it is traversed.
      if (backward || transition.cap !== undefined) {
        const cap = transition.cap === undefined ? undefined : typeof transition.cap === 'number' ? transition.cap : own(this.#context.edgeCapSettings, transition.cap.setting);
        if (!isPositiveInteger(cap)) {
          return this.#stop({ code: 'unresolved_edge_cap', ...edge });
        }
        if ((own(this.#position.edgeUses, edgeIndex) ?? 0) >= cap) {
          return this.#stop({ code: 'edge_cap', ...edge, cap });
        }
      }
      if (!backward) {
        return this.#arrive(destination, { kind: 'edge', ...edge });
      }
      const iterations = this.#workflow.limits.iterations;
      if (iterations !== null && this.#position.iterations >= iterations) {
        return this.#stop({ code: 'iteration_cap', ...edge, cap: iterations });
      }
      if (this.#isHumanStep(destination)) {
        return this.#stop({ code: 'human_step', ...edge }, destination.id);
      }
      const kind = transition.to === here.node.id ? 'retry' : 'back';
      return this.#dispatch({ ...this.#base, kind, to: destination.id, rule: { kind: 'edge', ...edge }, iterationDelta: 1, incrementEdgeIndex: edgeIndex });
    }
    if (blocking) {
      return this.#stop({ code: 'unhandled_result' });
    }
    return this.#arrive(this.#successor(here), { kind: 'sequential' });
  }

  // The provider-limited failure: wait before the reset; at or after it, stop or a new attempt.
  #providerLimited(limit: ProviderLimit): WorkflowDecision {
    const reset = Date.parse(limit.resets_at);
    if (Number.isNaN(reset)) {
      throw new Error('The provider limit\'s resets_at is not a valid time.');
    }
    if (this.#context.now < reset) {
      return { ...this.#base, kind: 'wait', providerLimit: { ...limit } };
    }
    if (limit.policy === 'manual') {
      return this.#stop({ code: 'manual_reset' });
    }
    return this.#dispatch({ ...this.#base, kind: 'retry', to: this.#position.stepId, rule: { kind: 'provider_reset' } });
  }

  // A forward arrival: completion without a destination, a stop at a human step, else a dispatch
  // once the cost caps allow it.
  #arrive(destination: Node | undefined, rule: DispatchRule): WorkflowDecision {
    if (destination === undefined) {
      return { ...this.#base, kind: 'advance', to: null, rule: { kind: 'complete' } };
    }
    if (this.#isHumanStep(destination)) {
      return this.#stop({ code: 'human_step', ...(rule.kind === 'edge' ? { edgeId: rule.edgeId, edgeIndex: rule.edgeIndex } : {}) }, destination.id);
    }
    return this.#dispatch({ ...this.#base, kind: 'advance', to: destination.id, rule });
  }

  // The dispatching decision, or the cost stop that comes before it.
  #dispatch(decision: WorkflowDecision): WorkflowDecision {
    const cost = this.#costStop();
    return cost === undefined ? decision : this.#stop(cost);
  }

  // A stop for the user, at the position's node unless another is named.
  #stop(reason: StopReason, at: string = this.#position.stepId): WorkflowDecision {
    return { ...this.#base, kind: 'needs_human', at, reason };
  }

  // The first cost stop: a measured total at or above an enabled cap, then an enabled cap whose
  // usage is incomplete; undefined when dispatch may go on.
  #costStop(): StopReason | undefined {
    const { cost_usd: costUsd, codex_tokens: codexTokens } = this.#workflow.limits;
    const enabled = ([['claude_usd', costUsd], ['codex_tokens', codexTokens]] as const).filter((entry): entry is readonly [UsageKey, number] => entry[1] !== null);
    const usage = this.#context.usage;
    const over = enabled.find(([key, cap]) => usage[key].total >= cap);
    if (over !== undefined) {
      return { code: 'cost_cap', usage: over[0] };
    }
    const incomplete = enabled.find(([key]) => !usage[key].complete);
    return incomplete === undefined ? undefined : { code: 'usage_incomplete', usage: incomplete[0] };
  }

  // A node by ID; throws for one the workflow does not have.
  #placed(id: string): Placed {
    const placed = this.#byId.get(id);
    if (placed === undefined) {
      throw new Error(`The workflow has no node ${JSON.stringify(id)}.`);
    }
    return placed;
  }

  // Whether a node is a step of a human executor.
  #isHumanStep(node: Node): boolean {
    return !isGroup(node) && own(this.#workflow.bindings.executors ?? {}, node.executor)?.kind === 'human';
  }

  // The node a move into this one dispatches: the step when eligible, a sequential group's first
  // eligible descendant, a parallel group whole; undefined when there is none.
  #resolve(node: Node): Node | undefined {
    if (!isGroup(node)) {
      return stepEligible(node, this.#conditions) ? node : undefined;
    }
    if (node.kind === 'parallel') {
      return node;
    }
    for (const child of node.children) {
      const destination = this.#resolve(child);
      if (destination !== undefined) {
        return destination;
      }
    }
    return undefined;
  }

  // The first eligible node after this one in order, leaving finished sequences outward;
  // undefined at the flow's end. A node inside a parallel group has no successor here (throws):
  // its group's join decides what follows.
  #successor(placed: Placed): Node | undefined {
    let node = placed.node;
    for (let depth = placed.ancestors.length - 2; depth >= 0; depth -= 1) {
      const parent = placed.ancestors[depth] as Node;
      if (!isGroup(parent) || parent.kind === 'parallel') {
        throw new Error(`The node ${JSON.stringify(node.id)} is inside a parallel group, whose join decides what follows.`);
      }
      for (const sibling of parent.children.slice(parent.children.indexOf(node) + 1)) {
        const destination = this.#resolve(sibling);
        if (destination !== undefined) {
          return destination;
        }
      }
      node = parent;
    }
    return undefined;
  }
}

// The next move from the position, given the result of its step's attempt (undefined at entry,
// before the attempt) and the context.
export function evaluateSequential(workflow: EffectiveWorkflow, position: WorkflowPosition, result: WorkflowResult | undefined, context: WorkflowContext): WorkflowDecision {
  return new Evaluation(workflow, position, result, context).decide();
}
