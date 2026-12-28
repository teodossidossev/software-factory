// Choose the next workflow move without changing the inputs. The caller persists the decision.
// Automatic routing skips edges that read a command fact. evaluateCommand handles those edges.
import type { ResultFinding, ReviewResult } from './review-results.js';
import type { LimitProvider } from './usage-limit.js';
import type { EffectiveWorkflow } from './workflow.js';
import { type CapSource, effectiveCaps, type EffectiveCaps } from './workflow-budget.js';
import type { WorkflowCheckpointV1 } from './workflow-checkpoint-schema.js';
import { type Conditions, effectiveStatus, evaluatePredicate, isBlocking, own, type ResultStatus, SKIPPED, stepEligible } from './workflow-conditions.js';
import { COMMAND_FACT_SET, COMMAND_FACTS, type CommandKind, isBackward, isCommandTransition, place, type Placed } from './workflow-graph.js';
import { asksByFailure, currentResults, insideRow, readersAfter, type ReadersAfter, restOfRow } from './workflow-readers.js';
import { type CapSetting, isGroup, type Node } from './workflow-schema.js';

export interface WorkflowPosition {
  stepId: string;
  // Null means there is no current attempt.
  attempt: string | null;
  iterations: number;
  // Keys are zero-based transition indexes. Missing counts are zero.
  edgeUses: Readonly<Partial<Record<number, number>>>;
}

// Hook processing can carry the bound result's evidence and append after-hook citations.
export type WorkflowResult = { stepId: string; status: ResultStatus; evidence?: ReviewResult['evidence'] } & Pick<ReviewResult, 'attempt' | 'findings'>;

export interface UsageTotal {
  // Claude usage is API-equivalent USD. Codex usage is input plus output tokens.
  total: number;
  // True if every attempt so far had measured usage for this provider.
  complete: boolean;
}

export type UsageKey = 'claude_usd' | 'codex_tokens';

export interface ProviderLimit {
  provider: LimitProvider;
  // ISO UTC.
  resets_at: string;
  policy: 'auto' | 'manual';
}

export interface WorkflowContext {
  // Missing facts and results are unknown. The current result wins over the stored one.
  facts: Readonly<Record<string, boolean>>;
  results: Readonly<Record<string, WorkflowResult>>;
  // Usage includes the current result.
  usage: Readonly<Record<UsageKey, UsageTotal>>;
  // Epoch milliseconds.
  now: number;
  // A cap setting resolves only to a positive safe integer.
  edgeCapSettings: Readonly<Partial<Record<CapSetting, number>>>;
  providerLimit?: ProviderLimit;
  // Without a frozen budget, use the workflow's absolute caps.
  budget?: EffectiveCaps;
  // The saved visits in the order in which they began, which tell an earlier walk through the row
  // after Implement from this one. Without them every result counts.
  attempts?: WorkflowCheckpointV1['attempts'];
}

export type EdgeRef = { edgeId: string; edgeIndex: number };

// Saved checkpoints can contain commit_conflict_review.
export type DispatchRule = { kind: 'entry' } | { kind: 'sequential' } | { kind: 'complete' } | { kind: 'provider_reset' } | { kind: 'commit_conflict_review' } | ({ kind: 'edge' } & EdgeRef);

export type StopReason =
  | { code: 'result_mismatch' | 'result_needs_human' | 'unhandled_result' | 'manual_reset' }
  | ({ code: 'human_step' } & Partial<EdgeRef>)
  | ({ code: 'edge_cap' | 'iteration_cap'; cap: number } & EdgeRef)
  | ({ code: 'unresolved_edge_cap' } & EdgeRef)
  | { code: 'cost_cap' | 'usage_incomplete'; usage: UsageKey }
  // Saved cost stops can carry just the usage key.
  | { code: 'cost_cap'; usage: UsageKey; provider: LimitProvider; measured_total: number; effective_cap: number; source: CapSource }
  | { code: 'e2e_baseline_reproduced' | 'e2e_baseline_no_fix' | 'e2e_baseline_inconclusive' };

type DecisionBase = { source: WorkflowPosition; findings: ResultFinding[]; iterationDelta: 0 | 1; incrementEdgeIndex?: number };

// An advance to null completes the current branch, or the workflow outside a branch.
export type WorkflowDecision = DecisionBase & (
  | { kind: 'advance'; to: string | null; rule: DispatchRule }
  | { kind: 'back' | 'retry'; to: string; rule: DispatchRule }
  | { kind: 'wait'; providerLimit: ProviderLimit }
  | { kind: 'needs_human'; at: string; reason: StopReason }
);

export type Transition = NonNullable<EffectiveWorkflow['transitions']>[number];

export interface EdgeCandidate {
  transition: Transition;
  edgeIndex: number;
  from: Placed;
  result: WorkflowResult;
}

export { COMMAND_FACTS, COMMAND_KINDS, type CommandKind, readsFact } from './workflow-graph.js';

