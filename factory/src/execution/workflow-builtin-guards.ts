// The guarded builtins of a workflow claim (ADR 0006, "Guards and protected paths": builtins get only
// their registered capabilities). A builtin step's action, as the frozen workflow binds it, is an
// alias (bindings.actions) of a builtin executor (bindings.executors, kind builtin) whose handler must
// be registered here; each registered handler declares the capabilities it needs (BUILTIN_CAPABILITIES)
// and takes schema-checked inputs, and gets only the bound delivery function it carries out, never
// the file system, a shell or a subprocess of its own:
//   - clean: Clean's checks (mr-guards.ts's prepareWorkflowClean), its outcome reported (pass with the
//     workspace and target, a Guard Fix's content, or a stop with its code and message); the dispatch
//     owns the Fix, the stop and the one preparing_mr transition;
//   - evidence: the evidence check of the required checks (workflow-command-adapters.ts's checkCommandEvidence);
//   - commit: the commit and rebase at Clean as one attempt (delivery-effects.ts's commitEffect);
//   - handover: the hand-over to the user's checkout (delivery-effects.ts's handoverEffect);
//   - push: the push (delivery-effects.ts's pushEffect, through MrPart's approve or create merge
//     request), only with the user's explicit approval of this run and of the exact commit sent;
//   - last_review_triage: the verified read of the iteration's last review (workflow-last-review-triage.ts's
//     verifiedReview), its comments or what its proof misses; the dispatch stages the request.
//
// runGuardedBuiltin checks, in order and before any intent is written or the handler entered: the
// frozen action (an alias of a registered builtin handler), the job (the run the invocation was made
// for: created_at, iteration), the attempt (still current), the cancellation, the inputs (the
// handler's schema) and the capabilities the runner grants. A refusal is builtin_unavailable, with the
// stored message WORKFLOW_BUILTIN_STOP and a typed reason (alias_unregistered, input_invalid,
// capability_missing) that its refusal record keeps (workflow-guarded-decisions.ts). A stale or
// cancelled attempt publishes nothing: neither before the handler nor after it returns.
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Job, JobStore } from '../jobs.js';
import type { Workspace } from '../registry.js';
import type { BUILTIN_REFUSAL_REASONS } from '../workflow-decision-records.js';
import type { EffectiveWorkflow } from '../workflow.js';
import type { MrContent, MrOutcome } from './dto.js';
import type { HandoverPart } from './handover-steps.js';
import type { MrPart } from './mr-steps.js';
import type { LockPort } from './ports.js';
import { checkCommandEvidence, type CommandCheck, type EvidenceCheck } from './workflow-command-adapters.js';
import { commitEffect, type CommitEffectResult, type DeliveryAttempt, handoverEffect, pushEffect, type PushRequest } from './delivery-effects.js';
import { type CleanDeps, type CleanOutcome, type PrepareMrOptions, prepareWorkflowClean } from './mr-guards.js';
import { BUILTIN_UNAVAILABLE, type GuardedRefusal, guardedHold, guardedStopMessage, WORKFLOW_BUILTIN_STOP } from './workflow-guarded-decisions.js';
import { FactoryError } from '../errors.js';
import { place } from '../workflow-graph.js';
import { isGroup } from '../workflow-schema.js';
import { commandPosition } from './workflow-command-launch.js';
import { validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { type AttemptHooks, attemptHooksFor, type AttemptStop, HOOK_FAILED, HOOK_FAILED_MESSAGE, type HookHeld } from './workflow-hooks.js';
import { hookStopError } from './workflow-hook-holds.js';
import type { TriageRead } from './workflow-last-review-triage.js';

// The builtin handlers this module registers, and what each needs of the runner.
export const BUILTIN_HANDLERS = ['clean', 'evidence', 'commit', 'handover', 'push', 'last_review_triage'] as const;
export type BuiltinHandler = (typeof BUILTIN_HANDLERS)[number];
export const BUILTIN_CAPABILITY_NAMES = ['clean_checks', 'read_results', 'commit_worktree', 'handover_checkout', 'push_branch'] as const;
export type BuiltinCapability = (typeof BUILTIN_CAPABILITY_NAMES)[number];
export const BUILTIN_CAPABILITIES: Readonly<Record<BuiltinHandler, readonly BuiltinCapability[]>> = {
  clean: ['clean_checks'], evidence: ['read_results'], commit: ['commit_worktree'], handover: ['handover_checkout'], push: ['push_branch'], last_review_triage: ['read_results'],
};
export type BuiltinRefusalReason = (typeof BUILTIN_REFUSAL_REASONS)[number];

// The capabilities a runner grants its builtins (every one by default: the delivery a classic
// runner carries out; a narrower grant refuses the handlers that need more).
export interface BuiltinCapabilities {
  granted: ReadonlySet<BuiltinCapability>;
}
export const ALL_CAPABILITIES: BuiltinCapabilities = { granted: new Set(BUILTIN_CAPABILITY_NAMES) };

// The inputs each handler takes, checked before it is entered.
const commitInput = z.strictObject({ cwd: z.string().min(1), baseCommit: z.string().min(1), targetCommit: z.string().min(1), mrText: z.string(), onlyOwn: z.boolean(), reviewedTree: z.string().optional() });
const attempt = z.strictObject({ id: z.string().min(1), startedAt: z.string().min(1) });
export const BUILTIN_INPUTS = {
  clean: z.strictObject({ sensitive: z.array(z.string()), retry: z.boolean().optional() }),
  evidence: z.strictObject({ checks: z.array(z.custom<CommandCheck>((value) => typeof value === 'object' && value !== null)) }),
  commit: z.strictObject({ input: commitInput, attempt: attempt.optional() }),
  handover: z.strictObject({ content: z.custom<MrContent>((value) => typeof value === 'object' && value !== null), attempt: attempt.optional() }),
  // The user's explicit approval of this push: the run (the job's created_at) and the exact commit (its OID) it sends.
  push: z.strictObject({ request: z.union([z.strictObject({ kind: z.literal('approve'), asIs: z.boolean() }), z.strictObject({ kind: z.literal('create_mr') })]), attempt, approval: z.strictObject({ run: z.string().min(1), oid: z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u) }) }),
  // The iteration whose last review is read: the job's own (the handler refuses any other).
  last_review_triage: z.strictObject({ iteration: z.int().min(1) }),
} as const;
export type BuiltinInputs = { [K in BuiltinHandler]: z.output<(typeof BUILTIN_INPUTS)[K]> };

