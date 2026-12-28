// Recover a run from its checkpoint under the runner's lock. The caller probes effects.
// Replay confirmed answers before restoring a hold. Settle effects before replaying attempts
// or staged decisions so recovery cannot repeat a write whose receipt is missing.
import { FactoryError } from './errors.js';
import type { LimitProvider } from './usage-limit.js';
import { dispatchBudgetStop, evaluateSequential, type WorkflowContext, type WorkflowDecision, type WorkflowPosition, type WorkflowResult } from './workflow-evaluator.js';
import { place } from './workflow-graph.js';
import { evaluateParallel } from './workflow-parallel.js';
import { type BaselineInput, routeE2eBaseline } from './workflow-e2e-baseline.js';
import { type EffectiveWorkflow } from './workflow.js';
import { positionOf, samePosition, type WorkflowCheckpointStore } from './workflow-checkpoint.js';
import {
  type EffectIntent, type EffectProof, type EffectReceipt, type JoinRecord, PROVIDERS, receiptMatches, type SessionReference, type Usage, type UsageKey, type WorkflowCheckpointV1,
} from './workflow-checkpoint-schema.js';
import { isGroup, type Step } from './workflow-schema.js';
import type { EffectiveCaps } from './workflow-budget.js';
import { budgetOf } from './workflow-checkpoint-budget.js';

export interface RecoveryOptions {
  // Epoch milliseconds.
  now: number;
  worktree: string; // The current location after a takeover.
  // Providers a new attempt must account for.
  usageKeys(stepId: string): readonly UsageKey[];
  probeSession(worktree: string, reference: SessionReference): Promise<'usable' | 'unavailable' | 'inconclusive'>;
  probeEffect(worktree: string, intent: EffectIntent): Promise<EffectProof>;
  interruptedUsage?: { attempt: string; usage: Usage };
  // The user's release of a manual_reset hold at this position.
  manualReset?: WorkflowPosition;
  // The user's resolution of an effect that stopped the job.
  effectResolution?: { key: string; attempt: string; proof: { kind: 'present'; receipt: EffectReceipt } | { kind: 'absent' } };
  // Identify delivery steps so recovery returns unfinished attempts for repair instead of retrying.
  isDelivery?(stepId: string): boolean;
  // Leave active attempts running and return dispatch when the caller must allocate the attempt.
  // Settled results are replayed. Unfinished delivery still returns delivery_interrupted.
  ownedElsewhere?: boolean;
  // Restore a request whose stop or continuation was cut off. True returns held before effects,
  // staged decisions or attempts are replayed.
  restoreHold?(checkpoint: WorkflowCheckpointV1): Promise<boolean>;
  // Read the comparison verdict against the saved target for an opted-in e2e failure. Unverified
  // means the comparison lacks proof. Undefined means the decision depends on no such failure.
  baseline?(checkpoint: WorkflowCheckpointV1, attempt: string): Promise<BaselineInput>;
  // Recheck proof just before applying a decision, even one staged during this recovery.
  // False leaves the decision pending and stops recovery with proof_lost.
  holds?(checkpoint: WorkflowCheckpointV1, id: string, decision: WorkflowDecision): Promise<boolean>;
  // Check the receipt and confirmed heads before replaying a Yes whose batch is not fully consumed.
  // True reloads the checkpoint before checking the request hold.
  replayConfirmed?(checkpoint: WorkflowCheckpointV1): Promise<boolean>;
  // True means a failed, opted-in e2e child lacks the matching join completion. Stop with
  // proof_lost before resuming the join, or when evaluating it leaves children outstanding.
  lostJoinProof?(checkpoint: WorkflowCheckpointV1, groupAttempt: string): Promise<boolean>;
}

async function routed(checkpoint: WorkflowCheckpointV1, attempt: string, decision: WorkflowDecision, options: RecoveryOptions): Promise<WorkflowDecision> {
  return options.baseline === undefined ? decision : routeE2eBaseline(decision, await options.baseline(checkpoint, attempt));
}

