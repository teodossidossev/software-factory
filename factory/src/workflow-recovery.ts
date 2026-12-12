// The recovery of a frozen workflow after an interruption or a takeover: from the job's checkpoint
// (src/workflow-checkpoint.ts), what the job does next. Nothing in production calls it yet; the
// classic routing drives every job. It changes the checkpoint only through the store (so only the
// job's runner may recover it) and makes no Git write or remote call: the probes are the caller's.
//
// The order:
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
//    inert.
// 3. A completed attempt whose result has no decision yet is evaluated (evaluateSequential), a
//    failure too, and its decision staged and applied under result:<attempt>, or reset:<attempt>
//    for a failure under a provider limit. Before the reset the job waits, with nothing staged; at
//    or after it, the evaluator's provider_reset (a new attempt, the budget guard first) or
//    manual_reset (a stop) applies. A stop holds (human_stop, cost_stop for cost_cap and
//    usage_incomplete) until a decision is staged explicitly; a manual_reset hold is released, at
//    or after the reset, by a manualReset equal to the position, as a retry under
//    release:<attempt> after the budget guard. A completion holds (completed).
// 4. An active attempt without a result is interrupted once (its usage settled with
//    interruptedUsage when it names that attempt) and its step retried: no failure, no counter
//    charged, the budget guard (src/workflow-evaluator.ts's dispatchBudgetStop) first, its stop
//    applied under budget:<attempt>.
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
import { type EffectiveWorkflow } from './workflow.js';
import { positionOf, samePosition, type WorkflowCheckpointStore } from './workflow-checkpoint.js';
import { type EffectIntent, type EffectProof, type EffectReceipt, PROVIDERS, receiptMatches, type SessionReference, type Usage, type UsageKey, type WorkflowCheckpointV1 } from './workflow-checkpoint-schema.js';
import { isGroup, type Step } from './workflow-schema.js';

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
}

type Held = { checkpoint: WorkflowCheckpointV1 };

export type RecoveryOutcome =
  | { kind: 'no_checkpoint' }
  | (Held & { kind: 'ready'; stepId: string; attempt: string; session: SessionReference | null })
  | (Held & { kind: 'pending_session'; stepId: string; session: SessionReference })
  | (Held & { kind: 'completed' | 'human_stop' | 'cost_stop'; decision: WorkflowDecision })
  | (Held & { kind: 'waiting'; decision: WorkflowDecision; until: string })
  | (Held & { kind: 'finalize_effect'; receipt: EffectReceipt })
  | (Held & { kind: 'needs_human'; intent: EffectIntent; reason: 'conflicting' | 'unavailable' });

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
  const workflow = (await store.snapshot())!.payload.workflow;
  const effects = await resolveEffects(store, checkpoint, options);
  if ('kind' in effects) {
    return effects;
  }
  checkpoint = effects.checkpoint;
  for (let step = 0; step < MAX_STEPS; step += 1) {
    const pending = checkpoint.decisions.pending;
    if (pending !== null) {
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
      const stop = dispatchBudgetStop(workflow, checkpoint.usage);
      if (stop !== undefined) {
        checkpoint = await decide(store, `budget:after:${last?.id ?? 'start'}`, { source: position, findings: [], iterationDelta: 0, kind: 'needs_human', at: position.stepId, reason: stop });
        continue;
      }
      return allocate(store, checkpoint, workflow, options, undefined);
    }
    if (last !== null && samePosition(last.decision.source, position)) {
      const release = releaseDecision(checkpoint, workflow, last.decision, options);
      if (release === undefined) {
        return held(checkpoint, last.decision);
      }
      checkpoint = await decide(store, `release:${attempt}`, release);
      continue;
    }
    if (record.disposition === 'active') {
      const usage = options.interruptedUsage?.attempt === attempt ? options.interruptedUsage.usage : {};
      checkpoint = await store.interruptAttempt(attempt, usage);
      continue;
    }
    if (record.disposition === 'interrupted') {
      const stop = dispatchBudgetStop(workflow, checkpoint.usage);
      if (stop !== undefined) {
        checkpoint = await decide(store, `budget:${attempt}`, { source: position, findings: [], iterationDelta: 0, kind: 'needs_human', at: position.stepId, reason: stop });
        continue;
      }
      return allocate(store, checkpoint, workflow, options, attempt);
    }
    const result = checkpoint.results[record.stepId];
    const limited = result?.status === 'fail' && checkpoint.context.providerLimit !== undefined;
    const decision = evaluateSequential(workflow, position, result, contextOf(checkpoint, options.now));
    if (decision.kind === 'wait') {
      return { kind: 'waiting', checkpoint, decision, until: decision.providerLimit.resets_at };
    }
    checkpoint = await decide(store, `${limited ? 'reset' : 'result'}:${attempt}`, decision);
  }
  throw new Error('The workflow recovery did not settle.');
}

// The evaluator's context from the checkpoint at now.
function contextOf(checkpoint: WorkflowCheckpointV1, now: number): WorkflowContext {
  const { facts, edgeCapSettings, providerLimit } = checkpoint.context;
  return { facts, edgeCapSettings, results: checkpoint.results, usage: checkpoint.usage, now, ...(providerLimit !== undefined ? { providerLimit } : {}) };
}

// A decision staged and applied under its ID.
async function decide(store: WorkflowCheckpointStore, id: string, decision: WorkflowDecision): Promise<WorkflowCheckpointV1> {
  await store.stageDecision(id, decision);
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
function releaseDecision(checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, decision: WorkflowDecision, options: RecoveryOptions): WorkflowDecision | undefined {
  const limit = checkpoint.context.providerLimit;
  const position = positionOf(checkpoint);
  if (decision.kind !== 'needs_human' || decision.reason.code !== 'manual_reset' || limit === undefined || options.manualReset === undefined
    || !samePosition(options.manualReset, position) || !(options.now >= Date.parse(limit.resets_at))) {
    return undefined;
  }
  const base = { source: position, findings: [], iterationDelta: 0 as const };
  const stop = dispatchBudgetStop(workflow, checkpoint.usage);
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
