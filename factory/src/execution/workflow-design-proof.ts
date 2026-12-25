// The design proof of a delivery (ADR 0006, "Principles and proof"): a run whose frozen policy has an
// unwaived review principle delivers only the exact tree its fresh Design review passed.
//
// The tree to judge is kept on the review's checkpoint attempt before the reviewer runs (design_tree).
// The proof (DesignProofV1, on that attempt) is written with the attempt's completion, from the
// effective result after the step's hooks (designProofOf): a pass, findings, or unavailable for
// everything else (no judgment, no publication or a reused one, an iteration or a worktree that is not
// of the kept tree). A review without a pass follows no edge of the workflow: it is the run's hold
// (reviewHold), needs_human with design_proof_required, which takes only Restart and Abort.
//
// Delivery reads the proof again each time (currentProof). The commit runs only on the job's branch
// where the factory left it (ownStart), on a worktree of the proved tree, moves that branch alone, from
// that very commit (ownCommits), and must leave that tree at HEAD, so a rebase that brings in the
// target's changes holds, its commit left there as the factory's own (provedCommit); its OID is then kept beside the commit
// result it is bound to (bindCommit). A hand-over, a push and the end of MR preparation deliver only
// that commit (checkDelivered, checkBranchCommit); a new message (changedMr) and a move onto the
// base (provedMove) take the proof along only to the commit they make of it. A commit the factory
// left on the branch undelivered is known as its own (branch_tip), so a Restart goes on from the hold
// and still refuses the user's. A run pinned to classic is held to the same proof. A job without a
// principle to judge is asked for nothing and gains no field. Data that cannot be read is no proof,
// nor that a run needs none (policyOf).
//
// The review itself runs outside the operation lock (DesignReviewStep), as the job's running review.
import { createHash } from 'node:crypto';
import { FactoryError } from '../errors.js';
import { runGit } from '../git.js';
import { worktreeTree } from '../guard.js';
import type { Job, JobStore } from '../jobs.js';
import { gitFailure, type OwnCommits, type OwnRebase, type Prepared } from '../mr.js';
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
import { branchTip, type DeliveryAttempt, leftAtHead, oidOf, onOwnBranch, ownCommits, ownStart, recordedCommits, strayed, untouched, withMade } from './delivery-effects.js';
import { type RunningReview, VISUAL_RUNNER } from './shared.js';
import { publishBudgetWarning, stepUsage } from './workflow-budget.js';
import type { ClassicPair } from './workflow-dispatch.js';
import { stepHandler, usageKeysOf } from './workflow-dispatch-adapters.js';
import { completeHooked, completion } from './workflow-dispatch-hooks.js';
import { checkpointStore, type Recovery, stopInvalidRecovery, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import type { ReplayAdapters } from './workflow-dispatch-pickup.js';
import type { StepOutcome } from './workflow-dispatch-steps.js';
import { publishHalted } from './workflow-hook-holds.js';
import { citablePaths, citesOnly, DESIGN_REVIEW, type PrincipleReviewEnd, publishedByReview, runPrincipleReview } from './workflow-principle-review.js';
import { admittedLaunch } from './workflow-stock-launch.js';
import type { VisualStepPorts } from './workflow-visual.js';

export const DESIGN_PROOF_REQUIRED = 'design_proof_required';
const LAST_WORDS = 'Restart or abort the job.';
const held = (why: string): FactoryError => new FactoryError(DESIGN_PROOF_REQUIRED, `${why.slice(0, 900)} ${LAST_WORDS}`);

// Refuses (invalid_state) every command at the proof's hold: only Restart and Abort go on.
export function refuseDesignHold(job: Pick<Job, 'state' | 'error'>): void {
  if (designHold(job)) {
    throw new FactoryError('invalid_state', DESIGN_HOLD_REFUSAL);
  }
}

// ---------- Whether a run needs the proof ----------

const storeOf = (jobs: JobStore, job: Job): WorkflowCheckpointStore =>
  new WorkflowCheckpointStore(jobs.dir(job.workspace, job.ticket), job, READ_ONLY_SCRUB, (warning) => publishBudgetWarning(jobs, job, warning, { detach: true }));

// Whether the frozen policy of the run has a principle to judge, with its records. Only a workflow
// claim can (admission). The run's own checkpoint is what makes the snapshot its claim's: it names
// the run (workspace, ticket, created_at) and the snapshot's digest, which its load verifies. Any
// other snapshot, or either record missing or unreadable, or all of them gone, exempts nothing: a
// workflow claim always wrote them before its job.json, so the claim is unknown and the proof is
// needed. The job's copy of the Task says nothing of it either way (it follows the checkout's).
interface Policy { required: boolean; records?: { snapshot: VerifiedSnapshot; checkpoint: WorkflowCheckpointV1 } }
async function policyOf(jobs: JobStore, job: Job): Promise<Policy> {
  if (job.engine !== 'workflow') {
    return { required: false };
  }
  const checkpoint = await storeOf(jobs, job).load().catch(() => undefined);
  const snapshot = await readVerifiedSnapshot(jobs.dir(job.workspace, job.ticket), 'workflow').catch(() => undefined);
  if (snapshot !== undefined && checkpoint?.snapshot_digest === snapshot.digest) {
    return { required: reviewedPrinciples(snapshot.payload.design_principles).length > 0, records: { snapshot, checkpoint } };
  }
  return { required: true };
}
export const needsProof = async (jobs: JobStore, job: Job): Promise<boolean> => (await policyOf(jobs, job)).required;

// The fact a gate adds for the workflow's Design review: due while the frozen policy has a principle
// to judge; none otherwise, so another run's facts stay as they were. Read from the snapshot alone,
// since the first gate comes before the checkpoint; the gate stops on records that do not verify.
export async function designFacts(jobs: JobStore, job: Job): Promise<Record<string, boolean>> {
  const snapshot = job.engine === 'workflow' ? await readVerifiedSnapshot(jobs.dir(job.workspace, job.ticket), 'workflow').catch(() => undefined) : undefined;
  return reviewedPrinciples(snapshot?.payload.design_principles).length > 0 ? { design_review_due: true } : {};
}

// ---------- The review at the cursor ----------

// Whether a published result is a judgment its own attempt made: one reused from another run judged
// another tree and ran no hook, so it proves nothing (nor does the gate bind it: discoverResult).
export const freshJudgment = (result: ReviewResult | DeliveryResult): boolean => result.reused_from === null;

// The bound Design review read back, only as a fresh result this review writes for the principles the
// frozen policy asks for (publishedByReview); undefined for a binding that is not the attempt's own
// of the iteration (ownReview), however well it reads back.
async function boundReview(jobDir: string, record: AttemptRecord, attempt: string, iteration: number, snapshot: VerifiedSnapshot): Promise<ReviewResult | undefined> {
  const ref = ownReview(record, attempt, iteration);
  const result = ref === undefined ? undefined : (await readBoundResult(jobDir, ref, { evidence: true }))?.result as ReviewResult | undefined;
  return result?.step === DESIGN_REVIEW && freshJudgment(result) && publishedByReview(result, reviewedPrinciples(snapshot.payload.design_principles)) ? result : undefined;
}

// boundReview of an attempt that is not proved yet: a judgment's citations are checked too, against
// the tree recorded for the attempt and the change it makes to the job's base (citesOnly). Without
// that tree there was nothing to judge.
async function judgedReview(jobDir: string, job: Job, record: AttemptRecord, attempt: string, snapshot: VerifiedSnapshot): Promise<ReviewResult | undefined> {
  const result = await boundReview(jobDir, record, attempt, job.iteration, snapshot);
  if (result === undefined || result.status === 'needs_human') {
    return result;
  }
  const citable = job.worktree === null || job.base_commit === null || record.design_tree === undefined ? undefined
    : await citablePaths(job.worktree, job.base_commit, record.design_tree).catch(() => undefined);
  return citable !== undefined && citesOnly(result.findings, citable) ? result : undefined;
}

// The Design review bound to an attempt, read back verified; undefined while none is bound, or one
// judgedReview does not take. Only the bound one: whether another at the attempt's path is what the
// reviewer's session wrote is known to that session's runner alone (DesignReviewStep's #ended binds it).
async function publishedReview(jobs: JobStore, job: Job, attempt: string, record: AttemptRecord, snapshot: VerifiedSnapshot): Promise<StepOutcome | undefined> {
  const result = await judgedReview(jobs.dir(job.workspace, job.ticket), job, record, attempt, snapshot);
  return result === undefined ? undefined : { status: result.status, findings: [...result.findings], attempt };
}

// Whether an attempt is bound to a publication that is not its own fresh Design review of the iteration
// (ownReview), or its staged original is of another one than the bound: nothing of it is a judgment,
// and no after hook reads it.
function foreignBinding({ attempts, hook_results: staged }: WorkflowCheckpointV1, attempt: string, iteration: number): boolean {
  const record = attempts[attempt]!;
  return (record.resultRef !== undefined && ownReview(record, attempt, iteration) === undefined) || (staged?.[attempt] !== undefined && canonical(staged[attempt].ref) !== canonical(record.resultRef ?? null));
}

// foreignBinding of a completing attempt, for a Design review of a run with a principle to judge alone.
export async function foreignReview(store: WorkflowCheckpointStore, job: Job, checkpoint: WorkflowCheckpointV1, attempt: string): Promise<boolean> {
  const payload = (await store.snapshot())?.payload;
  const record = checkpoint.attempts[attempt];
  return payload !== undefined && record !== undefined && stepHandler(payload.workflow, record.stepId) === DESIGN_REVIEW && reviewedPrinciples(payload.design_principles).length > 0 && foreignBinding(checkpoint, attempt, job.iteration);
}

// What a gate at the Design review takes for its cursor's attempt: wait while no review is bound to it
// (the boundary starts it); no judgment while a foreign or reused one is (foreignBinding); the original
// its after hooks were reading when a cut stopped them (the completion checks its publication again); else
// the review bound to it, or no judgment when it does not read back. Undefined without a principle to judge.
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

// The proof a completion of the attempt writes (the file's header), from the effective result, of the
// tree recorded for the attempt before its reviewer ran (DesignReviewStep.start; null: none was),
// usable only while the iteration and the worktree are still of it; undefined for any other step and
// for a run without a principle to judge. Only under the operation lock.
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

// The tree the job's iteration was published with, while the worktree is still of that tree;
// undefined otherwise, or when either cannot be read.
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

// Why a completed review's proof is no pass, for the stop's message: its first finding, when it kept one.
function holdMessage(proof: Pick<DesignProofV1, 'iteration' | 'outcome'>, result: WorkflowResult | undefined): string {
  const finding = result?.findings.find((each) => each.severity !== 'advice')?.text ?? '';
  const words = finding === '' ? '.' : `: ${finding.trim().replace(/([^.!?])$/, '$1.')}`;
  return proof.outcome === 'findings' ? `The design review of iteration ${proof.iteration} has findings${words}` : `The design review of iteration ${proof.iteration} gave no usable proof${words}`;
}

// The hold of a completed Design review without a passing proof: the decision a gate or the pickup
// follows in place of the workflow's edges, and its stop's pair; undefined for any other attempt.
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

// The hold published for the cursor's completed review: its decision staged and applied once, then
// the job stopped; whether there was one. Only under the operation lock, in the runner.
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
  // from: preparing_mr (the callers checked it)
  await core.transition({ ...job, workflow_decision: id }, 'needs_human', 'mr_turn_end', hold.classic);
  return true;
}

