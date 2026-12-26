// Routes an opted-in E2E failure using its comparison against the frozen target.
// A reproduced failure leaves Accept over the proved primary failure to the user.
// An inconclusive or unverified comparison can stop at e2e_unavailable.
// Retry needs an eligible route and keeps the pinned target. See ADR 0006, Opted-in e2e.
import { createHash } from 'node:crypto';
import { type E2eBaselineDisposition, readComparison } from './e2e-baseline-report.js';
import type { Job, JobStore } from './jobs.js';
import { evidenceBytes } from './result-evidence.js';
import { readBoundResult } from './review-result-store.js';
import { commandSha256, COMPARISON_EVIDENCE, type DeliveryResult, type ReviewResult } from './review-results.js';
import type { TestsRecord } from './test-command.js';
import type { WorkflowDecisionRequestV1 } from './workflow-decision-records.js';
import type { E2eBaselineRecord, WorkflowCheckpointV1 } from './workflow-checkpoint-schema.js';
import type { WorkflowCheckpointStore } from './workflow-checkpoint.js';
import type { WorkflowDecision } from './workflow-evaluator.js';
import { place } from './workflow-graph.js';
import { isGroup } from './workflow-schema.js';
import { canonical } from './workflow-snapshot.js';
import type { EffectiveWorkflow } from './workflow.js';

// Undefined means no comparison verdict was supplied. Unverified means the proof did not hold.
export type BaselineInput = E2eBaselineDisposition | 'unverified' | undefined;

export const E2E_FIX_EDGE = 'e2e_fix';

const OUTRANKING: readonly string[] = ['cost_cap', 'usage_incomplete', 'result_mismatch', 'manual_reset'];

// Only the evaluator's capped e2e_fix edge may proceed on a fixable comparison.
// A comparison stop spends no iteration or edge use.
export function routeE2eBaseline(decision: WorkflowDecision, baseline: E2eBaselineDisposition | 'unverified' | undefined): WorkflowDecision {
  // The evaluator's stops listed above and provider waits take precedence over a comparison.
  if (baseline === undefined || decision.kind === 'wait' || (decision.kind === 'needs_human' && OUTRANKING.includes(decision.reason.code))) {
    return decision;
  }
  const stop = (code: 'e2e_baseline_reproduced' | 'e2e_baseline_no_fix' | 'e2e_baseline_inconclusive'): WorkflowDecision => ({
    source: decision.source, findings: decision.findings, iterationDelta: 0, kind: 'needs_human', at: decision.kind === 'needs_human' ? decision.at : decision.source.stepId, reason: { code },
  });
  if (baseline === 'reproduced') {
    return stop('e2e_baseline_reproduced');
  }
  if (baseline === 'fixable') {
    const fix = decision.kind === 'back' && decision.rule.kind === 'edge' && decision.rule.edgeId === E2E_FIX_EDGE;
    return fix ? decision : stop('e2e_baseline_no_fix');
  }
  return stop('e2e_baseline_inconclusive');
}

function handlerOf(workflow: EffectiveWorkflow, stepId: string): string | undefined {
  const node = place(workflow.flow).find((placed) => placed.node.id === stepId)?.node;
  const actions = workflow.bindings.actions ?? {};
  return node === undefined || isGroup(node) || !Object.hasOwn(actions, node.action) ? undefined : actions[node.action]!.handler;
}

// For a join, choose the first planned E2E child whose current attempt has a comparison.
export function e2eAttemptOf(checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, attempt: string | null): string | undefined {
  if (attempt === null) {
    return undefined;
  }
  const join = checkpoint.joins?.[attempt];
  if (join === undefined) {
    const record = checkpoint.attempts[attempt];
    return record !== undefined && handlerOf(workflow, record.stepId) === 'e2e' ? attempt : undefined;
  }
  return join.plan.childIds.map((childId) => (handlerOf(workflow, childId) === 'e2e' ? join.childAttempts[childId] : undefined))
    .find((child) => child !== undefined && checkpoint.attempts[child]?.e2eBaseline !== undefined);
}

