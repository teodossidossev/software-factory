// The E2E comparison on the workflow engine (ADR 0006): what a failed e2e attempt's comparison with
// the job's frozen delivery target (src/e2e-baseline-report.ts, run by src/execution/e2e-baseline.ts)
// does to the decision the evaluator took after it, once its proof is verified.
// - reproduced: every failed spec failed at the target too: no Fix; the job stops at e2e_failed
//   (e2e_baseline_reproduced), whose Accept over the job's own proved failure stays the user's.
// - fixable: some failed spec passed at the target: only the evaluator's own capped E2E Fix
//   (the e2e_fix edge, back) goes on; any other decision (the cap reached, no such edge) stops at
//   e2e_failed (e2e_baseline_no_fix).
// - inconclusive, or a comparison whose proof does not verify (unverified): no Fix; the job stops at
//   e2e_unavailable (e2e_baseline_inconclusive), whose Retry runs the specs again on the same target.
// Each stop charges no iteration and no edge. A decision that stops for the run's cost or usage, for
// a result that is not the attempt's or for a manual reset stands as it is; so does a wait.
// The proof (verifiedBaseline): the e2e attempt's completion keeps the comparison's verdict, the
// target commit, its evidence file's path and SHA-256 (E2eBaselineRecord); the verdict counts only
// while the job's target is that commit, the attempt's bound result reads back (readBoundResult) as
// a failed e2e result listing that file, and the file's bytes (evidenceBytes) have that SHA-256 and
// say that verdict and commit.
// The failure a decision turns on (comparedFailure, then provedFailure): from the decision's source
// attempt (a standalone e2e step's own, or each planned child of its join at its current attempt),
// the first opted-in e2e attempt (stepOptsIn) whose run failed: its bound result reads back as a
// failed e2e result whose command proof failed (but for an Accept's carried pass: the child the
// preparation an Accept re-enters completes at once, bound to the accepted failure's result), or,
// when it does not read back (a failed one without its command proof included), the attempt keeps a
// comparison or the checkpoint a recorded failure of it (a completion or a result); a standalone
// attempt whose record is gone (its step the decision's source step) turns on that recorded failure
// alone; a parallel group's attempt whose join record is gone turns on its opted-in e2e child, its
// attempt unknown. A staged or applied decision turns on the failure at the attempt its ID names
// (decisionFailure); a source attempt missing or naming another attempt loses that failure's proof.
// Such a failure needs its comparison, with or without a record of it: it verifies
// only on a known, completed attempt, its exact failed completion (the join's, of that group attempt,
// child and attempt; a standalone step's result of that attempt) and the proof above. A failure whose proof does not verify is lost: it routes as unverified and never
// applies. A Fix replayed on a verified one goes only over the iteration's e2e record of that very run.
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

// What routeE2eBaseline is given: the verified verdict, unverified (a comparison whose proof does
// not hold), or undefined (no comparison: a run that passed or could not run, a classic one).
export type BaselineInput = E2eBaselineDisposition | 'unverified' | undefined;

// The edge whose capped Fix a fixable comparison allows.
export const E2E_FIX_EDGE = 'e2e_fix';

// The stops that outrank a comparison: the run's cost and usage caps, a result of another attempt,
// and a provider limit's manual reset.
const OUTRANKING: readonly string[] = ['cost_cap', 'usage_incomplete', 'result_mismatch', 'manual_reset'];