// The pickup at a completed Design review (src/execution/workflow-dispatch-recovery.ts's replay,
// before its own evaluation): one without a pass publishes its hold; a pass whose decision was not
// applied yet goes on from the MR text's gate (replay), which follows it. Whether it took the job.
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

// Whether the metadata of the job's iteration reads back as its own: without it no gate can tell what
// a review judged, so the review settles as unavailable instead of going on to one.
const iterationReadable = (jobs: JobStore, job: Job): Promise<boolean> => jobs.readMeta(job.workspace, job.ticket, job.iteration).then((meta) => meta?.iteration === job.iteration, () => false);

// The tree the reviewed iteration was published with, which MR preparation's commit is checked
// against (undefined: its metadata names none). Metadata that cannot be read fails MR preparation,
// but for a run that needs a proof: its review and its commit then hold it.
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

// The cursor's active review completed without a proof (after its hooks), what it measured settled,
// and the run's hold published. The original its after hooks were reading when a cut stopped them is
// completed as it was staged: the proof is unavailable by its own checks (designProofOf). Only under
// the operation lock, in the runner; the job preparing_mr.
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

// The pickup at an active Design review: settled as unavailable when its iteration's metadata cannot
// be read (whether it was: nothing goes on then), else renewed (renewReview). Only under the
// operation lock, in the runner.
export async function settledOrRenewed(ports: WorkflowPorts, job: Job, store: WorkflowCheckpointStore, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1): Promise<boolean> {
  if (!(await iterationReadable(ports.store.jobs, job))) {
    await settleUnavailable(ports, job, store, workflow, checkpoint);
    return true;
  }
  await renewReview(job, store, workflow, checkpoint);
  return false;
}