async function lostProof(checkpoint: WorkflowCheckpointV1, groupAttempt: string, options: RecoveryOptions): Promise<boolean> {
  return options.lostJoinProof !== undefined && (await options.lostJoinProof(checkpoint, groupAttempt));
}

type Held = { checkpoint: WorkflowCheckpointV1 };

export type RecoveryOutcome =
  | { kind: 'no_checkpoint' }
  | (Held & { kind: 'held' })
  | (Held & { kind: 'ready'; stepId: string; attempt: string; session: SessionReference | null })
  | (Held & { kind: 'pending_session'; stepId: string; session: SessionReference })
  | (Held & { kind: 'completed' | 'human_stop' | 'cost_stop'; decision: WorkflowDecision })
  | (Held & { kind: 'waiting'; decision: WorkflowDecision; until: string })
  | (Held & { kind: 'finalize_effect'; receipt: EffectReceipt })
  | (Held & { kind: 'children'; groupAttempt: string; children: { childId: string; attempt: string }[] })
  | (Held & { kind: 'delivery_interrupted'; stepId: string; attempt: string })
  | (Held & { kind: 'running'; stepId: string; attempt: string })
  | (Held & { kind: 'dispatch'; stepId: string })
  | (Held & { kind: 'needs_human'; intent: EffectIntent; reason: 'conflicting' | 'unavailable' })
  | (Held & { kind: 'proof_lost' });

// Bound replay so a decision loop fails instead of keeping the runner busy.
const MAX_STEPS = 16;

