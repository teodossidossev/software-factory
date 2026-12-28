// Agent holds stop a step before its result can be bound. Keep the checkpoint at the unfinished
// step so a retry can run it again.
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '../atomic.js';
import { FactoryError } from '../errors.js';
import type { DecisionNote } from '../decision-records.js';
import { type Job, type JobState, type JobStore, now } from '../jobs.js';
import { owedSays, retireSay, type RunnerRequest } from '../runner.js';
import { recordSay } from '../user-actions.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { atOriginalStop } from './continuation-effects.js';
import { retryReady } from './mr-guards.js';
import { canonical, readVerifiedSnapshot } from '../workflow-snapshot.js';
import { readOwnEvidence } from '../decision-settings.js';
import type { WorkflowDecisionRequestV1 } from '../workflow-decision-records.js';
import type { WorkflowDecision } from '../workflow-evaluator.js';
import { refuseOverBudget } from './workflow-budget.js';
import { refuseLostSay } from './workflow-command.js';
import { type ClassicPair, type Phase, phaseOf } from './workflow-dispatch.js';
import { stepHandler } from './workflow-dispatch-adapters.js';
import { atPreparationStop, putPreparationBack } from './workflow-dispatch-pickup.js';
import { RECOVERY_INVALID, type Recovery, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { DECISION_REQUESTED, decisionRequestFor } from './workflow-decisions.js';
import { SKILL_HELD_REFUSAL, SKILL_UNAVAILABLE, SKILL_UNAVAILABLE_MESSAGE } from './workflow-skill-launch.js';
import {
  AGENT_ROLES, type AgentHold, type AgentRole, AUTH_REFRESH_INSTRUCTION, launchCurrent, launchesAt, SANDBOX_UNAVAILABLE, type SandboxRefusal, type SandboxRefusalReason, STEP_AUTH_INSTRUCTION,
  WORKFLOW_AUTH_REFRESH_REQUIRED, WORKFLOW_SANDBOX_STOP,
} from './workflow-agent-launch.js';

import { HOOK_FAILED } from '../workflow-hook-checkpoint.js';
import { hookStopError } from './workflow-hook-holds.js';
import { HOOK_HELD } from './workflow-hooks.js';
import { REVIEW_ROUND_CHILDREN, REVIEW_ROUND_GROUP } from '../workflow-review-input.js';
import { atGuardedStop, guardedHold } from './workflow-guarded-decisions.js';
import { rerunRound } from './workflow-dispatch-hooks.js';
import { refuseHeldHook } from './workflow-guarded-retry.js';

export { WORKFLOW_SANDBOX_STOP };

export const REFUSALS_DIR = 'agent-refusals';
const LAUNCH_ID = /^[0-9a-f]{32}$/;

// Keep paths and diagnostics out of the stop message.
export const REASON_WORDS: Readonly<Record<SandboxRefusalReason, string>> = {
  sandbox_disabled: 'the sandbox is turned off on this machine',
  unsupported_host: 'this host cannot run it (Linux only)',
  bwrap_missing: 'bubblewrap (bwrap) is not installed',
  seccomp_missing: 'its socket filter does not support this machine',
  scratch_unsafe: 'its private scratch folder is not safe',
  mount_unsafe: 'a protected or required path is missing or unsafe',
  startup_failed: 'it did not confirm its mounts before the agent started',
};

export const sandboxStopMessage = (reason: SandboxRefusalReason): string => `${WORKFLOW_SANDBOX_STOP}: ${REASON_WORDS[reason]}.`;

export const workflowSandboxStop = (error: { code: string; message: string } | undefined): boolean => error?.code === SANDBOX_UNAVAILABLE && error.message.startsWith(WORKFLOW_SANDBOX_STOP);

// A hold takes precedence over findings from either reviewer.
export const roundHold = (ends: { claude?: { hold?: AgentHold | undefined } | undefined; gate?: { hold?: AgentHold | undefined } | undefined }): AgentHold | undefined => ends.claude?.hold ?? ends.gate?.hold;

export function holdOf(outcome: { ok: boolean; hold?: AgentHold | undefined }): AgentHold | undefined {
  return outcome.ok ? undefined : outcome.hold;
}

export async function heldError(ports: WorkflowPorts, job: Job, hold: AgentHold): Promise<ClassicPair | undefined> {
  if (hold.code === WORKFLOW_AUTH_REFRESH_REQUIRED) {
    return { code: WORKFLOW_AUTH_REFRESH_REQUIRED, message: job.state === 'running_step' ? STEP_AUTH_INSTRUCTION : AUTH_REFRESH_INSTRUCTION };
  }
  if (hold.code === SKILL_UNAVAILABLE) {
    return { code: SKILL_UNAVAILABLE, message: SKILL_UNAVAILABLE_MESSAGE };
  }
  if (hold.code === HOOK_HELD) {
    return guardedHold(ports, job, hold.held.stop, hold.held.refusal);
  }
  return hold.code === HOOK_FAILED ? hookStopError(ports, job, hold.usage) : sandboxHold(ports, job, hold);
}

// ADR 0006, Part 4B, Recovery. An unavailable pinned skill leaves only Restart and Abort.
export const skillHeld = (job: Pick<Job, 'state' | 'error'>): boolean => job.state === 'needs_human' && job.error?.code === SKILL_UNAVAILABLE;
export const skillHeldRefusal = (): FactoryError => new FactoryError('invalid_state', SKILL_HELD_REFUSAL);

export interface HoldSite {
  action: 'publish' | 'verdict' | 'mr_turn_end' | 'stop_step';
  note?: DecisionNote | undefined;
}

// Return true even for a stale hold so its outcome is discarded.
// Bypass the gate to leave the checkpoint on the unfinished step.
export async function publishHold(ports: WorkflowPorts, job: Job, outcome: { ok: boolean; hold?: AgentHold | undefined }, site: HoldSite): Promise<boolean> {
  const hold = holdOf(outcome);
  if (hold === undefined) {
    return false;
  }
  const error = await heldError(ports, job, hold);
  if (error !== undefined) {
    await ports.store.transition(job, 'needs_human', site.action, error, undefined, site.note);
  }
  return true;
}

// Call under the operation lock. A stale refusal returns undefined.
// If recovery cannot establish the position, use the native stop without a decision request.
export async function sandboxHold(ports: WorkflowPorts, job: Job, hold: Extract<AgentHold, { code: typeof SANDBOX_UNAVAILABLE }>): Promise<ClassicPair | undefined> {
  const { refusal } = hold;
  const own = hold.prototype === true || hold.unbound === true;
  const native: ClassicPair = { code: SANDBOX_UNAVAILABLE, message: own ? hold.message : sandboxStopMessage(refusal.reason) };
  const run = refusal.context;
  if (run.workspace !== job.workspace || run.ticket !== job.ticket || run.created_at !== job.created_at) {
    return undefined;
  }
  let recovery;
  try {
    recovery = await validateRecovery(ports, job);
  } catch (error) {
    if (error instanceof FactoryError && error.code === RECOVERY_INVALID) {
      return native;
    }
    throw error;
  }
  const { snapshot, checkpoint } = recovery;
  if (checkpoint === undefined) {
    return native;
  }
  // A refusal can belong to an active child of the current join. Skip the handler check for an
  // unbound launch, which may have read a different snapshot or none for its handler.
  const current = run.snapshot_digest === snapshot.digest && launchCurrent(checkpoint, run)
    && (run.attempt !== null || run.iterations === checkpoint.counters.iterations) && (hold.unbound === true || (stepHandler(snapshot.payload.workflow, run.step_id) ?? '') === run.executor.handler)
    && (AGENT_ROLES as readonly string[]).includes(run.role) && launchesAt(snapshot.payload.workflow, run.step_id, run.role, run.executor.vendor);
  if (!current || !LAUNCH_ID.test(refusal.launch_id)) {
    return undefined;
  }
  if (own) {
    // Keep Go on and Abort available directly for prototype and unbound launch refusals.
    return native;
  }
  const proof = await recordSandboxRefusal(ports.store.jobs.dir(job.workspace, job.ticket), refusal);
  const decision: Extract<WorkflowDecision, { kind: 'needs_human' }> = { source: { stepId: '', attempt: null, iterations: 0, edgeUses: {} }, findings: [], iterationDelta: 0, kind: 'needs_human', at: '', reason: { code: 'result_needs_human' } };
  const origin = { step_id: run.step_id, attempt: run.attempt, iterations: checkpoint.counters.iterations };
  const given = { category: 'infrastructure_error' as const, allowed: ['retry', 'stop'], cause: { kind: 'infrastructure' as const, code: 'sandbox_unavailable' as const, reason: refusal.reason }, extra: [proof], origin };
  return (await decisionRequestFor(ports, job, decision, native, given)) ?? native;
}

// A sandbox decision request needs its own regular refusal file. Reject links so other files
// cannot stand in as evidence.
export async function refusalProved(jobDir: string, request: WorkflowDecisionRequestV1): Promise<boolean> {
  const { cause } = request;
  if (cause.kind !== 'infrastructure' || cause.code !== SANDBOX_UNAVAILABLE) {
    return true;
  }
  const records = request.evidence.filter((item) => item.path.startsWith(`${REFUSALS_DIR}/`));
  const item = records.length === 1 ? records[0]! : undefined;
  const launchId = item === undefined ? undefined : /^agent-refusals\/([0-9a-f]{32})\.json$/.exec(item.path)?.[1];
  const read = launchId === undefined ? undefined : await readOwnEvidence(join(jobDir, item!.path)).catch(() => undefined);
  if (read === undefined || read.sha256 !== item!.sha256) {
    return false;
  }
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(read.bytes.toString('utf8')) as Record<string, unknown>;
  } catch { // Malformed JSON cannot prove the refusal.
    return false;
  }
  const snapshot = await readVerifiedSnapshot(jobDir).catch(() => undefined);
  const executor = record.executor as { handler?: unknown; vendor?: unknown } | undefined;
  const role = record.role as AgentRole;
  const frozen = snapshot !== undefined && snapshot.digest === request.snapshot_digest && (AGENT_ROLES as readonly unknown[]).includes(role)
    && executor?.handler === (stepHandler(snapshot.payload.workflow, request.origin.step_id) ?? '') && launchesAt(snapshot.payload.workflow, request.origin.step_id, role, executor.vendor);
  const { origin } = request;
  return frozen && record.schema_version === 1 && record.launch_id === launchId && record.workspace === request.workspace && record.ticket === request.ticket && record.created_at === request.created_at
    && record.snapshot_digest === request.snapshot_digest && record.step_id === origin.step_id && record.attempt === origin.attempt && record.iterations === origin.iterations && record.reason === cause.reason;
}