export function e2eStepOf(checkpoint: WorkflowCheckpointV1 | undefined, workflow: EffectiveWorkflow): string | undefined {
  const first = place(workflow.flow).map((placed) => placed.node.id).find((id) => handlerOf(workflow, id) === 'e2e');
  const attempt = checkpoint?.position.attempt ?? null;
  if (checkpoint === undefined || attempt === null) {
    return checkpoint === undefined ? first : handlerOf(workflow, checkpoint.position.stepId) === 'e2e' ? checkpoint.position.stepId : first;
  }
  const join = checkpoint.joins?.[attempt];
  if (join === undefined) {
    return handlerOf(workflow, checkpoint.position.stepId) === 'e2e' ? checkpoint.position.stepId : first;
  }
  const children = join.plan.childIds.filter((childId) => handlerOf(workflow, childId) === 'e2e');
  const record = (childId: string) => checkpoint.attempts[join.childAttempts[childId] ?? ''];
  const failed = (childId: string): boolean => join.completions.some((done) => done.result.stepId === childId && done.result.status !== 'pass' && done.result.status !== 'skipped');
  return children.find((childId) => record(childId)?.disposition !== 'completed') ?? children.find((childId) => record(childId)?.e2eBaseline !== undefined)
    ?? children.find(failed) ?? children[0] ?? first;
}

export function stepOptsIn(workflow: EffectiveWorkflow, stepId: string | undefined): boolean {
  const node = stepId === undefined ? undefined : place(workflow.flow).find((placed) => placed.node.id === stepId)?.node;
  const commands = workflow.bindings.commands ?? {};
  const binding = node === undefined || isGroup(node) || node.command === undefined || !Object.hasOwn(commands, node.command) ? undefined : commands[node.command]!;
  return binding !== undefined && 'baseline' in binding && binding.baseline === 'frozen_target';
}

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

const comparisonEntry = (result: ReviewResult): ReviewResult['evidence'][number] | undefined => result.evidence.find((entry) => entry.kind === 'comparison');

// Preserve the verdict and target even if the evidence cannot be read. Null path and digest
// make the missing proof explicit.
export async function baselineRecord(jobDir: string, checkpoint: WorkflowCheckpointV1, attempt: string, given: { disposition: E2eBaselineDisposition; target_commit: string }): Promise<E2eBaselineRecord> {
  const unproved: E2eBaselineRecord = { ...given, path: null, sha256: null };
  const ref = checkpoint.attempts[attempt]?.resultRef;
  const result = ref === undefined ? undefined : await readBoundResult(jobDir, ref);
  if (result === undefined || result.step !== 'e2e' || !('evidence' in result)) {
    return unproved;
  }
  const entry = comparisonEntry(result as ReviewResult);
  const bytes = entry === undefined ? undefined : await evidenceBytes(jobDir, result as ReviewResult, entry.path);
  return entry === undefined || bytes === undefined ? unproved : { ...given, path: entry.path, sha256: sha256(bytes) };
}

export type BaselineGiven = { disposition: E2eBaselineDisposition; target_commit: string };

// Reload the checkpoint to get the adapter's saved result binding.
export async function completionBaseline(jobDir: string, store: Pick<WorkflowCheckpointStore, 'load'>, checkpoint: WorkflowCheckpointV1, attempt: string, given: BaselineGiven | undefined): Promise<{ e2eBaseline?: E2eBaselineRecord }> {
  return given === undefined ? {} : { e2eBaseline: await baselineRecord(jobDir, (await store.load()) ?? checkpoint, attempt, given) };
}

export async function routedDecision(jobDir: string, job: Pick<Job, 'target_commit'>, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, attempt: string, decision: WorkflowDecision): Promise<WorkflowDecision> {
  return routeE2eBaseline(decision, await failureVerdict(jobDir, job, workflow, checkpoint, attempt));
}

