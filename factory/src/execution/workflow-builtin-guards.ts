// Run workflow builtins through their registered capabilities and bound delivery functions.
// Builtin actions have no general file, shell or subprocess access.
// See ADR 0006, "Guards and protected paths".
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

export const BUILTIN_HANDLERS = ['clean', 'evidence', 'commit', 'handover', 'push', 'last_review_triage'] as const;
export type BuiltinHandler = (typeof BUILTIN_HANDLERS)[number];
export const BUILTIN_CAPABILITY_NAMES = ['clean_checks', 'read_results', 'commit_worktree', 'handover_checkout', 'push_branch'] as const;
export type BuiltinCapability = (typeof BUILTIN_CAPABILITY_NAMES)[number];
export const BUILTIN_CAPABILITIES: Readonly<Record<BuiltinHandler, readonly BuiltinCapability[]>> = {
  clean: ['clean_checks'], evidence: ['read_results'], commit: ['commit_worktree'], handover: ['handover_checkout'], push: ['push_branch'], last_review_triage: ['read_results'],
};
export type BuiltinRefusalReason = (typeof BUILTIN_REFUSAL_REASONS)[number];

export interface BuiltinCapabilities {
  granted: ReadonlySet<BuiltinCapability>;
}
export const ALL_CAPABILITIES: BuiltinCapabilities = { granted: new Set(BUILTIN_CAPABILITY_NAMES) };

const commitInput = z.strictObject({ cwd: z.string().min(1), baseCommit: z.string().min(1), targetCommit: z.string().min(1), mrText: z.string(), onlyOwn: z.boolean(), reviewedTree: z.string().optional() });
const attempt = z.strictObject({ id: z.string().min(1), startedAt: z.string().min(1) });
export const BUILTIN_INPUTS = {
  clean: z.strictObject({ sensitive: z.array(z.string()), retry: z.boolean().optional() }),
  evidence: z.strictObject({ checks: z.array(z.custom<CommandCheck>((value) => typeof value === 'object' && value !== null)) }),
  commit: z.strictObject({ input: commitInput, attempt: attempt.optional() }),
  handover: z.strictObject({ content: z.custom<MrContent>((value) => typeof value === 'object' && value !== null), attempt: attempt.optional() }),
  // Approval names the job's created_at and the full OID of the commit the user agreed to send.
  push: z.strictObject({ request: z.union([z.strictObject({ kind: z.literal('approve'), asIs: z.boolean() }), z.strictObject({ kind: z.literal('create_mr') })]), attempt, approval: z.strictObject({ run: z.string().min(1), oid: z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u) }) }),
  last_review_triage: z.strictObject({ iteration: z.int().min(1) }),
} as const;
export type BuiltinInputs = { [K in BuiltinHandler]: z.output<(typeof BUILTIN_INPUTS)[K]> };

export interface BuiltinBindings {
  clean(job: Job, sensitive: string[], options: PrepareMrOptions): Promise<CleanOutcome>;
  evidence(job: Job, checks: readonly CommandCheck[], signal?: AbortSignal): Promise<EvidenceCheck>;
  commit(job: Job, input: BuiltinInputs['commit']['input'], attempt?: DeliveryAttempt): Promise<CommitEffectResult>;
  handover(job: Job, workspace: Workspace, content: MrContent, attempt?: DeliveryAttempt): Promise<unknown>;
  push(job: Job, request: PushRequest, attempt: DeliveryAttempt, approval: BuiltinInputs['push']['approval']): Promise<MrOutcome>;
  last_review_triage(job: Job, iteration: number): Promise<TriageRead>;
}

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

export type BuiltinResults = {
  clean: CleanOutcome; evidence: EvidenceCheck; commit: CommitEffectResult; handover: unknown; push: MrOutcome; last_review_triage: TriageRead;
};

export interface BuiltinInvocation {
  workflow: EffectiveWorkflow;
  snapshotDigest: string;
  action: string;
  stepId: string;
  job: Job;
  attempt: string | null; // Null is the prelaunch position.
  iterations: number;
  current: () => Promise<boolean>;
  signal: AbortSignal;
  workspace?: Workspace;
  inputs: unknown;
  // Recovery can refuse before invocation.
  refused?: BuiltinRefusalReason;
  hooks?: AttemptHooks | undefined;
}