// Keep paths and diagnostics out of the evidence file. Its digest must match the bytes on disk.
// Rewriting the same refusal must preserve its digest so a saved request can verify it.
async function recordSandboxRefusal(jobDir: string, refusal: SandboxRefusal): Promise<{ path: string; sha256: string }> {
  if (!LAUNCH_ID.test(refusal.launch_id)) {
    throw new FactoryError('invalid_input', 'A refusal record needs its launch ID.');
  }
  const dir = join(jobDir, REFUSALS_DIR);
  await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') {
      throw error;
    }
  });
  const stat = await lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new FactoryError('job_invalid', 'The refusal records folder is not a plain folder.');
  }
  const { context } = refusal;
  const record = {
    schema_version: 1, workspace: context.workspace, ticket: context.ticket, created_at: context.created_at, snapshot_digest: context.snapshot_digest,
    step_id: context.step_id, attempt: context.attempt, iterations: context.iterations, executor: context.executor, role: context.role,
    reason: refusal.reason, launch_id: refusal.launch_id, refused_at: refusal.refused_at,
  };
  const bytes = Buffer.from(`${canonical(record)}\n`);
  await writeFileAtomic(join(dir, `${refusal.launch_id}.json`), bytes);
  return { path: `${REFUSALS_DIR}/${refusal.launch_id}.json`, sha256: createHash('sha256').update(bytes).digest('hex') };
}