// Fallback covers an undeclared command, a missing current result or no matching edge.
export type CommandEvaluation = { kind: 'decision'; decision: WorkflowDecision } | { kind: 'fallback' };

export const isCommandEdge = (transition: Transition, kind?: CommandKind): boolean => isCommandTransition(transition, kind);

const isPositiveInteger = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export const within = (node: Placed, ancestor: Placed): boolean => node.entry >= ancestor.entry && node.exit <= ancestor.exit;

// A parallel group is returned whole, even if none of its children are eligible. row holds the steps
// of a row after Implement, whose conditions see no change that is due.
export function resolveNode(node: Node, conditions: Conditions, row?: ReadonlySet<Node>): Node | undefined {
  if (!isGroup(node)) {
    return stepEligible(node, row?.has(node) === true ? insideRow(conditions) : conditions) ? node : undefined;
  }
  if (node.kind === 'parallel') {
    return node;
  }
  for (const child of node.children) {
    const destination = resolveNode(child, conditions, row);
    if (destination !== undefined) {
      return destination;
    }
  }
  return undefined;
}

// Only measured usage counts toward the caps. Missing usage alone cannot block dispatch.
export function dispatchBudgetStop(workflow: EffectiveWorkflow, usage: WorkflowContext['usage'], budget?: EffectiveCaps): StopReason | undefined {
  const caps = (budget ?? effectiveCaps(workflow.limits, undefined)).caps;
  for (const key of ['claude_usd', 'codex_tokens'] as const) {
    const cap = caps[key];
    if (cap !== null && usage[key].total >= cap.cap) {
      return { code: 'cost_cap', usage: key, provider: key === 'claude_usd' ? 'claude' : 'codex', measured_total: usage[key].total, effective_cap: cap.cap, source: cap.source };
    }
  }
  return undefined;
}

export class WorkflowRouter {
  readonly #workflow: EffectiveWorkflow;
  readonly #position: WorkflowPosition;
  readonly #context: WorkflowContext;
  readonly #conditions: { facts: WorkflowContext['facts']; results: WorkflowContext['results'] };
  readonly #byId = new Map<string, Placed>();
  readonly #boundary: Placed | undefined;
  readonly #commands: boolean;
  readonly #pastCap: number | undefined;
  readonly #after: ReadersAfter;
  readonly #row: ReadonlySet<Node>;
  readonly base: DecisionBase;

  // pastCap is the index of a failure edge whose used-up cap does not stop this one evaluation.
  constructor(workflow: EffectiveWorkflow, position: WorkflowPosition, context: WorkflowContext, { facts, results }: Pick<WorkflowContext, 'facts' | 'results'>, findings: readonly ResultFinding[], boundary?: string, commands = false, pastCap?: number) {
    this.#workflow = workflow;
    this.#position = position;
    this.#context = context;
    this.#conditions = { facts, results: currentResults(workflow, results, context.attempts) };
    this.#after = readersAfter(workflow);
    this.#row = new Set(this.#after.row ? this.#after.readers.map(({ step }) => step) : []);
    this.#commands = commands;
    this.#pastCap = pastCap;
    for (const placed of place(workflow.flow)) {
      this.#byId.set(placed.node.id, placed);
    }
    this.#boundary = boundary === undefined ? undefined : this.placed(boundary);
    this.base = { source: { ...position, edgeUses: { ...position.edgeUses } }, findings: findings.map((finding) => ({ ...finding })), iterationDelta: 0 };
  }

  placed(id: string): Placed {
    const placed = this.#byId.get(id);
    if (placed === undefined) {
      throw new Error(`The workflow has no node ${JSON.stringify(id)}.`);
    }
    return placed;
  }