// The cursor's review replaced by a new attempt (no failure, no counter charged) unless its result is
// bound (its session ended: the gate settles it, whatever became of its publication); one published
// and not bound is judged again. A cut-off session is of unknown cost, one never admitted or refused
// before it started costs nothing. An attempt a cut left interrupted here, or a refused admission of
// the new one, is only replaced. The checkpoint then. Only under the operation lock, in the runner.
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

// The recovery data of a job held before its Design review started (a sandbox refusal, a login): its
// review the cursor's attempt, active or left interrupted by a cut-off Retry. Undefined for another stop.
async function heldReview(ports: WorkflowPorts, job: Job): Promise<(Recovery & { checkpoint: WorkflowCheckpointV1 }) | undefined> {
  if (!atHeldStep(job) || job.engine !== 'workflow' || job.workflow_superseded !== undefined || job.mr_conflict_turn === true || job.worktree === null || job.prepared_commit !== null) {
    return undefined;
  }
  const recovery = await validateRecovery(ports, job).catch(() => undefined);
  const checkpoint = recovery?.checkpoint;
  const attempt = checkpoint?.position.attempt ?? null;
  const at = checkpoint !== undefined && checkpoint.superseded === undefined && attempt !== null && ['active', 'interrupted'].includes(checkpoint.attempts[attempt]?.disposition ?? '')
    && stepHandler(recovery!.snapshot.payload.workflow, checkpoint.position.stepId) === DESIGN_REVIEW;
  return at ? { ...recovery!, checkpoint } : undefined;
}