export const atHeldStep = (job: Pick<Job, 'state' | 'error'>): boolean => job.state === 'needs_human' && (job.error?.code === WORKFLOW_AUTH_REFRESH_REQUIRED || workflowSandboxStop(job.error));

export const GO_ON_MESSAGE = 'Go on.';

// Retire the Go on request without sending its words to the agent.
export type HeldCommand = { kind: 'retry' } | { kind: 'go_on'; requestId: string };

export function heldCommand(request: RunnerRequest, id = ''): HeldCommand | undefined {
  if (request.kind === 'say' && request.message.trim() === GO_ON_MESSAGE) {
    return { kind: 'go_on', requestId: id };
  }
  return request.kind === 'retry' ? { kind: 'retry' } : undefined;
}

export function runsHeldStep(request: RunnerRequest, checkpoint: WorkflowCheckpointV1): boolean {
  if (request.kind === 'resolve_decision') {
    return checkpoint.decision_requests?.[request.request]?.request.offers.find((offer) => offer.action === request.action)?.handler === 'retry';
  }
  return heldCommand(request) !== undefined;
}

export const HELD_PHASE_UNKNOWN = 'The stopped step cannot be read from the job\'s log. Restart or Abort the job.';

// A crash can omit this stop's log entry, leaving an older stop with the same code.
// Compare the logged phase with the current step's phase before resuming.
export async function heldPhase(jobs: Pick<JobStore, 'eventsPath'>, job: Job, cursor: Phase | undefined): Promise<Phase> {
  if (cursor === undefined || (await heldFrom(jobs, job)) !== cursor) {
    throw new FactoryError('invalid_state', HELD_PHASE_UNKNOWN);
  }
  return cursor;
}