// Source names the attempt under examination. For a join, attempt names the E2E child.
// A null attempt means the failure's proof cannot be used.
export type ComparedFailure = { source: string; stepId: string; attempt: string | null };
type KnownFailure = ComparedFailure & { attempt: string };

const ownEntry = <T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined => (record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined);

// Only decisions routed by a result or join need the comparison proof rechecked.
export const resultRouted = (id: string): boolean => /^(?:result|join):/u.test(id);

function failedCompletion(checkpoint: WorkflowCheckpointV1, failure: KnownFailure): boolean {
  const join = ownEntry(checkpoint.joins, failure.source);
  if (join !== undefined) {
    return join.completions.some((done) => done.groupAttempt === failure.source && done.result.stepId === failure.stepId && done.result.attempt === failure.attempt && done.result.status === 'fail');
  }
  const result = ownEntry(checkpoint.results, failure.stepId);
  return failure.source === failure.attempt && result?.attempt === failure.attempt && result.status === 'fail';
}

const primaryFailure = (result: ReviewResult | DeliveryResult): boolean =>
  result.step === 'e2e' && result.status === 'fail' && 'command_proof' in result && result.command_proof?.outcome === 'failed';

function recordedFailure(checkpoint: WorkflowCheckpointV1, failure: KnownFailure): boolean {
  const result = ownEntry(checkpoint.results, failure.stepId);
  return failedCompletion(checkpoint, failure) || (result?.attempt === failure.attempt && result.status === 'fail');
}

const E2E_FAILED = 'e2e_failed';

// Preparation can carry an accepted failed result as a pass. Require the original failed
// completion, the same binding and a matching Accept with a begun destination before treating
// the child as carried. An unproved pass must not hide a primary failure.
function carriedAccept(checkpoint: WorkflowCheckpointV1, failure: KnownFailure): boolean {
  const join = ownEntry(checkpoint.joins, failure.source);
  const record = ownEntry(checkpoint.attempts, failure.attempt);
  const passed = join?.completions.some((done) => done.groupAttempt === failure.source && done.result.stepId === failure.stepId && done.result.attempt === failure.attempt && done.result.status === 'pass');
  if (passed !== true || record?.adapterAttempt === undefined || record.resultRef === undefined) {
    return false;
  }
  return Object.entries(checkpoint.joins ?? {}).some(([group, earlier]) => {
    const original = ownEntry(earlier.childAttempts, failure.stepId);
    const kept = original === undefined ? undefined : ownEntry(checkpoint.attempts, original);
    const accepted = ownEntry(checkpoint.attempts, group);
    const accept = accepted?.accept;
    const continued = Object.values(checkpoint.continuations ?? {}).some((each) => each.action === 'accept' && each.route === 'workflow' && each.original_stop.code === E2E_FAILED
      && each.decision.source.attempt === group && each.destination_attempt !== null);
    const earlierGroup = accepted !== undefined && accepted.startedAt <= (ownEntry(checkpoint.attempts, failure.source)?.startedAt ?? '');
    return group !== failure.source && earlierGroup && original !== undefined && original !== failure.attempt && kept?.disposition === 'completed' && kept.e2eBaseline !== undefined
      && kept.adapterAttempt === record.adapterAttempt && canonical(kept.resultRef) === canonical(record.resultRef) && accept?.code === E2E_FAILED
      && accept.targetAttempt === record.adapterAttempt && continued && failedCompletion(checkpoint, { source: group, stepId: failure.stepId, attempt: original });
  });
}

// A sidecar can retain a failure after its command proof is dropped. It cannot prove the run.
const proofless = (result: ReviewResult | DeliveryResult): boolean =>
  result.step === 'e2e' && result.status === 'fail' && (!('command_proof' in result) || result.command_proof === undefined);