// Whether Go on or a Retry at the job's stop runs its held Design review again, on the workflow.
export const atHeldReview = async (ports: WorkflowPorts, job: Job): Promise<boolean> => (await heldReview(ports, job)) !== undefined;

// The held Design review run again in a new attempt, MR preparation going on from it (replay: the
// draft validated, then the gate); undefined at any other stop. Only under the job's lock.
export async function resumeHeldReview(ports: WorkflowPorts, job: Job, replay: (job: Job) => Promise<void>): Promise<Pick<Job, 'state' | 'iteration' | 'branch'> | undefined> {
  const recovery = await heldReview(ports, job);
  if (recovery === undefined) {
    return undefined;
  }
  const { workflow } = recovery.snapshot.payload;
  const readable = await iterationReadable(ports.store.jobs, job);
  // Without metadata the attempt is settled, not run again; one left interrupted needs an active one for that.
  const settles = !readable && recovery.checkpoint.attempts[recovery.checkpoint.position.attempt!]!.disposition === 'active';
  const checkpoint = settles ? recovery.checkpoint : await renewReview(job, recovery.store, workflow, recovery.checkpoint);
  const core = ports.store;
  // from: needs_human (atHeldStep)
  const resumed = await core.transition(job, 'preparing_mr', 'prepare_mr', undefined, undefined, { by: { command: 'retry', actor: 'unknown' } });
  await (readable ? replay(resumed) : settleUnavailable(ports, resumed, recovery.store, workflow, checkpoint));
  const { state, iteration, branch } = await core.job(job.workspace, job.ticket);
  return { state, iteration, branch };
}