// Return the last committed checkpoint. Store refusals propagate unchanged.
export async function recoverWorkflow(store: WorkflowCheckpointStore, options: RecoveryOptions): Promise<RecoveryOutcome> {
  const resolution = options.effectResolution;
  if (resolution !== undefined && resolution.proof.kind !== 'present' && resolution.proof.kind !== 'absent') {
    throw new FactoryError('bad_request', 'An effect is resolved as present or absent only.');
  }
  let checkpoint = await store.load();
  if (checkpoint === undefined) {
    return { kind: 'no_checkpoint' };
  }
  if (options.replayConfirmed !== undefined && (await options.replayConfirmed(checkpoint))) {
    checkpoint = (await store.load())!;
  }
  if (options.restoreHold !== undefined && (await options.restoreHold(checkpoint))) {
    return { kind: 'held', checkpoint: (await store.load())! };
  }
  const snapshot = (await store.snapshot())!;
  const workflow = snapshot.payload.workflow;
  // Apply the run's frozen caps to every guard and evaluation during replay.
  const budget = budgetOf(snapshot);
  const effects = await resolveEffects(store, checkpoint, options);
  if ('kind' in effects) {
    return effects;
  }
  checkpoint = effects.checkpoint;
  for (let step = 0; step < MAX_STEPS; step += 1) {
    const pending = checkpoint.decisions.pending;
    if (pending !== null) {
      if (options.holds !== undefined && !(await options.holds(checkpoint, pending.id, pending.decision))) {
        return { kind: 'proof_lost', checkpoint };
      }
      checkpoint = await store.applyDecision(pending.id);
      continue;
    }
    const position = positionOf(checkpoint);
    const attempt = position.attempt;
    const record = attempt === null ? undefined : checkpoint.attempts[attempt];
    const last = checkpoint.decisions.last;
    if (attempt === null || record === undefined) {
      if (last !== null && samePosition(last.decision.source, position) && holds(last.decision)) {
        return held(checkpoint, last.decision);
      }
      // Check the budget at the new position so a replayed decision cannot dispatch past the cap.
      const stop = dispatchBudgetStop(workflow, checkpoint.usage, budget);
      if (stop !== undefined) {
        checkpoint = await decide(store, `budget:after:${last?.id ?? 'start'}`, { source: position, findings: [], iterationDelta: 0, kind: 'needs_human', at: position.stepId, reason: stop }, options);
        continue;
      }
      return options.ownedElsewhere === true ? { kind: 'dispatch', checkpoint, stepId: position.stepId } : allocate(store, checkpoint, workflow, options, undefined);
    }
    if (last !== null && samePosition(last.decision.source, position)) {
      const release = releaseDecision(checkpoint, workflow, last.decision, options, budget);
      if (release === undefined) {
        return held(checkpoint, last.decision);
      }
      checkpoint = await decide(store, `release:${attempt}`, release, options);
      continue;
    }
    const join = record.disposition === 'active' && checkpoint.joins !== undefined && Object.hasOwn(checkpoint.joins, attempt) ? checkpoint.joins[attempt]! : undefined;
    const attempts = checkpoint.attempts;
    // Delivery interruption takes precedence over join replay and caller-owned dispatch.
    const open = (candidate: string): boolean => attempts[candidate] !== undefined && attempts[candidate].disposition !== 'completed' && options.isDelivery?.(attempts[candidate].stepId) === true;
    const delivery = join === undefined ? (open(attempt) ? attempt : undefined) : Object.values(join.childAttempts).find(open);
    if (delivery !== undefined) {
      return interruptDelivery(store, checkpoint, delivery, options);
    }
    if (join !== undefined && (await lostProof(checkpoint, attempt, options))) {
      return { kind: 'proof_lost', checkpoint };
    }
    const unsettled = join !== undefined && join.plan.childIds.some((childId) => attempts[join.childAttempts[childId]!]?.disposition !== 'completed');
    if (options.ownedElsewhere === true && record.disposition === 'active' && (join === undefined || unsettled)) {
      return { kind: 'running', checkpoint, stepId: record.stepId, attempt };
    }
    if (join !== undefined) {
      const replayed = await replayJoin(store, checkpoint, workflow, join, options, budget);
      if ('kind' in replayed) {
        return replayed;
      }
      checkpoint = replayed.checkpoint;
      continue;
    }
    if (record.disposition === 'active') {
      const usage = options.interruptedUsage?.attempt === attempt ? options.interruptedUsage.usage : {};
      checkpoint = await store.interruptAttempt(attempt, usage);
      continue;
    }
    if (record.disposition === 'interrupted') {
      const stop = dispatchBudgetStop(workflow, checkpoint.usage, budget);
      if (stop !== undefined) {
        checkpoint = await decide(store, `budget:${attempt}`, { source: position, findings: [], iterationDelta: 0, kind: 'needs_human', at: position.stepId, reason: stop }, options);
        continue;
      }
      return options.ownedElsewhere === true ? { kind: 'dispatch', checkpoint, stepId: position.stepId } : allocate(store, checkpoint, workflow, options, attempt);
    }
    const joined = checkpoint.joins !== undefined && Object.hasOwn(checkpoint.joins, attempt) ? checkpoint.joins[attempt]! : undefined;
    if (joined !== undefined) {
      // The completion can survive a crash before its decision is staged.
      const outcome = evaluateParallel(workflow, { ...position, attempt }, joined.plan, joined.childAttempts, joined.completions, contextOf(checkpoint, options.now, budget));
      if (outcome.kind === 'pending') {
        if (await lostProof(checkpoint, attempt, options)) {
          return { kind: 'proof_lost', checkpoint };
        }
        throw new Error('A completed group attempt has outstanding children.');
      }
      checkpoint = await decide(store, `join:${attempt}`, await routed(checkpoint, attempt, outcome.decision, options), options);
      continue;
    }
    const result = checkpoint.results[record.stepId];
    const limited = result?.status === 'fail' && checkpoint.context.providerLimit !== undefined;
    const decision = evaluateSequential(workflow, position, result, contextOf(checkpoint, options.now, budget));
    if (decision.kind === 'wait') {
      return { kind: 'waiting', checkpoint, decision, until: decision.providerLimit.resets_at };
    }
    checkpoint = await decide(store, `${limited ? 'reset' : 'result'}:${attempt}`, await routed(checkpoint, attempt, decision, options), options);
  }
  throw new Error('The workflow recovery did not settle.');
}

