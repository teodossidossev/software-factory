// Stages decision requests for current guarded refusals before a command or builtin starts.
// The refusal file and verified checkpoint together prove that the operation never started.
// Integrity changes and post-handshake failures stay native stops. A failed hook has its own stop.
import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '../atomic.js';
import { readOwnEvidence } from '../decision-settings.js';
import { FactoryError } from '../errors.js';
import type { Job } from '../jobs.js';
import { BUILTIN_UNAVAILABLE, WORKFLOW_BUILTIN_STOP, WORKFLOW_COMMAND_SANDBOX_STOP } from '../stops.js';
import type { GuardedCommandStop } from '../test-command.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { type DecisionCause, GUARDED_CAUSE_CODES, type GuardedRefusalReason, type WorkflowDecisionRequestV1 } from '../workflow-decision-records.js';
import type { WorkflowDecision } from '../workflow-evaluator.js';
import { canonical, readVerifiedSnapshot } from '../workflow-snapshot.js';
import { launchCurrent } from './workflow-agent-launch.js';
import type { ClassicPair } from './workflow-dispatch.js';
import { stepHandler } from './workflow-dispatch-adapters.js';
import { RECOVERY_INVALID, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { decisionRequestFor } from './workflow-decisions.js';
import { HOOK_FAILED, HOOK_FAILED_MESSAGE } from '../workflow-hook-checkpoint.js';
import { hookStopError } from './workflow-hook-holds.js';

export { BUILTIN_UNAVAILABLE, WORKFLOW_BUILTIN_STOP, WORKFLOW_COMMAND_SANDBOX_STOP };

export const GUARDED_REFUSALS_DIR = 'guarded-refusals';
const LAUNCH_ID = /^[0-9a-f]{32}$/;

export type GuardedStop = GuardedCommandStop | typeof BUILTIN_UNAVAILABLE;

export interface GuardedRefusal {
  reason: GuardedRefusalReason;
  launch_id: string;
  refused_at: string;
  context: {
    workspace: string;
    ticket: string;
    created_at: string;
    snapshot_digest: string;
    step_id: string;
    attempt: string | null;
    iterations: number;
    executor: { kind: 'command' | 'builtin'; handler: string };
  };
}

export interface GuardedStopWords {
  reason?: string | undefined;
  message?: string | undefined;
}

// Prelaunch refusal messages use fixed text to keep local paths and diagnostics out of the stop.
// If an unavailable command supplies only a reason, put it first so the dashboard can quote it.
export function guardedStopMessage(stop: GuardedStop, words: GuardedStopWords = {}): string {
  switch (stop) {
    case 'sandbox_unavailable':
      return WORKFLOW_COMMAND_SANDBOX_STOP;
    case 'builtin_unavailable':
      return WORKFLOW_BUILTIN_STOP;
    case 'sandbox_integrity_changed':
      return 'A workflow command changed a protected file (.git, the agent configuration, a workflow or skill file).';
    case 'command_unavailable':
      return words.message ?? `${words.reason ?? 'it could not be executed'}.\nA command of the workflow could not run. Fix it on this machine, then run sf retry.`;
    case 'hook_failed':
      return HOOK_FAILED_MESSAGE;
  }
}

export const isGuardedCause = (cause: DecisionCause): cause is Extract<DecisionCause, { phase: 'prelaunch' }> =>
  cause.kind === 'infrastructure' && (GUARDED_CAUSE_CODES as readonly string[]).includes(cause.code);

// Keep the native prefix so builtinRefusalStop can recognize the wrapped stop.
export const guardedPrefix = (request: { cause?: DecisionCause } | undefined): string =>
  (request?.cause === undefined || !isGuardedCause(request.cause) ? '' : `${request.cause.code === 'builtin_unavailable' ? WORKFLOW_BUILTIN_STOP : WORKFLOW_COMMAND_SANDBOX_STOP} `);

const causeOf = (refusal: GuardedRefusal): Extract<DecisionCause, { phase: 'prelaunch' }> => ({
  kind: 'infrastructure', code: refusal.context.executor.kind === 'builtin' ? 'builtin_unavailable' : 'command_sandbox_unavailable', phase: 'prelaunch', reason: refusal.reason,
});

// Atomically replace guarded-refusals/<launch ID>.json with canonical JSON and a newline.
// The record has no diagnostic or worktree path. Return its job-relative path and byte digest.
// Reject a symlink at the records directory so the write stays in the job directory.
export async function recordGuardedRefusal(jobDir: string, refusal: GuardedRefusal): Promise<{ path: string; sha256: string }> {
  if (!LAUNCH_ID.test(refusal.launch_id)) {
    throw new FactoryError('invalid_input', 'A refusal record needs its launch ID.');
  }
  const dir = join(jobDir, GUARDED_REFUSALS_DIR);
  await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') {
      throw error;
    }
  });
  const stat = await lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new FactoryError('job_invalid', 'The guarded refusal records folder is not a plain folder.');
  }
  const { context } = refusal;
  const record = {
    schema_version: 1, workspace: context.workspace, ticket: context.ticket, created_at: context.created_at, snapshot_digest: context.snapshot_digest,
    step_id: context.step_id, attempt: context.attempt, iterations: context.iterations, executor: context.executor, phase: 'prelaunch',
    reason: refusal.reason, launch_id: refusal.launch_id, refused_at: refusal.refused_at,
  };
  const bytes = Buffer.from(`${canonical(record)}\n`);
  await writeFileAtomic(join(dir, `${refusal.launch_id}.json`), bytes);
  return { path: `${GUARDED_REFUSALS_DIR}/${refusal.launch_id}.json`, sha256: createHash('sha256').update(bytes).digest('hex') };
}