// The journal distinguishes a hold that ended a Say from the stop it answered,
// even if both have the same code. A sandbox decision request cannot be answered with Say.
export function awaitsHeldStep(job: Job, checkpoint: WorkflowCheckpointV1, key: string): boolean {
  const record = checkpoint.continuations?.[key];
  if (record?.action !== 'say') {
    return false;
  }
  if (job.state === 'needs_human' && job.error?.code === DECISION_REQUESTED && job.error.message.startsWith(WORKFLOW_SANDBOX_STOP)) {
    return true;
  }
  const left = record.intent?.effects.some((effect) => effect.kind === 'job_write' && effect.selector.startsWith('transition/working/') && effect.done) === true;
  return atHeldStep(job) && (left || !atOriginalStop(job, checkpoint, record, key));
}

// Keep the Say owed during pickup and before Go on or Retry so it can be sent again
// with the held step. Starting it during reconciliation would lose the result.
export function keptAtHold(job: Job, checkpoint: WorkflowCheckpointV1, key: string, recovering: boolean, request: RunnerRequest | undefined): boolean {
  const message = checkpoint.continuations?.[key]?.input?.request_id;
  if (message === undefined || !awaitsHeldStep(job, checkpoint, key) || !(recovering || (request !== undefined && runsHeldStep(request, checkpoint)))) {
    return false;
  }
  owedSays.add(message);
  return true;
}

// Call under the operation lock. Run all refusal checks before retiring Go on.
// Record the Say before the phase change so a crash cannot leave the change without its action.
export async function leaveHold(ports: WorkflowPorts, job: Job | undefined, given: Job, command: HeldCommand, guard: (job: Job, request: { kind: 'retry' }) => void): Promise<Job | 'native' | undefined> {
  const held = job !== undefined && atHeldStep(job);
  if (job === undefined || job.created_at !== given.created_at || !(held || command.kind === 'retry')) {
    return undefined;
  }
  const recovery = await validateRecovery(ports, job).catch((error: unknown) => (error instanceof FactoryError && error.code === RECOVERY_INVALID ? undefined : Promise.reject(error)));
  if (recovery?.checkpoint === undefined) {
    return undefined;
  }
  if (!held) {
    return atPreparationStop(job) ? retryPreparation(ports, job, recovery, recovery.checkpoint, guard) : undefined;
  }
  const { jobs } = ports.store;
  const dir = jobs.dir(job.workspace, job.ticket);
  guard(job, { kind: 'retry' });
  await refuseOverBudget(jobs, job, recovery.snapshot, recovery.checkpoint);
  const phase = await heldPhase(jobs, job, phaseOf(recovery.snapshot.payload.workflow, recovery.checkpoint.position.stepId));
  await (phase === 'working' ? refuseLostSay(dir, recovery.checkpoint) : undefined);
  if (command.kind === 'retry') {
    return toPhase(ports, job, phase, { command: 'retry', actor: 'unknown' });
  }
  await retireSay(dir, command.requestId);
  const at = now();
  await recordSay(jobs, job.workspace, job.ticket, job.iteration, at, job);
  return toPhase(ports, job, phase, { command: 'say', actor: 'user' }, at);
}