// When the bound result is missing or proofless, look for a saved failure or comparison.
// This prevents missing evidence from turning off the comparison check.
async function needsComparison(jobDir: string, checkpoint: WorkflowCheckpointV1, failure: KnownFailure): Promise<boolean> {
  const record = ownEntry(checkpoint.attempts, failure.attempt);
  if (record === undefined) {
    return recordedFailure(checkpoint, failure);
  }
  if (record.stepId !== failure.stepId) {
    return false;
  }
  const read = record.resultRef === undefined ? undefined : await readBoundResult(jobDir, record.resultRef);
  const result = read === undefined || proofless(read) ? undefined : read;
  return result !== undefined ? primaryFailure(result) && !carriedAccept(checkpoint, failure) : record.e2eBaseline !== undefined || recordedFailure(checkpoint, failure);
}

function optedAttempts(workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, source: string, sourceStep?: string): KnownFailure[] {
  const join = ownEntry(checkpoint.joins, source);
  const attempt = ownEntry(checkpoint.attempts, source);
  const candidates = join === undefined
    ? [{ source, stepId: attempt !== undefined ? attempt.stepId : sourceStep, attempt: source }]
    : join.plan.childIds.map((childId) => ({ source, stepId: childId, attempt: ownEntry(join.childAttempts, childId) }));
  return candidates.filter((each): each is KnownFailure => each.stepId !== undefined && each.attempt !== undefined && handlerOf(workflow, each.stepId) === 'e2e' && stepOptsIn(workflow, each.stepId));
}

function optedChildOf(workflow: EffectiveWorkflow, stepId: string | undefined): string | undefined {
  const node = stepId === undefined ? undefined : place(workflow.flow).find((placed) => placed.node.id === stepId)?.node;
  return node === undefined || !isGroup(node) || node.kind !== 'parallel' ? undefined
    : node.children.map((child) => child.id).find((childId) => handlerOf(workflow, childId) === 'e2e' && stepOptsIn(workflow, childId));
}

// A missing join leaves an opted-in child's proof unknown. Keep that failure visible so recovery
// cannot treat the comparison as unnecessary. Use sourceStep if the source attempt is missing.
export async function comparedFailure(jobDir: string, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, source: string | null, sourceStep?: string): Promise<ComparedFailure | undefined> {
  if (source === null) {
    return undefined;
  }
  const attempt = ownEntry(checkpoint.attempts, source);
  const orphan = ownEntry(checkpoint.joins, source) === undefined ? optedChildOf(workflow, attempt !== undefined ? attempt.stepId : sourceStep) : undefined;
  if (orphan !== undefined) {
    return { source, stepId: orphan, attempt: null };
  }
  for (const failure of optedAttempts(workflow, checkpoint, source, sourceStep)) {
    if (await needsComparison(jobDir, checkpoint, failure)) {
      return failure;
    }
  }
  return undefined;
}

// If the decision source is missing or disagrees with the ID, look for a failure by ID first.
// In that case, the failure's proof is unusable because its origin is uncertain.
export async function decisionFailure(jobDir: string, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, id: string, source: Pick<WorkflowDecision['source'], 'stepId' | 'attempt'> | null): Promise<ComparedFailure | undefined> {
  if (!resultRouted(id)) {
    return undefined;
  }
  const origin = id.slice(id.indexOf(':') + 1);
  if (source !== null && source.attempt === origin) {
    return comparedFailure(jobDir, workflow, checkpoint, origin, source.stepId);
  }
  const failure = (await comparedFailure(jobDir, workflow, checkpoint, origin, source?.stepId)) ?? (await comparedFailure(jobDir, workflow, checkpoint, source?.attempt ?? null, source?.stepId));
  return failure === undefined ? undefined : { ...failure, attempt: null };
}

