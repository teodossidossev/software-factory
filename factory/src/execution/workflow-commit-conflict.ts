// A proved rebase conflict at a workflow run's Commit, resolved on the workflow engine (ADR 0006,
// "Snapshot and restart": the delivery exception's conflict part). Classic runs and a pinned run keep
// the classic conflict turn, and every other delivery outcome its own path. A workflow without the stock
// Say routes of a conflict is resolved here too: a message at its stop enters an Implementer step
// (workflow-command.ts's enter). A change that no reviewer has seen, published at Commit as the next
// iteration, goes back to the review round the same way (enterReview).
//
// Entry (enterCommitConflict, from MrPart.mrIdle before the delivery gate): a workflow run whose
// snapshot does not verify stops at workflow_recovery_invalid; otherwise the proof is an
// in-progress rebase with unmerged files, the cursor at Commit with its attempt active and that
// attempt's verified delivery result needs_human with reason rebase conflict. The result is bound to
// the attempt, which stays active at the cursor with its workflow result pending. Under the operation
// lock commit-conflict.json is written atomically in the job's folder (the rollback record: the run,
// the snapshot's digest, the commit attempt, the source iteration, Git's original head while the
// rebase is stopped, read from the active rebase backend with its tree checked against the reviewed
// iteration, the frozen target ref and commit, the conflicted files). Then one turn is admitted:
// Claude added to the attempt's expected usage and the frozen budget checked with the pending usage; a
// refusal aborts the rebase, settles Commit and publishes the budget stop. Missing or mismatched proof
// stops at workflow_recovery_invalid. The turn itself is stamped at its dequeue (src/turn-admission.ts),
// after liveConflict checks the record against the job and its checkpoint once more.
//
// The turn's end (commitConflictIdle, from MrPart.conflictIdle): the record, the job, the checkpoint,
// the bound detection and the stamp of the very turn that ended checked again (liveConflict); a turn
// its admission refused, a record that is missing (the job's conflict flag still set) or that no longer
// matches: the recovery stop below, nothing continued or published. Otherwise:
// - a successful rebase --continue publishes one new iteration against the recorded target: the
//   commit attempt completed with its bound detection result, the new iteration written, and the
//   plain decision commit-conflict-review:<attempt> staged and applied (back to the review round, no
//   counter charged, no continuation) through WorkflowSteps.conflictReview, which begins the fresh
//   review round under the budget's admission and the route check and marks the decision for the
//   job's move to awaiting_review; a review that cannot start then stops the job as MR preparation's
//   own failure does (mr_failed), the new iteration and the decision kept (reviewNotStarted);
// - a failed turn, conflict markers left or a failed continue (its resolution saved as
//   conflict-resolution.diff) abort the rebase and stop at mr_conflict, the same attempt completed
//   with its bound detection result; the stock Say routes it back to the owning Implementer step;
// - a sandbox refusal or a failed sign-in of the turn aborts the rebase and publishes its native code
//   with the conflict hold's words (Restart or Abort only: src/stops.ts's conflictHold); a typed
//   sandbox refusal from before the provider started, of this run, snapshot, iteration, Commit
//   attempt and stamped turn (the settlement's own turn), in the rebase role, is bound to the attempt
//   with those identities (turn_refusal) before it settles, and proves that the turn cost nothing; no
//   decision request is staged. A pinned skill's hold keeps its own.
// Each terminal outcome removes the record only once its review handoff or stop is durable.
//
// Pickup (conflictPickup: sf serve's under the job's runner lock, the runner's, and MR preparation's
// own failure after entry: conflictFailure, before any replay): a record left behind
// stops the job at workflow_recovery_invalid, naming the pre-rebase commit only when the record
// verifies against the run's current Commit (its attempt, bound detection, source iteration and
// target, or the review handoff it applied); the record and the worktree stay as found, the verified
// attempt's usage is settled once, and every continuation is refused while the record stays.
import { createHash } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { writeFileAtomic } from '../atomic.js';
import { readOwnBytes } from '../decision-settings.js';
import { FactoryError } from '../errors.js';
import { runGit } from '../git.js';
import type { Job } from '../jobs.js';
import { abortRebase, continueRebase, rebaseInProgress, unmergedPaths } from '../mr.js';
import { buildPatch, notificationLine } from '../patch.js';
import { readBoundResult } from '../review-result-store.js';
import type { IdleOutcome } from '../session.js';
import { conflictHoldMessage } from '../stops.js';
import { BudgetRefusal, budgetOf } from '../workflow-checkpoint-budget.js';
import { positionOf, type WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import type { AttemptRecord, WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { dispatchBudgetStop, evaluateSequential, type WorkflowDecision } from '../workflow-evaluator.js';
import { contextOf } from '../workflow-recovery.js';
import { REVIEW_ROUND_GROUP } from '../workflow-review-input.js';
import { readVerifiedSnapshot, type VerifiedSnapshot } from '../workflow-snapshot.js';
import { recordedContinue } from './delivery-effects.js';
import type { DeliveryAttempt } from './delivery-effects.js';
import { recordSandboxRefusal, sandboxStopMessage } from './agent-holds.js';
import type { Live } from './shared.js';
import { type AgentHold, SANDBOX_UNAVAILABLE, VENDOR_OF, WORKFLOW_AUTH_REFRESH_REQUIRED } from './workflow-agent-launch.js';
import { publishBudgetStop } from './workflow-budget.js';
import { ownContinue } from './workflow-design-proof.js';
import { discoverResult } from './workflow-dispatch-hooks.js';
import { isDeliveryStep, stepHandler } from './workflow-dispatch-adapters.js';
import { jobEngine, runEngine } from './workflow-dispatch.js';
import { checkpointStore, RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE, stopInvalidRecovery, stopRecovery, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { WorkflowSteps } from './workflow-dispatch-steps.js';
import { attemptSessions, identityOf, pendingOf, settleSessions, unsettled, withPending } from './workflow-sessions.js';

// The rollback record, in the job's folder.
export const CONFLICT_RECORD = 'commit-conflict.json';
// The sign-in hold's words at Commit.
export const CONFLICT_SIGN_IN = 'Sign in to the agent on this machine before restarting.';

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ATTEMPT = /^\d{8}T\d{9}Z-[0-9a-f]{8}$/;
const recordSchema = z.strictObject({
  schema_version: z.literal(1),
  workspace: z.string().min(1), ticket: z.string().min(1), created_at: z.string().min(1),
  snapshot_digest: z.string().regex(/^[0-9a-f]{64}$/),
  commit_step: z.string().min(1), commit_attempt: z.string().regex(ATTEMPT),
  source_iteration: z.int().min(1),
  pre_rebase_oid: z.string().regex(COMMIT),
  target_ref: z.string().min(1), target_oid: z.string().regex(COMMIT),
  files: z.array(z.string().min(1)).min(1),
});
export type CommitConflictV1 = z.infer<typeof recordSchema>;

// What the job's folder holds: no record, one that does not parse (or cannot be read), or a record with the SHA-256 of its bytes.
export type ReadRecord = { kind: 'none' } | { kind: 'invalid' } | Recorded;
export type Recorded = { kind: 'valid'; record: CommitConflictV1; sha256: string };

const sha256Of = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const recordBytes = (record: CommitConflictV1): Buffer => Buffer.from(`${JSON.stringify(record, null, 2)}\n`);

export async function readConflictRecord(jobDir: string): Promise<ReadRecord> {
  let bytes: Buffer | undefined;
  try {
    bytes = await readOwnBytes(join(jobDir, CONFLICT_RECORD));
  } catch { // there but not readable through no link (a link, a folder): it proves nothing
    return { kind: 'invalid' };
  }
  if (bytes === undefined) return { kind: 'none' };
  try {
    const parsed = recordSchema.safeParse(JSON.parse(bytes.toString('utf8')));
    return parsed.success ? { kind: 'valid', record: parsed.data, sha256: sha256Of(bytes) } : { kind: 'invalid' };
  } catch { // a record that is not JSON proves nothing
    return { kind: 'invalid' };
  }
}

// Whether the job's folder holds a record, whatever it holds.
export const conflictRecorded = async (jobDir: string): Promise<boolean> => (await readConflictRecord(jobDir)).kind !== 'none';

const removeRecord = (jobDir: string): Promise<void> => rm(join(jobDir, CONFLICT_RECORD), { force: true });

// Whether a job's run is on the workflow engine and not pinned.
const onWorkflow = (ports: WorkflowPorts, job: Job): boolean => job.workflow_superseded === undefined && runEngine(ports.settings.engine ?? jobEngine, job) === 'workflow';

// Where the conflict stands: the verified run's store, snapshot and checkpoint, and the commit's step and attempt.
export interface At { store: WorkflowCheckpointStore; snapshot: VerifiedSnapshot; checkpoint: WorkflowCheckpointV1; stepId: string; attempt: string }

const invalid = (): FactoryError => new FactoryError(RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE);

// The run's checkpoint with its cursor at Commit, the attempt given active (else invalid).
async function commitAt(ports: WorkflowPorts, job: Job, attempt: string | undefined): Promise<At> {
  const { store, snapshot, checkpoint } = await validateRecovery(ports, job);
  const { stepId, attempt: cursor } = checkpoint?.position ?? { stepId: '', attempt: null };
  if (checkpoint === undefined || checkpoint.superseded !== undefined || stepHandler(snapshot.payload.workflow, stepId) !== 'commit' || cursor === null || cursor !== attempt || checkpoint.attempts[cursor]?.disposition !== 'active') {
    throw invalid();
  }
  return { store, snapshot, checkpoint, stepId, attempt: cursor };
}

// Whether an attempt's bound result reads back as the commit's detection of a conflict: of that attempt and iteration, needs_human, rebase conflict.
async function detected(jobDir: string, attempt: string, bound: AttemptRecord['resultRef'], iteration: number): Promise<boolean> {
  const result = bound === undefined ? undefined : await readBoundResult(jobDir, bound).catch(() => undefined);
  return result !== undefined && result.step === 'commit' && result.attempt === attempt && result.iteration === iteration && result.status === 'needs_human' && result.reason === 'rebase conflict';
}

// The commit attempt's delivery result bound to it and read back verified (detected).
async function bindDetection(ports: WorkflowPorts, job: Job, at: At): Promise<void> {
  const jobDir = ports.store.jobs.dir(job.workspace, job.ticket);
  const found = await discoverResult(ports.store.jobs, job, jobDir, at.snapshot.payload.workflow, at.checkpoint, at.attempt, at.stepId);
  if (found === undefined) throw invalid();
  const bound = found === null ? at.checkpoint.attempts[at.attempt]!.resultRef : (await at.store.bindResult(at.attempt, found)).attempts[at.attempt]!.resultRef;
  if (!(await detected(jobDir, at.attempt, bound, job.iteration))) throw invalid();
}

// Git's original head while the rebase is stopped, from the active backend (rebase-merge, else rebase-apply), each path as Git
// resolves it for the worktree (a linked one's own Git folder): its full OID, whose tree must be the reviewed iteration's.
async function originalHead(cwd: string, reviewedTree: string | undefined): Promise<string> {
  let oid = '';
  for (const backend of ['rebase-merge', 'rebase-apply']) {
    const path = await runGit(cwd, ['rev-parse', '--git-path', `${backend}/orig-head`]); // relative to cwd, or absolute (a linked worktree's)
    const file = path.code === 0 ? path.stdout.toString('utf8').trim() : '';
    oid = file === '' ? '' : (await readFile(resolve(cwd, file), 'utf8').catch(() => '')).trim();
    if (oid !== '') break;
  }
  const tree = COMMIT.test(oid) ? await runGit(cwd, ['rev-parse', '--verify', `${oid}^{tree}`]) : undefined;
  if (tree === undefined || tree.code !== 0 || reviewedTree === undefined || tree.stdout.toString('utf8').trim() !== reviewedTree) {
    throw invalid();
  }
  return oid;
}

// What the conflict's entry needs from MR preparation: the commit's attempt, the conflicted files and the frozen target.
export interface ConflictEntryInput { attempt: DeliveryAttempt | undefined; files: string[]; targetRef: string; targetCommit: string }

// The entry (the file's header): classic, the path stays as it was; entered, the turn may be sent; stopped, the job stopped.
export async function enterCommitConflict(ports: WorkflowPorts, job: Job, cwd: string, input: ConflictEntryInput): Promise<'classic' | 'entered' | 'stopped'> {
  if (job.landing_recovery !== undefined || !onWorkflow(ports, job)) return 'classic';
  const jobDir = ports.store.jobs.dir(job.workspace, job.ticket);
  const snapshot = await readVerifiedSnapshot(jobDir, jobEngine(job)).catch(() => undefined);
  if (snapshot === undefined) {
    // A workflow run whose frozen workflow does not verify: never the classic conflict turn.
    await stopRecovery(ports, job, { code: RECOVERY_INVALID, message: RECOVERY_INVALID_MESSAGE });
    return 'stopped';
  }
  let at: At;
  let record: CommitConflictV1;
  try {
    if (!(await rebaseInProgress(cwd)) || (await unmergedPaths(cwd)).length === 0) throw invalid();
    at = await commitAt(ports, job, input.attempt?.id);
    await bindDetection(ports, job, at);
    const reviewed = (await ports.store.jobs.readMeta(job.workspace, job.ticket, job.iteration).catch(() => undefined))?.commit_tree;
    record = {
      schema_version: 1, workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, snapshot_digest: at.snapshot.digest, commit_step: at.stepId, commit_attempt: at.attempt,
      source_iteration: job.iteration, pre_rebase_oid: await originalHead(cwd, reviewed), target_ref: input.targetRef, target_oid: input.targetCommit, files: [...input.files],
    };
    if (!recordSchema.safeParse(record).success || job.target_commit !== input.targetCommit) throw invalid();
  } catch (error) {
    if (!(error instanceof FactoryError)) throw error;
    console.error(`${job.workspace}/${job.ticket}: the rebase conflict at Commit is not proved (${error.message}).`);
    await stopRecovery(ports, job, { code: RECOVERY_INVALID, message: RECOVERY_INVALID_MESSAGE });
    return 'stopped';
  }
  // One turn admitted, in one change of the checkpoint before the record is written (so a record on disk always
  // verifies against its attempt): Claude expected on the commit's attempt, the record's bytes bound to it, and the
  // frozen budget checked with the pending usage.
  const bytes = recordBytes(record);
  let refused: ReturnType<typeof dispatchBudgetStop>;
  try {
    const pending = await pendingOf(ports.store.jobs, job, (await at.store.load())!, at.snapshot.payload.workflow);
    await at.store.amend((next) => {
      const attempt = next.attempts[at.attempt];
      if (attempt?.disposition !== 'active' || next.position.attempt !== at.attempt || (attempt.conflict_record !== undefined && attempt.conflict_record.sha256 !== sha256Of(bytes))) throw invalid();
      attempt.usageKeys = attempt.usageKeys.includes('claude') ? attempt.usageKeys : [...attempt.usageKeys, 'claude'];
      attempt.conflict_record = { sha256: sha256Of(bytes) };
      refused = dispatchBudgetStop(at.snapshot.payload.workflow, withPending(next.usage, pending), budgetOf(at.snapshot));
      return true;
    });
    // Past the budget: no record, nothing to roll back but the rebase.
    if (refused === undefined) await writeFileAtomic(join(jobDir, CONFLICT_RECORD), bytes);
  } catch (error) {
    // The attempt changed under the entry, or the record could not be written: the recovery stop, the worktree kept.
    console.error(`${job.workspace}/${job.ticket}: the rebase conflict at Commit could not be entered (${(error as Error).message}).`);
    await conflictStop(ports, job, (await readConflictRecord(jobDir)).kind === 'none' ? { kind: 'missing' } : { kind: 'invalid' });
    return 'stopped';
  }
  if (refused !== undefined) {
    await ports.locks.gitLocked(job.workspace, () => abortRebase(cwd));
    await settleCommit(ports, job, at.store, at.snapshot, at.attempt);
    markDecision(ports, job, `budget:${at.attempt}`); // the budget stop's own decision, published with its state change
    await publishBudgetStop(ports, { ...job, mr_conflict_turn: false }, new BudgetRefusal(refused, at.attempt));
    return 'stopped';
  }
  return 'entered';
}

// A decision applied here published with the job's next state change (WorkflowSteps.markDecision), in place of the
// gate's mark for the move into Commit.
function markDecision(ports: WorkflowPorts, job: Job, id: string): void {
  if (ports.settings.steps instanceof WorkflowSteps) ports.settings.steps.markDecision(job, id);
}

// The record checked against the job and its checkpoint as the turn is admitted or its end consumed (else invalid):
// the run, the snapshot, the cursor at the recorded Commit attempt (active), the source iteration and the frozen
// target the job holds, the bound detection read back, Claude expected, the record's bytes the ones bound to the attempt
// at the entry (its conflicted files and pre-rebase commit as proved then); stamped: the attempt's stamp of a rebase
// turn of the next iteration at the checkpoint's workflow iteration, and of turn when given (the turn that ended).
export async function liveConflict(ports: WorkflowPorts, job: Job, read: Recorded, stamped: false | { turn: string | undefined }): Promise<At> {
  const { record } = read;
  if (record.workspace !== job.workspace || record.ticket !== job.ticket || record.created_at !== job.created_at || record.source_iteration !== job.iteration || record.target_oid !== job.target_commit) throw invalid();
  const at = await commitAt(ports, job, record.commit_attempt);
  const attempt = at.checkpoint.attempts[at.attempt]!;
  const stamp = attempt.turn_stamp;
  if (at.snapshot.digest !== record.snapshot_digest || at.stepId !== record.commit_step || !attempt.usageKeys.includes('claude') || attempt.conflict_record?.sha256 !== read.sha256
    || !(await detected(ports.store.jobs.dir(job.workspace, job.ticket), at.attempt, attempt.resultRef, record.source_iteration))) throw invalid();
  if (stamped !== false && (stamp === undefined || stamp.role !== 'rebase' || stamp.iteration !== record.source_iteration + 1 || stamp.iterations !== at.checkpoint.counters.iterations
    || stamped.turn === undefined || stamp.turn !== stamped.turn)) throw invalid();
  return at;
}

// The commit attempt settled once (the file's header): its stamped turn's usage charged once, then the
// attempt completed with its bound detection result and nothing more charged; a completed one is left as it is.
// stop: the stop its result decides at Commit staged and applied once (a Say there is a command at this position) and
// marked for the job's state change that publishes it (markDecision).
async function settleCommit(ports: WorkflowPorts, job: Job, store: WorkflowCheckpointStore, snapshot: VerifiedSnapshot, attempt: string, stop = true): Promise<WorkflowCheckpointV1> {
  const read = (await store.load())!;
  const record = read.attempts[attempt];
  if (record?.disposition === 'active') await settleTurn(ports, job, store, attempt);
  const done = record?.disposition !== 'active' ? read : await store.completeAttempt({ stepId: record.stepId, attempt, status: 'needs_human', findings: [] }, Object.fromEntries(record.usageKeys.map((key) => [key, 0])));
  const result = done.results[done.position.stepId];
  if (!stop || result?.attempt !== attempt) return done;
  const decision = evaluateSequential(snapshot.payload.workflow, positionOf(done), result, contextOf(done, Date.now(), budgetOf(snapshot)));
  const id = `result:${attempt}`;
  if (decision.kind !== 'needs_human' && !done.decisions.applied.includes(id)) return done;
  markDecision(ports, job, id);
  if (done.decisions.applied.includes(id)) return done;
  await (done.decisions.pending?.id === id ? undefined : store.stageDecision(id, decision));
  return store.applyDecision(id);
}

// An active Commit attempt's conflict turn charged once (the file's header); no change of the checkpoint when nothing is left to charge.
async function settleTurn(ports: WorkflowPorts, job: Job, store: Pick<WorkflowCheckpointStore, 'load' | 'amend'>, attempt: string): Promise<void> {
  const read = await store.load();
  const record = read?.attempts[attempt];
  if (record?.disposition !== 'active') return;
  const open = unsettled(record, (await attemptSessions(ports.store.jobs, job, 'commit', record, true, identityOf(read!, attempt))) ?? []);
  if (open.length === 0) return;
  await store.amend((next) => next.attempts[attempt]?.disposition === 'active' && settleSessions(next, next.attempts[attempt], open));
}

// What the turn's end needs from the classic parts: the iteration's publication and the review's start.
export interface ConflictIdleDeps {
  ports: WorkflowPorts;
  publish: (job: Job, live: Live, outcome: Extract<IdleOutcome, { ok: true }>, built: Awaited<ReturnType<typeof buildPatch>>, sections: string[]) => Promise<{ job: Job; changes: Parameters<typeof notificationLine>[0] }>;
  startReview: (job: Job) => Promise<void>;
}

// The turn's end (the file's header); false for a conflict the workflow does not own (the classic conflict turn).
export async function commitConflictIdle(deps: ConflictIdleDeps, job: Job, live: Live, outcome: IdleOutcome): Promise<boolean> {
  const { ports } = deps;
  const jobDir = ports.store.jobs.dir(job.workspace, job.ticket);
  const read = await readConflictRecord(jobDir);
  const refusedTurn = !outcome.ok && outcome.code === RECOVERY_INVALID;
  if (read.kind === 'none') {
    // A workflow run's conflict turn without its record (or refused at its admission): the recovery stop, nothing continued.
    if (!onWorkflow(ports, job) || (job.mr_conflict_turn !== true && !refusedTurn)) return false;
    await conflictStop(ports, job, { kind: 'missing' });
    return true;
  }
  const at = read.kind !== 'valid' || refusedTurn ? undefined : await liveConflict(ports, job, read, { turn: outcome.settled?.turn }).catch((error: unknown) => {
    if (error instanceof FactoryError) return undefined;
    throw error;
  });
  if (at === undefined || read.kind !== 'valid' || !(await rebaseInProgress(live.cwd))) {
    // A record that does not match, a turn its dequeue admission refused, not the stamped turn's end, or a rebase no longer
    // stopped (Git continued or aborted outside the factory): the recovery stop, record and worktree kept.
    await conflictStop(ports, job, read.kind === 'valid' ? await pickupProof(ports, job, read) : { kind: 'invalid' });
    return true;
  }
  const { record } = read;
  const cwd = live.cwd;
  live.mr = { targetRef: record.target_ref };
  const stop = async (error: { code: string; message: string }): Promise<boolean> => {
    const done = await settleCommit(ports, job, at.store, at.snapshot, at.attempt);
    const id = `result:${at.attempt}`;
    // from: preparing_mr (MrPart.conflictIdle); the stop's decision published with it
    await ports.store.transition({ ...job, mr_conflict_turn: false, ...(done.decisions.applied.includes(id) ? { workflow_decision: id } : {}) }, 'needs_human', 'mr_turn_end', { code: error.code, message: error.message.slice(0, 1000) });
    await removeRecord(jobDir);
    return true;
  };
  const hold = outcome.ok ? undefined : (outcome as { hold?: AgentHold }).hold;
  if (!outcome.ok) {
    await ports.locks.gitLocked(job.workspace, () => abortRebase(cwd));
    if (hold?.code === SANDBOX_UNAVAILABLE || hold?.code === WORKFLOW_AUTH_REFRESH_REQUIRED) {
      if (hold.code === SANDBOX_UNAVAILABLE) await bindRefusal(ports, job, at, hold.refusal, outcome.settled?.turn);
      return stop({ code: hold.code, message: conflictHoldMessage(hold.code === SANDBOX_UNAVAILABLE ? sandboxStopMessage(hold.refusal.reason) : CONFLICT_SIGN_IN) });
    }
    if (hold?.code === 'skill_unavailable') return stop({ code: hold.code, message: hold.message });
    return stop({ code: 'mr_conflict', message: `The rebase had conflicts in ${record.files.join(', ')}; the conflict turn failed (${outcome.code}: ${outcome.message}). The rebase was aborted.` });
  }
  // A continue that fails keeps the resolution next to the iteration being rebased.
  const save = (write: Parameters<typeof ports.store.jobs.writeConflictResolution>[3]): Promise<string> => ports.store.jobs.writeConflictResolution(job.workspace, job.ticket, job.iteration, write);
  const failure = await recordedContinue(ports.store.jobs, job, record.files, await ports.locks.gitLocked(job.workspace, () => ownContinue(ports.store.jobs, job, cwd, () => continueRebase(cwd, { files: record.files, targetCommit: record.target_oid, save }))));
  if (failure !== undefined) return stop(failure);
  await reviewHandoff(deps, job, live, outcome, at, record);
  return true;
}

const stepsOf = (ports: WorkflowPorts): WorkflowSteps => (ports.settings.steps instanceof WorkflowSteps ? ports.settings.steps : new WorkflowSteps(ports));

// The resolution back to review (the file's header).
async function reviewHandoff(deps: ConflictIdleDeps, job: Job, live: Live, outcome: Extract<IdleOutcome, { ok: true }>, at: At, record: CommitConflictV1): Promise<void> {
  const { ports } = deps;
  const jobDir = ports.store.jobs.dir(job.workspace, job.ticket);
  const rebased: Job = { ...job, base_commit: record.target_oid, target_commit: record.target_oid, mr_conflict_turn: false };
  const note = `## MR preparation\n\nThe rebase onto ${record.target_ref} (${record.target_oid}) had conflicts in ${record.files.join(', ')}, resolved by the Implementer at Commit. The Patch is now against the target.`;
  const { job: published, changes } = await deps.publish(rebased, live, outcome, await buildPatch(live.cwd, record.target_oid), [note]);
  const checkpoint = await settleCommit(ports, job, at.store, at.snapshot, at.attempt, false);
  // The new iteration counted before the gate, which may publish a stop from it.
  await ports.store.jobs.write(published);
  const id = `commit-conflict-review:${at.attempt}`;
  // From the completed Commit position, back to the review round: no counter charged, no continuation.
  const decision: WorkflowDecision = { source: positionOf(checkpoint), findings: [], iterationDelta: 0, kind: 'back', to: REVIEW_ROUND_GROUP, rule: { kind: 'commit_conflict_review' } };
  const answer = await stepsOf(ports).conflictReview(published, id, decision);
  if (!answer.go) {
    // A stop the gate published (the budget's, an unsupported route): terminal, so the record goes; a recovery stop keeps it.
    await ((await ports.store.jobs.read(job.workspace, job.ticket))?.error?.code === RECOVERY_INVALID ? undefined : removeRecord(jobDir));
    return;
  }
  // from: preparing_mr (MrPart.conflictIdle)
  const moved = await ports.store.transition(published, 'awaiting_review', 'mr_turn_end', undefined, [notificationLine(changes)]);
  await removeRecord(jobDir);
  try {
    await deps.startReview(moved);
  } catch (error) {
    console.error(error);
    await reviewNotStarted(ports, moved, error as Error);
  }
}

// A change that no reviewer has seen, published at Commit as the next iteration (MrPart's unreviewed change; the job is
// at awaiting_review already): the run goes from Commit's ended attempt back to the review round, as a conflict's
// resolution does (no counter charged, no continuation). True: the round may start, also where nothing is to be entered (a
// classic or pinned run, or one that left the delivery already). False: a stop was published. A cut between the job's
// change and this entry leaves it to the runner's pickup (WorkflowRecovery.#replay). Only under the operation lock.
export async function enterReview(ports: WorkflowPorts, job: Job): Promise<boolean> {
  if (!onWorkflow(ports, job)) return true;
  const recovery = await validateRecovery(ports, job).catch((error: unknown) => (error instanceof FactoryError && error.code === RECOVERY_INVALID ? undefined : Promise.reject(error)));
  const checkpoint = recovery?.checkpoint;
  if (recovery === undefined || checkpoint === undefined) {
    await stopInvalidRecovery(ports, job);
    return false;
  }
  const { stepId, attempt } = checkpoint.position;
  if (attempt === null || !isDeliveryStep(recovery.snapshot.payload.workflow, stepId)) return true;
  const decision: WorkflowDecision = { source: positionOf(checkpoint), findings: [], iterationDelta: 0, kind: 'back', to: REVIEW_ROUND_GROUP, rule: { kind: 'entry' } };
  return (await stepsOf(ports).conflictReview(job, `unreviewed-review:${attempt}`, decision)).go;
}

// The fresh review that could not start once the handoff was durable: MR preparation's ordinary failure stop (mr_failed),
// from the job as it is now (its new iteration and published decision kept, the checkpoint's too), unless the start
// itself moved the job on. No Retry: the resolution is code no reviewer saw (mr_conflict_turn), so Go on has it reviewed.
async function reviewNotStarted(ports: WorkflowPorts, handed: Job, error: Error): Promise<void> {
  const current = await ports.store.jobs.read(handed.workspace, handed.ticket);
  if (current?.created_at !== handed.created_at || current.state !== 'awaiting_review' || current.iteration !== handed.iteration) return;
  const failure = { code: 'mr_failed', message: `MR preparation failed inside the factory: ${error.message}`.slice(0, 1000) };
  // from: awaiting_review (the guard above)
  await ports.store.transition({ ...current, mr_conflict_turn: true }, 'needs_human', 'verdict', failure);
}

// A sandbox refusal of the conflict turn bound to its attempt before it settles (the file's header): of this run, snapshot,
// iteration, Commit attempt, rebase role, Claude and the Commit handler, and of the stamped turn that ended (turn: the
// settlement's own); kept with those identities. Anything else binds nothing.
async function bindRefusal(ports: WorkflowPorts, job: Job, at: At, refusal: Extract<AgentHold, { code: typeof SANDBOX_UNAVAILABLE }>['refusal'], turn: string | undefined): Promise<void> {
  const checkpoint = (await at.store.load())!;
  const stamp = checkpoint.attempts[at.attempt]?.turn_stamp;
  const { context } = refusal;
  const current = stamp !== undefined && turn === stamp.turn && Date.parse(refusal.refused_at) >= Date.parse(stamp.at)
    && context.workspace === job.workspace && context.ticket === job.ticket && context.created_at === job.created_at && context.snapshot_digest === at.snapshot.digest
    && context.step_id === at.stepId && context.attempt === at.attempt && context.iterations === checkpoint.counters.iterations && stamp.iterations === checkpoint.counters.iterations
    && context.role === 'rebase' && context.executor.vendor === VENDOR_OF.rebase && context.executor.handler === 'commit';
  if (!current) return;
  const proof = await recordSandboxRefusal(ports.store.jobs.dir(job.workspace, job.ticket), refusal);
  await at.store.amend((next) => {
    const record = next.attempts[at.attempt];
    if (record?.disposition !== 'active' || record.turn_refusal !== undefined || record.turn_stamp?.turn !== stamp.turn) return false;
    record.turn_refusal = { path: proof.path, sha256: proof.sha256, turn: stamp.turn, attempt: at.attempt, snapshot_digest: at.snapshot.digest, iterations: checkpoint.counters.iterations };
    return true;
  });
}

// What a left-behind record proves: verified (its OID named, its attempt's usage settled), or a record missing or not verifying.
type Proof = { kind: 'verified'; record: CommitConflictV1 } | { kind: 'missing' } | { kind: 'invalid' };

// A record verified against the run's current Commit (the file's header): the run and snapshot; its attempt of the Commit
// step with its bound detection of the source iteration and the record's bytes bound to it at the entry (so its files
// and pre-rebase commit are the ones proved then), any stamp of the next iteration; the job at the source iteration or
// the one it published, on the recorded target; and the cursor at that attempt, or the review handoff it applied the
// last decision. Anything else proves nothing.
async function pickupProof(ports: WorkflowPorts, job: Job, read: Recorded): Promise<Proof> {
  const { record } = read;
  if (record.workspace !== job.workspace || record.ticket !== job.ticket || record.created_at !== job.created_at || record.target_oid !== job.target_commit
    || (job.iteration !== record.source_iteration && job.iteration !== record.source_iteration + 1)) return { kind: 'invalid' };
  const recovery = await validateRecovery(ports, job).catch(() => undefined);
  const checkpoint = recovery?.checkpoint;
  const attempt = checkpoint?.attempts[record.commit_attempt];
  const position = checkpoint?.position;
  const current = position !== undefined && ((position.stepId === record.commit_step && position.attempt === record.commit_attempt) || checkpoint!.decisions.last?.id === `commit-conflict-review:${record.commit_attempt}`);
  const proved = recovery !== undefined && attempt !== undefined && current && recovery.snapshot.digest === record.snapshot_digest && attempt.stepId === record.commit_step
    && stepHandler(recovery.snapshot.payload.workflow, record.commit_step) === 'commit' && attempt.conflict_record?.sha256 === read.sha256
    && (attempt.turn_stamp === undefined || attempt.turn_stamp.iteration === record.source_iteration + 1)
    && (await detected(ports.store.jobs.dir(job.workspace, job.ticket), record.commit_attempt, attempt.resultRef, record.source_iteration));
  return proved ? { kind: 'verified', record } : { kind: 'invalid' };
}

// The run's active Commit attempt that entered a conflict and stamped its turn, proved by the checkpoint alone (whatever the
// record holds): the cursor at it, the Commit handler, a record bound at the entry, the stamp of the next iteration's turn
// and the bound detection of the iteration before it, the job at that one or, a quick fix judged on the resolution
// (quick-fix-step.ts), at the turn's own. Else undefined.
async function stampedCommit(ports: WorkflowPorts, job: Job): Promise<string | undefined> {
  const recovery = await validateRecovery(ports, job).catch(() => undefined);
  const checkpoint = recovery?.checkpoint;
  const id = checkpoint?.position.attempt ?? undefined;
  const attempt = id === undefined ? undefined : checkpoint!.attempts[id];
  const stamped = attempt?.turn_stamp?.iteration;
  if (id === undefined || attempt?.disposition !== 'active' || attempt.conflict_record === undefined || stamped === undefined || (stamped !== job.iteration + 1 && stamped !== job.iteration)
    || stepHandler(recovery!.snapshot.payload.workflow, attempt.stepId) !== 'commit') return undefined;
  return (await detected(ports.store.jobs.dir(job.workspace, job.ticket), id, attempt.resultRef, stamped - 1)) ? id : undefined;
}

// The recovery stop of a conflict whose record is left or lost (the file's header), the record and the worktree kept: the
// interrupted turn's usage settled once (the verified record's attempt, else the Commit attempt the checkpoint proves),
// then the job stopped (one already stopped takes the error in place). A settlement that fails is logged: the stop stands.
async function conflictStop(ports: WorkflowPorts, job: Job, proof: Proof): Promise<void> {
  const message = conflictHoldMessage(proof.kind === 'verified'
    ? `${RECOVERY_INVALID_MESSAGE} The rebase conflict resolution at Commit was interrupted; the worktree is left as found, and the commit before the rebase was ${proof.record.pre_rebase_oid}.`
    : `${RECOVERY_INVALID_MESSAGE} The rebase conflict record at Commit (${CONFLICT_RECORD}) ${proof.kind === 'missing' ? 'is missing' : 'does not verify for this run'}; the worktree is left as found.`);
  try {
    const id = proof.kind === 'verified' ? proof.record.commit_attempt : await stampedCommit(ports, job);
    await (id === undefined ? undefined : settleTurn(ports, job, await checkpointStore(ports, job), id));
  } catch (error) {
    console.error(`${job.workspace}/${job.ticket}: the conflict turn at Commit could not be settled (${(error as Error).message}).`);
  }
  const current = await ports.store.jobs.read(job.workspace, job.ticket);
  if (current?.created_at !== job.created_at) return;
  if (current.state === 'needs_human') {
    if (current.error?.code !== RECOVERY_INVALID || current.error.message !== message) await ports.store.jobs.write({ ...current, error: { code: RECOVERY_INVALID, message } });
    return;
  }
  await stopRecovery(ports, current, { code: RECOVERY_INVALID, message });
}

// The pickup (the file's header), as the owner of the job's runner lock and under the operation lock: true when a record stopped the job.
export async function conflictPickup(ports: WorkflowPorts, job: Job): Promise<boolean> {
  if (runEngine(ports.settings.engine ?? jobEngine, job) !== 'workflow') return false; // a record is only ever written on a workflow run
  const read = await readConflictRecord(ports.store.jobs.dir(job.workspace, job.ticket));
  if (read.kind === 'none') return false;
  await conflictStop(ports, job, read.kind === 'valid' ? await pickupProof(ports, job, read) : { kind: 'invalid' });
  return true;
}

// Whether a workflow run's conflict at Commit is under way, whatever Git shows: the conflict turn's flag on a run not
// pinned, or a rollback record (MrPart.mrIdle hands its turn's end to commitConflictIdle).
export async function workflowConflictOwned(ports: WorkflowPorts, job: Job): Promise<boolean> {
  return onWorkflow(ports, job) && (job.mr_conflict_turn === true || (await readConflictRecord(ports.store.jobs.dir(job.workspace, job.ticket))).kind !== 'none');
}

// MR preparation that failed inside the factory on a workflow run (MrPart.mrIdle's catch): a record left behind is the
// recovery stop (conflictStop); without one, the end of the conflict turn (its flag) leaves a job that has moved on (a
// published handoff or a stop already durable) as it is, and is the recovery stop otherwise. A recovery that fails
// itself never falls back to MR preparation's own stop: the job is stopped from its current durable state where it still
// runs. True when the failure was taken here; false (any other failure) leaves it to MR preparation's own stop.
export async function conflictFailure(ports: WorkflowPorts, job: Job): Promise<boolean> {
  if (!onWorkflow(ports, job)) return false;
  const owned = async (): Promise<boolean> => job.mr_conflict_turn === true || (await readConflictRecord(ports.store.jobs.dir(job.workspace, job.ticket))).kind !== 'none';
  try {
    if (await conflictPickup(ports, job)) return true;
    if (job.mr_conflict_turn === true) {
      const current = await ports.store.jobs.read(job.workspace, job.ticket);
      if (current?.created_at === job.created_at && current.state !== 'preparing_mr') return true;
      await conflictStop(ports, job, { kind: 'missing' });
      return true;
    }
  } catch (error) {
    console.error(error);
    if (!(await owned().catch(() => true))) throw error;
    const current = await ports.store.jobs.read(job.workspace, job.ticket).catch(() => undefined);
    if (current?.created_at === job.created_at && current.state === 'preparing_mr') {
      const message = conflictHoldMessage(`${RECOVERY_INVALID_MESSAGE} The rebase conflict at Commit could not be settled; the worktree is left as found.`);
      await stopRecovery(ports, current, { code: RECOVERY_INVALID, message }).catch((failure: unknown) => console.error(failure));
    }
    return true;
  }
  return false;
}
