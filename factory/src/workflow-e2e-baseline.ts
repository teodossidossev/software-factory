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
import { createHash } from 'node:crypto';
import { type E2eBaselineDisposition, readComparison } from './e2e-baseline-report.js';
import type { Job, JobStore } from './jobs.js';
import { evidenceBytes } from './result-evidence.js';
import { readBoundResult } from './review-result-store.js';
import { COMPARISON_EVIDENCE, type ReviewResult } from './review-results.js';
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

// The evaluator's decision at attempt routed by its e2e attempt's comparison (e2eAttemptOf), verified
// against the job's target (verifiedBaseline); unchanged when attempt has no e2e attempt.
export async function routedDecision(jobDir: string, job: Pick<Job, 'target_commit'>, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, attempt: string, decision: WorkflowDecision): Promise<WorkflowDecision> {
  const e2e = e2eAttemptOf(checkpoint, workflow, attempt);
  return e2e === undefined ? decision : routeE2eBaseline(decision, await verifiedBaseline(jobDir, job, checkpoint, e2e));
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
// was taken on (its source) has no e2e attempt with a comparison. Otherwise the proof itself first:
// the pin (readPin: the job's target as stored now, read back at this check; undefined when it
// cannot be read), the attempt's bound result and the comparison's bytes must read back and verify
// (verifiedBaseline); when any of them does not, false, whatever the decision routes to and however
// it was routed (an inconclusive comparison and an unverified one route to the same stop, so the
// decision alone cannot tell them apart). Then whether routing it again by the verified verdict leaves
// it as it is (routeE2eBaseline keeps a decision its verdict allows, and gives the same stop for the
// same verdict): false when the verdict changed since it was staged.
export async function stagedProofHolds(jobDir: string, readPin: () => Promise<string | null | undefined>, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, id: string, decision: WorkflowDecision): Promise<boolean> {
  const attempt = /^(?:result|join):/u.test(id) ? e2eAttemptOf(checkpoint, workflow, decision.source.attempt) : undefined;
  if (attempt === undefined || checkpoint.attempts[attempt]?.e2eBaseline === undefined) {
    return true;
  }
  const pin = await readPin();
  const verdict = pin === undefined || pin === null ? undefined : await verifiedBaseline(jobDir, { target_commit: pin }, checkpoint, attempt);
  if (verdict === undefined || verdict === 'unverified') {
    return false;
  }
  return canonical(routeE2eBaseline(decision, verdict)) === canonical(decision);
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
// the comparison of the e2e attempt the checkpoint's last decision was taken on (e2eAttemptOf its
// source attempt: the attempt itself, or its join's e2e child), when it carries one that is fixable
// and verifies; undefined otherwise (no decision, no comparison on that attempt, another verdict, a
// proof that does not hold): another attempt's never counts.
export async function fixableLabels(jobDir: string, job: Pick<Job, 'target_commit'>, checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow): Promise<string[] | undefined> {
  const source = checkpoint.decisions.last?.decision.source.attempt ?? null;
  const attempt = e2eAttemptOf(checkpoint, workflow, source);
  if (attempt === undefined || checkpoint.attempts[attempt]?.e2eBaseline?.disposition !== 'fixable') {
    return undefined;
  }
  const verified = await verifiedText(jobDir, job, checkpoint, attempt);
  return verified === undefined || verified.passing.length === 0 ? undefined : verified.passing;
}