// The decision after the evaluator's, by the comparison (the file's header).
export function routeE2eBaseline(decision: WorkflowDecision, baseline: E2eBaselineDisposition | 'unverified' | undefined): WorkflowDecision {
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

// The action handler of a step of the workflow, undefined for a group or an unknown node.
function handlerOf(workflow: EffectiveWorkflow, stepId: string): string | undefined {
  const node = place(workflow.flow).find((placed) => placed.node.id === stepId)?.node;
  const actions = workflow.bindings.actions ?? {};
  return node === undefined || isGroup(node) || !Object.hasOwn(actions, node.action) ? undefined : actions[node.action]!.handler;
}

// The e2e attempt a decision at attempt turns on: attempt itself when it is an e2e step's (a
// standalone e2e step), else the e2e child of its join whose attempt carries a comparison (a join
// stops at its first check that does not pass, so at most one does); undefined when there is none.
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

// The e2e step a job's e2e run belongs to, in a workflow that may have more than one: the cursor's
// own step when it is an e2e step; else, of the cursor's join's e2e children in plan order, the first
// whose attempt is not completed (the one running or about to run), else the one whose completion
// carries a comparison, else the one whose result did not pass (the stop it ended in), else the
// first; without a checkpoint (before the first attempt), the workflow's first e2e step.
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

// Whether a step of the workflow runs a command binding of the registry's e2e_command that opts into
// the comparison (baseline: frozen_target).
export function stepOptsIn(workflow: EffectiveWorkflow, stepId: string | undefined): boolean {
  const node = stepId === undefined ? undefined : place(workflow.flow).find((placed) => placed.node.id === stepId)?.node;
  const commands = workflow.bindings.commands ?? {};
  const binding = node === undefined || isGroup(node) || node.command === undefined || !Object.hasOwn(commands, node.command) ? undefined : commands[node.command]!;
  return binding !== undefined && 'baseline' in binding && binding.baseline === 'frozen_target';
}

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

// The comparison's evidence entry of a result: the one of kind comparison.
const comparisonEntry = (result: ReviewResult): ReviewResult['evidence'][number] | undefined => result.evidence.find((entry) => entry.kind === 'comparison');

// What a completion keeps of a comparison (E2eBaselineRecord): the verdict and target commit the
// run gave, and the evidence file of the attempt's bound result read back (path and SHA-256), or
// nulls when the attempt has no bound e2e result listing it, or it cannot be read.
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

// What a failed e2e run hands its gate of its comparison: the verdict and the commit it ran at.
export type BaselineGiven = { disposition: E2eBaselineDisposition; target_commit: string };

// What a gate's completion of the e2e attempt keeps of its run's comparison (given; none without
// one): its verdict and target with its evidence file read back from the attempt's bound result as
// the store holds it now (baselineRecord).
export async function completionBaseline(jobDir: string, store: Pick<WorkflowCheckpointStore, 'load'>, checkpoint: WorkflowCheckpointV1, attempt: string, given: BaselineGiven | undefined): Promise<{ e2eBaseline?: E2eBaselineRecord }> {
  return given === undefined ? {} : { e2eBaseline: await baselineRecord(jobDir, (await store.load()) ?? checkpoint, attempt, given) };
}

// The evaluator's decision at attempt routed by the comparison of the failure it turns on
// (failureVerdict); unchanged when there is none.
export async function routedDecision(jobDir: string, job: Pick<Job, 'target_commit'>, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, attempt: string, decision: WorkflowDecision): Promise<WorkflowDecision> {
  return routeE2eBaseline(decision, await failureVerdict(jobDir, job, workflow, checkpoint, attempt));
}

// An opted-in e2e attempt whose run failed (the file's header): its step, and the attempt a decision
// at source turns on through it (source itself for a standalone step, the group's attempt for a join);
// attempt null when source is a parallel group's attempt whose join record is gone (its child's attempt
// unknown, so its proof lost).
export type ComparedFailure = { source: string; stepId: string; attempt: string | null };
// A failure whose attempt is known.
type KnownFailure = ComparedFailure & { attempt: string };

// A record's own entry under key (never one its prototype holds); undefined without the record or the entry.
const ownEntry = <T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined => (record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined);

// Whether a decision's ID is one a result routed (result:<attempt>, join:<attempt>): the only decisions an E2E
// comparison routes, so the only ones its proof is rechecked for; a command's or a stop's stands on its own proof.
export const resultRouted = (id: string): boolean => /^(?:result|join):/u.test(id);

// Whether the checkpoint keeps the attempt's exact failed completion: for a join (source a group
// attempt with a join), the completion of that group attempt, child and attempt; for a standalone
// step, its result of that attempt; status fail either way.
function failedCompletion(checkpoint: WorkflowCheckpointV1, failure: KnownFailure): boolean {
  const join = ownEntry(checkpoint.joins, failure.source);
  if (join !== undefined) {
    return join.completions.some((done) => done.groupAttempt === failure.source && done.result.stepId === failure.stepId && done.result.attempt === failure.attempt && done.result.status === 'fail');
  }
  const result = ownEntry(checkpoint.results, failure.stepId);
  return failure.source === failure.attempt && result?.attempt === failure.attempt && result.status === 'fail';
}

// Whether a result is a primary e2e run's failure: an e2e result that failed, its command's proof failed.
const primaryFailure = (result: ReviewResult | DeliveryResult): boolean =>
  result.step === 'e2e' && result.status === 'fail' && 'command_proof' in result && result.command_proof?.outcome === 'failed';

// Whether the checkpoint records the attempt's failure anywhere: its exact failed completion, or the
// step's result of that attempt (a join's child keeps one too) with status fail.
function recordedFailure(checkpoint: WorkflowCheckpointV1, failure: KnownFailure): boolean {
  const result = ownEntry(checkpoint.results, failure.stepId);
  return failedCompletion(checkpoint, failure) || (result?.attempt === failure.attempt && result.status === 'fail');
}

// The stop an Accept of an e2e failure answers (its AcceptRecord's code; the accept_e2e_failed edge's).
const E2E_FAILED = 'e2e_failed';

// Whether a join child is an Accept's carried pass (src/execution/workflow-command-adapters.ts's
// carryProvedChecks: the preparation an Accept over an e2e failure re-enters completes the e2e child
// at once as pass, bound to the accepted attempt's failed result, and so does every later re-entry,
// from the child carried before): the exact completion of that group attempt, child and attempt is a
// pass; the user's Accept of the stop e2e_failed is kept on a group attempt begun no later than this one,
// naming this attempt's adapter attempt; that group's join ran the same step at another attempt,
// completed on its exact failed completion with its comparison kept, bound to the same adapter attempt
// and result; and a workflow continuation of that Accept left that group attempt for a begun
// destination. Anything else (a pass with no such Accept) is a new run, its bound result deciding.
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

// Whether a result is a failed e2e result whose command proof is gone (commandResult keeps the failure
// and its evidence but drops a proof that does not read back): it proves nothing of its run, so it counts
// as a result that does not read back.
const proofless = (result: ReviewResult | DeliveryResult): boolean =>
  result.step === 'e2e' && result.status === 'fail' && (!('command_proof' in result) || result.command_proof === undefined);

// Whether an opted-in e2e attempt's run failed and so needs its comparison (the file's header): its
// bound result, when it reads back with its proof, decides alone (a primary failure), except on an
// Accept's carried pass (carriedAccept), whose failure the Accept answered; when it does not read back
// (or reads back as a failure without its proof: proofless), the attempt keeps a comparison or the
// checkpoint records its failure (recordedFailure); an attempt whose record is gone, only the latter.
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

// The opted-in e2e attempts a decision at source turns on, in plan order: a standalone e2e step's own
// attempt (its step the attempt record's, or, with that record gone, the decision's source step), or
// each planned e2e child of its join at its current attempt.
function optedAttempts(workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, source: string, sourceStep?: string): KnownFailure[] {
  const join = ownEntry(checkpoint.joins, source);
  const attempt = ownEntry(checkpoint.attempts, source);
  const candidates = join === undefined
    ? [{ source, stepId: attempt !== undefined ? attempt.stepId : sourceStep, attempt: source }]
    : join.plan.childIds.map((childId) => ({ source, stepId: childId, attempt: ownEntry(join.childAttempts, childId) }));
  return candidates.filter((each): each is KnownFailure => each.stepId !== undefined && each.attempt !== undefined && handlerOf(workflow, each.stepId) === 'e2e' && stepOptsIn(workflow, each.stepId));
}

// The first opted-in e2e child of a parallel group step in the workflow (its node's children, in
// order); undefined for a step that is no parallel group, or one without such a child.
function optedChildOf(workflow: EffectiveWorkflow, stepId: string | undefined): string | undefined {
  const node = stepId === undefined ? undefined : place(workflow.flow).find((placed) => placed.node.id === stepId)?.node;
  return node === undefined || !isGroup(node) || node.kind !== 'parallel' ? undefined
    : node.children.map((child) => child.id).find((childId) => handlerOf(workflow, childId) === 'e2e' && stepOptsIn(workflow, childId));
}

// The failure a decision at source turns on (the file's header): the first opted-in e2e attempt there
// whose run failed (needsComparison); for a parallel group's attempt whose join record is gone, while
// the group runs an opted-in e2e child, that child with its attempt unknown (null: its proof lost, so
// it never verifies); undefined when there is none (no source, a run that passed or could not run, a
// step that does not opt in, a classic run). sourceStep, the decision's source step, names the source
// attempt's step when its record is gone (a standalone step's failure then still recorded among the
// results, or a parallel group's): such a failure never verifies either.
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

// The failure a staged or applied decision (its ID and source) turns on: undefined for one no result
// routed (resultRouted: a command's or a stop's stands on its own proof). Its origin is the attempt
// its ID names (result:<attempt>, join:<attempt>): a source attempt that is that origin turns on
// comparedFailure there. A source attempt that is missing (null) or names another attempt is a
// damaged record: when the origin, or else the attempt the source names, turns on an opted-in failure,
// that failure with its attempt unknown (null: its proof lost, so it never verifies). A source that is
// missing altogether (null: decisions.applied and decisions.last disagree, appliedDecisions) is damaged
// the same way, with only the origin to check.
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

// The decisions a replayed Fix and the E2E Fix's list stand on: the latest applied ID (decisions.applied,
// in the order applyDecision appends them) and decisions.last. When they agree (last is the latest applied
// ID's entry), that ID with its source. When they do not (last is another ID's, or one of the two is empty;
// a withdrawn continuation leaves it so, withdrawContinuation dropping its ID from applied but not from
// last), every ID decisions.applied holds (the latest first, the earlier ones too) and decisions.last's, each
// once and with a null source (decisionFailure: an opted-in failure any of them names has its proof lost).
// None when both are empty.
function appliedDecisions(checkpoint: WorkflowCheckpointV1): Array<{ id: string; source: WorkflowDecision['source'] | null }> {
  const { applied, last } = checkpoint.decisions;
  if (last !== null && last.id === applied.at(-1)) {
    return [{ id: last.id, source: last.decision.source }];
  }
  const named = [...applied].reverse();
  return [...new Set(last === null ? named : [...named, last.id])].map((id) => ({ id, source: null }));
}

// The failure the checkpoint's applied decisions turn on (appliedDecisions, then decisionFailure on each in
// turn): the first one's; undefined when none turns on one.
export async function appliedFailure(jobDir: string, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1): Promise<ComparedFailure | undefined> {
  for (const { id, source } of appliedDecisions(checkpoint)) {
    const failure = await decisionFailure(jobDir, workflow, checkpoint, id, source);
    if (failure !== undefined) {
      return failure;
    }
  }
  return undefined;
}

// A failure's comparison verified against the job's target (the file's header): a known, completed
// attempt, its exact failed completion, and its kept comparison's proof (verifiedText); undefined when
// any of them does not hold (its proof lost).
export async function provedFailure(jobDir: string, job: Pick<Job, 'target_commit'>, checkpoint: WorkflowCheckpointV1, failure: ComparedFailure): Promise<{ record: E2eBaselineRecord; passing: string[] } | undefined> {
  if (failure.attempt === null || ownEntry(checkpoint.attempts, failure.attempt)?.disposition !== 'completed' || !failedCompletion(checkpoint, { ...failure, attempt: failure.attempt })) {
    return undefined;
  }
  return verifiedText(jobDir, job, checkpoint, failure.attempt);
}

// Whether the iteration's classic e2e record is a failure's own run (a replayed Fix's check before it
// combines that record with the failure's comparison): the failure's attempt is known and its bound
// result reads back with a failed command proof; the record failed, its command (by its SHA-256), start
// and end are the proof's, and its attachment, when it has one, is an object naming the attempt's
// adapter attempt and the proof's tree (a null or malformed one: false).
export async function failureRecord(jobDir: string, checkpoint: WorkflowCheckpointV1, failure: ComparedFailure, record: Pick<TestsRecord, 'command' | 'started_at' | 'ended_at' | 'outcome' | 'workflow_result'>): Promise<boolean> {
  const attempt = failure.attempt === null ? undefined : ownEntry(checkpoint.attempts, failure.attempt);
  const result = attempt?.resultRef === undefined ? undefined : await readBoundResult(jobDir, attempt.resultRef);
  const proof = result !== undefined && primaryFailure(result) && 'command_proof' in result ? result.command_proof : undefined;
  if (proof === undefined || record.outcome !== 'failed' || typeof record.command !== 'string' || proof.command_sha256 !== commandSha256(record.command)
    || proof.started_at !== record.started_at || proof.ended_at !== record.ended_at) {
    return false;
  }
  // The record is read back unchecked (JobStore.readTests): an attachment that is not an object (null included) or
  // names no attempt is no attempt's.
  const attached: unknown = record.workflow_result;
  if (attached === undefined) {
    return true;
  }
  const fields = typeof attached === 'object' && attached !== null && !Array.isArray(attached) ? attached as Record<string, unknown> : undefined;
  const named = fields === undefined ? undefined : ownEntry(fields, 'attempt');
  return typeof named === 'string' && named === attempt!.adapterAttempt && ownEntry(fields, 'tree') === proof.tree;
}

// What routeE2eBaseline is given for a decision at source: the verified verdict of the failure it
// turns on, unverified when that failure's proof is lost, undefined when it turns on none.
export async function failureVerdict(jobDir: string, job: Pick<Job, 'target_commit'>, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, source: string | null): Promise<BaselineInput> {
  const failure = await comparedFailure(jobDir, workflow, checkpoint, source);
  return failure === undefined ? undefined : ((await provedFailure(jobDir, job, checkpoint, failure))?.record.disposition ?? 'unverified');
}

// Whether a join (its group attempt) cannot finish on its proof: a planned opted-in e2e child whose
// current attempt is completed and whose run failed (needsComparison) lacks its exact failed
// completion. False for a group attempt without a join.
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

// Whether a decision request is an inconclusive comparison's (workflow-decisions.ts's comparisonCause): the e2e check
// that could not run as its cause, a comparison's evidence file among what it binds. Its Retry goes
// on through the workflow's own Retry route (never the classic Retry, which would pin the run and
// resolve a new target).
export function comparisonRequest(request: Pick<WorkflowDecisionRequestV1, 'cause' | 'evidence'>): boolean {
  return request.cause.kind === 'infrastructure' && request.cause.code === 'e2e_unavailable' && request.evidence.some((item) => item.path.endsWith(`/${COMPARISON_EVIDENCE}`));
}

// Whether a staged decision (id, decision) still stands on its e2e attempt's comparison, rechecked just
// before it is applied: true for a decision no result routed (only result:<attempt> and
// join:<attempt> ones are: a command's or a stop's stands on its own proof), and when the attempt it
// was taken on (the one its ID names, which its source must name too) turns on no failure that needs
// its comparison (decisionFailure). Otherwise
// the proof itself first: the pin (readPin: the job's target as stored now, read back at this check;
// undefined when it cannot be read), the attempt's completion, its bound result and the comparison's
// record and bytes must read back and verify (provedFailure); when any of them does not (its proof
// lost), false, whatever the decision routes to and however it was routed (an inconclusive comparison
// and an unverified one route to the same stop, so the decision alone cannot tell them apart). Then
// whether routing it again by the verified verdict leaves it as it is (routeE2eBaseline keeps a
// decision its verdict allows, and gives the same stop for the same verdict): false when the verdict
// changed since it was staged.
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

// The pin of a job as stored now (job.json's target_commit), for a check that must read it back: undefined
// when the job cannot be read or is another run of the ticket (another created_at).
export async function storedPin(jobs: Pick<JobStore, 'read'>, job: Pick<Job, 'workspace' | 'ticket' | 'created_at'>): Promise<string | null | undefined> {
  const stored = await jobs.read(job.workspace, job.ticket).catch(() => undefined);
  return stored === undefined || stored.created_at !== job.created_at ? undefined : stored.target_commit;
}

// The comparison's evidence of an e2e attempt as it verifies (the file's header): its bytes' text
// read back (readComparison) with the record, or undefined.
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

// The comparison an e2e attempt's completion carries, verified (the file's header): its verdict;
// unverified when it carries one whose proof does not hold; undefined when it carries none.
export async function verifiedBaseline(jobDir: string, job: Pick<Job, 'target_commit'>, checkpoint: WorkflowCheckpointV1, attempt: string | undefined): Promise<BaselineInput> {
  if (attempt === undefined || checkpoint.attempts[attempt]?.e2eBaseline === undefined) {
    return undefined;
  }
  return (await verifiedText(jobDir, job, checkpoint, attempt))?.record.disposition ?? 'unverified';
}

// The labels of the specs a verified fixable comparison passed at the target (the E2E Fix's list):
// the comparison of the failure the checkpoint's applied decisions turn on (appliedFailure: at the
// attempt the decision's ID names, the attempt itself or its join's opted-in e2e child), when it
// verifies (provedFailure) as fixable with at least one such spec; undefined otherwise (no decision,
// one no result routed, decisions.applied and decisions.last that disagree, a source attempt that is
// not its origin, no failure there, another verdict, a proof that does not hold): another attempt's
// never counts.
export async function fixableLabels(jobDir: string, job: Pick<Job, 'target_commit'>, checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow): Promise<string[] | undefined> {
  const failure = await appliedFailure(jobDir, workflow, checkpoint);
  const verified = failure === undefined ? undefined : await provedFailure(jobDir, job, checkpoint, failure);
  return verified?.record.disposition !== 'fixable' || verified.passing.length === 0 ? undefined : verified.passing;
}