// The replay of a consumed decision's command (the pickup's route, workflow-dispatch-pickup.ts's
// guardedReplay) with a held Design review's Retry taken as the live dispatch takes it, whoever
// answered: the review run again on the workflow (resumeHeldReview, replay), never pinned. Any other
// command goes by its route.
type ReplayRoute = NonNullable<ReplayAdapters['replayClassic']>;
export function heldReviewReplay(ports: WorkflowPorts, route: ReplayRoute | undefined, replay: ((job: Job) => Promise<void>) | undefined): ReplayRoute | undefined {
  return route === undefined || replay === undefined ? route
    : async (job, key, kind) => (kind === 'retry' ? await ports.locks.locked(() => resumeHeldReview(ports, job, replay)) : undefined) ?? route(job, key, kind);
}

// ---------- The delivery's checks ----------

type Proof = { kind: 'none' } | { kind: 'held'; error: FactoryError } | { kind: 'proved'; tree: string; snapshot: VerifiedSnapshot; checkpoint: WorkflowCheckpointV1 };

// The run's current proof, verified again (the file's header). moving: standing's.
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
  const published = await boundReview(jobs.dir(job.workspace, job.ticket), record!, attempt, job.iteration, snapshot); // proof.result is its binding (designProofCoherent)
  if (published?.status !== 'pass') {
    return missing('the design review\'s published result cannot be read back');
  }
  const meta = await jobs.readMeta(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  if (proof.tree === null || meta?.iteration !== job.iteration || meta.commit_tree !== proof.tree) {
    return missing('the design review judged another tree');
  }
  return { kind: 'proved', tree: proof.tree, snapshot, checkpoint };
}

// The commit and rebase of MR preparation under its proof: without one, on another branch or commit
// than the factory left (ownStart), or on a worktree of another tree, nothing is committed or reset; a
// commit that leaves another tree at HEAD (the target's changes rebased in) is no delivery either, and
// stays there as the factory's own (keepBranchTip). A refusal is the commit's failure with the hold's pair. proved: the
// proved commit, for bindCommit, and how it is taken back when that fails; absent for a run that needs
// no proof. commit is given the recording of the commits it makes (ownCommits), a run that needs no
// proof none; only the exact OID it made there (target: what it rebases onto) is proved, kept or taken
// back: one the branch holds instead is left alone. Only under the workspace's Git lock, undo too.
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
    await keepBranchTip(jobs, job, cwd, await recordedCommits(jobDir)); // one a crash left there: a Restart goes over it
    return failed(held(`The worktree is not the tree the design review of iteration ${job.iteration} passed.`));
  }
  // Where the branch goes back to: the base the change was uncommitted on; a pushed branch the landing recovers keeps its commits.
  const before = job.landing_recovery === undefined && job.base_commit !== null ? job.base_commit : start;
  const { done: prepared, made } = await withMade(jobDir, () => commit(ownCommits(jobDir, cwd, job.branch, start)));
  const oid = prepared.kind === 'ready' ? await leftAtHead(cwd, job, made, target) : undefined;
  if (oid === undefined) {
    await keepBranchTip(jobs, job, cwd, made); // a rebase that stopped or failed leaves the commit on the branch, also once it is aborted
    return prepared.kind === 'ready' || (prepared.kind === 'failed' && (await strayed(cwd, job, [before, start, ...made]))) ? failed(changedBranch(job)) : { prepared };
  }
  if ((await oidOf(cwd, `${oid}^{tree}`)) !== proof.tree) {
    await keepBranchTip(jobs, job, cwd, [oid]); // its files hold the target's changes too: left there, the factory's own, which a Restart goes over
    return failed(held(`The rebase onto the target changed the tree the design review of iteration ${job.iteration} passed.`));
  }
  return { prepared, proved: { oid, undo: () => undoCommit(jobs, job, cwd, oid, before) } };
}