// The delivery functions the handlers are bound to (MrPart, HandoverPart and the job store, through
// the functions named in the file's header), each with its own narrow arguments.
export interface BuiltinBindings {
  clean(job: Job, sensitive: string[], options: PrepareMrOptions): Promise<CleanOutcome>;
  evidence(job: Job, checks: readonly CommandCheck[], signal?: AbortSignal): Promise<EvidenceCheck>;
  commit(job: Job, input: BuiltinInputs['commit']['input'], attempt?: DeliveryAttempt): Promise<CommitEffectResult>;
  handover(job: Job, workspace: Workspace, content: MrContent, attempt?: DeliveryAttempt): Promise<unknown>;
  push(job: Job, request: PushRequest, attempt: DeliveryAttempt, approval: BuiltinInputs['push']['approval']): Promise<MrOutcome>;
  last_review_triage(job: Job, iteration: number): Promise<TriageRead>;
}

// The bindings of the delivery builtins (the file's header): each handler to its one function, given
// the store, the Git lock, Clean's dependencies (MrPart.cleanDeps), the hand-over and the push of
// MrPart. The triage's read is bound by its step (workflow-last-review-triage.ts's triageStep).
export function deliveryBindings(deps: {
  jobs: JobStore; locks: Pick<LockPort, 'gitLocked'>; clean: CleanDeps; handover: Pick<HandoverPart, 'handOver'>; mr: Pick<MrPart, 'approve' | 'createMergeRequest'>;
}): Omit<BuiltinBindings, 'last_review_triage'> {
  return {
    clean: (job, sensitive, options) => prepareWorkflowClean(deps.clean, job, sensitive, options),
    evidence: (job, checks, signal) => checkCommandEvidence(deps.jobs, job, checks, signal),
    commit: (job, input, given) => {
      const { cwd, ...rest } = input;
      return commitEffect(deps.jobs, deps.locks, job, cwd, rest, given);
    },
    handover: (job, workspace, content, given) => (given === undefined ? deps.handover.handOver(job, workspace, content) : handoverEffect(deps.handover, job, workspace, content, given)),
    push: (job, request, given, approval) => pushEffect(deps.mr, job, request, given, approval),
  };
}

// What each handler returns.
export type BuiltinResults = {
  clean: CleanOutcome; evidence: EvidenceCheck; commit: CommitEffectResult; handover: unknown; push: MrOutcome; last_review_triage: TriageRead;
};

