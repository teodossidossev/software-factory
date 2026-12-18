// The recovery of a frozen workflow after an interruption or a takeover: from the job's checkpoint
// (src/workflow-checkpoint.ts), what the job does next. Nothing in production calls it yet; the
// classic routing drives every job. It changes the checkpoint only through the store (so only the
// job's runner may recover it) and makes no Git write or remote call: the probes are the caller's.
//
// The order:
// 0. A confirmed decision batch's Yes a cut left, when the caller gives replayConfirmed: replayed
//    first, its proof checked by the hook. Then a decision request's hold, when the caller gives
//    restoreHold: a request that holds the job stops the recovery there (held), before any effect,
//    decision or attempt is replayed.
// 1. Unfinished effects first, in the order their intents were recorded: the latest record of each
//    whose attempt is still active and whose absence is not recorded (the store completes an
//    attempt only once each of its effects has a receipt or is proven absent, interrupts it only
//    once each is proven absent, takes no receipt or other proof after an absence, and no receipt
//    after a conflicting or unavailable proof).
//    An effect without a receipt is probed in the supplied worktree: a present proof whose receipt
//    is exactly the intent's, of the same attempt, is kept as the receipt; a mismatched receipt
//    counts as conflicting; absent is recorded; conflicting and unavailable are recorded and stop
//    the job (needs_human) until an explicit resolution of that key and attempt, present (its
//    receipt checked the same way) or absent, settles them. Once every effect is settled, the
//    first receipt, recorded or proven, asks the caller to finish the step with it
//    (finalize_effect); with none, the attempt is retried after its absences.
// 2. A staged decision is applied by its ID (its source the saved position); applying again is
//    inert. One whose proof no longer holds (the caller's holds) is not applied (proof_lost); a
//    decision this recovery evaluates (3, 4a) is rechecked the same way between its staging and its
//    application, and left pending for this step when its proof is lost.
// 3. A completed attempt whose result has no decision yet is evaluated (evaluateSequential), a
//    failure too, and its decision staged and applied under result:<attempt>, or reset:<attempt>
//    for a failure under a provider limit. Before the reset the job waits, with nothing staged; at
//    or after it, the evaluator's provider_reset (a new attempt, the budget guard first) or
//    manual_reset (a stop) applies. A stop holds (human_stop, cost_stop for cost_cap and
//    usage_incomplete) until a decision is staged explicitly; a manual_reset hold is released, at
//    or after the reset, by a manualReset equal to the position, as a retry under
//    release:<attempt> after the budget guard. A completion holds (completed).
// 4a. A parallel group's active attempt with a join (the checkpoint's joins) is replayed: its
//    settled children kept, each other planned child replaced by a new attempt (an active one
//    interrupted first, its usage settled once; no failure, no counter charged; the budget guard
//    before each replacement, its stop applied under budget:<child attempt>), the outstanding
//    ones returned (children); once all settled, the joined result completes the group's attempt
//    and its decision (evaluateParallel) is staged and applied under join:<group attempt>, also
//    when a group attempt completed before its decision was kept. A join that cannot finish on its
//    proof (the caller's lostJoinProof) ends the recovery (proof_lost) before any child is replaced
//    or left running, and where its evaluation stays pending. A delivery step (isDelivery) that
//    did not complete, alone or a group's child, is never replaced or retried: an active one is
//    marked interrupted, the run is pinned to classic (superseded: delivery) and the step goes the
//    classic way (delivery_interrupted), whatever ownedElsewhere says.
// 4b. With ownedElsewhere (another engine runs the steps): an active attempt, a group's included
//    while a child is unsettled, is left as it is (running), and step 5 and an interrupted attempt
//    allocate nothing (dispatch); stops, releases, staged decisions and settled joins replay as above.
// 4. An active attempt without a result is interrupted once (its usage settled with
//    interruptedUsage when it names that attempt) and its step retried: no failure, no counter
//    charged, the budget guard (src/workflow-evaluator.ts's dispatchBudgetStop, with the snapshot's
//    frozen fuse: src/workflow-checkpoint-budget.ts's budgetOf) first, its stop applied under
//    budget:<attempt>.
// 5. A position without an attempt (the first, or one a decision moved the job to, an explicitly
//    staged one too) passes the budget guard first: its stop is applied under
//    budget:after:<the last applied decision's ID, or start> and holds there as cost_stop, so no
//    staged decision dispatches past the budget. Otherwise the position is allocated a new
//    attempt (ready). The session it resumes, the one the interrupted attempt left, else the
//    latest of the step's resume source for its executor's provider, is probed in the supplied
//    worktree first: usable resumes it, unavailable or none starts fresh (session null),
//    inconclusive leaves the allocation pending (pending_session).
import { FactoryError } from './errors.js';
import type { LimitProvider } from './usage-limit.js';
import { dispatchBudgetStop, evaluateSequential, type WorkflowContext, type WorkflowDecision, type WorkflowPosition } from './workflow-evaluator.js';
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
  // The job's worktree as it is now (relocated on a takeover), where the probes look.
  worktree: string;
  // The providers a new attempt of the step is expected to report usage for.
  usageKeys(stepId: string): readonly UsageKey[];
  probeSession(worktree: string, reference: SessionReference): Promise<'usable' | 'unavailable' | 'inconclusive'>;
  probeEffect(worktree: string, intent: EffectIntent): Promise<EffectProof>;
  // The usage the interrupted attempt reported, when known.
  interruptedUsage?: { attempt: string; usage: Usage };
  // The user's release of a manual_reset hold at this position.
  manualReset?: WorkflowPosition;
  // The user's resolution of an effect that stopped the job.
  effectResolution?: { key: string; attempt: string; proof: { kind: 'present'; receipt: EffectReceipt } | { kind: 'absent' } };
  // Whether a step is a delivery step (commit, hand-over, push): one that did not complete pins the
  // run and goes the classic way (delivery_interrupted), never a new attempt. Absent: none is.
  isDelivery?(stepId: string): boolean;
  // The steps run by another engine than the caller's (the classic parts): an active attempt, or a
  // join with an unsettled child, is left as it is (running), and a position without an attempt (or
  // with an interrupted one) is allocated none (dispatch): only the bookkeeping is replayed.
  ownedElsewhere?: boolean;
  // A decision request's hold restored before any replay or dispatch (a staged request whose stop
  // was cut off, a consumed answer whose continuation did not run;
  // src/execution/workflow-decisions.ts's restoreDecisionHold): true when the job is held, and the
  // recovery then replays nothing (held). Absent: no request holds.
  restoreHold?(checkpoint: WorkflowCheckpointV1): Promise<boolean>;
  // The E2E comparison of the opted-in e2e failure a decision at attempt turns on (its join's e2e
  // child, or a standalone e2e step's own attempt; src/workflow-e2e-baseline.ts's failureVerdict
  // against the job's stored target): its verified verdict, unverified when its proof is lost (no
  // comparison kept included), undefined when the decision turns on no such failure. Each decision
  // the recovery evaluates (3, 4a) is routed by it (routeE2eBaseline) before it is staged. Absent:
  // no comparison is read.
  baseline?(checkpoint: WorkflowCheckpointV1, attempt: string): Promise<BaselineInput>;
  // Whether a staged decision still stands on its proof (src/workflow-e2e-baseline.ts's
  // stagedProofHolds), asked just before step 2 applies it, and just after this recovery stages one
  // it evaluated: false applies nothing and ends the recovery (proof_lost). Absent: every staged
  // decision is applied.
  holds?(checkpoint: WorkflowCheckpointV1, id: string, decision: WorkflowDecision): Promise<boolean>;
  // A confirmed decision batch's Yes a cut left before its members were consumed
  // (src/execution/workflow-confirmation.ts's replayConfirmed), once its proof (the receipt and each
  // member's confirmed head) is checked: replayed before any hold or dispatch. True when it replayed
  // anything (the checkpoint is read again). Absent: none.
  replayConfirmed?(checkpoint: WorkflowCheckpointV1): Promise<boolean>;
  // Whether a join cannot finish on its proof (src/workflow-e2e-baseline.ts's lostJoinProof: an
  // opted-in e2e child completed on a failed run, its exact failed completion missing), asked for a
  // group's attempt with a join before an active one is left running (ownedElsewhere) or its
  // unfinished children replaced, and where its evaluation stays pending (4a, and a completed group's
  // join deciding again): true ends the recovery (proof_lost), nothing staged. Absent: never.
  lostJoinProof?(checkpoint: WorkflowCheckpointV1, groupAttempt: string): Promise<boolean>;
}

