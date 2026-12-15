// The runtime of a workflow's hooks (ADR 0006, hooks): deterministic scripts, JSON in and out, with
// a timeout, for checks and enrichment. A step's hooks (bindings.hooks, src/workflow-schema.ts) run
// before its attempt's adapter starts, at its confirmed startup (during.started: the guarded
// launch's acknowledgement, the command sandbox's handshake) and after its completion, before
// routing; serially within a trigger, independently across a parallel group's branches. Their
// receipts and the effective result live in src/workflow-hook-checkpoint.ts.
//
// The script: hooks/<script>.sh in the settings folder (configDir(), or the root given), its hooks
// folder the settings' own (a folder, not a link, of this user) and the script opened without
// following a link, a regular file of one link; its bytes hashed and the very bytes run
// (runGuardedHook: /bin/sh, the exact test environment, the worktree read-only, the job's path
// denials and protected inputs hidden, a private writable scratch, the hook's limit and the
// attempt's cancellation). Input and stdout are bounded to HOOK_IO_LIMIT bytes each and stderr to
// HOOK_STDERR_LIMIT while they stream.
//
// The protocol: one UTF-8 JSON object each way, schema_version the number 1. Input: snapshot_digest,
// step_id, attempt (the checkpoint's), hook_id, trigger (before, during, after), event (started
// during, else null); an after hook's also evidence_paths (the bound result's own evidence) and result
// (stepId, the adapter's attempt, status, its findings as the checkpoint keeps them). Output, strict:
// optional evidence (paths an after hook cites, each one of evidence_paths, read back by
// evidenceBytes) and optional findings ({ severity, path: string or null, line: a positive safe
// integer or null, text }), each finding's source the hook's ID, its text and path scrubbed (safeText,
// safePath: a withheld path clears its line).
//
// A failure (HOOK_FAILURE_REASONS) stops the hooks after it, drops the hook's output (no stream is
// kept anywhere) and is the run's durable stop: its receipt recorded, with the hook_failed request a
// bound infrastructure_error stages in the same replacement (hookRequest: the first local Stop, its
// payload null); the job stops at hook_failed (Restart or Abort). A cancelled hook leaves no receipt.
//
// A classic claim runs no hook and reads no script (verifyClaimHooks is a workflow claim's alone).
import { constants } from 'node:fs';
import { existsSync } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { FactoryError } from '../errors.js';
import { findBwrap } from '../gate.js';
import type { Job } from '../jobs.js';
import { configDir } from '../registry.js';
import { evidenceBytes } from '../result-evidence.js';
import { RESULT_SEVERITIES, type ResultEvidence, type ReviewResult } from '../review-results.js';
import { pathDenials } from '../sandbox-denials.js';
import { jobSkills } from '../skills.js';
import type { WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import type { Usage, WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { decisionBinding, offersFor } from '../workflow-decision-policy.js';
import { requestId, type WorkflowDecisionRequestV1 } from '../workflow-decision-records.js';
import type { WorkflowResult } from '../workflow-evaluator.js';
import {
  HOOK_FAILED, HOOK_FAILED_MESSAGE, type HookAdditions, type HookEvent, type HookFailureReason, type HookReceiptV1, type HookTrigger, hookStopOf, receiptKey, receiptOf, receiptSha256,
} from '../workflow-hook-checkpoint.js';
import { place } from '../workflow-graph.js';
import { HOOK_ID_PATTERN, isGroup, type Step } from '../workflow-schema.js';
import { parseSnapshot } from '../workflow-snapshot.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { type CommandRefusal, type GuardedHook, type GuardedHookResult, runGuardedHook, type WorkflowCommandLaunch } from './workflow-command-launch.js';
import { guardedStopMessage } from './workflow-guarded-decisions.js';
import { stepHandler } from './workflow-dispatch-adapters.js';
import { appendRequestEvent, withDecisionLock } from './workflow-decisions.js';
import { RECOVERY_INVALID, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';

export { HOOK_FAILED, HOOK_FAILED_MESSAGE };

// The bound of a hook's stdin and of its stdout, and of its stderr, in bytes.
export const HOOK_IO_LIMIT = 64 * 1024;
export const HOOK_STDERR_LIMIT = 16 * 1024;

// ---------- The script ----------

// What the script read came to: its bytes, or why not.
export type ScriptRead = { bytes: Buffer } | { reason: Extract<HookFailureReason, 'invalid_script_id' | 'script_missing' | 'script_invalid'> };

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? '';

// hooks/<script>.sh of the settings root, read as the file's header says. Never throws.
export async function readHookScript(root: string, script: string): Promise<ScriptRead> {
  if (!HOOK_ID_PATTERN.test(script)) {
    return { reason: 'invalid_script_id' };
  }
  let folder: FileHandle;
  try {
    folder = await open(join(root, 'hooks'), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (error) {
    return { reason: errorCode(error) === 'ENOENT' ? 'script_missing' : 'script_invalid' };
  }
  try {
    const stats = await folder.stat();
    if (!stats.isDirectory() || (process.getuid !== undefined && stats.uid !== process.getuid())) {
      return { reason: 'script_invalid' };
    }
    const pinned = `/proc/self/fd/${folder.fd}`;
    let file: FileHandle;
    try {
      file = await open(`${existsSync(pinned) ? pinned : join(root, 'hooks')}/${script}.sh`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      return { reason: errorCode(error) === 'ENOENT' ? 'script_missing' : 'script_invalid' };
    }
    try {
      const found = await file.stat();
      return !found.isFile() || found.nlink !== 1 ? { reason: 'script_invalid' } : { bytes: await file.readFile() };
    } finally {
      await file.close();
    }
  } catch { // the folder or the file could not be read: not a usable script
    return { reason: 'script_invalid' };
  } finally {
    await folder.close();
  }
}

// The SHA-256 of a script's bytes, lowercase hex.
export const scriptSha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

// The words of a claim's refusal, by reason.
const CLAIM_WORDS: Readonly<Record<'invalid_script_id' | 'script_missing' | 'script_invalid' | 'script_changed', string>> = {
  invalid_script_id: 'The hook\'s script name is not valid.',
  script_missing: 'The hook\'s script is missing.',
  script_invalid: 'The hook\'s script is not a regular file of one link in the settings\' own hooks folder.',
  script_changed: 'The hook\'s script is not the registered one: its SHA-256 differs.',
};

// The hook IDs the steps of a workflow name, each once, in flow order.
export function referencedHooks(workflow: EffectiveWorkflow): string[] {
  const steps = place(workflow.flow).map((placed) => placed.node).filter((node): node is Step => !isGroup(node));
  return [...new Set(steps.flatMap((step) => [...(step.hooks?.before ?? []), ...(step.hooks?.during?.started ?? []), ...(step.hooks?.after ?? [])]))];
}

// A workflow claim's check of the exact plan snapshot's hooks (Start, and Restart's precheck), before
// anything is archived or retired: each hook a step names has its script, unchanged. invalid_content
// otherwise, naming the script (source), the binding (field) and the fixed reason. root: the settings folder.
export async function verifyClaimHooks(snapshot: Buffer, root: string = configDir()): Promise<void> {
  const { workflow } = parseSnapshot(snapshot).payload;
  for (const id of referencedHooks(workflow)) {
    const binding = workflow.bindings.hooks?.[id];
    if (binding === undefined) {
      continue;
    }
    const read = await readHookScript(root, binding.script);
    const reason = 'reason' in read ? read.reason : scriptSha256(read.bytes) !== binding.sha256 ? 'script_changed' : undefined;
    if (reason !== undefined) {
      throw new FactoryError('invalid_content', `hooks/${HOOK_ID_PATTERN.test(binding.script) ? binding.script : '?'}.sh: bindings.hooks.${id}: ${CLAIM_WORDS[reason]}`);
    }
  }
}

// ---------- The protocol ----------

// What an after hook reads beside the common input: the bound result's evidence and the result.
export interface AfterInput {
  evidence: readonly ResultEvidence[];
  // The bound result the evidence is read back from (evidenceBytes); none for a step that publishes none.
  bound: ReviewResult | undefined;
  jobDir: string;
  result: WorkflowResult;
  adapterAttempt: string;
}

// A hook's input bytes (the file's header).
export function hookInput(fields: { snapshotDigest: string; stepId: string; attempt: string; hookId: string; trigger: HookTrigger; event: HookEvent }, after?: AfterInput): Buffer {
  const base = { schema_version: 1, snapshot_digest: fields.snapshotDigest, step_id: fields.stepId, attempt: fields.attempt, hook_id: fields.hookId, trigger: fields.trigger, event: fields.event };
  const extra = after === undefined ? {} : {
    evidence_paths: after.evidence.map((entry) => entry.path),
    result: { stepId: after.result.stepId, attempt: after.adapterAttempt, status: after.result.status, findings: after.result.findings },
  };
  return Buffer.from(JSON.stringify({ ...base, ...extra }), 'utf8');
}

const outputSchema = z.strictObject({
  schema_version: z.literal(1),
  evidence: z.array(z.string()).optional(),
  findings: z.array(z.strictObject({ severity: z.enum(RESULT_SEVERITIES), path: z.string().nullable(), line: z.int().min(1).max(Number.MAX_SAFE_INTEGER).nullable(), text: z.string() })).optional(),
});
export type HookOutput = z.output<typeof outputSchema>;

// A hook's stdout as the protocol's object, or undefined: not UTF-8, not one JSON object, not the shape.
export function parseHookOutput(bytes: Buffer): HookOutput | undefined {
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const parsed = outputSchema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  } catch { // not UTF-8 or not JSON: no output of the protocol
    return undefined;
  }
}

// ---------- A run ----------

// Where a step's hooks run: the frozen workflow and its digest, the step and its checkpoint attempt,
// the store, the guarded launch, the worktree and the job's path denials, the settings root, the
// attempt's cancellation and the run (the job's run and its iterations, for a failure's request).
export interface HookSite {
  workflow: EffectiveWorkflow;
  snapshotDigest: string;
  stepId: string;
  attempt: string;
  iterations: number;
  job: Pick<Job, 'workspace' | 'ticket' | 'created_at'>;
  store: WorkflowCheckpointStore;
  // The job's ports: a failure's request is staged under their decision lock, its event in their log.
  ports: WorkflowPorts;
  launch: WorkflowCommandLaunch;
  cwd: string;
  hidden: readonly string[] | undefined;
  root: string;
  signal: AbortSignal;
  // The guarded run (runGuardedHook; tests give another) and the clock.
  run?: (launch: WorkflowCommandLaunch, hook: GuardedHook) => Promise<GuardedHookResult>;
  now?: () => Date;
}

// A typed stop of the command sandbox a hook ran in (runGuardedHook's): a protected path that changed
// during it (sandbox_integrity_changed, also when it was cancelled), or a sandbox that refused to start
// it (sandbox_unavailable, with its refusal). It is the guarded hold of the step, as a command's
// would be (workflow-guarded-decisions.ts's guardedHold), never a hook_failed receipt.
export interface HookHeld {
  stop: 'sandbox_unavailable' | 'sandbox_integrity_changed';
  refusal?: CommandRefusal | undefined;
}

// How a trigger's hooks ended: each ran (its receipts, recorded unless the caller keeps them for the
// completion), one failed (its receipt and the request it stages, not recorded when the caller keeps
// them), its sandbox stopped (held: no receipt), or the attempt was cancelled (nothing recorded for
// the cancelled hook).
export type HookRun =
  | { kind: 'ok'; receipts: HookReceiptV1[] }
  | { kind: 'failed'; receipt: HookReceiptV1; receipts: HookReceiptV1[]; request: WorkflowDecisionRequestV1 | undefined }
  | { kind: 'held'; held: HookHeld }
  | { kind: 'cancelled' };

// The hook IDs of a step's trigger.
export function triggerHooks(step: Pick<Step, 'hooks'>, trigger: HookTrigger): readonly string[] {
  return trigger === 'before' ? step.hooks?.before ?? [] : trigger === 'during' ? step.hooks?.during?.started ?? [] : step.hooks?.after ?? [];
}

// The step a node ID names (undefined for a group or an unknown ID).
export function stepOf(workflow: EffectiveWorkflow, stepId: string): Step | undefined {
  const node = place(workflow.flow).find((placed) => placed.node.id === stepId)?.node;
  return node === undefined || isGroup(node) ? undefined : node;
}

// The hook_failed request of a failed receipt (the file's header), or undefined when the workflow
// binds no infrastructure_error with a Stop.
export function hookRequest(workflow: EffectiveWorkflow, snapshotDigest: string, job: Pick<Job, 'workspace' | 'ticket' | 'created_at'>, receipt: HookReceiptV1, iterations: number): WorkflowDecisionRequestV1 | undefined {
  const bound = decisionBinding(workflow, 'infrastructure_error');
  const stop = bound === undefined ? undefined : offersFor(bound.binding, ['stop'])[0];
  if (bound === undefined || stop === undefined) {
    return undefined;
  }
  const fields = {
    workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, snapshot_digest: snapshotDigest,
    origin: { step_id: receipt.step_id, attempt: receipt.attempt, iterations }, cause: { kind: 'infrastructure' as const, code: HOOK_FAILED, receipt_key: receipt.key, receipt_sha256: receiptSha256(receipt) },
  };
  return {
    schema_version: 1, id: requestId(fields), ...fields, category: 'infrastructure_error', binding: bound.name, mode: bound.binding.mode, offers: [stop], evidence: [],
    requested_at: receipt.ended_at, stop_code: HOOK_FAILED, stop_message: HOOK_FAILED_MESSAGE,
  };
}

// The reason a guarded run's end is a failure for, its sandbox's typed stop, or the output it gave.
function endOf(ended: GuardedHookResult): { reason: HookFailureReason } | { held: HookHeld } | { stdout: Buffer } | 'cancelled' {
  switch (ended.kind) {
    case 'cancelled':
      return 'cancelled';
    case 'overflow':
      return { reason: 'output_overflow' };
    case 'rejected':
      return { reason: ended.reason };
    case 'stopped':
      return { held: { stop: ended.code, ...(ended.refusal !== undefined ? { refusal: ended.refusal } : {}) } };
    case 'exited':
      return ended.timed_out ? { reason: 'timeout' } : ended.exit_code !== 0 ? { reason: 'exit_nonzero' } : { stdout: ended.stdout };
  }
}

// What a hook's output adds, or the reason it does not hold: evidence only from an after hook and
// only the original's own paths, each read back (evidenceBytes), each cited once with its path, kind
// and note, the hook as its producer, at the hook's end.
async function additionsOf(output: HookOutput, hookId: string, endedAt: string, after: AfterInput | undefined): Promise<HookAdditions | HookFailureReason> {
  const cited = output.evidence ?? [];
  if (cited.length > 0 && after === undefined) {
    return 'invalid_evidence';
  }
  const evidence: ResultEvidence[] = [];
  for (const path of new Set(cited)) {
    const entry = after?.evidence.find((each) => each.path === path);
    if (entry === undefined || after?.bound === undefined || (await evidenceBytes(after.jobDir, after.bound, path)) === undefined) {
      return 'invalid_evidence';
    }
    evidence.push({ path: entry.path, kind: entry.kind, note: entry.note, producer: hookId, created_at: endedAt });
  }
  return { findings: (output.findings ?? []).map((finding) => ({ ...finding, source: hookId })), evidence };
}

// Runs one trigger's hooks of the site's step (the file's header), in order. An ok receipt already
// recorded for a hook (an attempt adopted again) is taken as it is; a failed one stops the trigger as
// it did. keep: the receipts are returned for the caller's completion instead of recorded (the after
// hooks: completeAttempt and completeChild persist them with the result). A receipt the store refuses
// as stale (the attempt moved on) ends the trigger as cancelled.
export async function runHooks(site: HookSite, trigger: HookTrigger, after?: AfterInput, keep = false): Promise<HookRun> {
  const step = stepOf(site.workflow, site.stepId);
  const event: HookEvent = trigger === 'during' ? 'started' : null;
  const receipts: HookReceiptV1[] = [];
  const clock = site.now ?? (() => new Date());
  for (const hookId of step === undefined ? [] : triggerHooks(step, trigger)) {
    const key = receiptKey(site.attempt, trigger, event, hookId);
    const loaded = (await site.store.load()) ?? {};
    const recorded = receiptOf(loaded, key);
    if (recorded?.outcome === 'ok') {
      receipts.push(recorded);
      continue;
    }
    if (recorded !== undefined) {
      return { kind: 'failed', receipt: recorded, receipts, request: undefined };
    }
    // The run's durable stop (a sibling's failure recorded meanwhile) starts no further hook either.
    if (site.signal.aborted || hookStopOf(loaded) !== undefined) {
      return { kind: 'cancelled' };
    }
    const startedAt = clock().toISOString();
    const outcome = await runOne(site, hookId, trigger, event, after);
    if (outcome === 'cancelled') {
      return { kind: 'cancelled' };
    }
    if (typeof outcome === 'object' && 'held' in outcome) {
      // The sandbox's typed stop: the step's guarded hold, no receipt.
      return { kind: 'held', held: outcome.held };
    }
    const endedAt = clock().toISOString();
    const receipt: HookReceiptV1 = {
      schema_version: 1, key, attempt: site.attempt, step_id: site.stepId, trigger, event, hook_id: hookId, started_at: startedAt, ended_at: endedAt,
      ...(typeof outcome === 'string' ? { outcome: 'failed', reason: outcome, additions: null } : { outcome: 'ok', reason: null, additions: { ...outcome, evidence: outcome.evidence.map((each) => ({ ...each, created_at: endedAt })) } }),
    };
    if (receipt.outcome === 'failed') {
      const request = hookRequest(site.workflow, site.snapshotDigest, site.job, receipt, site.iterations);
      if (!keep && !(await record(site, receipt, request))) {
        return { kind: 'cancelled' };
      }
      return { kind: 'failed', receipt, receipts, request };
    }
    if (!keep && !(await record(site, receipt))) {
      return { kind: 'cancelled' };
    }
    receipts.push(receipt);
  }
  return { kind: 'ok', receipts };
}

// A receipt recorded; false when the store refuses it as stale or duplicate. A failure's request is
// staged in the same write and its decision_requested event appended, both under the job's decision
// lock (withRequest), as every staging is.
async function record(site: HookSite, receipt: HookReceiptV1, request?: WorkflowDecisionRequestV1): Promise<boolean> {
  try {
    await withRequest(site.ports, site.job, request, () => site.store.recordHookReceipt(receipt, request));
    return true;
  } catch (error) {
    if (error instanceof FactoryError && error.code === 'checkpoint_conflict') {
      return false;
    }
    throw error;
  }
}

// A checkpoint write that stages a hook_failed request (write: the receipt's, or the completion's
// with the receipts), run under the job's decision lock with the request's decision_requested event
// appended after it, once, as decisionRequestFor stages a request: a change sf serve makes under that
// lock (guardedChange) comes wholly before or after it. Without a request, the write as it is.
export async function withRequest<T>(ports: WorkflowPorts, job: Pick<Job, 'workspace' | 'ticket'>, request: WorkflowDecisionRequestV1 | undefined, write: () => Promise<T>): Promise<T> {
  if (request === undefined) {
    return write();
  }
  return withDecisionLock(ports.settings.config.stateDir, job, async () => {
    const written = await write();
    const current = await ports.store.jobs.read(job.workspace, job.ticket);
    if (current !== undefined) {
      await appendRequestEvent(ports, current, { request, head: null });
    }
    return written;
  });
}

// One hook: its script read and verified, its input within its bound, the guarded run, its output
// read; what it adds, the reason it failed, its sandbox's typed stop, or its cancellation. A guard
// the hook could not be given (the job's path denials could not be built) is its own guard_refused.
async function runOne(site: HookSite, hookId: string, trigger: HookTrigger, event: HookEvent, after: AfterInput | undefined): Promise<HookAdditions | HookFailureReason | { held: HookHeld } | 'cancelled'> {
  const binding = site.workflow.bindings.hooks?.[hookId];
  if (binding === undefined) {
    return 'invalid_script_id';
  }
  const read = await readHookScript(site.root, binding.script);
  if ('reason' in read) {
    return read.reason;
  }
  if (scriptSha256(read.bytes) !== binding.sha256) {
    return 'script_changed';
  }
  const stdin = hookInput({ snapshotDigest: site.snapshotDigest, stepId: site.stepId, attempt: site.attempt, hookId, trigger, event }, after);
  if (stdin.length > HOOK_IO_LIMIT) {
    return 'input_overflow';
  }
  if (site.hidden === undefined) {
    return 'guard_refused';
  }
  const ended = await (site.run ?? runGuardedHook)(site.launch, {
    script: read.bytes, scriptSha256: binding.sha256, stdin, cwd: site.cwd, hidden: site.hidden, timeoutMs: binding.timeout_ms, signal: site.signal, maxStdout: HOOK_IO_LIMIT, maxStderr: HOOK_STDERR_LIMIT,
  });
  const end = endOf(ended);
  if (end === 'cancelled' || 'reason' in end || 'held' in end) {
    return end === 'cancelled' ? end : 'reason' in end ? end.reason : end;
  }
  const output = parseHookOutput(end.stdout);
  return output === undefined ? 'invalid_output' : additionsOf(output, hookId, '', after);
}

// ---------- Sites ----------

// The guarded launch a step's hooks run under: the command sandbox's (src/execution/workflow-command-launch.ts),
// with no credential, lock or port, its executor the step's handler.
export async function hookLaunch(ports: WorkflowPorts, job: Job, snapshotDigest: string, workflow: EffectiveWorkflow, position: { stepId: string; attempt: string }, iterations: number): Promise<WorkflowCommandLaunch> {
  const { config } = ports.settings;
  const recorded = await jobSkills(config.stateDir, ports.store.jobs.eventsPath(job.workspace, job.ticket)).catch(() => undefined);
  const skillSources = recorded === undefined ? [] : Object.values(recorded.roles).flat().map((name) => join(recorded.folder, name));
  return {
    context: {
      workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, snapshot_digest: snapshotDigest, step_id: position.stepId, attempt: position.attempt, iterations,
      executor: { kind: 'command', handler: stepHandler(workflow, position.stepId) ?? '' },
    },
    jobDir: ports.store.jobs.dir(job.workspace, job.ticket), stateDir: config.stateDir, configDir: configDir(), env: process.env, bwrapPath: findBwrap(),
    skillSources: [...new Set([...skillSources, ...(config.reviewSkill === undefined ? [] : [config.reviewSkill]), ports.store.jobs.lastReviewSkillDir(job.workspace, job.ticket)])],
    credentials: [], lock: null, ports: [], resolvedPorts: [],
  };
}

// The job's path denials the hooks hide again (the classic sessions' read denials); undefined when
// they cannot be built (a hook then fails as guard_refused).
async function hookDenials(ports: WorkflowPorts, job: Job): Promise<readonly string[] | undefined> {
  const { config } = ports.settings;
  const checkout = (await ports.settings.resolve?.(job.workspace).catch(() => undefined))?.workCheckout ?? job.worktree!;
  return pathDenials({ session: 'job', workspace: job.workspace, checkout, worktree: job.worktree!, stateDir: config.stateDir, worktreeRoot: config.worktreeRoot })
    .then((built) => built.sandbox.denyRead, (error: unknown) => {
      console.error(error);
      return undefined;
    });
}

// The site of a step's hooks for the job's attempt at a position (the recovery data read now): none
// for a classic claim, a pinned run, a job without a worktree or recovery data that does not verify
// (its own checks stop the job), a prelaunch position, or a step without hooks of the triggers given.
// root: the settings folder (default configDir()).
export async function hookSiteFor(ports: WorkflowPorts, job: Job, position: { stepId: string; attempt: string | null }, triggers: readonly HookTrigger[], signal: AbortSignal, root: string = configDir()): Promise<HookSite | undefined> {
  if (job.engine !== 'workflow' || job.workflow_superseded !== undefined || job.worktree === null || position.attempt === null) {
    return undefined;
  }
  const recovery = await validateRecovery(ports, job).catch((error: unknown) => {
    if (error instanceof FactoryError && error.code === RECOVERY_INVALID) {
      return undefined;
    }
    throw error;
  });
  const checkpoint: WorkflowCheckpointV1 | undefined = recovery?.checkpoint;
  const workflow = recovery?.snapshot.payload.workflow;
  const step = workflow === undefined ? undefined : stepOf(workflow, position.stepId);
  if (recovery === undefined || checkpoint === undefined || checkpoint.superseded !== undefined || step === undefined || triggers.every((trigger) => triggerHooks(step, trigger).length === 0)) {
    return undefined;
  }
  const at = { stepId: position.stepId, attempt: position.attempt };
  return {
    workflow: workflow!, snapshotDigest: recovery.snapshot.digest, stepId: at.stepId, attempt: at.attempt, iterations: checkpoint.counters.iterations, job, store: recovery.store, ports,
    launch: await hookLaunch(ports, job, recovery.snapshot.digest, workflow!, at, checkpoint.counters.iterations), cwd: job.worktree, hidden: await hookDenials(ports, job), root, signal,
  };
}

// How an attempt's before or during hooks stopped it: a failure (its receipt: the run's hook_failed),
// or its sandbox's typed stop (the step's guarded hold).
export type AttemptStop = { kind: 'failed'; receipt: HookReceiptV1 } | { kind: 'held'; held: HookHeld };

// The hooks an adapter's attempt carries (AgentLaunch.hooks, WorkflowCommandLaunch.hooks,
// BuiltinInvocation.hooks): its before hooks, run once the adapter is about to start (after its skips
// and cache hits), and its during.started hooks, signalled once on its confirmed startup (onStarted).
// A stop of either is kept (stopped) for the adapter's end: a before stop starts nothing, a during one
// cancels the adapter (onCancel) and its end waits for the hooks (settled). The adapter's own
// cancellation (link) cancels its hooks: a hook running then leaves no receipt. A during hook that
// could not run or be recorded (its run rejected) fails closed: it cancels the adapter too, and the
// adapter's end throws its error (settled), never routing as though the hooks passed.
export class AttemptHooks {
  stopped: AttemptStop | undefined;
  #started: Promise<void> | undefined;
  #failure: { error: unknown } | undefined;
  readonly #site: HookSite;
  readonly #cancel = new Set<() => void>();
  readonly #links = new Set<() => void>();
  readonly #controller: AbortController | undefined;

  // controller: what cancels the hooks (link ties the adapter's cancellation to it).
  constructor(site: HookSite, controller?: AbortController) {
    this.#site = site;
    this.#controller = controller;
  }

  // The adapter's cancellation cancels its hooks too (a hook running then leaves no receipt).
  link(signal: AbortSignal): void {
    const cancel = (): void => this.#controller?.abort();
    if (signal.aborted) {
      cancel();
    }
    signal.addEventListener('abort', cancel, { once: true });
    this.#links.add(() => signal.removeEventListener('abort', cancel));
  }

  // The adapter's cancellation no longer cancels its hooks, the signal given alone does: an adapter
  // ended after its result (an Implementer stream left open) whose during hooks go on.
  relink(signal: AbortSignal): void {
    for (const unlink of this.#links) {
      unlink();
    }
    this.#links.clear();
    this.link(signal);
  }

  // The before hooks: ok when the adapter may start; failed, held or cancelled when it may not.
  async before(): Promise<HookRun['kind']> {
    const run = await runHooks(this.#site, 'before');
    this.#keep(run);
    return run.kind;
  }

  // A trigger's stop kept (the first one).
  #keep(run: HookRun): boolean {
    if (run.kind === 'failed' || run.kind === 'held') {
      this.stopped ??= run.kind === 'failed' ? { kind: 'failed', receipt: run.receipt } : { kind: 'held', held: run.held };
      return true;
    }
    return false;
  }

  // What a during failure cancels (the adapter's process); removed again by the returned function.
  onCancel(cancel: () => void): () => void {
    this.#cancel.add(cancel);
    return () => this.#cancel.delete(cancel);
  }

  // The adapter's confirmed startup: its during.started hooks, once; the same promise again after
  // (it never rejects: a rejected run is kept for settled).
  readonly onStarted = (): Promise<void> => {
    this.#started ??= runHooks(this.#site, 'during').then((run) => this.#keep(run), (error: unknown) => {
      this.#failure = { error };
      return true;
    }).then((stopping) => {
      if (stopping) {
        for (const cancel of this.#cancel) {
          cancel();
        }
      }
    });
    return this.#started;
  };

  // The adapter's end waits for its started hooks, even when it ended first: how they stopped it, if
  // they did; a run that could not run or be recorded throws its error.
  async settled(): Promise<AttemptStop | undefined> {
    await this.#started;
    if (this.#failure !== undefined) {
      throw this.#failure.error;
    }
    return this.stopped;
  }

  // The hold the attempt's stop ends its agent with (agent-holds.ts publishes it); undefined without one.
  hold(): HookAgentHold | undefined {
    return this.stopped === undefined ? undefined : hookHold(this.stopped);
  }
}

// The hold of an agent's attempt its hooks stopped: hook_failed, or its sandbox's typed stop
// (hook_held, published as the step's guarded hold: guardedHold, never under this code).
// usage: what the adapter measured before a during hook stopped it (the turn's or the session's
// Claude USD, the run's Codex tokens), which the failed attempt is completed with; absent: not measured.
export type HookAgentHold =
  | { kind: 'needs_human'; code: typeof HOOK_FAILED; message: string; usage?: Usage }
  | { kind: 'needs_human'; code: typeof HOOK_HELD; message: string; held: HookHeld };
export const HOOK_HELD = 'hook_held' as const;

// The hold of a stop, with the usage the adapter measured (a failure's).
export function hookHold(stop: AttemptStop, usage?: Usage): HookAgentHold {
  return stop.kind === 'failed' ? { kind: 'needs_human', code: HOOK_FAILED, message: HOOK_FAILED_MESSAGE, ...(usage !== undefined ? { usage } : {}) }
    : { kind: 'needs_human', code: HOOK_HELD, message: guardedStopMessage(stop.held.stop), held: stop.held };
}

// The attempt hooks of a job's adapter at a position, or none (hookSiteFor's cases).
export async function attemptHooksFor(ports: WorkflowPorts, job: Job, position: { stepId: string; attempt: string | null }): Promise<AttemptHooks | undefined> {
  const controller = new AbortController();
  const site = await hookSiteFor(ports, job, position, ['before', 'during'], controller.signal);
  return site === undefined ? undefined : new AttemptHooks(site, controller);
}