// One invocation: the frozen workflow and the step's action alias, the job it was made for, its
// attempt (null: the prelaunch position) and step, whether that attempt is still current, the
// cancellation, the workspace (handover) and the raw inputs.
export interface BuiltinInvocation {
  workflow: EffectiveWorkflow;
  snapshotDigest: string;
  action: string;
  stepId: string;
  job: Job;
  attempt: string | null;
  iterations: number;
  current: () => Promise<boolean>;
  signal: AbortSignal;
  workspace?: Workspace;
  inputs: unknown;
  // A refusal decided before the invocation (its recovery data did not verify).
  refused?: BuiltinRefusalReason;
  // The step's before and during.started hooks (src/execution/workflow-hooks.ts); absent: none.
  hooks?: AttemptHooks | undefined;
}

// How an invocation ended: done with the handler's result; refused (builtin_unavailable, its message
// and refusal); stale or cancelled (nothing published).
export type BuiltinOutcome<H extends BuiltinHandler = BuiltinHandler> =
  | { kind: 'done'; handler: H; value: BuiltinResults[H] }
  | { kind: 'refused'; code: typeof BUILTIN_UNAVAILABLE | typeof HOOK_FAILED | HookHeld['stop']; message: string; refusal: GuardedRefusal }
  | { kind: 'stale' }
  | { kind: 'cancelled' };

// The registered handler an action alias resolves to in the frozen workflow: the action's executor is
// a builtin and its handler one of BUILTIN_HANDLERS; undefined otherwise.
export function resolveBuiltin(workflow: EffectiveWorkflow, action: string): BuiltinHandler | undefined {
  const actions = workflow.bindings.actions ?? {};
  const executors = workflow.bindings.executors ?? {};
  const bound = Object.hasOwn(actions, action) ? actions[action]! : undefined;
  const executor = bound === undefined || !Object.hasOwn(executors, bound.executor) ? undefined : executors[bound.executor]!;
  return executor?.kind === 'builtin' && (BUILTIN_HANDLERS as readonly string[]).includes(bound!.handler) ? (bound!.handler as BuiltinHandler) : undefined;
}

// A builtin step of a workflow claim as the live delivery runs it (Clean in MrPart.prepareMr, the
// commit, the hand-over, the evidence check): through runGuardedBuiltin, with the given bindings,
// every registered capability, and the invocation read from the job's recovery data (the frozen
// step that runs the handler, its position in the checkpoint: the cursor, an active child of its
// join, or the prelaunch position; current while the run, its iteration and that position stay).
// classic: a classic claim, a run pinned to classic since, or a workflow that runs no such builtin
// step: the delivery goes the classic way, unguarded. Recovery data that does not verify refuses
// (recovery_unverified).
export async function runLiveBuiltin(
  ports: WorkflowPorts, job: Job, handler: BuiltinHandler, bindings: Partial<BuiltinBindings>, inputs: unknown, extra: { workspace?: Workspace; signal?: AbortSignal } = {},
): Promise<BuiltinOutcome | { kind: 'classic' }> {
  if (job.engine !== 'workflow' || job.workflow_superseded !== undefined) {
    return { kind: 'classic' };
  }
  let recovery: Awaited<ReturnType<typeof validateRecovery>> | undefined;
  try {
    recovery = await validateRecovery(ports, job);
  } catch (error) {
    if (!(error instanceof FactoryError)) {
      throw error;
    }
  }
  const workflow = recovery?.snapshot.payload.workflow;
  const position = workflow === undefined ? undefined : commandPosition(recovery?.checkpoint, workflow, handler);
  if (recovery !== undefined && position === undefined) {
    return { kind: 'classic' };
  }
  const at = position ?? { stepId: handler, attempt: null };
  const current = async (): Promise<boolean> => {
    const now = await ports.store.jobs.read(job.workspace, job.ticket).catch(() => undefined);
    const again = now === undefined || workflow === undefined ? undefined : await validateRecovery(ports, now).catch(() => undefined);
    const still = again === undefined || workflow === undefined ? undefined : commandPosition(again.checkpoint, workflow, handler);
    return now?.created_at === job.created_at && now.iteration === job.iteration && still?.stepId === at.stepId && still.attempt === at.attempt;
  };
  const action = workflow === undefined ? undefined : place(workflow.flow).map((placed) => placed.node).find((node) => !isGroup(node) && node.id === at.stepId);
  return runGuardedBuiltin(bindings, ALL_CAPABILITIES, {
    workflow: workflow ?? ({ bindings: {}, flow: { id: 'root', kind: 'sequential', children: [] } } as unknown as EffectiveWorkflow), snapshotDigest: recovery?.snapshot.digest ?? '',
    action: action === undefined || isGroup(action) ? handler : action.action, stepId: at.stepId, job, attempt: at.attempt, iterations: recovery?.checkpoint?.counters.iterations ?? 0, current,
    signal: extra.signal ?? new AbortController().signal, inputs, ...(extra.workspace !== undefined ? { workspace: extra.workspace } : {}), ...(recovery === undefined ? { refused: 'recovery_unverified' as const } : {}),
    hooks: recovery === undefined ? undefined : await attemptHooksFor(ports, job, at),
  });
}