// A decision the recovery evaluated at attempt, routed by the comparison of the e2e failure it turns on (baseline).
async function routed(checkpoint: WorkflowCheckpointV1, attempt: string, decision: WorkflowDecision, options: RecoveryOptions): Promise<WorkflowDecision> {
  return options.baseline === undefined ? decision : routeE2eBaseline(decision, await options.baseline(checkpoint, attempt));
}

// Whether the join of a group's attempt cannot finish on its proof (lostJoinProof); false without the option.
async function lostProof(checkpoint: WorkflowCheckpointV1, groupAttempt: string, options: RecoveryOptions): Promise<boolean> {
  return options.lostJoinProof !== undefined && (await options.lostJoinProof(checkpoint, groupAttempt));
}

type Held = { checkpoint: WorkflowCheckpointV1 };

export type RecoveryOutcome =
  | { kind: 'no_checkpoint' }
  // A decision request holds the job (restoreHold): nothing replayed, nothing dispatched.
  | (Held & { kind: 'held' })
  | (Held & { kind: 'ready'; stepId: string; attempt: string; session: SessionReference | null })
  | (Held & { kind: 'pending_session'; stepId: string; session: SessionReference })
  | (Held & { kind: 'completed' | 'human_stop' | 'cost_stop'; decision: WorkflowDecision })
  | (Held & { kind: 'waiting'; decision: WorkflowDecision; until: string })
  | (Held & { kind: 'finalize_effect'; receipt: EffectReceipt })
  // A parallel group's attempt whose outstanding children run next, each at its current attempt.
  | (Held & { kind: 'children'; groupAttempt: string; children: { childId: string; attempt: string }[] })
  // An interrupted delivery step: the classic recovery's (mr_serve_restarted, the hand-over's repair).
  | (Held & { kind: 'delivery_interrupted'; stepId: string; attempt: string })
  // ownedElsewhere: the step's attempt the other engine runs, left as it is; the step to dispatch.
  | (Held & { kind: 'running'; stepId: string; attempt: string })
  | (Held & { kind: 'dispatch'; stepId: string })
  | (Held & { kind: 'needs_human'; intent: EffectIntent; reason: 'conflicting' | 'unavailable' })
  // A staged decision whose proof no longer holds (holds): nothing applied; the caller's recovery stop.
  | (Held & { kind: 'proof_lost' });

