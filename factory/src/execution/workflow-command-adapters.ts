// These adapters read command proof for the workflow and route retries at the quality floor.
// They match each iteration record (<check>-<N>.json) to the result named by workflow_result.
// A reused pass must prove its original result by attempt ID even if its record was overwritten.
// Proof and evidence readers return neither raw commands nor evidence bytes.
import { FactoryError } from '../errors.js';
import type { Job, JobStore } from '../jobs.js';
import type { Workspace } from '../registry.js';
import { evidenceBytes } from '../result-evidence.js';
import { readBoundResult, readCommandAttempt } from '../review-result-store.js';
import { ATTEMPT_ID, type CommandProof, commandSha256, GIT_OBJECT, isIsoUtc, type ProofOutcome, readSource, type ReviewResult } from '../review-results.js';
import type { CommandSource, ReusedRun, TestsRecord } from '../test-command.js';
import type { ContinuationRecord, JoinRecord, WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { positionOf, type WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import { evaluateCommand, type WorkflowContext, type WorkflowDecision, type WorkflowResult } from '../workflow-evaluator.js';
import { isStockTransition } from '../workflow-graph.js';
import { e2eAttemptOf, verifiedBaseline } from '../workflow-e2e-baseline.js';
import type { EffectiveWorkflow } from '../workflow.js';
import type { VerifiedSnapshot } from '../workflow-snapshot.js';
import type { E2eStep } from './e2e-step.js';
import type { TestsContext, TestStep } from './test-step.js';

// Treat an unverified comparison like an inconclusive one only for a bound E2E failure
// on the stopped attempt or its join child.
export async function comparisonStop(jobDir: string, job: Pick<Job, 'target_commit'>, checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow): Promise<boolean> {
  const attempt = e2eAttemptOf(checkpoint, workflow, checkpoint.position.attempt);
  const record = attempt === undefined ? undefined : checkpoint.attempts[attempt];
  if (record?.disposition !== 'completed' || record.e2eBaseline === undefined || record.resultRef === undefined) {
    return false;
  }
  const result = await readBoundResult(jobDir, record.resultRef);
  if (result === undefined || result.step !== 'e2e' || result.status !== 'fail') {
    return false;
  }
  const verdict = await verifiedBaseline(jobDir, job, checkpoint, attempt);
  return verdict === 'inconclusive' || verdict === 'unverified';
}

export type Check = 'tests' | 'e2e';
export type AttemptRef = CommandSource & { step: Check };
export type Disposition = 'fresh_pass' | 'reused_pass' | 'skip' | 'failed'
  | 'unavailable' | 'needs_human' | 'accepted_failure' | 'accepted_unavailable';
export type CommandCheck = {
  // A skip, missing test command, or proof gap produces no workflow result.
  result: WorkflowResult | null;
  disposition: Disposition;
  reason: string | null;
  floorEligible: boolean;
  attempt?: AttemptRef;
  evidenceAttempt?: AttemptRef;
};
// Missing entries are indices in the order the caller supplied the checks.
export type EvidenceCheck = { status: 'pass'; attempt: AttemptRef; path: string }
  | { status: 'needs_human'; reason: 'no_readable_evidence'; missing: number[] };

interface Attachment {
  attempt: string;
  tree?: string;
  source?: CommandSource;
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

const sameSource = (a: CommandSource | undefined, b: CommandSource | undefined): boolean =>
  (a === undefined || b === undefined ? a === b : a.iteration === b.iteration && a.attempt === b.attempt);

function readAttachment(record: TestsRecord): Attachment | undefined {
  const value: unknown = record.workflow_result;
  if (!isObject(value) || typeof value.attempt !== 'string' || !ATTEMPT_ID.test(value.attempt)) {
    return undefined;
  }
  if (value.tree !== undefined && (typeof value.tree !== 'string' || !GIT_OBJECT.test(value.tree))) {
    return undefined;
  }
  const source = value.source === undefined ? undefined : readSource(value.source);
  if (value.source !== undefined && source === undefined) {
    return undefined;
  }
  return { attempt: value.attempt, ...(value.tree !== undefined ? { tree: value.tree as string } : {}), ...(source !== undefined ? { source } : {}) };
}

// Treat unreadable records and records missing command, times, or outcome as absent.
async function readRecord(jobs: JobStore, job: Job, check: Check): Promise<TestsRecord | undefined> {
  const record: unknown = await jobs.readTests(job.workspace, job.ticket, job.iteration, check).catch(() => undefined);
  return isObject(record) && typeof record.command === 'string' && typeof record.started_at === 'string' && typeof record.ended_at === 'string' && typeof record.outcome === 'string'
    ? (record as unknown as TestsRecord)
    : undefined;
}

// E2E can publish a fail for a timeout the port probe recorded as unavailable.
function statusFits(check: Check, result: ReviewResult, outcome: ProofOutcome, record: TestsRecord): boolean {
  if (outcome === 'passed') {
    return result.status === 'pass';
  }
  if (outcome === 'failed') {
    return result.status === 'fail';
  }
  return result.status === 'needs_human' || (check === 'e2e' && result.status === 'fail' && record.timed_out === true);
}

async function originalPass(jobs: JobStore, job: Job, check: Check, source: CommandSource, reused: Pick<ReusedRun, 'iteration' | 'started_at'>, tree: string, sha: string): Promise<ReviewResult | undefined> {
  if (source.iteration !== reused.iteration) {
    return undefined;
  }
  const result = await readCommandAttempt(jobs, job, check, source.iteration, source.attempt);
  const proof = result?.command_proof;
  return result !== undefined && proof !== undefined && result.status === 'pass' && result.reused_from === null && proof.outcome === 'passed' && proof.source === undefined
    && proof.started_at === reused.started_at && proof.tree === tree && proof.command_sha256 === sha ? result : undefined;
}

// Use the record selected by reusableRun because its file may have been overwritten.
// Bind the original pass, even when the selected record is itself a reuse.
export async function reusedSource(jobs: JobStore, job: Job, check: Check, hit: { iteration: number; record: TestsRecord }, tree: string | undefined, command: string): Promise<CommandSource | undefined> {
  const { iteration, record } = hit;
  if (tree === undefined || record.outcome !== 'passed') {
    return undefined;
  }
  const found = await provedRecord(jobs, job, check, record, tree, command, undefined, iteration);
  if (found === undefined || found.proof.tree !== tree) {
    return undefined;
  }
  return found.source === undefined ? { iteration, attempt: found.attachment.attempt } : { iteration: found.source.iteration, attempt: found.source.attempt };
}

interface Proved {
  attachment: Attachment;
  result: ReviewResult;
  proof: CommandProof;
  outcome: ProofOutcome;
  source?: AttemptRef;
  original?: ReviewResult;
}

function wellFormedReuse(value: unknown): value is ReusedRun {
  return isObject(value) && typeof value.iteration === 'number' && Number.isSafeInteger(value.iteration) && value.iteration >= 1
    && typeof value.started_at === 'string' && typeof value.duration_ms === 'number' && Number.isFinite(value.duration_ms);
}

// A null bound means completion supplied no attempt and cannot be proved. Undefined allows the
// attachment to name the attempt for a bypass or reuse.
// The attachment and proof must agree on tree and source. All known trees must match.
async function provedRecord(jobs: JobStore, job: Job, check: Check, record: TestsRecord, tree: string | undefined, command: string, bound: string | null | undefined, iteration = job.iteration): Promise<Proved | undefined> {
  const attachment = readAttachment(record);
  if (attachment === undefined || (bound !== undefined && attachment.attempt !== bound) || (record.reused !== undefined && !wellFormedReuse(record.reused))) {
    return undefined;
  }
  const accepted = record.outcome === 'accepted_failing';
  const outcome = accepted ? record.accepted_from : record.outcome;
  if ((outcome !== 'passed' && outcome !== 'failed' && outcome !== 'unavailable') || (accepted && (outcome === 'passed' || !isIsoUtc(record.accepted_at)))) {
    return undefined;
  }
  const result = await readCommandAttempt(jobs, job, check, iteration, attachment.attempt);
  const proof = result?.command_proof;
  const sha = commandSha256(command);
  if (result === undefined || proof === undefined || record.command !== command || proof.command_sha256 !== sha || proof.started_at !== record.started_at
    || proof.ended_at !== record.ended_at || proof.outcome !== outcome || !statusFits(check, result, outcome, record) || result.reused_from !== (record.reused?.iteration ?? null)
    || attachment.tree !== proof.tree || !sameSource(attachment.source, proof.source)) {
    return undefined;
  }
  const known = [record.tree, proof.tree, tree].filter((each) => each !== undefined);
  if (known.some((each) => each !== known[0])) {
    return undefined;
  }
  if (record.reused === undefined) {
    return proof.source === undefined ? { attachment, result, proof, outcome } : undefined;
  }
  const original = proof.source === undefined || proof.tree === undefined ? undefined : await originalPass(jobs, job, check, proof.source, record.reused, proof.tree, sha);
  if (original === undefined || proof.source === undefined) {
    return undefined;
  }
  return { attachment, result, proof, outcome, source: { step: check, ...proof.source }, original };
}

const unproved = (disposition: Disposition, reason: string): CommandCheck => ({ result: null, disposition, reason, floorEligible: false });

function proved(disposition: Disposition, status: WorkflowResult['status'], reason: string | null, attempt: AttemptRef, evidence?: AttemptRef): CommandCheck {
  return {
    result: { stepId: attempt.step, attempt: attempt.attempt, status, findings: [] }, disposition, reason, floorEligible: evidence !== undefined, attempt,
    ...(evidence !== undefined ? { evidenceAttempt: evidence } : {}),
  };
}

// Completion requires the attempt the step published. Bypass can use an existing proved pass.
// Reuse, bypassed passes, and accepted failures require both the requested and proved trees.
// Accepting an unavailable run does not meet the floor.
export async function readCommandCheck(jobs: JobStore, job: Job, check: Check, tree: string | undefined, command: string | undefined, mode: 'completion' | 'bypass', completedAttempt?: string): Promise<CommandCheck> {
  if (command === undefined) {
    return check === 'e2e' ? unproved('skip', 'e2e_unconfigured') : unproved('unavailable', 'test_command_missing');
  }
  const record = await readRecord(jobs, job, check);
  const accepted = record?.outcome === 'accepted_failing';
  const gap = accepted || mode === 'completion' ? unproved('needs_human', 'proof_gap') : unproved('skip', 'no_reusable_pass');
  if (record === undefined || (mode === 'bypass' && !accepted && record.outcome !== 'passed')) {
    return gap;
  }
  const found = await provedRecord(jobs, job, check, record, tree, command, mode === 'completion' ? completedAttempt ?? null : undefined);
  if (found === undefined) {
    return gap;
  }
  const current: AttemptRef = { step: check, iteration: job.iteration, attempt: found.attachment.attempt };
  const treesKnown = tree !== undefined && found.proof.tree !== undefined;
  if (found.outcome === 'passed') {
    if (found.source === undefined && mode === 'completion') {
      return proved('fresh_pass', 'pass', null, current, current);
    }
    return treesKnown ? proved('reused_pass', 'pass', null, current, found.source ?? current) : gap;
  }
  if (found.outcome === 'failed') {
    if (!accepted) {
      return proved('failed', 'fail', found.result.reason ?? 'command_failed', current);
    }
    return treesKnown ? proved('accepted_failure', 'pass', 'accepted_failure', current, current) : gap;
  }
  return proved(accepted ? 'accepted_unavailable' : 'unavailable', 'needs_human', record.stop_code ?? found.result.classic_reason ?? 'command_unavailable', current);
}

// Recheck the iteration record before trusting its evidence because it may have changed.
// A reuse cites its proved original pass by attempt ID.
async function citedResult(jobs: JobStore, job: Job, attempt: AttemptRef, cited: AttemptRef): Promise<ReviewResult | undefined> {
  if (attempt.iteration !== job.iteration || cited.step !== attempt.step) {
    return undefined;
  }
  const record = await readRecord(jobs, job, attempt.step);
  const found = record === undefined ? undefined : await provedRecord(jobs, job, attempt.step, record, undefined, record.command, attempt.attempt);
  if (found === undefined || !(found.outcome === 'passed' || (found.outcome === 'failed' && record?.outcome === 'accepted_failing'))) {
    return undefined;
  }
  const own = cited.iteration === attempt.iteration && cited.attempt === attempt.attempt;
  if (own) {
    const fresh = found.outcome === 'passed' && found.source === undefined;
    return found.source === undefined && (fresh || found.proof.tree !== undefined) ? found.result : undefined;
  }
  return found.source !== undefined && sameSource(found.source, { iteration: cited.iteration, attempt: cited.attempt }) ? found.original : undefined;
}

// Empty test logs count because a command can pass without output. E2E evidence must be nonempty.
// E2E target comparisons explain failures and earn no credit toward the floor.
async function checkEvidence(jobs: JobStore, job: Job, check: CommandCheck): Promise<{ attempt: AttemptRef; path: string } | undefined> {
  const { attempt, evidenceAttempt: cited } = check;
  const result = !check.floorEligible || check.result === null || attempt === undefined || cited === undefined ? undefined : await citedResult(jobs, job, attempt, cited);
  if (result === undefined || cited === undefined) {
    return undefined;
  }
  const jobDir = jobs.dir(job.workspace, job.ticket);
  for (const entry of result.evidence.filter((each) => each.kind !== 'comparison')) {
    const bytes = await evidenceBytes(jobDir, result, entry.path);
    if (bytes !== undefined && (bytes.length > 0 || cited.step === 'tests')) {
      return { attempt: { step: cited.step, iteration: cited.iteration, attempt: cited.attempt }, path: entry.path };
    }
  }
  return undefined;
}

// A pass names the first check's evidence. No checks yields needs_human with an empty missing list.
// Cancellation throws the signal's reason before starting a read or after all reads finish.
export async function checkCommandEvidence(jobs: JobStore, job: Job, checks: readonly CommandCheck[], signal?: AbortSignal): Promise<EvidenceCheck> {
  const found = await Promise.all(checks.map((check) => {
    signal?.throwIfAborted();
    return checkEvidence(jobs, job, check);
  }));
  signal?.throwIfAborted();
  const missing = found.flatMap((each, index) => (each === undefined ? [index] : []));
  const first = found[0];
  return missing.length > 0 || first === undefined ? { status: 'needs_human', reason: 'no_readable_evidence', missing } : { status: 'pass', ...first };
}

export const FLOOR_UNMET = 'workflow_floor_unmet';

export type Pin = { target: string | null; base: string | null };

export const pinOf = (job: Pick<Job, 'target_commit' | 'base_commit'>): Pin => ({ target: job.target_commit, base: job.base_commit });

// A pass with merge metadata is stale if that metadata is malformed or the pin is incomplete.
// Matching trees cannot make a pass current if its target or base differs.
function mergeOf(record: TestsRecord | undefined, pin: Pin): 'current' | 'stale' | 'none' {
  const merged: unknown = record?.outcome === 'passed' ? record.merged_into : undefined;
  if (merged === undefined) {
    return 'none';
  }
  return isObject(merged) && pin.target !== null && pin.base !== null && merged.commit === pin.target && merged.base === pin.base ? 'current' : 'stale';
}

// Use the pass's recorded tree on the pinned merge. If that tree is missing, the pass cannot count.
// On a moved worktree, use the pass's attached tree if present. An Accept uses the reviewed tree.
async function pinnedCheck(jobs: JobStore, job: Job, check: Check, { tree, moved }: IterationTree, command: string | undefined, pin: Pin): Promise<CommandCheck> {
  const record = command === undefined ? undefined : await readRecord(jobs, job, check);
  const merge = mergeOf(record, pin);
  if (merge === 'stale') {
    return unproved('skip', 'no_reusable_pass');
  }
  const own = moved && merge === 'none' && record?.outcome === 'passed' ? readAttachment(record)?.tree : undefined;
  return readCommandCheck(jobs, job, check, merge === 'current' ? record!.tree : own ?? tree, command, 'bypass');
}

// A part can move to a new base after review. The floor can credit a pass on the moved
// worktree, but Commit still checks the staged tree against the reviewed tree.
type IterationTree = { tree: string | undefined; moved: boolean };
async function iterationTree(jobs: JobStore, job: Job): Promise<IterationTree> {
  const meta = await jobs.readMeta(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  const tree = meta?.commit_tree;
  return { tree, moved: tree !== undefined && meta?.base_commit !== undefined && meta.base_commit !== job.base_commit };
}

// An unreadable record is left to the check's own settled() decision.
export const staleCheck = (jobs: JobStore) => async (job: Job, check: Check): Promise<boolean> =>
  mergeOf(await readRecord(jobs, job, check), pinOf(job)) === 'stale';

// A part moved to its own base must check tests again. It can reuse a pass on the same tree and
// command. Moving alone preserves accepted failures and E2E passes.
export const preparationStale = (jobs: JobStore, offPart = false) => async (job: Job, check: Check): Promise<boolean> =>
  (await staleCheck(jobs)(job, check)) || (offPart && check === 'tests' && (await readRecord(jobs, job, check))?.outcome === 'passed');

export type RequiredCheck = { id: string; check: Check };

// Check for missing evidence only after every required check has a proved pass or accepted failure.
export type Floor = { met: true } | { met: false; unmet: string[]; noEvidence: RequiredCheck[]; stale: RequiredCheck[]; refused?: { code: string; message: string } };

// A worktree Retry may help if the check's pass used the configured command on a stale merge
// or on the pinned merge with a tree different from the reviewed iteration's tree.
function passOnMerge(record: TestsRecord | undefined, command: string | undefined, job: Job, tree: string | undefined): boolean {
  const merge = mergeOf(record, pinOf(job));
  return record !== undefined && command !== undefined && record.command === command
    && (merge === 'stale' || (merge === 'current' && record.tree !== undefined && tree !== undefined && record.tree !== tree));
}

// A floor with no required checks is met without reading evidence.
export async function readFloor(
  jobs: JobStore, job: Job, required: readonly RequiredCheck[], workspace: Partial<Pick<Workspace, 'testCommand' | 'e2eCommand'>> | undefined,
  evidenceOf: (checks: CommandCheck[]) => Promise<EvidenceCheck | { status: 'refused'; classic: { code: string; message: string } }> = (checks) => checkCommandEvidence(jobs, job, checks),
): Promise<Floor> {
  const iteration = await iterationTree(jobs, job);
  const commandOf = (check: Check): string | undefined => (check === 'e2e' ? workspace?.e2eCommand : workspace?.testCommand);
  const checks = await Promise.all(required.map(({ check }) => pinnedCheck(jobs, job, check, iteration, commandOf(check), pinOf(job))));
  const unmet = checks.flatMap((check, index) => (check.floorEligible ? [] : [`${required[index]!.id}: ${check.reason ?? check.disposition}`]));
  if (unmet.length > 0) {
    const onMerge = await Promise.all(required.map(async ({ check }, index) => !checks[index]!.floorEligible && passOnMerge(await readRecord(jobs, job, check), commandOf(check), job, iteration.tree)));
    return { met: false, unmet, noEvidence: [], stale: required.filter((_, index) => onMerge[index]) };
  }
  const evidence = checks.length > 0 ? await evidenceOf(checks) : undefined;
  if (evidence?.status === 'refused') {
    return { met: false, unmet: [], noEvidence: [], stale: [], refused: evidence.classic };
  }
  return evidence === undefined || evidence.status === 'pass' ? { met: true } : { met: false, unmet: [], noEvidence: evidence.missing.map((index) => required[index]!), stale: [] };
}

// Retry picks the first unmet check if every unmet check is stale. If all checks are proved,
// pick the first without evidence. The earlier MR preparation must have planned that check.
export function floorRetryTarget(
  snapshot: Pick<VerifiedSnapshot['payload'], 'template_id' | 'workflow'>, checkpoint: WorkflowCheckpointV1, floor: Floor, handler: (stepId: string) => string | undefined,
): { id: string; check: Check; edgeIndex: number; earlier: WorkflowResult } | string {
  if (floor.met) {
    return 'the floor is met now';
  }
  const rerun = floor.unmet.length > 0 ? (floor.stale.length === floor.unmet.length ? floor.stale : []) : floor.noEvidence;
  if (rerun.length === 0) {
    return `the floor is not met (${floor.unmet.join('; ')})`;
  }
  const { id, check } = rerun[0]!;
  const transitions = snapshot.workflow.transitions ?? [];
  const edgeIndex = transitions.findIndex((transition) => transition.id === `retry_${check}_unavailable` && isStockTransition(snapshot.template_id, transition));
  const earlier = edgeIndex < 0 ? undefined : checkpoint.results[transitions[edgeIndex]!.from.node];
  const planned = earlier === undefined ? [] : checkpoint.joins?.[earlier.attempt]?.plan.childIds ?? [];
  return earlier === undefined || !planned.some((childId) => handler(childId) === check) ? `the workflow does not run ${id} again from MR preparation` : { id, check, edgeIndex, earlier };
}

// Match the Retry edge as if the check was unavailable in the earlier MR preparation.
// Use the evidence stop as the decision's source. A refusal leaves the checkpoint untouched.
export async function floorRetry(
  jobs: JobStore, job: Job, snapshot: Pick<VerifiedSnapshot['payload'], 'template_id' | 'workflow' | 'required_check_ids'>, checkpoint: WorkflowCheckpointV1,
  settings: { resolve?: (name: string) => Promise<Partial<Pick<Workspace, 'testCommand' | 'e2eCommand'>>> }, context: WorkflowContext, handler: (stepId: string) => string | undefined,
): Promise<{ kind: 'decision'; decision: WorkflowDecision }> {
  const refuse = (why: string): FactoryError => new FactoryError('invalid_state', `sf retry at the quality floor runs the checks again only when a check's evidence is missing or its pass is on the merge with the target; ${why}.`);
  const workspace = await settings.resolve?.(job.workspace).catch(() => undefined);
  const position = positionOf(checkpoint);
  const here = checkpoint.results[position.stepId];
  if (handler(position.stepId) !== 'evidence' || position.attempt === null || here?.attempt !== position.attempt || here.status !== 'needs_human') {
    throw refuse('the job is not stopped at the quality floor');
  }
  const target = floorRetryTarget(snapshot, checkpoint, await readFloor(jobs, job, requiredChecks(snapshot, handler), workspace), handler);
  if (typeof target === 'string') {
    throw refuse(target);
  }
  const { id, check, edgeIndex, earlier } = target;
  const facts = { ...context.facts, tests_unavailable: check === 'tests', e2e_unavailable: check === 'e2e' };
  const evaluated = evaluateCommand(snapshot.workflow, position, 'retry', { ...context, facts }, { ...earlier, status: 'needs_human', findings: [] });
  const rule = evaluated.kind === 'decision' && evaluated.decision.kind === 'retry' ? evaluated.decision.rule : undefined;
  if (evaluated.kind !== 'decision' || rule?.kind !== 'edge' || rule.edgeIndex !== edgeIndex) {
    throw refuse(`the workflow does not run ${id} again from MR preparation`);
  }
  return evaluated;
}

export function floorRetryAsked(job: Job, kind: string, routable: boolean): boolean {
  const asked = kind === 'retry' && job.state === 'needs_human' && job.error?.code === FLOOR_UNMET;
  if (asked && !routable) {
    throw new FactoryError('invalid_state', 'sf retry at the quality floor runs the checks again, and this run has no way to them; tell the Implementer what to do, or abort the job.');
  }
  return asked;
}

export function requiredChecks(snapshot: Pick<VerifiedSnapshot['payload'], 'required_check_ids'>, handler: (stepId: string) => string | undefined): RequiredCheck[] {
  return snapshot.required_check_ids.flatMap((id) => {
    const check = typeof id === 'string' ? handler(id) : undefined;
    return check === 'tests' || check === 'e2e' ? [{ id: id as string, check }] : [];
  });
}

export function retriedOf(record: ContinuationRecord): Check | undefined {
  if (record.action !== 'retry') {
    return undefined;
  }
  const decision = record.route === 'workflow' ? record.decision : undefined;
  const rule = decision?.kind === 'advance' || decision?.kind === 'back' || decision?.kind === 'retry' ? decision.rule : undefined;
  return record.original_stop.code === 'e2e_unavailable' || (rule?.kind === 'edge' && rule.edgeId === 'retry_e2e_unavailable') ? 'e2e' : 'tests';
}

// At the floor, the Retry starts at evidence, so look for the prior preparation's join
// if the source attempt has none.
export function continuedFrom(checkpoint: WorkflowCheckpointV1, record: Extract<ContinuationRecord, { route: 'workflow' }>, attempt: string): JoinRecord | undefined {
  const source = record.decision.source.attempt;
  const earlier = record.original_stop.code === FLOOR_UNMET ? checkpoint.results[checkpoint.position.stepId]?.attempt : undefined;
  return source === null ? undefined : checkpoint.joins?.[source] ?? (earlier === undefined || earlier === attempt ? undefined : checkpoint.joins?.[earlier]);
}

// Reuse a pass or accepted failure only if it matches the check attempt the earlier child bound.
// Require a readable evidence file when evidenced is set. The check being retried runs again.
export async function carryProvedChecks(
  jobs: JobStore, job: Job, workspace: Partial<Pick<Workspace, 'testCommand' | 'e2eCommand'>> | undefined, store: WorkflowCheckpointStore, checkpoint: WorkflowCheckpointV1,
  attempt: string, before: JoinRecord | undefined, handler: (childId: string) => string | undefined, retried: 'tests' | 'e2e' | undefined, pin: Pin = pinOf(job), evidenced = false,
): Promise<WorkflowCheckpointV1> {
  const join = checkpoint.joins![attempt]!;
  const iteration = await iterationTree(jobs, job);
  let current = checkpoint;
  for (const childId of join.plan.childIds) {
    const check = handler(childId);
    const earlier = before?.childAttempts[childId] === undefined ? undefined : checkpoint.attempts[before.childAttempts[childId]!];
    if ((check !== 'tests' && check !== 'e2e') || check === retried || earlier?.resultRef === undefined || earlier.adapterAttempt === undefined) {
      continue;
    }
    const proved = await pinnedCheck(jobs, job, check, iteration, check === 'e2e' ? workspace?.e2eCommand : workspace?.testCommand, pin);
    if (proved.result?.status !== 'pass' || proved.attempt?.attempt !== earlier.adapterAttempt || (evidenced && (await checkCommandEvidence(jobs, job, [proved])).status !== 'pass')) {
      continue;
    }
    const child = join.childAttempts[childId]!;
    await store.bindResult(child, { adapterAttempt: earlier.adapterAttempt, resultRef: earlier.resultRef, ...(earlier.sourceRef !== undefined ? { sourceRef: earlier.sourceRef } : {}) });
    current = await store.completeChild(attempt, { stepId: childId, attempt: child, status: 'pass', findings: [] }, [], {});
  }
  return current;
}

// Replay reruns a Retry's open child even if its iteration record is already settled.
// It also reruns an open check whose after hook was interrupted, so its staged pass cannot count.
export function retriedCheck(checkpoint: WorkflowCheckpointV1 | undefined): 'tests' | 'e2e' | undefined {
  const attempt = checkpoint?.position.attempt ?? null;
  const record = attempt === null ? undefined : Object.values(checkpoint!.continuations ?? {}).find((each) => each.action === 'retry' && each.route === 'workflow' && each.destination_attempt === attempt);
  const check = record === undefined ? undefined : retriedOf(record);
  const join = attempt === null ? undefined : checkpoint!.joins?.[attempt];
  const open = (id: 'tests' | 'e2e'): boolean => join?.childAttempts[id] !== undefined && checkpoint!.attempts[join.childAttempts[id]!]?.disposition !== 'completed';
  if (check !== undefined && open(check)) {
    return check;
  }
  const since = attempt === null ? undefined : checkpoint!.attempts[attempt]?.startedAt;
  return (['tests', 'e2e'] as const).find((id) => open(id) && since !== undefined && Object.entries(checkpoint!.attempts).some(([each, held]) => held.stepId === id && held.disposition === 'interrupted'
    && held.startedAt >= since && checkpoint!.hook_results?.[each] !== undefined));
}

// An open child can have a settled record if the runner stopped before the gate completed it.
// Rerun the check so the join can close with a bound result.
// The settled record alone cannot prove that the runner attached its result.
export async function interruptedChecks(jobs: JobStore, job: Job, checkpoint: WorkflowCheckpointV1 | undefined): Promise<Check[]> {
  const attempt = checkpoint?.position.attempt ?? null;
  const join = attempt === null ? undefined : checkpoint!.joins?.[attempt];
  const found: Check[] = [];
  for (const check of ['tests', 'e2e'] as const) {
    const child = join?.childAttempts[check];
    const outcome = child === undefined || checkpoint!.attempts[child]?.disposition === 'completed' ? undefined : (await readRecord(jobs, job, check))?.outcome;
    if (outcome === 'passed' || outcome === 'accepted_failing') {
      found.push(check);
    }
  }
  return found;
}

// A stale record cannot settle a check, but tests may reuse a pass on the same tree and command.
// Tests forced by Retry or pickup run fresh, as do unsettled tests on a recovered branch.
// The floor's Retry runs tests on the job's worktree, without merging the target first.
export async function continueCommandChecks(
  tests: Pick<TestStep, 'start' | 'settled'>, e2e: Pick<E2eStep, 'start' | 'settled'>,
  job: Job, workspace: Workspace,
  settings: Pick<Workspace, 'testCommand' | 'e2eCommand' | 'e2ePorts'>,
  context: Omit<TestsContext, 'fresh'> & { retried?: 'tests' | 'e2e'; rerun?: readonly Check[]; admit?: (job: Job, handler: 'tests' | 'e2e') => Promise<boolean>; stale?: (job: Job, check: Check) => Promise<boolean>; recovered?: boolean },
): Promise<void> {
  const { testCommand: command, e2eCommand, e2ePorts = [] } = settings;
  const { attempts, passed, retried, onWorktree } = context;
  const forced = (check: Check): boolean => retried === check || context.rerun?.includes(check) === true;
  // Check budget admission at each launch, including retries. The admission publishes any stop.
  const admitted = (current: Job, handler: 'tests' | 'e2e'): Promise<boolean> => context.admit?.(current, handler) ?? Promise.resolve(true);
  const settled = async (step: Pick<TestStep, 'settled'>, current: Job, check: Check): Promise<boolean> => (await step.settled(current)) && !(await context.stale?.(current, check));
  const afterTests = async (current: Job, at: Workspace): Promise<void> => (e2eCommand !== undefined && (forced('e2e') || !(await settled(e2e, current, 'e2e')))
    ? ((await admitted(current, 'e2e')) ? e2e.start(current, at, { command: e2eCommand, ports: e2ePorts }, { attempts, passed }) : undefined)
    : passed(current, at));
  if (command !== undefined && (forced('tests') || !(await settled(tests, job, 'tests')))) {
    if (await admitted(job, 'tests')) {
      tests.start(job, workspace, command, { attempts, passed: afterTests, ...(forced('tests') || context.recovered === true ? { fresh: true } : {}), ...(onWorktree === true ? { onWorktree: true } : {}) });
    }
    return;
  }
  await afterTests(job, workspace);
}