// Move the checkpoint before resuming the job. The 'native' return tells the caller to rerun
// Clean. This includes a stop for a missing test command, even from preparing_mr.
async function retryPreparation(ports: WorkflowPorts, job: Job, { snapshot, store }: Recovery, checkpoint: WorkflowCheckpointV1, guard: (job: Job, request: { kind: 'retry' }) => void): Promise<Job | 'native'> {
  const { jobs } = ports.store;
  guard(job, { kind: 'retry' });
  await retryReady(jobs, job);
  await refuseOverBudget(jobs, job, snapshot, checkpoint);
  const from = await heldFrom(jobs, job);
  if (from !== 'awaiting_review' && from !== 'needs_human' && from !== 'preparing_mr' && from !== 'ready_for_human_review') {
    throw new FactoryError('invalid_state', HELD_PHASE_UNKNOWN);
  }
  const clean = from !== 'preparing_mr' || job.error!.code === 'tests_unavailable';
  await putPreparationBack(ports, job, snapshot.payload.workflow, store, checkpoint, clean);
  return clean ? 'native' : toPhase(ports, job, 'preparing_mr', { command: 'retry', actor: 'unknown' });
}

function toPhase(ports: WorkflowPorts, job: Job, phase: Phase, by: NonNullable<DecisionNote['by']>, at?: string): Promise<Job> {
  switch (phase) {
    case 'working':
      return ports.store.transition(job, 'working', 'say', undefined, undefined, { by }, at);
    case 'awaiting_review':
      return ports.store.transition(job, 'awaiting_review', 'review_retry', undefined, undefined, { by }, at);
    case 'preparing_mr':
      return ports.store.transition(job, 'preparing_mr', 'prepare_mr', undefined, undefined, { by }, at);
  }
}

// Reuse the last prompt only if a sandbox stop follows it and it matches the next iteration.
// The refused sandbox launch never delivered that prompt to the agent.
// A missing log gives no prompt. Other read errors propagate.
export async function refusedPrompt(jobs: Pick<JobStore, 'eventsPath'>, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>): Promise<string | undefined> {
  const text = await readFile(jobs.eventsPath(job.workspace, job.ticket), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') {
      throw error;
    }
    return '';
  });
  let refused = false;
  for (const line of text.split('\n').reverse()) {
    try {
      const { prompt, iteration, state } = JSON.parse(line) as { prompt?: unknown; iteration?: unknown; state?: { from?: unknown; to?: unknown; error?: { message?: unknown } } };
      refused ||= state?.from === 'working' && state.to === 'needs_human' && typeof state.error?.message === 'string' && state.error.message.startsWith(WORKFLOW_SANDBOX_STOP);
      if (typeof prompt === 'string') {
        return refused && iteration === job.iteration + 1 ? prompt : undefined;
      }
    } catch { // Skip a torn line and look for the preceding prompt or stop.
      continue;
    }
  }
  return undefined;
}

// A guarded stop from awaiting_review can also come from Clean. Check the join before rerunning.
export async function heldRoundGoOn(ports: WorkflowPorts, job: Job, message: string): Promise<boolean> {
  if (message.trim() !== GO_ON_MESSAGE || !(atHeldStep(job) || atGuardedStop(job)) || job.worktree === null || (await heldFrom(ports.store.jobs, job)) !== 'awaiting_review') {
    return false;
  }
  return atHeldStep(job) || reviewerHookHold(ports, job);
}