// More moves than any recovery makes (an interruption, a staged decision, a release, then the
// allocation): a loop past it is a bug, not a state.
const MAX_STEPS = 16;

// What the job does next, by the order of the file's header; the outcome carries the checkpoint as
// last committed. Refusals of the store (a malformed, linked or foreign checkpoint, the lock, a
// conflict) propagate as they are.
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
  // The frozen fuse's caps (src/workflow-checkpoint-budget.ts's budgetOf): every guard and evaluation below applies them.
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
    // A delivery step that did not complete, alone or as a child of this group: never a new attempt.
    const open = (candidate: string): boolean => attempts[candidate] !== undefined && attempts[candidate].disposition !== 'completed' && options.isDelivery?.(attempts[candidate].stepId) === true;
    const delivery = join === undefined ? (open(attempt) ? attempt : undefined) : Object.values(join.childAttempts).find(open);
    if (delivery !== undefined) {
      return pinDelivery(store, checkpoint, delivery, options);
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
      // The group's attempt completed before its join's decision was kept: the join decides again.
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

// A parallel group's attempt replayed (the header's 4a): each planned child whose current attempt
// is not completed is replaced by a new attempt (an active one interrupted first, its usage settled
// once; no failure, no traversal), the settled children kept; outstanding children go back to the
// caller (children). Once every child settled, the joined result completes the group's attempt and
// its decision is staged and applied under join:<group attempt>, the budget guard and caps the
// evaluator's (evaluateParallel).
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
      return pinDelivery(store, checkpoint, current, options);
    }
    // An active child interrupted first, its usage settled once; its replacement passes the budget
    // guard, whose stop holds the group (budget:<child attempt>).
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

