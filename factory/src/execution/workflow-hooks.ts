// Run workflow hooks around a step attempt (ADR 0006, Hooks).
// Run the same script bytes that were hashed. If a failure has a Stop request, write it
// alongside the receipt. A sandbox stop follows the step's guarded hold instead.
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

// Stdin and stdout each get the full byte limit.
export const HOOK_IO_LIMIT = 64 * 1024;
export const HOOK_STDERR_LIMIT = 16 * 1024;

export type ScriptRead = { bytes: Buffer } | { reason: Extract<HookFailureReason, 'invalid_script_id' | 'script_missing' | 'script_invalid'> };

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? '';

// Read hooks/<script>.sh without following symlinks. Use the open directory's descriptor
// when procfs exposes it, so replacing the directory cannot redirect the script read.
// Return a reason for a missing, unreadable or invalid script.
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
  } catch { // An unreadable script or folder makes the script invalid.
    return { reason: 'script_invalid' };
  } finally {
    await folder.close();
  }
}

export const scriptSha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

const CLAIM_WORDS: Readonly<Record<'invalid_script_id' | 'script_missing' | 'script_invalid' | 'script_changed', string>> = {
  invalid_script_id: 'The hook\'s script name is not valid.',
  script_missing: 'The hook\'s script is missing.',
  script_invalid: 'The hook\'s script is not a regular file of one link in the settings\' own hooks folder.',
  script_changed: 'The hook\'s script is not the registered one: its SHA-256 differs.',
};

export function referencedHooks(workflow: EffectiveWorkflow): string[] {
  const steps = place(workflow.flow).map((placed) => placed.node).filter((node): node is Step => !isGroup(node));
  return [...new Set(steps.flatMap((step) => [...(step.hooks?.before ?? []), ...(step.hooks?.during?.started ?? []), ...(step.hooks?.after ?? [])]))];
}

// id names the binding and script its file in the hooks folder.
export type ClaimHookProblem = { id: string; script: string; message: string };

// The first hook of the snapshot whose script a claim refuses.
export async function claimHookProblem(snapshot: Buffer, root: string = configDir()): Promise<ClaimHookProblem | undefined> {
  const { workflow } = parseSnapshot(snapshot).payload;
  for (const id of referencedHooks(workflow)) {
    const binding = workflow.bindings.hooks?.[id];
    if (binding === undefined) {
      continue;
    }
    const read = await readHookScript(root, binding.script);
    const reason = 'reason' in read ? read.reason : scriptSha256(read.bytes) !== binding.sha256 ? 'script_changed' : undefined;
    if (reason !== undefined) {
      return { id, script: `hooks/${HOOK_ID_PATTERN.test(binding.script) ? binding.script : '?'}.sh`, message: `bindings.hooks.${id}: ${CLAIM_WORDS[reason]}` };
    }
  }
  return undefined;
}

// Check the exact claim snapshot before archiving the job or retiring its worktree.
export async function verifyClaimHooks(snapshot: Buffer, root: string = configDir()): Promise<void> {
  const problem = await claimHookProblem(snapshot, root);
  if (problem !== undefined) {
    throw new FactoryError('invalid_content', `${problem.script}: ${problem.message}`);
  }
}

export interface AfterInput {
  evidence: readonly ResultEvidence[];
  // Undefined for a step without a bound result.
  bound: ReviewResult | undefined;
  jobDir: string;
  result: WorkflowResult;
  adapterAttempt: string;
}

// The wire format is one UTF-8 JSON object each way. The outer attempt names the checkpoint
// attempt. An after hook's result.attempt names the adapter attempt.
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

export function parseHookOutput(bytes: Buffer): HookOutput | undefined {
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const parsed = outputSchema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  } catch { // Invalid UTF-8 or JSON yields no hook output.
    return undefined;
  }
}

