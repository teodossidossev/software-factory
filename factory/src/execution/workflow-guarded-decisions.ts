// The stops of a guarded workflow command step or builtin (src/execution/workflow-command-launch.ts,
// src/execution/workflow-builtin-guards.ts) and the decision requests a proved prelaunch refusal
// stages: their classification, their proof and its check at admission and at every settlement.
//
// Typed stops: a refusal before the command's handshake or the builtin's entry
// (sandbox_unavailable for a command, builtin_unavailable for a builtin), a protected path that
// changed (sandbox_integrity_changed), and a command that could not be executed after its handshake or
// whose e2e port stopped answering (command_unavailable). Only the prelaunch refusals become requests:
// the refusal is checked against the job as it is now (the run: workspace, ticket, created_at; the
// verified snapshot's digest; the checkpoint's cursor, or an active child of its join, or the
// prelaunch position's iterations; the step's frozen handler and executor kind), recorded
// (guarded-refusals/<launch ID>.json: those fields, its reason and time, no path and no diagnostic),
// and its SHA-256 is the request's evidence; decisionRequestFor stages it (infrastructure_error, Retry
// and the user's Stop as the binding offers them) before the stop publishes decision_requested. A
// stale refusal is dropped (nothing published). Without a binding, or on a run whose recovery data
// proves nothing, the native stop, whose row offers Retry and Abort. An integrity change and a
// post-handshake unavailability are always the native stop: they hold for the user.
//
// The proof (guardedProof): exactly one refusal record among the request's evidence, read back with
// its SHA-256 (no link, one link), naming the request's run, snapshot, origin (step, attempt,
// iterations), cause (code, phase, reason) and the frozen step's handler and executor kind; and the
// checkpoint's proof that the command's startup or the builtin's entry never occurred: the origin's
// attempt, when there is one, has no bound result. The arbiter's admission and its settlement's
// recheck (gatherFacts) and the user's settlement (workflow-decisions.ts's recheck) ask it.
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

// Where the refusal records are kept, in the job's folder.
export const GUARDED_REFUSALS_DIR = 'guarded-refusals';
const LAUNCH_ID = /^[0-9a-f]{32}$/;

// Every typed stop of a guarded step: the command's (test-command.ts's GUARDED_COMMAND_STOPS) and the builtin's.
export type GuardedStop = GuardedCommandStop | typeof BUILTIN_UNAVAILABLE;

// A guarded refusal before its command started or its builtin was entered: its reason, the launch's
// ID and time, and where it belonged (the run, the snapshot, the step and its attempt or prelaunch
// position, the frozen executor's kind and handler).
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

// The words of a command that could not run after its handshake: why (reason), and the whole message
// of a step that names its command (the test and e2e steps' unavailableMessage).
export interface GuardedStopWords {
  reason?: string | undefined;
  message?: string | undefined;
}

// The message a typed stop publishes: the refusals' fixed words (no path, no diagnostic), the
// integrity change's, and a post-handshake unavailability's: the step's own message as it is, else
// its reason on a line of its own (the dashboard's sentence quotes the first line), then what to do.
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

// Whether a cause is a guarded prelaunch refusal's.
export const isGuardedCause = (cause: DecisionCause): cause is Extract<DecisionCause, { phase: 'prelaunch' }> =>
  cause.kind === 'infrastructure' && (GUARDED_CAUSE_CODES as readonly string[]).includes(cause.code);

// The first words of a guarded request's decision_requested message ('' for any other request).
export const guardedPrefix = (request: { cause?: DecisionCause } | undefined): string =>
  (request?.cause === undefined || !isGuardedCause(request.cause) ? '' : `${request.cause.code === 'builtin_unavailable' ? WORKFLOW_BUILTIN_STOP : WORKFLOW_COMMAND_SANDBOX_STOP} `);

// The cause of a refusal: a command's sandbox, or a builtin's capability, before its start.
const causeOf = (refusal: GuardedRefusal): Extract<DecisionCause, { phase: 'prelaunch' }> => ({
  kind: 'infrastructure', code: refusal.context.executor.kind === 'builtin' ? 'builtin_unavailable' : 'command_sandbox_unavailable', phase: 'prelaunch', reason: refusal.reason,
});

// The refusal record of a launch, written once (atomically, no symbolic link on the way) in the job's
// folder: its job-relative path and the SHA-256 of its bytes. The same refusal writes the same bytes.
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

// Whether the verified checkpoint proves the origin never went past its refusal: the origin is still
// where the checkpoint is (its cursor, or an active child of its join: launchCurrent); a prelaunch
// origin (no attempt) at the checkpoint's iterations, nothing begun since; an attempt still active
// that left no trace of entry: no result bound or published to it (resultRef, adapterAttempt), no
// reuse or Accept, no kept artifact, no completion in its join, no effect intended under it (a
// builtin's commit or push records its intent before it runs) and no session it left. An entered
// operation leaves at least one of them by its end; its refusal record (written before any spawn or
// entry) is the other half of the proof (guardedProof). No checkpoint proves nothing. evidence: the
// refused builtin is the evidence check, whose gate completes its attempt with the refusal's needs_human
// and stops there (stoppedEvidence): that completed attempt counts as still held, with no other trace.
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