// A delivery step that did not complete (ADR 0006's delivery exception): an active attempt marked
// interrupted (its usage settled once, with interruptedUsage when it names it), then the run pinned
// to classic (superseded: delivery), and the step left to the classic recovery; never a new attempt.
async function pinDelivery(store: WorkflowCheckpointStore, start: WorkflowCheckpointV1, attempt: string, options: RecoveryOptions): Promise<RecoveryOutcome> {
  let checkpoint = start;
  if (checkpoint.attempts[attempt]!.disposition === 'active') {
    const usage = options.interruptedUsage?.attempt === attempt ? options.interruptedUsage.usage : {};
    checkpoint = await store.interruptAttempt(attempt, usage);
  }
  checkpoint = await store.supersede('delivery');
  return { kind: 'delivery_interrupted', checkpoint, stepId: checkpoint.attempts[attempt]!.stepId, attempt };
}

// The evaluator's context from the checkpoint at now (epoch milliseconds), with the caps of the job's
// frozen fuse when there are, derived by the caller from the verified snapshot
// (src/workflow-checkpoint-budget.ts's budgetOf, budgetIn).
export function contextOf(checkpoint: WorkflowCheckpointV1, now: number, budget: EffectiveCaps | undefined): WorkflowContext {
  const { facts, edgeCapSettings, providerLimit } = checkpoint.context;
  return { facts, edgeCapSettings, results: checkpoint.results, usage: checkpoint.usage, now, ...(providerLimit !== undefined ? { providerLimit } : {}), ...(budget !== undefined ? { budget } : {}) };
}

// Whether a recorded session can be resumed, by the classic Go on's check (ControlPart.resumePrompt):
// classic resumes the job's own session while job.session_id is set; any other session, or none, is
// not available, and the turn starts fresh.
export function sessionUsable(job: { session_id: string | null }, reference: string | null): boolean {
  return job.session_id !== null && reference === job.session_id;
}

// A decision staged and applied under its ID.
// A decision staged, its proof rechecked (options.holds) and applied; one whose proof no longer holds
// is left pending, so step 2 ends the recovery on it (proof_lost) before anything is applied.
async function decide(store: WorkflowCheckpointStore, id: string, decision: WorkflowDecision, options: Pick<RecoveryOptions, 'holds'>): Promise<WorkflowCheckpointV1> {
  const staged = await store.stageDecision(id, decision);
  if (options.holds !== undefined && !(await options.holds(staged, id, decision))) {
    return staged;
  }
  return store.applyDecision(id);
}

// Whether a decision holds the position (a stop or a completion) rather than moving the job.
const holds = (decision: WorkflowDecision): boolean => decision.kind === 'needs_human' || (decision.kind === 'advance' && decision.to === null);

// The outcome of a decision that holds the position: a completion or a stop.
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

// The release of a manual_reset hold: a matching manualReset at or after the reset, the budget
// guard first; undefined when the hold stays.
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

// The step of this ID; undefined for a group or an ID the workflow lacks.
function stepOf(workflow: EffectiveWorkflow, stepId: string): Step | undefined {
  const node = place(workflow.flow).find((placed) => placed.node.id === stepId)?.node;
  return node === undefined || isGroup(node) ? undefined : node;
}

// The provider of a step's executor: its agent handler when that is claude or codex.
function providerOf(workflow: EffectiveWorkflow, node: Step): LimitProvider | undefined {
  const executors = workflow.bindings.executors ?? {};
  const executor = Object.hasOwn(executors, node.executor) ? executors[node.executor] : undefined;
  return executor?.kind === 'agent' && (executor.handler === 'claude' || executor.handler === 'codex') ? executor.handler : undefined;
}

// The session a new attempt of the step would resume: the one the interrupted attempt left, else
// the latest its resume source left for its executor's provider; undefined when there is none.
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

// A new attempt at the position, after its session's probe; pending while the probe is
// inconclusive.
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

// The unfinished effects settled in the order their intents were recorded: the first that stops
// the job is the outcome. Every other effect is settled before the first receipt (recorded or
// proven) is returned for finalization, since the store completes the attempt only once each of
// its effects has a receipt or is proven absent. With no receipt, the outcome is the checkpoint
// with every absence recorded.
async function resolveEffects(store: WorkflowCheckpointStore, start: WorkflowCheckpointV1, options: RecoveryOptions): Promise<RecoveryOutcome | { checkpoint: WorkflowCheckpointV1 }> {
  let checkpoint = start;
  let finalize: EffectReceipt | undefined;
  // A key is never an array index, so the keys keep the order the intents were recorded in.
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