// The evidence builtin of the live delivery (the dispatch's quality floor before the commit): the
// evidence check, or a refusal's stop (guardedHold: its decision request, or the native stop).
export async function guardedEvidence(ports: WorkflowPorts, job: Job, checks: readonly CommandCheck[]): Promise<EvidenceCheck | { status: 'refused'; classic: { code: string; message: string } }> {
  const outcome = await runLiveBuiltin(ports, job, 'evidence', { evidence: (current, given, signal) => checkCommandEvidence(ports.store.jobs, current, given, signal) }, { checks });
  if (outcome.kind === 'classic') {
    return checkCommandEvidence(ports.store.jobs, job, checks);
  }
  if (outcome.kind === 'done') {
    return outcome.value as EvidenceCheck;
  }
  // A stale or cancelled check publishes nothing of its own: what is missing is the evidence.
  return outcome.kind === 'refused' ? { status: 'refused', classic: await builtinStop(ports, job, outcome) } : { status: 'needs_human', reason: 'no_readable_evidence', missing: [] };
}

// The stop a builtin's refusal publishes: its decision request's, or the native builtin_unavailable.
export async function builtinStop(ports: WorkflowPorts, job: Job, outcome: Extract<BuiltinOutcome, { kind: 'refused' }>): Promise<{ code: string; message: string }> {
  if (outcome.code === HOOK_FAILED) {
    return hookStopError(ports, job);
  }
  if (outcome.code !== BUILTIN_UNAVAILABLE) {
    // A hook's sandbox stop: the step's guarded hold, as a command's (its request, the native stop; a stale refusal: the native one).
    return (await guardedHold(ports, job, outcome.code, outcome.refusal)) ?? { code: outcome.code, message: guardedStopMessage(outcome.code) };
  }
  return (await guardedHold(ports, job, BUILTIN_UNAVAILABLE, outcome.refusal)) ?? { code: BUILTIN_UNAVAILABLE, message: WORKFLOW_BUILTIN_STOP };
}

// Whether the push's approval is of this run: its exact commit is compared with the commit sent, under
// the lock, once that is known (mr-guards.ts's checkPushApproval: a tip pushed as it is and a handed-over
// branch's commit included).
const approvedPush = (job: Job, approval: BuiltinInputs['push']['approval']): boolean => approval.run === job.created_at;