// The factory's own commit of the judged tree (made) taken back once it could not be bound: the branch
// alone goes back to before, only from made itself, so it holds no commit that would refuse a Restart.
// The index and the worktree hold the judged change already and are never written, so an edit or a branch
// switch made meanwhile stays; a checkout found changed (untouched) keeps its branch too. The hold stands
// whatever happens here; a commit not taken back is logged, and made alone kept as the factory's
// (keepBranchTip). Never throws. Only under the Git lock made was made under.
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

// The hold of a branch that changed while the factory committed or moved it (another commit is on it, or
// the worktree left it): whatever is there now is left there.
const changedBranch = (job: Job): FactoryError => held(`The branch ${job.branch} does not hold the commit the factory made of iteration ${job.iteration}, so the commit there was left as it is.`);

// The commit the factory left on the branch without delivering it, kept as its own for a Restart
// (restartedFrom), only while the tip is one of made, the exact OIDs it made; nothing for a run that needs
// no proof, nor for a pushed branch the landing recovers. A failure is logged: the Restart then refuses
// the commit as it would the user's. Only under the Git lock the commit was made under, in the runner.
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

// The continue of a rebase conflict's resolution (go, undefined: it went through), the commit it made
// kept as the factory's: the new iteration's review may hold it. Only under the Git lock, in the runner.
export async function ownContinue<T>(jobs: JobStore, job: Job, cwd: string, go: () => Promise<T | undefined>): Promise<T | undefined> {
  const { done: failure, made } = await withMade(jobs.dir(job.workspace, job.ticket), go);
  if (failure === undefined && job.mr_conflict_turn) {
    await keepBranchTip(jobs, job, cwd, made);
  }
  return failure;
}

// The job as a Restart's branch check counts its commits: at the proof's hold a branch whose tip is
// exactly the factory's own commit, as the run's checkpoint knows it (the one bound to the proof, or
// the last one left undelivered), has none of the user's beyond it, so the check counts from there.
// The prepared commit of job.json is not enough: it may have moved with the branch to a commit made by
// hand, so without a checkpoint that names it the Restart refuses it. Any other tip or stop: the job
// as it is.
export async function restartedFrom(jobs: JobStore, job: Job, checkout: string): Promise<Job> {
  const tip = designHold(job) ? await branchTip(checkout, job) : undefined;
  const checkpoint = tip === undefined ? undefined : await storeOf(jobs, job).load().catch(() => undefined);
  return tip !== undefined && [checkpoint?.delivered_commit?.oid, checkpoint?.branch_tip].includes(tip) ? { ...job, base_commit: tip } : job;
}

// The proved commit kept beside its passing result, before that result is written (its bytes'
// SHA-256 are known): the result then says pass only of a commit that is bound, and a binding whose
// result never came is refused at delivery. An attempt the checkpoint does not hold is the classic
// fallback's, on a pinned run only. The hold when it could not be kept, since no later step could
// tell what was proved. Only under the operation lock, in the runner.
export async function bindCommit(jobs: JobStore, job: Job, passed: DeliveryResult, oid: string): Promise<ClassicPair | undefined> {
  try {
    const { attempt, iteration } = passed;
    const result = { attempt, path: canonicalResultPath('commit', iteration, attempt)!, step: 'commit' as const, iteration, sha256: createHash('sha256').update(`${JSON.stringify(passed, null, 2)}\n`).digest('hex') };
    await storeOf(jobs, job).amend((next) => {
      next.delivered_commit = { result, oid, ...(next.superseded !== undefined && !Object.hasOwn(next.attempts, attempt) ? { classic: true as const } : {}) };
      return true;
    });
    return undefined;
  } catch (error) {
    console.error(error);
    return unboundCommit(job);
  }
}