// Replacements preserve settled siblings. An interruption charges usage without counting a failure.
async function replayJoin(store: WorkflowCheckpointStore, start: WorkflowCheckpointV1, workflow: EffectiveWorkflow, join: JoinRecord, options: RecoveryOptions, budget: EffectiveCaps | undefined): Promise<RecoveryOutcome | { checkpoint: WorkflowCheckpointV1 }> {
  let checkpoint = start;
  const groupAttempt = join.plan.groupAttempt;
  const startedAt = new Date(options.now).toISOString();
  for (const childId of join.plan.childIds) {
    const current = checkpoint.joins![groupAttempt]!.childAttempts[childId]!;
    if (checkpoint.attempts[current]?.disposition === 'completed') {
      continue;
    }
    if (options.isDelivery?.(childId) === true) {
      return interruptDelivery(store, checkpoint, current, options);
    }
    // Charge interrupted usage before checking the replacement's budget.
    if (checkpoint.attempts[current]?.disposition === 'active') {
      checkpoint = await store.interruptAttempt(current, options.interruptedUsage?.attempt === current ? options.interruptedUsage.usage : {});
    }
    const stop = dispatchBudgetStop(workflow, checkpoint.usage, budget);
    if (stop !== undefined) {
      const position = { ...positionOf(checkpoint), attempt: groupAttempt };
      return { checkpoint: await decide(store, `budget:${current}`, { source: position, findings: [], iterationDelta: 0, kind: 'needs_human', at: position.stepId, reason: stop }, options) };
    }
    checkpoint = await store.replaceChild(groupAttempt, childId, startedAt, {}, options.usageKeys(childId));
  }
  const now = checkpoint.joins![groupAttempt]!;
  const position = { ...positionOf(checkpoint), attempt: groupAttempt };
  const outcome = evaluateParallel(workflow, position, now.plan, now.childAttempts, now.completions, contextOf(checkpoint, options.now, budget));
  if (outcome.kind === 'pending') {
    if (await lostProof(checkpoint, groupAttempt, options)) {
      return { kind: 'proof_lost', checkpoint };
    }
    return { kind: 'children', checkpoint, groupAttempt, children: outcome.outstanding.map((each) => ({ ...each })) };
  }
  checkpoint = await store.completeAttempt(outcome.result, {});
  return { checkpoint: await decide(store, `join:${groupAttempt}`, await routed(checkpoint, groupAttempt, outcome.decision, options), options) };
}

// Return interrupted delivery to the caller for repair (ADR 0006, "Delivery").
async function interruptDelivery(store: WorkflowCheckpointStore, start: WorkflowCheckpointV1, attempt: string, options: RecoveryOptions): Promise<RecoveryOutcome> {
  let checkpoint = start;
  if (checkpoint.attempts[attempt]!.disposition === 'active') {
    const usage = options.interruptedUsage?.attempt === attempt ? options.interruptedUsage.usage : {};
    checkpoint = await store.interruptAttempt(attempt, usage);
  }
  return { kind: 'delivery_interrupted', checkpoint, stepId: checkpoint.attempts[attempt]!.stepId, attempt };
}

// How routing reads a result after a person's Yes at its edge cap: as a pass with no findings. The
// saved result stays a failure. A later visit of the step has a result of its own.
export function routedResult(result: WorkflowResult, attempts: WorkflowCheckpointV1['attempts']): WorkflowResult {
  const answer = Object.hasOwn(attempts, result.attempt) ? attempts[result.attempt]!.cap_answer?.answer : undefined;
  return answer === 'yes' ? { stepId: result.stepId, attempt: result.attempt, status: 'pass', findings: [] } : result;
}