// The refusal proves prelaunch and this check rejects any later trace of entry. A builtin can
// record intent before acting. The evidence check is the exception to an active attempt because
// its gate completes the step with the refusal before holding it at the cursor.
export function neverStarted(checkpoint: WorkflowCheckpointV1 | undefined, origin: { step_id: string; attempt: string | null; iterations: number }, evidence = false): boolean {
  if (checkpoint === undefined || !launchCurrent(checkpoint, origin)) {
    return false;
  }
  if (origin.attempt === null) {
    return checkpoint.counters.iterations === origin.iterations;
  }
  const attempt = origin.attempt;
  const record = checkpoint.attempts[attempt];
  const completed = Object.values(checkpoint.joins ?? {}).some((join) => join.completions.some((completion) => completion.result.attempt === attempt));
  const intended = Object.values(checkpoint.effects ?? {}).some((records) => records.some((each) => each.intent.attempt === attempt));
  const session = Object.values(checkpoint.sessions ?? {}).some((byStep) => Object.values(byStep ?? {}).some((each) => each.attempt === attempt));
  const held = record?.disposition === 'active' || (evidence && stoppedEvidence(checkpoint, attempt));
  return record !== undefined && held && record.resultRef === undefined && record.adapterAttempt === undefined && record.sourceRef === undefined
    && record.accept === undefined && record.artifacts.length === 0 && !completed && !intended && !session;
}

export function stoppedEvidence(checkpoint: WorkflowCheckpointV1, attempt: string): boolean {
  const { stepId } = checkpoint.position;
  const result = checkpoint.results[stepId];
  const last = checkpoint.decisions.last?.decision;
  return checkpoint.position.attempt === attempt && checkpoint.attempts[attempt]?.disposition === 'completed' && result?.attempt === attempt && result.status === 'needs_human'
    && checkpoint.decisions.pending === null && last?.kind === 'needs_human' && last.source.stepId === stepId && last.source.attempt === attempt;
}