// Check all recorded IDs when last and applied disagree, with their sources unknown.
// Withdrawing a continuation can remove its applied ID without clearing last.
function appliedDecisions(checkpoint: WorkflowCheckpointV1): Array<{ id: string; source: WorkflowDecision['source'] | null }> {
  const { applied, last } = checkpoint.decisions;
  if (last !== null && last.id === applied.at(-1)) {
    return [{ id: last.id, source: last.decision.source }];
  }
  const named = [...applied].reverse();
  return [...new Set(last === null ? named : [...named, last.id])].map((id) => ({ id, source: null }));
}

export async function appliedFailure(jobDir: string, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1): Promise<ComparedFailure | undefined> {
  for (const { id, source } of appliedDecisions(checkpoint)) {
    const failure = await decisionFailure(jobDir, workflow, checkpoint, id, source);
    if (failure !== undefined) {
      return failure;
    }
  }
  return undefined;
}

export async function provedFailure(jobDir: string, job: Pick<Job, 'target_commit'>, checkpoint: WorkflowCheckpointV1, failure: ComparedFailure): Promise<{ record: E2eBaselineRecord; passing: string[] } | undefined> {
  if (failure.attempt === null || ownEntry(checkpoint.attempts, failure.attempt)?.disposition !== 'completed' || !failedCompletion(checkpoint, { ...failure, attempt: failure.attempt })) {
    return undefined;
  }
  return verifiedText(jobDir, job, checkpoint, failure.attempt);
}

// Before replaying a Fix, match the E2E record's failed command and timestamps to the bound result.
// A workflow_result attachment must also match the adapter attempt and tree.
export async function failureRecord(jobDir: string, checkpoint: WorkflowCheckpointV1, failure: ComparedFailure, record: Pick<TestsRecord, 'command' | 'started_at' | 'ended_at' | 'outcome' | 'workflow_result'>): Promise<boolean> {
  const attempt = failure.attempt === null ? undefined : ownEntry(checkpoint.attempts, failure.attempt);
  const result = attempt?.resultRef === undefined ? undefined : await readBoundResult(jobDir, attempt.resultRef);
  const proof = result !== undefined && primaryFailure(result) && 'command_proof' in result ? result.command_proof : undefined;
  if (proof === undefined || record.outcome !== 'failed' || typeof record.command !== 'string' || proof.command_sha256 !== commandSha256(record.command)
    || proof.started_at !== record.started_at || proof.ended_at !== record.ended_at) {
    return false;
  }
  // readTests does not validate the attachment. Reject malformed values before reading fields.
  const attached: unknown = record.workflow_result;
  if (attached === undefined) {
    return true;
  }
  const fields = typeof attached === 'object' && attached !== null && !Array.isArray(attached) ? attached as Record<string, unknown> : undefined;
  const named = fields === undefined ? undefined : ownEntry(fields, 'attempt');
  return typeof named === 'string' && named === attempt!.adapterAttempt && ownEntry(fields, 'tree') === proof.tree;
}

// Undefined means no failure needs comparison. A failure with missing proof is unverified.
export async function failureVerdict(jobDir: string, job: Pick<Job, 'target_commit'>, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, source: string | null): Promise<BaselineInput> {
  const failure = await comparedFailure(jobDir, workflow, checkpoint, source);
  return failure === undefined ? undefined : ((await provedFailure(jobDir, job, checkpoint, failure))?.record.disposition ?? 'unverified');
}

// Detect a missing failure completion in an existing join. comparedFailure handles a missing join.
export async function lostJoinProof(jobDir: string, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, groupAttempt: string): Promise<boolean> {
  if (ownEntry(checkpoint.joins, groupAttempt) === undefined) {
    return false;
  }
  for (const failure of optedAttempts(workflow, checkpoint, groupAttempt)) {
    if (ownEntry(checkpoint.attempts, failure.attempt)?.disposition === 'completed' && !failedCompletion(checkpoint, failure) && (await needsComparison(jobDir, checkpoint, failure))) {
      return true;
    }
  }
  return false;
}