export type BuiltinOutcome<H extends BuiltinHandler = BuiltinHandler> =
  | { kind: 'done'; handler: H; value: BuiltinResults[H] }
  | { kind: 'refused'; code: typeof BUILTIN_UNAVAILABLE | typeof HOOK_FAILED | HookHeld['stop']; message: string; refusal: GuardedRefusal }
  | { kind: 'stale' }
  | { kind: 'cancelled' };

export function resolveBuiltin(workflow: EffectiveWorkflow, action: string): BuiltinHandler | undefined {
  const actions = workflow.bindings.actions ?? {};
  const executors = workflow.bindings.executors ?? {};
  const bound = Object.hasOwn(actions, action) ? actions[action]! : undefined;
  const executor = bound === undefined || !Object.hasOwn(executors, bound.executor) ? undefined : executors[bound.executor]!;
  return executor?.kind === 'builtin' && (BUILTIN_HANDLERS as readonly string[]).includes(bound!.handler) ? (bound!.handler as BuiltinHandler) : undefined;
}

// Return classic when the verified workflow has no matching step, so delivery can run directly.
// If recovery cannot be verified, refuse.
export async function runLiveBuiltin(
  ports: WorkflowPorts, job: Job, handler: BuiltinHandler, bindings: Partial<BuiltinBindings>, inputs: unknown, extra: { workspace?: Workspace; signal?: AbortSignal } = {},
): Promise<BuiltinOutcome | { kind: 'classic' }> {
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

export async function guardedEvidence(ports: WorkflowPorts, job: Job, checks: readonly CommandCheck[]): Promise<EvidenceCheck | { status: 'refused'; classic: { code: string; message: string } }> {
  const outcome = await runLiveBuiltin(ports, job, 'evidence', { evidence: (current, given, signal) => checkCommandEvidence(ports.store.jobs, current, given, signal) }, { checks });
  if (outcome.kind === 'classic') {
    return checkCommandEvidence(ports.store.jobs, job, checks);
  }
  if (outcome.kind === 'done') {
    return outcome.value as EvidenceCheck;
  }
  // Stale or cancelled checks leave the evidence missing.
  return outcome.kind === 'refused' ? { status: 'refused', classic: await builtinStop(ports, job, outcome) } : { status: 'needs_human', reason: 'no_readable_evidence', missing: [] };
}

export async function builtinStop(ports: WorkflowPorts, job: Job, outcome: Extract<BuiltinOutcome, { kind: 'refused' }>): Promise<{ code: string; message: string }> {
  if (outcome.code === HOOK_FAILED) {
    return hookStopError(ports, job);
  }
  if (outcome.code !== BUILTIN_UNAVAILABLE) {
    return (await guardedHold(ports, job, outcome.code, outcome.refusal)) ?? { code: outcome.code, message: guardedStopMessage(outcome.code) };
  }
  return (await guardedHold(ports, job, BUILTIN_UNAVAILABLE, outcome.refusal)) ?? { code: BUILTIN_UNAVAILABLE, message: WORKFLOW_BUILTIN_STOP };
}

// Check the run here. The send path checks the OID under the lock (checkPushApproval).
const approvedPush = (job: Job, approval: BuiltinInputs['push']['approval']): boolean => approval.run === job.created_at;

// A handler needs both the capability grant and a bound function. Handler errors propagate.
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
  // Run before hooks after admission. Signal startup only if those hooks pass.
  const hooks = invocation.hooks;
  // Keep the hook's refusal proof when it has one.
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
  // Pass a hook cancellation to Clean and evidence so they can stop and drain.
  const cancel = new AbortController();
  const unhook = hooks?.onCancel(() => cancel.abort());
  void hooks?.onStarted();
  // Wait for started hooks even if the handler throws.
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
  // A started hook can replace the result even if the handler finished first.
  if (stopped !== undefined || cancel.signal.aborted) {
    return hookStop(stopped);
  }
  // Recheck before returning a result because the handler may have outlasted the attempt.
  if (invocation.signal.aborted) {
    return { kind: 'cancelled' };
  }
  if (!(await invocation.current())) {
    return { kind: 'stale' };
  }
  return { kind: 'done', handler, value } as BuiltinOutcome;
}

function invoke(given: Partial<BuiltinBindings>, handler: BuiltinHandler, job: Job, inputs: unknown, workspace: Workspace | undefined, signal: AbortSignal): Promise<unknown> {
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