// The hold of a commit that is not kept beside its result.
export function unboundCommit(job: Job): ClassicPair {
  const { code, message } = held(`The commit of iteration ${job.iteration} could not be recorded beside its design proof.`);
  return { code, message };
}

// Whether the step's result is the attempt's pass. moving: a part's open move dropped the results of the
// delivery it takes back, so a step without one stands on its attempt's own record.
const standing = (result: WorkflowCheckpointV1['results'][string] | undefined, attempt: string, moving: boolean): boolean =>
  (result === undefined ? moving : result.attempt === attempt && result.status === 'pass');

// Whether the bound commit's attempt is one a delivery may rest on: the run's own Commit attempt,
// completed on exactly the bound result with a pass still the step's result (standing); or the classic
// fallback's, marked so. completing: only at the end of MR preparation, whose gate completes the
// attempt next: the cursor's, still active.
function ownCommit(snapshot: VerifiedSnapshot, checkpoint: WorkflowCheckpointV1, delivered: DeliveredCommit, completing: boolean, moving: boolean): boolean {
  const { attempt } = delivered.result;
  const record = Object.hasOwn(checkpoint.attempts, attempt) ? checkpoint.attempts[attempt]! : undefined;
  if (record === undefined) {
    return delivered.classic === true && checkpoint.superseded !== undefined;
  }
  if (stepHandler(snapshot.payload.workflow, record.stepId) !== 'commit') {
    return false;
  }
  if (record.disposition === 'active') {
    return completing && checkpoint.position.attempt === attempt;
  }
  return record.disposition === 'completed' && canonical(record.resultRef) === canonical(delivered.result) && standing(checkpoint.results[record.stepId], attempt, moving);
}

// The refusal of delivering target for the job (the file's header), undefined when it may go: read
// in cwd, a worktree or checkout of the repository. completing: ownCommit's; moving: standing's. Nothing
// for a run that needs no proof.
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

// deliveryRefusal, thrown.
export async function checkDelivered(jobs: JobStore, job: Job, target: string, cwd: string, moving = false): Promise<void> {
  const refusal = await deliveryRefusal(jobs, job, target, cwd, false, moving);
  if (refusal !== undefined) throw refusal;
}

// checkDelivered of the commit the job's branch holds now, not of the one its record names: a branch
// edited since is refused before anything changes. A handed-over branch sits at its base, so its
// saved commit is read. The commit checked (missing: none). Only under the Git lock.
export async function checkBranchCommit(jobs: JobStore, job: Job, checkout: string, moving = false): Promise<string> {
  const tip = (job.state === 'handed_over' ? job.handover?.saved : await branchTip(checkout, job)) ?? 'missing';
  await checkDelivered(jobs, job, tip, checkout, moving);
  return tip;
}

// The move of the job's prepared commit onto its base (move, a rebase given the branch it may move and
// the --exec that records its commit, ownCommits; target: that base) under its proof: only the proved
// commit at the tip of the job's branch, with the worktree on it, is moved, and the proof follows only
// the exact commit this rebase made of it, while it has the same tree. A move that changed the tree, or
// whose new commit could not be bound, is the move's failure with the hold's pair, its commit kept as the
// factory's (keepBranchTip). Only under the Git lock, in the runner; a run that needs no proof just moves.
type Moved = Exclude<Prepared, { kind: 'unreviewed' }>;
export async function provedMove(jobs: JobStore, job: Job, cwd: string, target: string, move: (own?: OwnRebase) => Promise<Moved>): Promise<Moved> {
  const proof = await currentProof(jobs, job);
  if (proof.kind === 'none') {
    return move();
  }
  const failed = ({ code, message }: FactoryError): Moved => ({ kind: 'failed', failure: { code, message } });
  const from = await branchTip(cwd, job);
  const refusal = await deliveryRefusal(jobs, job, from ?? 'missing', cwd);
  if (refusal !== undefined || from === undefined || !(await onOwnBranch(cwd, job)) || (await oidOf(cwd, 'HEAD^{commit}')) !== from) {
    return failed(refusal ?? held(`The worktree is not on the commit made from the tree the design review of iteration ${job.iteration} passed.`));
  }
  const jobDir = jobs.dir(job.workspace, job.ticket);
  const { done: moved, made } = await withMade(jobDir, () => move(ownCommits(jobDir, cwd, job.branch, from).rebase()));
  if (moved.kind !== 'ready') {
    return moved.kind === 'failed' && (await strayed(cwd, job, [from])) ? failed(changedBranch(job)) : moved;
  }
  const to = await leftAtHead(cwd, job, made, target);
  if (to === undefined) {
    return failed(changedBranch(job));
  }
  await rebindCommit(jobs, job, from, to, cwd).catch((error: unknown) => console.error(error));
  const unproved = await deliveryRefusal(jobs, { ...job, prepared_commit: to }, to, cwd);
  if (unproved === undefined) {
    return moved;
  }
  await keepBranchTip(jobs, job, cwd, [to]);
  const same = proof.kind === 'proved' && (await oidOf(cwd, `${to}^{tree}`)) === proof.tree;
  return failed(same ? unproved : held(`The move onto the base changed the tree the design review of iteration ${job.iteration} passed.`));
}