// Hold the operation lock. Undefined drops a stale refusal. Without verified recovery or a
// request binding, return the native stop. After-hook refusals also keep their native stop
// because the refusal concerns the hook and adapter evidence cannot prove it.
export async function guardedHold(ports: WorkflowPorts, job: Job, stop: GuardedStop, refusal: GuardedRefusal | undefined, words?: GuardedStopWords, hook = false): Promise<ClassicPair | undefined> {
  if (stop === HOOK_FAILED) {
    return hookStopError(ports, job);
  }
  const native: ClassicPair = { code: stop, message: guardedStopMessage(stop, words) };
  if ((stop !== 'sandbox_unavailable' && stop !== BUILTIN_UNAVAILABLE) || refusal === undefined) {
    return native;
  }
  const run = refusal.context;
  if (run.workspace !== job.workspace || run.ticket !== job.ticket || run.created_at !== job.created_at || !LAUNCH_ID.test(refusal.launch_id)) {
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
  const current = run.snapshot_digest === snapshot.digest && launchCurrent(checkpoint, run) && (run.attempt !== null || run.iterations === checkpoint.counters.iterations)
    && (stepHandler(snapshot.payload.workflow, run.step_id) ?? '') === run.executor.handler && (hook || neverStarted(checkpoint, run));
  if (!current || hook) {
    return current ? native : undefined;
  }
  const proof = await recordGuardedRefusal(ports.store.jobs.dir(job.workspace, job.ticket), refusal);
  const decision: Extract<WorkflowDecision, { kind: 'needs_human' }> = { source: { stepId: '', attempt: null, iterations: 0, edgeUses: {} }, findings: [], iterationDelta: 0, kind: 'needs_human', at: '', reason: { code: 'result_needs_human' } };
  const origin = { step_id: run.step_id, attempt: run.attempt, iterations: checkpoint.counters.iterations };
  const given = { category: 'infrastructure_error' as const, allowed: ['retry', 'stop'], cause: causeOf(refusal), extra: [proof], origin };
  // Stage the request with its proof before returning the stop for publication.
  return (await decisionRequestFor(ports, job, decision, native, given)) ?? native;
}

// Other causes pass this check and have their own evidence rules. For a guarded cause, require
// one refusal record matching the request and frozen step. The checkpoint must show no trace of
// entry. Read the record without following a file symlink or accepting extra hard links.
export async function guardedProof(jobDir: string, request: WorkflowDecisionRequestV1, checkpoint: WorkflowCheckpointV1 | undefined): Promise<boolean> {
  const { cause, origin } = request;
  if (!isGuardedCause(cause)) {
    return true;
  }
  const records = request.evidence.filter((item) => item.path.startsWith(`${GUARDED_REFUSALS_DIR}/`));
  const item = records.length === 1 ? records[0]! : undefined;
  const launchId = item === undefined ? undefined : /^guarded-refusals\/([0-9a-f]{32})\.json$/.exec(item.path)?.[1];
  const read = launchId === undefined ? undefined : await readOwnEvidence(join(jobDir, item!.path)).catch(() => undefined);
  if (read === undefined || read.sha256 !== item!.sha256) {
    return false;
  }
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(read.bytes.toString('utf8')) as Record<string, unknown>;
  } catch { // Invalid JSON cannot prove a refusal.
    return false;
  }
  const snapshot = await readVerifiedSnapshot(jobDir).catch(() => undefined);
  const executor = record.executor as { kind?: unknown; handler?: unknown } | undefined;
  const kind = cause.code === 'builtin_unavailable' ? 'builtin' : 'command';
  const frozen = snapshot !== undefined && snapshot.digest === request.snapshot_digest && executor?.kind === kind && executor.handler === (stepHandler(snapshot.payload.workflow, origin.step_id) ?? '');
  return frozen && neverStarted(checkpoint, origin, kind === 'builtin' && executor.handler === 'evidence') && record.schema_version === 1 && record.launch_id === launchId && record.workspace === request.workspace && record.ticket === request.ticket
    && record.created_at === request.created_at && record.snapshot_digest === request.snapshot_digest && record.step_id === origin.step_id && record.attempt === origin.attempt
    && record.iterations === origin.iterations && record.phase === cause.phase && record.reason === cause.reason;
}

export const builtinRefusalStop = (error: { code: string; message: string }): boolean =>
  error.code === BUILTIN_UNAVAILABLE || (error.code === 'decision_requested' && error.message.startsWith(WORKFLOW_BUILTIN_STOP));

// Order by refused_at. The record file itself must be regular and have one link.
export async function latestBuiltinRefusal(jobDir: string, job: Pick<Job, 'workspace' | 'ticket' | 'created_at'>): Promise<GuardedRefusal['context'] & { refused_at: string } | undefined> {
  const dir = join(jobDir, GUARDED_REFUSALS_DIR);
  const names = await readdir(dir).catch(() => [] as string[]);
  let latest: (GuardedRefusal['context'] & { refused_at: string }) | undefined;
  for (const name of names.filter((each) => /^[0-9a-f]{32}\.json$/.test(each))) {
    const read = await readOwnEvidence(join(dir, name)).catch(() => undefined);
    let record: Record<string, unknown>;
    try {
      record = read === undefined ? {} : (JSON.parse(read.bytes.toString('utf8')) as Record<string, unknown>);
    } catch { // Invalid JSON cannot identify a refusal.
      continue;
    }
    const executor = record.executor as { kind?: unknown; handler?: unknown } | undefined;
    if (executor?.kind !== 'builtin' || typeof executor.handler !== 'string' || record.workspace !== job.workspace || record.ticket !== job.ticket || record.created_at !== job.created_at
      || typeof record.step_id !== 'string' || typeof record.refused_at !== 'string' || typeof record.iterations !== 'number' || (record.attempt !== null && typeof record.attempt !== 'string')) {
      continue;
    }
    if (latest === undefined || record.refused_at > latest.refused_at) {
      latest = {
        workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, snapshot_digest: String(record.snapshot_digest), step_id: record.step_id, attempt: record.attempt as string | null,
        iterations: record.iterations, executor: { kind: 'builtin', handler: executor.handler }, refused_at: record.refused_at,
      };
    }
  }
  return latest;
}

// An agent's sandbox hold shares the code. Match the command sandbox message to tell them apart.
export function atGuardedStop(job: Pick<Job, 'state' | 'error'>): boolean {
  if (job.state !== 'needs_human') {
    return false;
  }
  const { code, message } = job.error ?? {};
  return (code === 'sandbox_unavailable' && message === WORKFLOW_COMMAND_SANDBOX_STOP) || code === 'sandbox_integrity_changed' || code === 'command_unavailable' || code === BUILTIN_UNAVAILABLE;
}