// Retry a comparison's e2e_unavailable request through the workflow to keep the target pin.
export function comparisonRequest(request: Pick<WorkflowDecisionRequestV1, 'cause' | 'evidence'>): boolean {
  return request.cause.kind === 'infrastructure' && request.cause.code === 'e2e_unavailable' && request.evidence.some((item) => item.path.endsWith(`/${COMPARISON_EVIDENCE}`));
}

// Re-read the stored target and verify the proof before applying the staged decision.
// An inconclusive verdict and a missing proof route to the same stop, so matching the route alone
// cannot verify it.
export async function stagedProofHolds(jobDir: string, readPin: () => Promise<string | null | undefined>, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, id: string, decision: WorkflowDecision): Promise<boolean> {
  const failure = await decisionFailure(jobDir, workflow, checkpoint, id, decision.source);
  if (failure === undefined) {
    return true;
  }
  const pin = await readPin();
  const verified = pin === undefined || pin === null ? undefined : await provedFailure(jobDir, { target_commit: pin }, checkpoint, failure);
  if (verified === undefined) {
    return false;
  }
  return canonical(routeE2eBaseline(decision, verified.record.disposition)) === canonical(decision);
}

// Read the target from job.json for the same run. Undefined means unreadable or a different run.
export async function storedPin(jobs: Pick<JobStore, 'read'>, job: Pick<Job, 'workspace' | 'ticket' | 'created_at'>): Promise<string | null | undefined> {
  const stored = await jobs.read(job.workspace, job.ticket).catch(() => undefined);
  return stored === undefined || stored.created_at !== job.created_at ? undefined : stored.target_commit;
}

// The comparison file must belong to this attempt's bound failure and match the checkpoint and pin.
async function verifiedText(jobDir: string, job: Pick<Job, 'target_commit'>, checkpoint: WorkflowCheckpointV1, attempt: string): Promise<{ record: E2eBaselineRecord; passing: string[] } | undefined> {
  const attemptRecord = checkpoint.attempts[attempt];
  const record = attemptRecord?.e2eBaseline;
  if (record === undefined || record.path === null || record.sha256 === null || record.target_commit !== job.target_commit || attemptRecord?.resultRef === undefined) {
    return undefined;
  }
  const result = await readBoundResult(jobDir, attemptRecord.resultRef);
  if (result === undefined || result.step !== 'e2e' || result.status !== 'fail' || !('command_proof' in result) || result.command_proof?.outcome !== 'failed') {
    return undefined;
  }
  const entry = comparisonEntry(result as ReviewResult);
  if (entry === undefined || entry.path !== record.path) {
    return undefined;
  }
  const bytes = await evidenceBytes(jobDir, result as ReviewResult, entry.path);
  if (bytes === undefined || sha256(bytes) !== record.sha256) {
    return undefined;
  }
  const read = readComparison(bytes.toString('utf8'));
  return read === undefined || read.disposition !== record.disposition || read.target_commit !== record.target_commit ? undefined : { record, passing: read.passing };
}

// Undefined means no comparison is recorded. Unverified means its proof failed.
export async function verifiedBaseline(jobDir: string, job: Pick<Job, 'target_commit'>, checkpoint: WorkflowCheckpointV1, attempt: string | undefined): Promise<BaselineInput> {
  if (attempt === undefined || checkpoint.attempts[attempt]?.e2eBaseline === undefined) {
    return undefined;
  }
  return (await verifiedText(jobDir, job, checkpoint, attempt))?.record.disposition ?? 'unverified';
}

// Only the applied decision's own proved failure can supply the E2E Fix labels.
export async function fixableLabels(jobDir: string, job: Pick<Job, 'target_commit'>, checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow): Promise<string[] | undefined> {
  const failure = await appliedFailure(jobDir, workflow, checkpoint);
  const verified = failure === undefined ? undefined : await provedFailure(jobDir, job, checkpoint, failure);
  return verified?.record.disposition !== 'fixable' || verified.passing.length === 0 ? undefined : verified.passing;
}