export interface HookSite {
  workflow: EffectiveWorkflow;
  snapshotDigest: string;
  stepId: string;
  attempt: string;
  iterations: number;
  job: Pick<Job, 'workspace' | 'ticket' | 'created_at'>;
  store: WorkflowCheckpointStore;
  ports: WorkflowPorts;
  launch: WorkflowCommandLaunch;
  cwd: string;
  hidden: readonly string[] | undefined;
  root: string;
  signal: AbortSignal;
  // Defaults to runGuardedHook.
  run?: (launch: WorkflowCommandLaunch, hook: GuardedHook) => Promise<GuardedHookResult>;
  now?: () => Date;
}

// A protected path change holds the step even if the hook was cancelled.
export interface HookHeld {
  stop: 'sandbox_unavailable' | 'sandbox_integrity_changed';
  refusal?: CommandRefusal | undefined;
}

export type HookRun =
  | { kind: 'ok'; receipts: HookReceiptV1[] }
  | { kind: 'failed'; receipt: HookReceiptV1; receipts: HookReceiptV1[]; request: WorkflowDecisionRequestV1 | undefined }
  | { kind: 'held'; held: HookHeld }
  | { kind: 'cancelled' };

export function triggerHooks(step: Pick<Step, 'hooks'>, trigger: HookTrigger): readonly string[] {
  return trigger === 'before' ? step.hooks?.before ?? [] : trigger === 'during' ? step.hooks?.during?.started ?? [] : step.hooks?.after ?? [];
}

export function stepOf(workflow: EffectiveWorkflow, stepId: string): Step | undefined {
  const node = place(workflow.flow).find((placed) => placed.node.id === stepId)?.node;
  return node === undefined || isGroup(node) ? undefined : node;
}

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

// An after hook can only cite evidence from the original result. Re-read each file to verify it.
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

// Reuse recorded receipts on pickup. With keep, the caller must persist new receipts with
// completion. A stale or duplicate checkpoint write cancels this trigger.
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
    // A sibling's recorded failure also prevents new hooks.
    if (site.signal.aborted || hookStopOf(loaded) !== undefined) {
      return { kind: 'cancelled' };
    }
    const startedAt = clock().toISOString();
    const outcome = await runOne(site, hookId, trigger, event, after);
    if (outcome === 'cancelled') {
      return { kind: 'cancelled' };
    }
    if (typeof outcome === 'object' && 'held' in outcome) {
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

// Save the request before emitting its event so pickup can recover a missing event.
// Hold the decision lock throughout so staging cannot race a guarded file edit.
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
  // Keep raw hook output private. Only validated additions or fixed failure reasons are saved.
  const end = endOf(ended);
  if (end === 'cancelled' || 'reason' in end || 'held' in end) {
    return end === 'cancelled' ? end : 'reason' in end ? end.reason : end;
  }
  const output = parseHookOutput(end.stdout);
  return output === undefined ? 'invalid_output' : additionsOf(output, hookId, '', after);
}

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

async function hookDenials(ports: WorkflowPorts, job: Job): Promise<readonly string[] | undefined> {
  const { config } = ports.settings;
  const checkout = (await ports.settings.resolve?.(job.workspace).catch(() => undefined))?.workCheckout ?? job.worktree!;
  return pathDenials({ session: 'job', workspace: job.workspace, checkout, worktree: job.worktree!, stateDir: config.stateDir, worktreeRoot: config.worktreeRoot })
    .then((built) => built.sandbox.denyRead, (error: unknown) => {
      console.error(error);
      return undefined;
    });
}