async function reviewerHookHold(ports: WorkflowPorts, job: Job): Promise<boolean> {
  const checkpoint = await validateRecovery(ports, job).then((recovery) => recovery.checkpoint, () => undefined);
  const group = checkpoint?.position.attempt;
  const join = checkpoint === undefined || group === null || group === undefined || checkpoint.position.stepId !== REVIEW_ROUND_GROUP ? undefined : checkpoint.joins?.[group];
  return join !== undefined && REVIEW_ROUND_CHILDREN.some((id) => checkpoint!.attempts[join.childAttempts[id] ?? '']?.disposition === 'active');
}

// Call under the job lock. Renew stale attempts before removing review records so rerunRound
// can settle their usage. A crash during the hold can leave attempts older than the stop.
export async function rerunHeldRound(ports: WorkflowPorts, startReview: (job: Job) => Promise<void>, job: Job, message: string): Promise<{ state: JobState; queued: boolean } | undefined> {
  if (!(await heldRoundGoOn(ports, job, message))) {
    await refuseHeldHook(ports, job);
    return undefined;
  }
  if (atGuardedStop(job)) {
    const since = await heldAt(ports.store.jobs, job);
    const group = (await validateRecovery(ports, job)).checkpoint?.position.attempt ?? null;
    if (since === undefined || group === null) {
      throw new FactoryError('invalid_state', 'The review round\'s hold has no recorded time or round to run again; restart or abort the job.');
    }
    await rerunRound(ports, job, group, since);
  }
  await ports.store.jobs.removeReview(job.workspace, job.ticket, job.iteration);
  await (atGuardedStop(job) ? ports.store.jobs.removeGate(job.workspace, job.ticket, job.iteration) : undefined);
  await startReview(await ports.store.transition(job, 'awaiting_review', 'review_retry'));
  return { state: (await ports.store.job(job.workspace, job.ticket)).state, queued: false };
}

// A rebase conflict turn resumes as an Implementer turn.
export async function heldPreparation(jobs: Pick<JobStore, 'eventsPath'>, job: Job | undefined, message: string): Promise<boolean> {
  return job !== undefined && message.trim() === GO_ON_MESSAGE && atHeldStep(job) && job.mr_conflict_turn !== true && (await heldFrom(jobs, job)) === 'preparing_mr';
}

// Also match a sandbox decision request's publication. Retry can restore the sandbox stop code
// without logging another state change.
export async function heldFrom(jobs: Pick<JobStore, 'eventsPath'>, job: Pick<Job, 'workspace' | 'ticket' | 'error'>): Promise<JobState | undefined> {
  return (await holdChange(jobs, job))?.from;
}

export async function heldAt(jobs: Pick<JobStore, 'eventsPath'>, job: Pick<Job, 'workspace' | 'ticket' | 'error'>): Promise<string | undefined> {
  return (await holdChange(jobs, job))?.ts;
}

async function holdChange(jobs: Pick<JobStore, 'eventsPath'>, job: Pick<Job, 'workspace' | 'ticket' | 'error'>): Promise<{ from: JobState | undefined; ts: string | undefined } | undefined> {
  const code = job.error?.code;
  const text = code === undefined ? '' : await readFile(jobs.eventsPath(job.workspace, job.ticket), 'utf8').catch(() => '');
  const requested = workflowSandboxStop(job.error);
  const matches = (error: { code?: string; message?: string } | undefined): boolean => error?.code === code
    || (requested && error?.code === DECISION_REQUESTED && typeof error.message === 'string' && error.message.startsWith(WORKFLOW_SANDBOX_STOP));
  const lines = text.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (!line.includes(`"${code}"`) && !(requested && line.includes(`"${DECISION_REQUESTED}"`))) {
      continue;
    }
    try {
      const event = JSON.parse(line) as { ts?: unknown; state?: { from?: JobState | null; to?: string; error?: { code?: string; message?: string } } };
      const { state } = event;
      if (state?.to === 'needs_human' && matches(state.error)) {
        return { from: state.from ?? undefined, ts: typeof event.ts === 'string' ? event.ts : undefined };
      }
    } catch { // Skip a torn line and look for the preceding stop.
      continue;
    }
  }
  return undefined;
}