// Pass epoch milliseconds and any caps from the verified snapshot.
export function contextOf(checkpoint: WorkflowCheckpointV1, now: number, budget: EffectiveCaps | undefined): WorkflowContext {
  const { facts, edgeCapSettings, providerLimit } = checkpoint.context;
  const results = Object.fromEntries(Object.entries(checkpoint.results).map(([stepId, result]) => [stepId, routedResult(result, checkpoint.attempts)]));
  return { facts, edgeCapSettings, results, usage: checkpoint.usage, now, attempts: checkpoint.attempts, ...(providerLimit !== undefined ? { providerLimit } : {}), ...(budget !== undefined ? { budget } : {}) };
}

export function sessionUsable(job: { session_id: string | null }, reference: string | null): boolean {
  return job.session_id !== null && reference === job.session_id;
}

// Leave a decision pending when its proof fails after staging so recovery stops at that decision.
async function decide(store: WorkflowCheckpointStore, id: string, decision: WorkflowDecision, options: Pick<RecoveryOptions, 'holds'>): Promise<WorkflowCheckpointV1> {
  const staged = await store.stageDecision(id, decision);
  if (options.holds !== undefined && !(await options.holds(staged, id, decision))) {
    return staged;
  }
  return store.applyDecision(id);
}

const holds = (decision: WorkflowDecision): boolean => decision.kind === 'needs_human' || (decision.kind === 'advance' && decision.to === null);

function held(checkpoint: WorkflowCheckpointV1, decision: WorkflowDecision): RecoveryOutcome {
  if (decision.kind === 'needs_human') {
    const cost = decision.reason.code === 'cost_cap' || decision.reason.code === 'usage_incomplete';
    return { kind: cost ? 'cost_stop' : 'human_stop', checkpoint, decision };
  }
  if (decision.kind === 'advance' && decision.to === null) {
    return { kind: 'completed', checkpoint, decision };
  }
  throw new Error('A decision that moves the job holds no position.');
}

// Undefined keeps the hold. The user must release the matching position at or after the reset.
// A budget stop can then take the place of the retry.
function releaseDecision(checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, decision: WorkflowDecision, options: RecoveryOptions, budget: EffectiveCaps | undefined): WorkflowDecision | undefined {
  const limit = checkpoint.context.providerLimit;
  const position = positionOf(checkpoint);
  if (decision.kind !== 'needs_human' || decision.reason.code !== 'manual_reset' || limit === undefined || options.manualReset === undefined
    || !samePosition(options.manualReset, position) || !(options.now >= Date.parse(limit.resets_at))) {
    return undefined;
  }
  const base = { source: position, findings: [], iterationDelta: 0 as const };
  const stop = dispatchBudgetStop(workflow, checkpoint.usage, budget);
  return stop !== undefined
    ? { ...base, kind: 'needs_human', at: position.stepId, reason: stop }
    : { ...base, kind: 'retry', to: position.stepId, rule: { kind: 'provider_reset' } };
}

function stepOf(workflow: EffectiveWorkflow, stepId: string): Step | undefined {
  const node = place(workflow.flow).find((placed) => placed.node.id === stepId)?.node;
  return node === undefined || isGroup(node) ? undefined : node;
}

function providerOf(workflow: EffectiveWorkflow, node: Step): LimitProvider | undefined {
  const executors = workflow.bindings.executors ?? {};
  const executor = Object.hasOwn(executors, node.executor) ? executors[node.executor] : undefined;
  return executor?.kind === 'agent' && (executor.handler === 'claude' || executor.handler === 'codex') ? executor.handler : undefined;
}