// Whether the cursor's evidence attempt is the one its gate stopped on: at the cursor, completed with
// its step's needs_human result, the decision applied there the needs_human stop of that position,
// none pending (the evidence builtin's refusal; workflow-guarded-retry.ts's heldPosition too).
export function stoppedEvidence(checkpoint: WorkflowCheckpointV1, attempt: string): boolean {
  const { stepId } = checkpoint.position;
  const result = checkpoint.results[stepId];
  const last = checkpoint.decisions.last?.decision;
  return checkpoint.position.attempt === attempt && checkpoint.attempts[attempt]?.disposition === 'completed' && result?.attempt === attempt && result.status === 'needs_human'
    && checkpoint.decisions.pending === null && last?.kind === 'needs_human' && last.source.stepId === stepId && last.source.attempt === attempt;
}

// The stop a typed stop publishes (the file's header): the decision_requested pair of its staged
// request, the native pair, or undefined for a stale refusal (dropped). Only under the operation lock.
// words: guardedStopMessage's.
// hook: the stop of an after hook of the step (its result bound before its hooks ran): its refusal is
// the hook's, so neverStarted (the adapter's proof) does not apply; while it is current, its native
// pair, whose Go on runs the held step again (no request: its proof would be the adapter's).
export async function guardedHold(ports: WorkflowPorts, job: Job, stop: GuardedStop, refusal: GuardedRefusal | undefined, words?: GuardedStopWords, hook = false): Promise<ClassicPair | undefined> {
  if (stop === HOOK_FAILED) {
    // A failed hook of the step: the run's durable stop (workflow-hook-holds.ts), its request's event once.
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
  if (checkpoint === undefined || checkpoint.superseded !== undefined || job.workflow_superseded !== undefined) {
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
  return (await decisionRequestFor(ports, job, decision, native, given)) ?? native;
}

// Whether a request's guarded prelaunch refusal is proved (the file's header); any other cause: true
// (its proof is its evidence's own). checkpoint: the run's verified checkpoint, for the proof that
// nothing started (neverStarted); without one a guarded refusal is not proved.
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
  } catch { // a record that does not parse proves nothing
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

// Whether a stop is a builtin's refusal (builtinStop's pair): the native builtin_unavailable, or its
// decision request's decision_requested, whose message starts with the builtin's words.
export const builtinRefusalStop = (error: { code: string; message: string }): boolean =>
  error.code === BUILTIN_UNAVAILABLE || (error.code === 'decision_requested' && error.message.startsWith(WORKFLOW_BUILTIN_STOP));

// The latest builtin refusal recorded for the job's run (guarded-refusals/, by refused_at): the
// held builtin's step, attempt or prelaunch position and handler; undefined when none reads back
// (a record reached through a link, or not a plain file, does not count).
export async function latestBuiltinRefusal(jobDir: string, job: Pick<Job, 'workspace' | 'ticket' | 'created_at'>): Promise<GuardedRefusal['context'] & { refused_at: string } | undefined> {
  const dir = join(jobDir, GUARDED_REFUSALS_DIR);
  const names = await readdir(dir).catch(() => [] as string[]);
  let latest: (GuardedRefusal['context'] & { refused_at: string }) | undefined;
  for (const name of names.filter((each) => /^[0-9a-f]{32}\.json$/.test(each))) {
    const read = await readOwnEvidence(join(dir, name)).catch(() => undefined);
    let record: Record<string, unknown>;
    try {
      record = read === undefined ? {} : (JSON.parse(read.bytes.toString('utf8')) as Record<string, unknown>);
    } catch { // a record that does not parse counts as none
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

// Whether a job waits at a guarded stop whose Retry is the guarded one (workflow-guarded-retry.ts): a
// workflow claim at a typed stop (a command's sandbox refusal by its message), or at its request's
// saved stop. A run pinned to classic since counts too: its commands still run guarded (the frozen
// claim selects the guard), so its guarded stops take the guarded Retry.
export function atGuardedStop(job: Pick<Job, 'state' | 'error' | 'engine'>): boolean {
  if (job.state !== 'needs_human' || job.engine !== 'workflow') {
    return false;
  }
  const { code, message } = job.error ?? {};
  return (code === 'sandbox_unavailable' && message === WORKFLOW_COMMAND_SANDBOX_STOP) || code === 'sandbox_integrity_changed' || code === 'command_unavailable' || code === BUILTIN_UNAVAILABLE;
}