// Runs one guarded builtin (the file's header). Never enters a handler on a refusal, a stale attempt
// or a cancellation; a handler's own failure is thrown as it was.
// bindings: the handlers this caller binds; a handler it does not bind lacks its capability here.
export async function runGuardedBuiltin(bindings: Partial<BuiltinBindings>, capabilities: BuiltinCapabilities, invocation: BuiltinInvocation): Promise<BuiltinOutcome> {
  const { job } = invocation;
  const handler = resolveBuiltin(invocation.workflow, invocation.action);
  const refuse = (reason: BuiltinRefusalReason): BuiltinOutcome => ({
    kind: 'refused', code: BUILTIN_UNAVAILABLE, message: WORKFLOW_BUILTIN_STOP,
    refusal: {
      reason, launch_id: randomBytes(16).toString('hex'), refused_at: new Date().toISOString(),
      context: { workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, snapshot_digest: invocation.snapshotDigest, step_id: invocation.stepId, attempt: invocation.attempt, iterations: invocation.iterations, executor: { kind: 'builtin', handler: handler ?? '' } },
    },
  });
  if (invocation.signal.aborted) {
    return { kind: 'cancelled' };
  }
  if (invocation.refused !== undefined) {
    return refuse(invocation.refused);
  }
  if (!(await invocation.current())) {
    return { kind: 'stale' };
  }
  if (handler === undefined) {
    return refuse('alias_unregistered');
  }
  const parsed = BUILTIN_INPUTS[handler].safeParse(invocation.inputs);
  if (!parsed.success || (handler === 'handover' && invocation.workspace === undefined) || (handler === 'push' && !approvedPush(job, (parsed.data as BuiltinInputs['push']).approval))) {
    return refuse('input_invalid');
  }
  if (!BUILTIN_CAPABILITIES[handler].every((capability) => capabilities.granted.has(capability)) || bindings[handler] === undefined) {
    return refuse('capability_missing');
  }
  // The step's before hooks, then its entry signalled to its during.started hooks (a refusal above
  // signals nothing); their failure stops it at hook_failed, the started ones awaited even when the
  // handler ended first.
  const hooks = invocation.hooks;
  // A hook's stop: hook_failed, or its sandbox's typed stop with the hook's own refusal (builtinStop
  // publishes either, never the builtin's refusal).
  const hookStop = (stop: AttemptStop | undefined): BuiltinOutcome => {
    const refused = refuse('capability_missing') as Extract<BuiltinOutcome, { kind: 'refused' }>;
    return stop?.kind === 'held' ? { ...refused, code: stop.held.stop, message: guardedStopMessage(stop.held.stop), ...(stop.held.refusal !== undefined ? { refusal: stop.held.refusal } : {}) }
      : { ...refused, code: HOOK_FAILED, message: HOOK_FAILED_MESSAGE };
  };
  hooks?.link(invocation.signal);
  const before = hooks === undefined ? 'ok' : await hooks.before();
  if (before !== 'ok') {
    return before === 'cancelled' ? { kind: 'cancelled' } : hookStop(hooks!.stopped);
  }
  // A during stop cancels the invocation: the handler's signal (Clean's and the evidence check's)
  // aborts, the handler stops at its next step and drains, and nothing of it is published; the hook's
  // stop is. The handler's own failure stands as it is; only that abort's is the drain's.
  const cancel = new AbortController();
  const unhook = hooks?.onCancel(() => cancel.abort());
  void hooks?.onStarted();
  // The started hooks are waited for however the handler ends (its own failure too, then thrown as it is).
  const value = await invoke(bindings, handler, job, parsed.data, invocation.workspace, cancel.signal).catch((error: unknown) => {
    if (cancel.signal.aborted && error === cancel.signal.reason) {
      return undefined;
    }
    throw error;
  }).finally(async () => {
    unhook?.();
    await hooks?.settled();
  });
  const stopped = invocation.signal.aborted ? undefined : await hooks?.settled();
  if (stopped !== undefined || cancel.signal.aborted) {
    return hookStop(stopped);
  }
  // Nothing of an attempt that went stale or was cancelled meanwhile is published.
  if (invocation.signal.aborted) {
    return { kind: 'cancelled' };
  }
  if (!(await invocation.current())) {
    return { kind: 'stale' };
  }
  return { kind: 'done', handler, value } as BuiltinOutcome;
}

// The bound function of a handler, with its parsed inputs only; signal: the invocation's
// cancellation, which the hook-capable handlers (Clean, the evidence check) stop on.
function invoke(given: Partial<BuiltinBindings>, handler: BuiltinHandler, job: Job, inputs: unknown, workspace: Workspace | undefined, signal: AbortSignal): Promise<unknown> {
  // The caller checked that the handler is bound (runGuardedBuiltin).
  const bindings = given as BuiltinBindings;
  switch (handler) {
    case 'clean': {
      const { sensitive, retry } = inputs as BuiltinInputs['clean'];
      return bindings.clean(job, sensitive, { ...(retry === true ? { retry: true } : {}), signal });
    }
    case 'evidence':
      return bindings.evidence(job, (inputs as BuiltinInputs['evidence']).checks, signal);
    case 'commit': {
      const { input, attempt: given } = inputs as BuiltinInputs['commit'];
      return bindings.commit(job, input, given);
    }
    case 'handover': {
      const { content, attempt: given } = inputs as BuiltinInputs['handover'];
      return bindings.handover(job, workspace!, content, given);
    }
    case 'push': {
      const { request, attempt: given, approval } = inputs as BuiltinInputs['push'];
      return bindings.push(job, request, given, approval);
    }
    case 'last_review_triage':
      return bindings.last_review_triage(job, (inputs as BuiltinInputs['last_review_triage']).iteration);
  }
}