// The interrupted attempt's own session takes precedence over the configured resume source.
function savedSession(checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, stepId: string, interrupted: string | undefined): SessionReference | undefined {
  const entries = PROVIDERS.flatMap((provider) => Object.entries(checkpoint.sessions[provider] ?? {}).map(([sourceStepId, saved]) => ({ provider, sourceStepId, ...saved })));
  const own = interrupted === undefined ? undefined : entries.find((entry) => entry.attempt === interrupted && entry.sourceStepId === stepId);
  if (own !== undefined) {
    return { provider: own.provider, sourceStepId: own.sourceStepId, reference: own.reference };
  }
  const node = stepOf(workflow, stepId);
  const provider = node === undefined ? undefined : providerOf(workflow, node);
  if (node === undefined || provider === undefined || typeof node.session !== 'object') {
    return undefined;
  }
  const source = node.session.resume;
  const saved = checkpoint.sessions[provider]?.[source];
  return saved === undefined ? undefined : { provider, sourceStepId: source, reference: saved.reference };
}

// Leave the attempt unallocated if the probe is inconclusive. An unavailable session starts fresh.
async function allocate(store: WorkflowCheckpointStore, checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, options: RecoveryOptions, interrupted: string | undefined): Promise<RecoveryOutcome> {
  const stepId = checkpoint.position.stepId;
  const saved = savedSession(checkpoint, workflow, stepId, interrupted);
  const probe = saved === undefined ? 'unavailable' : await options.probeSession(options.worktree, saved);
  if (probe === 'inconclusive') {
    return { kind: 'pending_session', checkpoint, stepId, session: saved! };
  }
  const next = await store.beginAttempt(positionOf(checkpoint), new Date(options.now).toISOString(), options.usageKeys(stepId));
  return { kind: 'ready', checkpoint: next, stepId, attempt: next.position.attempt!, session: probe === 'usable' ? saved! : null };
}

// Return the first receipt for finalization only after every active effect has a receipt or a
// recorded absence, as required to complete the attempt. Conflicts or unavailable proof hold
// recovery until the user resolves that effect key and attempt.
async function resolveEffects(store: WorkflowCheckpointStore, start: WorkflowCheckpointV1, options: RecoveryOptions): Promise<RecoveryOutcome | { checkpoint: WorkflowCheckpointV1 }> {
  let checkpoint = start;
  let finalize: EffectReceipt | undefined;
  // Effect digests cannot be array indexes, so Object.keys keeps their insertion order.
  for (const key of Object.keys(start.effects)) {
    const record = checkpoint.effects[key]!.at(-1)!;
    const { intent } = record;
    if (checkpoint.attempts[intent.attempt]?.disposition !== 'active' || record.proof?.kind === 'absent') {
      continue;
    }
    if (record.receipt !== undefined) {
      finalize ??= record.receipt;
      continue;
    }
    const resolution = options.effectResolution;
    const ambiguous = record.proof?.kind === 'conflicting' || record.proof?.kind === 'unavailable';
    let proof: EffectProof;
    if (ambiguous) {
      if (resolution === undefined || resolution.key !== key || resolution.attempt !== intent.attempt) {
        return { kind: 'needs_human', checkpoint, intent, reason: record.proof!.kind as 'conflicting' | 'unavailable' };
      }
      proof = resolution.proof;
    } else {
      proof = await options.probeEffect(options.worktree, intent);
    }
    if (proof.kind === 'present' && !receiptMatches(intent, proof.receipt)) {
      proof = { kind: 'conflicting' };
    }
    if (proof.kind !== record.proof?.kind || proof.kind === 'present') {
      checkpoint = await store.recordEffectProof(key, intent.attempt, proof);
    }
    if (proof.kind === 'present') {
      finalize ??= proof.receipt;
    } else if (proof.kind !== 'absent') {
      return { kind: 'needs_human', checkpoint, intent, reason: proof.kind };
    }
  }
  return finalize === undefined ? { checkpoint } : { kind: 'finalize_effect', checkpoint, receipt: finalize };
}