// The proved commit replaced by one of the same tree (a rewritten message, a move that changed no
// file), made by the caller under the Git lock it still holds: the binding follows it from the old
// OID, or this fails with nothing bound anew (the hold's error for a proof that is not usable now, a
// commit that was not the bound one or a new one of another tree). Nothing for a run that needs no proof.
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

// The binding moved from one commit to another, read back to be sure; nothing when it is there already.
// Fails when it names neither or did not move. Under the job's runner lock, taken here unless this
// process holds it (runner_active when another does). Only under the operation lock.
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

// ---------- The review's run ----------

// The Design review MR preparation starts once a gate waits for it (MrPart), as VisualStep runs the
// paired screenshots: started under the lock, run outside it, its end taken under it again.
export class DesignReviewStep {
  readonly #ports: VisualStepPorts;
  // The job store, held apart so every state change of the step is written as this.#store.transition.
  readonly #store: VisualStepPorts['store'];

  constructor(ports: VisualStepPorts) {
    this.#ports = ports;
    this.#store = ports.store;
  }

  #workflowPorts(): WorkflowPorts {
    return { store: this.#store, locks: this.#ports.locks, settings: this.#ports.settings };
  }

  // Starts the review of the attempt the gate began, once the budget admits it (a refusal publishes
  // its own stop), as the job's running review: abort, pause and the runner's stop cancel it there.
  // next: MR preparation's gate again, once the review is published; stopped: the job stopped instead.
  // Only under the lock, in the runner.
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
    // The runner's name only tells the two reviewers of a round apart from MR preparation's own runs.
    const running: RunningReview = { reviewer: VISUAL_RUNNER, iteration: job.iteration, controller: new AbortController() };
    // The tree to judge, kept on the attempt before the reviewer reads anything; none when the worktree is not the iteration's.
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

  // Whether the review is still the job's: not cancelled or replaced, the job in the same MR
  // preparation, and the attempt the checkpoint's active cursor. recovery undefined: still the job's,
  // but its recovery data was lost or cannot be read since it started.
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
    return checkpoint.superseded === undefined && checkpoint.position.attempt === attempt && checkpoint.attempts[attempt]?.disposition === 'active' ? { job, recovery } : undefined;
  }

  // The review's end: a hold from before its session started is the job's native stop. A published
  // review is bound to the attempt by the very reference its publication was read back with, so no
  // other bytes at that path are ever credited, and goes back to the gate; one without a publication,
  // whose publication was replaced since, or whose iteration's metadata cannot be read completes with
  // an unavailable proof, the run's hold; one whose recovery data is gone is the recovery's stop. Only
  // under the lock.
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
        // from: preparing_mr (the design review)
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
        // from: preparing_mr (the design review)
        await this.#store.transition(latest, 'needs_human', 'mr_turn_end', { code: 'mr_failed', message: `MR preparation failed inside the factory: ${(error as Error).message}`.slice(0, 1000) });
      }
    }
  }
}