  resolve(node: Node): Node | undefined {
    return resolveNode(node, this.#conditions, this.#row);
  }

  inRow(node: Node): boolean {
    return this.#row.has(node);
  }

  // A command that failed and a No go into the Fix of their row. A reader that failed said nothing, so
  // the job stops there.
  failureLeadsOn(node: Node): boolean {
    return this.#after.readers.some((reader) => reader.step === node && asksByFailure(reader));
  }

  // The way on from a step of the row: the next one that runs, then the one Fix with what the whole row
  // asked for, or what stands behind that Fix.
  alongRow(here: Placed, rule: DispatchRule): WorkflowDecision {
    const { readers, fix } = this.#after;
    const { left: [next], asked } = restOfRow(this.#after, readers.findIndex(({ step }) => step === here.node), this.#conditions);
    if (next !== undefined) {
      return this.arrive(next, rule);
    }
    if (fix === undefined || asked.length === 0) {
      return this.arrive(this.successor(fix === undefined ? here : this.placed(fix.id)), rule);
    }
    return { ...this.arrive(fix, rule), findings: asked.flatMap(({ id }) => this.#conditions.results[id]!.findings.map((finding) => ({ ...finding }))) };
  }

  // The first eligible edge wins even if its cap stops the move.
  // Judge backward edges by their declared endpoints, before resolving a group's destination.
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
        // Commands bypass loop caps and charges (ADR 0005, iteration-limit amendment).
        // Cost caps apply.
        if (!backward) {
          return this.arrive(destination, { kind: 'edge', ...edge });
        }
        if (this.#isHumanStep(destination)) {
          return this.stop({ code: 'human_step', ...edge }, destination.id);
        }
        return this.dispatch({ ...this.base, kind: transition.to === transition.from.node ? 'retry' : 'back', to: destination.id, rule: { kind: 'edge', ...edge } });
      }
      const cap = this.capStop(transition, edgeIndex, backward);
      if (cap !== undefined && !(cap.code === 'edge_cap' && edgeIndex === this.#pastCap && transition.from.status === 'fail')) {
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

  arrive(destination: Node | undefined, rule: DispatchRule): WorkflowDecision {
    if (destination === undefined) {
      return { ...this.base, kind: 'advance', to: null, rule: { kind: 'complete' } };
    }
    if (this.#isHumanStep(destination)) {
      return this.stop({ code: 'human_step', ...(rule.kind === 'edge' ? { edgeId: rule.edgeId, edgeIndex: rule.edgeIndex } : {}) }, destination.id);
    }
    return this.dispatch({ ...this.base, kind: 'advance', to: destination.id, rule });
  }

  dispatch(decision: WorkflowDecision): WorkflowDecision {
    const cost = dispatchBudgetStop(this.#workflow, this.#context.usage, this.#context.budget);
    return cost === undefined ? decision : this.stop(cost);
  }

  stop(reason: StopReason, at: string = this.#position.stepId): WorkflowDecision {
    return { ...this.base, kind: 'needs_human', at, reason };
  }

  // The default walk ends at its branch boundary. Crossing a parallel group requires its join.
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

  #isHumanStep(node: Node): boolean {
    return !isGroup(node) && own(this.#workflow.bindings.executors ?? {}, node.executor)?.kind === 'human';
  }
}

function handlerOf(workflow: EffectiveWorkflow, node: Node): string | undefined {
  const actions = workflow.bindings.actions ?? {};
  return isGroup(node) || !Object.hasOwn(actions, node.action) ? undefined : actions[node.action]!.handler;
}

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

  constructor(workflow: EffectiveWorkflow, position: WorkflowPosition, result: WorkflowResult | undefined, context: WorkflowContext, branchId: string | undefined, pastCap: number | undefined) {
    this.#workflow = workflow;
    this.#position = position;
    this.#result = result;
    this.#context = context;
    const results: Record<string, WorkflowResult> = { ...context.results };
    if (result !== undefined) {
      results[result.stepId] = result;
    }
    this.#router = new WorkflowRouter(workflow, position, context, { facts: context.facts, results }, result?.findings ?? [], branchId, false, pastCap);
    this.#branch = branchId === undefined ? undefined : this.#router.placed(branchId);
  }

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
      // Group entry already froze the eligibility of a direct step branch.
      const planned = here === branch && !isGroup(here.node);
      if (router.inRow(here.node) && router.resolve(here.node) === undefined) {
        return router.alongRow(here, { kind: 'entry' });
      }
      return router.arrive(planned ? here.node : router.resolve(here.node) ?? router.successor(here), { kind: 'entry' });
    }
    if (result.stepId !== this.#position.stepId || result.attempt !== this.#position.attempt) {
      return router.stop({ code: 'result_mismatch' });
    }
    if (result.status === 'needs_human') {
      // Unavailable advisory screenshots can proceed to evidence outside a branch without findings.
      const next = advisory(this.#workflow, here.node) && result.findings.length === 0 && this.#branch === undefined ? router.successor(here) : undefined;
      return next !== undefined && handlerOf(this.#workflow, next) === 'evidence' ? router.arrive(next, { kind: 'sequential' }) : router.stop({ code: 'result_needs_human' });
    }
    if (result.status === SKIPPED) {
      return router.stop({ code: 'unhandled_result' });
    }
    const limit = this.#context.providerLimit;
    // Handle a provider limit before matching any failure edge.
    if (result.status === 'fail' && limit !== undefined) {
      return this.#providerLimited(limit);
    }
    if (router.inRow(here.node) && (result.status !== 'fail' || router.failureLeadsOn(here.node))) {
      return router.alongRow(here, { kind: 'sequential' });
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

  // Edges that leave the branch wait for the outermost parallel group they exit.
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

// An undefined result enters the position. A branch must be a direct child of a parallel group
// and contain the position, or evaluation throws. pastCap lets the failure edge of that index lead on
// once although its uses are spent. It counts as usual, and the round and cost limits still hold.
export function evaluateSequential(workflow: EffectiveWorkflow, position: WorkflowPosition, result: WorkflowResult | undefined, context: WorkflowContext, branchId?: string, pastCap?: number): WorkflowDecision {
  return new Evaluation(workflow, position, result, context, branchId, pastCap).decide();
}

// Require a stored result for the current attempt, even if the stop represents an earlier step.
// Pass that earlier result as from to match its edges while deciding from the current position.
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
