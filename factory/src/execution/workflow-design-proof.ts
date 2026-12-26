// If the frozen policy has an unwaived design principle, deliver only the tree a fresh review
// passed (ADR 0006, Principles and proof).
// An unreadable checkpoint or snapshot cannot exempt a run from proof.
import { createHash } from 'node:crypto';
import { FactoryError } from '../errors.js';
import { runGit } from '../git.js';
import { worktreeTree } from '../guard.js';
import type { Job, JobStore } from '../jobs.js';
import { gitFailure, type OwnCommits, type Prepared } from '../mr.js';
import { liveOwner, tryLock } from '../pid-lock.js';
import { canonicalResultPath, readBoundResult } from '../review-result-store.js';
import type { DeliveryResult, ReviewResult } from '../review-results.js';
import { lockPath } from '../runner.js';
import { DESIGN_HOLD_REFUSAL, designHold } from '../stops.js';
import { positionOf, WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import { READ_ONLY_SCRUB } from '../workflow-checkpoint-budget.js';
import { activeAttempt, type AttemptRecord, type DeliveredCommit, type DesignProofV1, ownReview, type WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import type { WorkflowDecision, WorkflowResult } from '../workflow-evaluator.js';
import { reviewedPrinciples } from '../workflow-principles.js';
import { canonical, readVerifiedSnapshot, type VerifiedSnapshot } from '../workflow-snapshot.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { atHeldStep, heldError, workflowSandboxStop } from './agent-holds.js';
import { branchTip, type DeliveryAttempt, leftAtHead, oidOf, ownCommits, ownStart, recordedCommits, strayed, untouched, withMade } from './delivery-effects.js';
import { type RunningReview, VISUAL_RUNNER } from './shared.js';
import { publishBudgetWarning, stepUsage } from './workflow-budget.js';
import type { ClassicPair } from './workflow-dispatch.js';
import { stepHandler, usageKeysOf } from './workflow-dispatch-adapters.js';
import { completeHooked, completion } from './workflow-dispatch-hooks.js';
import { checkpointStore, type Recovery, stopInvalidRecovery, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import type { AnswerRoute } from './workflow-dispatch-pickup.js';
import type { StepOutcome } from './workflow-dispatch-steps.js';
import { publishHalted } from './workflow-hook-holds.js';
import { citablePaths, citesOnly, DESIGN_REVIEW, type PrincipleReviewEnd, publishedByReview, runPrincipleReview } from './workflow-principle-review.js';
import { admittedLaunch } from './workflow-stock-launch.js';
import type { VisualStepPorts } from './workflow-visual.js';

export const DESIGN_PROOF_REQUIRED = 'design_proof_required';
const LAST_WORDS = 'Restart or abort the job.';
const held = (why: string): FactoryError => new FactoryError(DESIGN_PROOF_REQUIRED, `${why.slice(0, 900)} ${LAST_WORDS}`);

// Only Restart and Abort are available at a design proof hold.
export function refuseDesignHold(job: Pick<Job, 'state' | 'error'>): void {
  if (designHold(job)) {
    throw new FactoryError('invalid_state', DESIGN_HOLD_REFUSAL);
  }
}

const storeOf = (jobs: JobStore, job: Job): WorkflowCheckpointStore =>
  new WorkflowCheckpointStore(jobs.dir(job.workspace, job.ticket), job, READ_ONLY_SCRUB, (warning) => publishBudgetWarning(jobs, job, warning, { detach: true }));

// Only the verified checkpoint ties the snapshot to this claim.
// Delivery requires proof if either record is missing or invalid.
// The job's Task copy follows the checkout and cannot establish the frozen policy.
interface Policy { required: boolean; records?: { snapshot: VerifiedSnapshot; checkpoint: WorkflowCheckpointV1 } }
async function policyOf(jobs: JobStore, job: Job): Promise<Policy> {
  const checkpoint = await storeOf(jobs, job).load().catch(() => undefined);
  const snapshot = await readVerifiedSnapshot(jobs.dir(job.workspace, job.ticket), 'workflow').catch(() => undefined);
  if (snapshot !== undefined && checkpoint?.snapshot_digest === snapshot.digest) {
    return { required: reviewedPrinciples(snapshot.payload.design_principles).length > 0, records: { snapshot, checkpoint } };
  }
  return { required: true };
}
export const needsProof = async (jobs: JobStore, job: Job): Promise<boolean> => (await policyOf(jobs, job)).required;

// Leave design_review_due unset when there is no verified snapshot or principle to judge.
// Read the snapshot on its own because the first gate runs before the checkpoint exists.
export async function designFacts(jobs: JobStore, job: Job): Promise<Record<string, boolean>> {
  const snapshot = await readVerifiedSnapshot(jobs.dir(job.workspace, job.ticket), 'workflow').catch(() => undefined);
  return reviewedPrinciples(snapshot?.payload.design_principles).length > 0 ? { design_review_due: true } : {};
}

// A reused result cannot prove what a fresh review judged.
export const freshJudgment = (result: ReviewResult | DeliveryResult): boolean => result.reused_from === null;

async function boundReview(jobDir: string, record: AttemptRecord, attempt: string, iteration: number, snapshot: VerifiedSnapshot): Promise<ReviewResult | undefined> {
  const ref = ownReview(record, attempt, iteration);
  const result = ref === undefined ? undefined : (await readBoundResult(jobDir, ref, { evidence: true }))?.result as ReviewResult | undefined;
  return result?.step === DESIGN_REVIEW && freshJudgment(result) && publishedByReview(result, reviewedPrinciples(snapshot.payload.design_principles)) ? result : undefined;
}

// Check citations against the saved tree and its diff from the job's base.
async function judgedReview(jobDir: string, job: Job, record: AttemptRecord, attempt: string, snapshot: VerifiedSnapshot): Promise<ReviewResult | undefined> {
  const result = await boundReview(jobDir, record, attempt, job.iteration, snapshot);
  if (result === undefined || result.status === 'needs_human') {
    return result;
  }
  const citable = job.worktree === null || job.base_commit === null || record.design_tree === undefined ? undefined
    : await citablePaths(job.worktree, job.base_commit, record.design_tree).catch(() => undefined);
  return citable !== undefined && citesOnly(result.findings, citable) ? result : undefined;
}

// Only the runner that launched the reviewer can bind the result its session published.
async function publishedReview(jobs: JobStore, job: Job, attempt: string, record: AttemptRecord, snapshot: VerifiedSnapshot): Promise<StepOutcome | undefined> {
  const result = await judgedReview(jobs.dir(job.workspace, job.ticket), job, record, attempt, snapshot);
  return result === undefined ? undefined : { status: result.status, findings: [...result.findings], attempt };
}

// After hooks cannot use a result from another attempt or a staged result with a different binding.
function foreignBinding({ attempts, hook_results: staged }: WorkflowCheckpointV1, attempt: string, iteration: number): boolean {
  const record = attempts[attempt]!;
  return (record.resultRef !== undefined && ownReview(record, attempt, iteration) === undefined) || (staged?.[attempt] !== undefined && canonical(staged[attempt].ref) !== canonical(record.resultRef ?? null));
}

export async function foreignReview(store: WorkflowCheckpointStore, job: Job, checkpoint: WorkflowCheckpointV1, attempt: string): Promise<boolean> {
  const payload = (await store.snapshot())?.payload;
  const record = checkpoint.attempts[attempt];
  return payload !== undefined && record !== undefined && stepHandler(payload.workflow, record.stepId) === DESIGN_REVIEW && reviewedPrinciples(payload.design_principles).length > 0 && foreignBinding(checkpoint, attempt, job.iteration);
}

// A missing binding lets the gate launch a review. A foreign binding yields no judgment.
// Resume after hooks from the scrubbed original. Recheck its publication for proof.
export async function reviewAtCursor(ports: WorkflowPorts, job: Job): Promise<StepOutcome | undefined> {
  const { snapshot, checkpoint } = await validateRecovery(ports, job);
  const attempt = checkpoint?.position.attempt ?? null;
  if (attempt === null || reviewedPrinciples(snapshot.payload.design_principles).length === 0) {
    return undefined;
  }
  const record = checkpoint!.attempts[attempt]!;
  if (record.resultRef === undefined) {
    return { status: 'needs_human', wait: true };
  }
  if (foreignBinding(checkpoint!, attempt, job.iteration)) {
    return { status: 'needs_human' };
  }
  const staged = checkpoint!.hook_results?.[attempt]?.original;
  return staged !== undefined ? { status: staged.status as StepOutcome['status'], findings: [...staged.findings], attempt }
    : (await publishedReview(ports.store.jobs, job, attempt, record, snapshot)) ?? { status: 'needs_human' };
}

// Call under the operation lock. The published review and the result after hooks must both pass,
// and the worktree must match the tree saved before launch.
// A null tree means no tree was recorded before launch.
export async function designProofOf(ports: WorkflowPorts, job: Job, store: WorkflowCheckpointStore, attempt: string, effective: WorkflowResult): Promise<DesignProofV1 | undefined> {
  const snapshot = await store.snapshot();
  const record = (await store.load())?.attempts[attempt];
  if (snapshot === undefined || record === undefined || stepHandler(snapshot.payload.workflow, record.stepId) !== DESIGN_REVIEW || reviewedPrinciples(snapshot.payload.design_principles).length === 0) {
    return undefined;
  }
  const original = await judgedReview(store.jobDir, job, record, attempt, snapshot);
  const tree = record.design_tree;
  const judged = original !== undefined && tree !== undefined && (await lockedTree(ports, job)) === tree;
  const outcome = judged && effective.status === 'pass' && original.status === 'pass' ? 'pass' : judged && effective.status === 'findings' ? 'findings' : 'unavailable';
  return {
    version: 1, workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, snapshot_digest: snapshot.digest,
    iteration: job.iteration, step: record.stepId, attempt, tree: tree ?? null, result: ownReview(record, attempt, job.iteration) ?? null, outcome,
  };
}

async function iterationTree(jobs: JobStore, job: Job, treeOf: (cwd: string, base: string) => Promise<string>): Promise<string | undefined> {
  const meta = await jobs.readMeta(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  if (job.worktree === null || meta?.iteration !== job.iteration || typeof meta.commit_tree !== 'string' || typeof meta.base_commit !== 'string') {
    return undefined;
  }
  const tree = await treeOf(job.worktree, meta.base_commit).catch(() => undefined);
  return tree === meta.commit_tree ? tree : undefined;
}
const lockedTree = (ports: WorkflowPorts, job: Job): Promise<string | undefined> =>
  iterationTree(ports.store.jobs, job, (cwd, base) => ports.locks.gitLocked(job.workspace, () => worktreeTree(cwd, base)));

function holdMessage(proof: Pick<DesignProofV1, 'iteration' | 'outcome'>, result: WorkflowResult | undefined): string {
  const finding = result?.findings.find((each) => each.severity !== 'advice')?.text ?? '';
  const words = finding === '' ? '.' : `: ${finding.trim().replace(/([^.!?])$/, '$1.')}`;
  return proof.outcome === 'findings' ? `The design review of iteration ${proof.iteration} has findings${words}` : `The design review of iteration ${proof.iteration} gave no usable proof${words}`;
}

// This hold takes precedence over workflow edges when a completed design proof did not pass.
export function reviewHold(checkpoint: WorkflowCheckpointV1, attempt: string | null): { decision: Extract<WorkflowDecision, { kind: 'needs_human' }>; classic: ClassicPair } | undefined {
  const record = attempt === null ? undefined : checkpoint.attempts[attempt];
  const proof = record?.design_proof;
  if (record === undefined || proof === undefined || proof.outcome === 'pass') {
    return undefined;
  }
  const result = checkpoint.results[record.stepId];
  const error = held(holdMessage(proof, result?.attempt === attempt ? result : undefined));
  const source = { ...positionOf(checkpoint), stepId: record.stepId, attempt };
  return { decision: { source, findings: [], iterationDelta: 0, kind: 'needs_human', at: record.stepId, reason: { code: 'result_needs_human' } }, classic: { code: error.code, message: error.message } };
}

// Apply the hold decision before publishing the stop so pickup can finish the publication.
async function publishReviewHold(ports: WorkflowPorts, job: Job, store: WorkflowCheckpointStore, checkpoint: WorkflowCheckpointV1): Promise<boolean> {
  const hold = reviewHold(checkpoint, checkpoint.position.attempt);
  if (hold === undefined) {
    return false;
  }
  const id = `result:${checkpoint.position.attempt}`;
  if (!checkpoint.decisions.applied.includes(id)) {
    await (checkpoint.decisions.pending?.id === id ? undefined : store.stageDecision(id, hold.decision));
    await store.applyDecision(id);
  }
  const core = ports.store;
  await core.transition({ ...job, workflow_decision: id }, 'needs_human', 'mr_turn_end', hold.classic);
  return true;
}

// Replay the MR text gate only when a passing review's decision has not been applied.
export async function pickUpReview(ports: WorkflowPorts, job: Job, { snapshot, store, checkpoint }: Recovery, replay: ((job: Job) => Promise<void>) | undefined): Promise<boolean> {
  const attempt = checkpoint?.position.attempt ?? null;
  const record = attempt === null ? undefined : checkpoint!.attempts[attempt];
  if (job.state !== 'preparing_mr' || record?.disposition !== 'completed' || stepHandler(snapshot.payload.workflow, record.stepId) !== DESIGN_REVIEW) {
    return false;
  }
  if (await publishReviewHold(ports, job, store, checkpoint!)) {
    return true;
  }
  if (record.design_proof === undefined || replay === undefined || checkpoint!.decisions.applied.includes(`result:${attempt}`)) {
    return false;
  }
  await replay(job);
  return true;
}

const iterationReadable = (jobs: JobStore, job: Job): Promise<boolean> => jobs.readMeta(job.workspace, job.ticket, job.iteration).then((meta) => meta?.iteration === job.iteration, () => false);

// Unreadable metadata returns undefined for a run that needs proof, deferring to its proof hold.
// For other runs the read error fails MR preparation.
export async function reviewedTreeOf(jobs: JobStore, job: Job): Promise<string | undefined> {
  try {
    return (await jobs.readMeta(job.workspace, job.ticket, job.iteration)).commit_tree;
  } catch (error) {
    if (await needsProof(jobs, job)) {
      return undefined;
    }
    throw error;
  }
}

// Call under the operation lock in the runner while the job is preparing_mr.
// Resume any staged after hooks from their original result before settling the attempt.
async function settleUnavailable(ports: WorkflowPorts, job: Job, store: WorkflowCheckpointStore, workflow: EffectiveWorkflow, { position, hook_results: staged }: WorkflowCheckpointV1): Promise<void> {
  const attempt = position.attempt!;
  const plain: WorkflowResult = staged?.[attempt]?.original ?? { stepId: position.stepId, attempt, status: 'needs_human', findings: [] };
  const done = await completeHooked(ports, job, store, attempt, plain, true, async (hooked) => store.completeAttempt(hooked.result, await stepUsage(ports.store.jobs, job, store, workflow, attempt, 'mr_text'), completion(hooked)));
  if (done.kind !== 'done' || done.failed) {
    await publishHalted(ports, job, done);
    return;
  }
  await publishReviewHold(ports, job, store, done.checkpoint);
}

// Call under the operation lock. If iteration metadata is unreadable, try to settle the attempt.
// True tells pickup to stop here, even if an after hook prevented settlement.
export async function settledOrRenewed(ports: WorkflowPorts, job: Job, store: WorkflowCheckpointStore, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1): Promise<boolean> {
  if (!(await iterationReadable(ports.store.jobs, job))) {
    await settleUnavailable(ports, job, store, workflow, checkpoint);
    return true;
  }
  await renewReview(job, store, workflow, checkpoint);
  return false;
}

// Call under the operation lock. An unbound publication is judged again on a new attempt.
// Interrupted sessions cost an unknown amount. Attempts that never started cost zero.
async function renewReview(job: Job, store: WorkflowCheckpointStore, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1): Promise<WorkflowCheckpointV1> {
  const attempt = checkpoint.position.attempt!;
  const record = checkpoint.attempts[attempt]!;
  if (record.disposition === 'active' && record.resultRef !== undefined) {
    return checkpoint;
  }
  const neverRan = record.admitted_at === undefined || workflowSandboxStop(job.error);
  const interrupted = record.disposition === 'active' ? await store.interruptAttempt(attempt, neverRan ? { claude: 0 } : {}) : checkpoint;
  return store.beginAttempt(positionOf(interrupted), new Date().toISOString(), usageKeysOf(workflow, checkpoint.position.stepId));
}

// A held review may have an interrupted attempt if a Retry was cut off.
async function heldReview(ports: WorkflowPorts, job: Job): Promise<(Recovery & { checkpoint: WorkflowCheckpointV1 }) | undefined> {
  if (!atHeldStep(job) || job.mr_conflict_turn === true || job.worktree === null || job.prepared_commit !== null) {
    return undefined;
  }
  const recovery = await validateRecovery(ports, job).catch(() => undefined);
  const checkpoint = recovery?.checkpoint;
  const attempt = checkpoint?.position.attempt ?? null;
  const at = checkpoint !== undefined && attempt !== null && ['active', 'interrupted'].includes(checkpoint.attempts[attempt]?.disposition ?? '')
    && stepHandler(recovery!.snapshot.payload.workflow, checkpoint.position.stepId) === DESIGN_REVIEW;
  return at ? { ...recovery!, checkpoint } : undefined;
}

export const atHeldReview = async (ports: WorkflowPorts, job: Job): Promise<boolean> => (await heldReview(ports, job)) !== undefined;

// Call under the operation lock.
export async function resumeHeldReview(ports: WorkflowPorts, job: Job, replay: (job: Job) => Promise<void>): Promise<Pick<Job, 'state' | 'iteration' | 'branch'> | undefined> {
  const recovery = await heldReview(ports, job);
  if (recovery === undefined) {
    return undefined;
  }
  const { workflow } = recovery.snapshot.payload;
  const readable = await iterationReadable(ports.store.jobs, job);
  // When metadata is unreadable, settlement still needs an active attempt.
  const settles = !readable && recovery.checkpoint.attempts[recovery.checkpoint.position.attempt!]!.disposition === 'active';
  const checkpoint = settles ? recovery.checkpoint : await renewReview(job, recovery.store, workflow, recovery.checkpoint);
  const core = ports.store;
  const resumed = await core.transition(job, 'preparing_mr', 'prepare_mr', undefined, undefined, { by: { command: 'retry', actor: 'unknown' } });
  await (readable ? replay(resumed) : settleUnavailable(ports, resumed, recovery.store, workflow, checkpoint));
  const { state, iteration, branch } = await core.job(job.workspace, job.ticket);
  return { state, iteration, branch };
}

// Replay Retry through the same held Design review route as a live answer.
export function heldReviewReplay(ports: WorkflowPorts, route: AnswerRoute | undefined, replay: ((job: Job) => Promise<void>) | undefined): AnswerRoute | undefined {
  return route === undefined || replay === undefined ? route
    : async (job, key, kind) => (kind === 'retry' ? await ports.locks.locked(() => resumeHeldReview(ports, job, replay)) : undefined) ?? route(job, key, kind);
}

type Proof = { kind: 'none' } | { kind: 'held'; error: FactoryError } | { kind: 'proved'; tree: string; snapshot: VerifiedSnapshot; checkpoint: WorkflowCheckpointV1 };

async function currentProof(jobs: JobStore, job: Job, moving = false): Promise<Proof> {
  const { required, records } = await policyOf(jobs, job);
  if (!required) {
    return { kind: 'none' };
  }
  const missing = (why: string): Proof => ({ kind: 'held', error: held(`Iteration ${job.iteration} has no usable design proof: ${why}.`) });
  if (records === undefined) {
    return missing('the run\'s workflow records cannot be read');
  }
  const { snapshot, checkpoint } = records;
  const attempts = Object.entries(checkpoint.attempts).filter(([, record]) => stepHandler(snapshot.payload.workflow, record.stepId) === DESIGN_REVIEW);
  const [attempt, record] = attempts.at(-1) ?? [];
  const proof = record?.disposition === 'completed' ? record.design_proof : undefined;
  if (attempt === undefined || proof === undefined || proof.iteration !== job.iteration) {
    return missing('no design review of it completed');
  }
  if (proof.outcome !== 'pass') {
    const effective = checkpoint.results[proof.step]?.attempt === attempt ? checkpoint.results[proof.step] : undefined;
    return { kind: 'held', error: held(holdMessage(proof, effective)) };
  }
  if (!standing(checkpoint.results[proof.step], attempt, moving)) {
    return missing('the design review\'s effective result is not its pass');
  }
  // Checkpoint validation requires the proof's result reference to match the attempt's binding.
  const published = await boundReview(jobs.dir(job.workspace, job.ticket), record!, attempt, job.iteration, snapshot);
  if (published?.status !== 'pass') {
    return missing('the design review\'s published result cannot be read back');
  }
  const meta = await jobs.readMeta(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  if (proof.tree === null || meta?.iteration !== job.iteration || meta.commit_tree !== proof.tree) {
    return missing('the design review judged another tree');
  }
  return { kind: 'proved', tree: proof.tree, snapshot, checkpoint };
}

// Hold the workspace Git lock through commit and any undo. Only move the job's branch
// from its verified tip so a user's commit cannot be overwritten.
// A rebase that changes the reviewed tree holds delivery and records its exact tip for Restart.
export async function provedCommit(jobs: JobStore, job: Job, cwd: string, commit: (own?: OwnCommits) => Promise<Prepared>, target?: string): Promise<{ prepared: Prepared; proved?: { oid: string; undo: () => Promise<void> } }> {
  const proof = await currentProof(jobs, job);
  if (proof.kind === 'none') {
    return { prepared: await commit() };
  }
  const failed = (error: FactoryError): { prepared: Prepared } => ({ prepared: { kind: 'failed', failure: { code: error.code, message: error.message } } });
  if (proof.kind === 'held') {
    return failed(proof.error);
  }
  const jobDir = jobs.dir(job.workspace, job.ticket);
  const judged = (await iterationTree(jobs, { ...job, worktree: cwd }, worktreeTree)) === proof.tree;
  const start = await ownStart(cwd, job, proof.checkpoint, jobDir);
  if (start === undefined) {
    return failed(held(`The worktree is not on ${job.branch} at a commit the factory left there, so nothing was committed or changed.`));
  }
  if (!judged) {
    await keepBranchTip(jobs, job, cwd, await recordedCommits(jobDir));
    return failed(held(`The worktree is not the tree the design review of iteration ${job.iteration} passed.`));
  }
  // Undo returns to the uncommitted change's base, or the starting tip during landing recovery.
  const before = job.landing_recovery === undefined && job.base_commit !== null ? job.base_commit : start;
  const { done: prepared, made } = await withMade(jobDir, () => commit(ownCommits(jobDir, cwd, job.branch, start)));
  // The target can be the result if rebase drops a change it already contains.
  const oid = prepared.kind === 'ready' ? await leftAtHead(cwd, job, made, target) : undefined;
  if (oid === undefined) {
    // A stopped rebase can leave the factory's commit on the branch after aborting the rebase.
    await keepBranchTip(jobs, job, cwd, made);
    return prepared.kind === 'ready' || (prepared.kind === 'failed' && (await strayed(cwd, job, [before, start, ...made]))) ? failed(changedBranch(job)) : { prepared };
  }
  if ((await oidOf(cwd, `${oid}^{tree}`)) !== proof.tree) {
    await keepBranchTip(jobs, job, cwd, [oid]);
    return failed(held(`The rebase onto the target changed the tree the design review of iteration ${job.iteration} passed.`));
  }
  return { prepared, proved: { oid, undo: () => undoCommit(jobs, job, cwd, oid, before) } };
}

// Hold the same Git lock as the commit. Undo moves only the branch ref, preserving staged edits
// and worktree files. If the checkout changed or undo fails, log it and try to record the exact
// factory commit for Restart. Never throws.
async function undoCommit(jobs: JobStore, job: Job, cwd: string, made: string, before: string): Promise<void> {
  const failure = await (async (): Promise<string | undefined> => {
    if (!(await untouched(cwd, job, made))) {
      return 'the branch or the worktree is not as the commit left it, and nothing of it was changed';
    }
    const args = ['update-ref', '-m', 'reset: the refused commit', `refs/heads/${job.branch}`, before, made];
    const done = await runGit(cwd, args);
    return done.code === 0 ? undefined : gitFailure(args, done);
  })().catch((error: unknown) => (error as Error).message);
  if (failure !== undefined) {
    console.error(`${job.workspace}/${job.ticket}: the refused commit could not be taken back: ${failure}`);
    await keepBranchTip(jobs, job, cwd, [made]);
  }
}

const changedBranch = (job: Job): FactoryError => held(`The branch ${job.branch} does not hold the commit the factory made of iteration ${job.iteration}, so the commit there was left as it is.`);

// Under the Git lock, record only a tip the factory made, so Restart can recognize it.
// If recording fails, log it. Restart has no record here to prove the tip belongs to the factory.
async function keepBranchTip(jobs: JobStore, job: Job, cwd: string, made: readonly string[]): Promise<void> {
  try {
    const oid = await branchTip(cwd, job);
    if (oid === undefined || !made.includes(oid) || oid === job.base_commit || job.landing_recovery !== undefined || !(await needsProof(jobs, job))) {
      return;
    }
    await storeOf(jobs, job).amend((next) => next.branch_tip !== oid && (next.branch_tip = oid, true));
  } catch (error) {
    console.error(error);
  }
}

// Treat the tip as Restart's base only if the checkpoint records it as the factory's own.
// The job's prepared commit can change with the branch and is insufficient proof of ownership.
export async function restartedFrom(jobs: JobStore, job: Job, checkout: string): Promise<Job> {
  const tip = designHold(job) ? await branchTip(checkout, job) : undefined;
  const checkpoint = tip === undefined ? undefined : await storeOf(jobs, job).load().catch(() => undefined);
  return tip !== undefined && [checkpoint?.delivered_commit?.oid, checkpoint?.branch_tip].includes(tip) ? { ...job, base_commit: tip } : job;
}

// Call under the operation lock. Bind the commit before publishing its passing result.
// Delivery refuses a binding whose result is missing, for example after a crash between writes.
// A failed binding returns the error for a design proof hold.
export async function bindCommit(jobs: JobStore, job: Job, passed: DeliveryResult, oid: string): Promise<ClassicPair | undefined> {
  try {
    const { attempt, iteration } = passed;
    const result = { attempt, path: canonicalResultPath('commit', iteration, attempt)!, step: 'commit' as const, iteration, sha256: createHash('sha256').update(`${JSON.stringify(passed, null, 2)}\n`).digest('hex') };
    await storeOf(jobs, job).amend((next) => {
      next.delivered_commit = { result, oid };
      return true;
    });
    return undefined;
  } catch (error) {
    console.error(error);
    return unboundCommit(job);
  }
}

export function unboundCommit(job: Job): ClassicPair {
  const { code, message } = held(`The commit of iteration ${job.iteration} could not be recorded beside its design proof.`);
  return { code, message };
}

// A part's open move can clear step results. During the move, fall back to the attempt record.
const standing = (result: WorkflowCheckpointV1['results'][string] | undefined, attempt: string, moving: boolean): boolean =>
  (result === undefined ? moving : result.attempt === attempt && result.status === 'pass');

// At the end of MR preparation, the Commit attempt at the cursor may be active.
// A saved delivery marked classic can lack a Commit attempt in the checkpoint.
function ownCommit(snapshot: VerifiedSnapshot, checkpoint: WorkflowCheckpointV1, delivered: DeliveredCommit, completing: boolean, moving: boolean): boolean {
  const { attempt } = delivered.result;
  const record = Object.hasOwn(checkpoint.attempts, attempt) ? checkpoint.attempts[attempt]! : undefined;
  if (record === undefined) {
    return delivered.classic === true;
  }
  if (stepHandler(snapshot.payload.workflow, record.stepId) !== 'commit') {
    return false;
  }
  if (record.disposition === 'active') {
    return completing && checkpoint.position.attempt === attempt;
  }
  return record.disposition === 'completed' && canonical(record.resultRef) === canonical(delivered.result) && standing(checkpoint.results[record.stepId], attempt, moving);
}

// The cwd may be either a worktree or the repository checkout.
// Use completing before the Commit gate and moving when an open move has cleared step results.
export async function deliveryRefusal(jobs: JobStore, job: Job, target: string, cwd: string, completing = false, moving = false): Promise<FactoryError | undefined> {
  const proof = await currentProof(jobs, job, moving);
  if (proof.kind !== 'proved') {
    return proof.kind === 'held' ? proof.error : undefined;
  }
  const delivered = proof.checkpoint.delivered_commit;
  const result = delivered?.result.iteration !== job.iteration ? undefined : (await readBoundResult(jobs.dir(job.workspace, job.ticket), delivered.result, { evidence: true }))?.result;
  if (delivered === undefined || result?.status !== 'pass' || !ownCommit(proof.snapshot, proof.checkpoint, delivered, completing, moving)) {
    return held(`Iteration ${job.iteration} has no proved commit to deliver.`);
  }
  if (delivered.oid !== job.prepared_commit || target !== delivered.oid) {
    return held(`The commit to deliver (${target.slice(0, 12)}) is not the one made from the tree the design review of iteration ${job.iteration} passed (${delivered.oid.slice(0, 12)}).`);
  }
  return (await oidOf(cwd, `${target}^{tree}`)) === proof.tree ? undefined : held(`The commit to deliver (${target.slice(0, 12)}) does not hold the tree the design review of iteration ${job.iteration} passed.`);
}

export async function checkDelivered(jobs: JobStore, job: Job, target: string, cwd: string, moving = false): Promise<void> {
  const refusal = await deliveryRefusal(jobs, job, target, cwd, false, moving);
  if (refusal !== undefined) throw refusal;
}

// Check the branch tip under the Git lock so a replacement commit is refused.
// For a handed-over job use its saved commit because the branch is at its base.
// Return 'missing' when there is no commit to check and no proof is required.
export async function checkBranchCommit(jobs: JobStore, job: Job, checkout: string, moving = false): Promise<string> {
  const tip = (job.state === 'handed_over' ? job.handover?.saved : await branchTip(checkout, job)) ?? 'missing';
  await checkDelivered(jobs, job, tip, checkout, moving);
  return tip;
}

// The caller holds the Git lock from making the replacement commit through binding it.
export async function rebindCommit(jobs: JobStore, job: Job, from: string, oid: string, cwd: string): Promise<void> {
  const proof = await currentProof(jobs, job);
  if (proof.kind === 'none') {
    return;
  }
  if (proof.kind === 'held') {
    throw proof.error;
  }
  if ((await oidOf(cwd, `${oid}^{tree}`)) !== proof.tree) {
    throw unmoved(job, oid);
  }
  await moveBinding(jobs, job, from, oid);
}
const unmoved = (job: Job, oid: string): FactoryError => held(`The design proof of iteration ${job.iteration} could not follow to the commit ${oid.slice(0, 12)}.`);

// Call under the operation lock. The function acquires the runner lock for the write unless
// this process already holds it.
export async function moveBinding(jobs: JobStore, job: Job, from: string, oid: string): Promise<void> {
  const bound = async (): Promise<string | undefined> => (await storeOf(jobs, job).load())?.delivered_commit?.oid;
  if ((await bound()) === oid) {
    return;
  }
  const work = async (): Promise<void> => {
    await storeOf(jobs, job).amend((next) => next.delivered_commit?.oid === from && (next.delivered_commit.oid = oid, true));
    if ((await bound()) !== oid) {
      throw unmoved(job, oid);
    }
  };
  const lock = lockPath(jobs.dir(job.workspace, job.ticket));
  if ((await liveOwner(lock)) === process.pid) {
    await work();
    return;
  }
  const taken = await tryLock(lock);
  if ('owner' in taken) {
    throw new FactoryError('runner_active', `The runner of ${job.workspace}/${job.ticket} is running a request; wait for the job to wait for you again.`);
  }
  try {
    await work();
  } finally {
    await taken.held.release();
  }
}

// Start and finish under the operation lock. The reviewer runs outside it.
export class DesignReviewStep {
  readonly #ports: VisualStepPorts;
  readonly #store: VisualStepPorts['store'];

  constructor(ports: VisualStepPorts) {
    this.#ports = ports;
    this.#store = ports.store;
  }

  #workflowPorts(): WorkflowPorts {
    return { store: this.#store, locks: this.#ports.locks, settings: this.#ports.settings };
  }

  // The running review is registered so Abort, Pause and runner shutdown can cancel it.
  async start(job: Job, attempt: DeliveryAttempt, next: (job: Job) => Promise<void>, stopped: () => Promise<void>): Promise<void> {
    const { runner, stop, sessions } = this.#ports;
    runner.runnerJob();
    if (stop.isStopping()) {
      throw new FactoryError('runner_stopping', 'The runner of the job is stopping; no design review starts.');
    }
    if (!(await admittedLaunch(this.#workflowPorts(), job, DESIGN_REVIEW))) {
      return stopped();
    }
    const key = `${job.workspace}/${job.ticket}`;
    sessions.reviews.get(key)?.controller.abort();
    const running: RunningReview = { reviewer: VISUAL_RUNNER, iteration: job.iteration, controller: new AbortController() };
    // Save the tree before the reviewer starts so its judgment can prove only that tree.
    const ports = this.#workflowPorts();
    const tree = await lockedTree(ports, job);
    if (tree !== undefined) {
      await (await checkpointStore(ports, job)).amend((next) => (activeAttempt(next, attempt.id).design_tree = tree, true));
    }
    sessions.reviews.set(key, running);
    runPrincipleReview(ports, job, { signal: running.controller.signal, tree: tree ?? null })
      .then((end) => this.#ports.locks.locked(() => this.#ended(job, attempt, running, end, next, stopped)))
      .catch((error: unknown) => console.error(error));
  }

  // A returned job with undefined recovery is still this review's job and must be stopped
  // because its recovery data is missing or unreadable.
  async #current(started: Job, attempt: string, running: RunningReview): Promise<{ job: Job; recovery: Recovery | undefined } | undefined> {
    const { sessions } = this.#ports;
    const key = `${started.workspace}/${started.ticket}`;
    if (sessions.reviews.get(key) !== running) {
      return undefined;
    }
    sessions.reviews.delete(key);
    const job = await this.#store.jobs.read(started.workspace, started.ticket);
    if (running.controller.signal.aborted || job === undefined || job.created_at !== started.created_at || job.state !== 'preparing_mr' || job.iteration !== started.iteration || job.mr_attempts !== started.mr_attempts) {
      return undefined;
    }
    const recovery = await validateRecovery(this.#workflowPorts(), job).catch((error: unknown) => void console.error(error));
    const checkpoint = recovery?.checkpoint;
    if (recovery === undefined || checkpoint === undefined) {
      return { job, recovery: undefined };
    }
    return checkpoint.position.attempt === attempt && checkpoint.attempts[attempt]?.disposition === 'active' ? { job, recovery } : undefined;
  }

  // Bind the reviewer session's exact publication reference so replacement bytes cannot count.
  // With no usable publication or iteration metadata, complete the attempt without proof.
  async #ended(started: Job, attempt: DeliveryAttempt, running: RunningReview, end: PrincipleReviewEnd, next: (job: Job) => Promise<void>, stopped: () => Promise<void>): Promise<void> {
    const current = await this.#current(started, attempt.id, running);
    if (current === undefined) {
      return;
    }
    const { job, recovery } = current;
    try {
      if (recovery === undefined) {
        await stopInvalidRecovery(this.#workflowPorts(), job);
        await stopped();
        return;
      }
      const error = end.status === 'held' ? await heldError(this.#workflowPorts(), job, end.hold) : undefined;
      if (error !== undefined) {
        await this.#store.transition(job, 'needs_human', 'mr_turn_end', error);
      } else {
        const { store, snapshot } = recovery;
        const ref = 'ref' in end ? end.ref : undefined;
        const checkpoint = ref === undefined ? recovery.checkpoint! : await store.bindResult(attempt.id, { adapterAttempt: attempt.id, resultRef: ref });
        if (ref !== undefined && (await publishedReview(this.#store.jobs, job, attempt.id, checkpoint.attempts[attempt.id]!, snapshot)) !== undefined && (await iterationReadable(this.#store.jobs, job))) {
          await next(job);
          return;
        }
        await settleUnavailable(this.#workflowPorts(), job, store, snapshot.payload.workflow, checkpoint);
      }
      await stopped();
    } catch (error) {
      console.error(error);
      await stopped().catch((failure: unknown) => console.error(failure));
      const latest = await this.#store.jobs.read(job.workspace, job.ticket);
      if (latest?.state === 'preparing_mr' && latest.created_at === job.created_at) {
        await this.#store.transition(latest, 'needs_human', 'mr_turn_end', { code: 'mr_failed', message: `MR preparation failed inside the factory: ${(error as Error).message}`.slice(0, 1000) });
      }
    }
  }
}