export async function hookSiteFor(ports: WorkflowPorts, job: Job, position: { stepId: string; attempt: string | null }, triggers: readonly HookTrigger[], signal: AbortSignal, root: string = configDir()): Promise<HookSite | undefined> {
  if (job.worktree === null || position.attempt === null) {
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
  if (recovery === undefined || checkpoint === undefined || step === undefined || triggers.every((trigger) => triggerHooks(step, trigger).length === 0)) {
    return undefined;
  }
  const at = { stepId: position.stepId, attempt: position.attempt };
  return {
    workflow: workflow!, snapshotDigest: recovery.snapshot.digest, stepId: at.stepId, attempt: at.attempt, iterations: checkpoint.counters.iterations, job, store: recovery.store, ports,
    launch: await hookLaunch(ports, job, recovery.snapshot.digest, workflow!, at, checkpoint.counters.iterations), cwd: job.worktree, hidden: await hookDenials(ports, job), root, signal,
  };
}

export type AttemptStop = { kind: 'failed'; receipt: HookReceiptV1 } | { kind: 'held'; held: HookHeld };

// Run before hooks after skips and cache hits have been ruled out. Signal during hooks only
// after the adapter confirms startup. If they fail or cannot be recorded, cancel the adapter
// and wait for them before routing its result.
export class AttemptHooks {
  stopped: AttemptStop | undefined;
  #started: Promise<void> | undefined;
  #failure: { error: unknown } | undefined;
  readonly #site: HookSite;
  readonly #cancel = new Set<() => void>();
  readonly #links = new Set<() => void>();
  readonly #controller: AbortController | undefined;

  constructor(site: HookSite, controller?: AbortController) {
    this.#site = site;
    this.#controller = controller;
  }

  link(signal: AbortSignal): void {
    const cancel = (): void => this.#controller?.abort();
    if (signal.aborted) {
      cancel();
    }
    signal.addEventListener('abort', cancel, { once: true });
    this.#links.add(() => signal.removeEventListener('abort', cancel));
  }

  // Let during hooks finish when the adapter closes a stuck stream after receiving its result.
  relink(signal: AbortSignal): void {
    for (const unlink of this.#links) {
      unlink();
    }
    this.#links.clear();
    this.link(signal);
  }

  async before(): Promise<HookRun['kind']> {
    const run = await runHooks(this.#site, 'before');
    this.#keep(run);
    return run.kind;
  }

  #keep(run: HookRun): boolean {
    if (run.kind === 'failed' || run.kind === 'held') {
      this.stopped ??= run.kind === 'failed' ? { kind: 'failed', receipt: run.receipt } : { kind: 'held', held: run.held };
      return true;
    }
    return false;
  }

  // Call the returned function when the adapter ends to detach its cancellation callback.
  onCancel(cancel: () => void): () => void {
    this.#cancel.add(cancel);
    return () => this.#cancel.delete(cancel);
  }

  // Defer errors from running the hooks to settled().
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

  // Wait for the during hooks even if the adapter has already returned its result.
  async settled(): Promise<AttemptStop | undefined> {
    await this.#started;
    if (this.#failure !== undefined) {
      throw this.#failure.error;
    }
    return this.stopped;
  }

  hold(): HookAgentHold | undefined {
    return this.stopped === undefined ? undefined : hookHold(this.stopped);
  }
}

// hook_held carries the sandbox stop code used for publication. For hook_failed, absent usage
// means the adapter did not measure it.
export type HookAgentHold =
  | { kind: 'needs_human'; code: typeof HOOK_FAILED; message: string; usage?: Usage }
  | { kind: 'needs_human'; code: typeof HOOK_HELD; message: string; held: HookHeld };
export const HOOK_HELD = 'hook_held' as const;

export function hookHold(stop: AttemptStop, usage?: Usage): HookAgentHold {
  return stop.kind === 'failed' ? { kind: 'needs_human', code: HOOK_FAILED, message: HOOK_FAILED_MESSAGE, ...(usage !== undefined ? { usage } : {}) }
    : { kind: 'needs_human', code: HOOK_HELD, message: guardedStopMessage(stop.held.stop), held: stop.held };
}

export async function attemptHooksFor(ports: WorkflowPorts, job: Job, position: { stepId: string; attempt: string | null }): Promise<AttemptHooks | undefined> {
  const controller = new AbortController();
  const site = await hookSiteFor(ports, job, position, ['before', 'during'], controller.signal);
  return site === undefined ? undefined : new AttemptHooks(site, controller);
}

