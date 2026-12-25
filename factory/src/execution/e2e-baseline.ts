// The E2E comparison of a workflow claim whose frozen workflow opts its e2e command into it
// (baseline: frozen_target, src/workflow-schema.ts): once the job's own e2e run failed (not one that
// could not run), the specs it reported failed (src/e2e-baseline-report.ts) run again with the same
// command and ports at the job's frozen delivery target (job.target_commit, set at Clean), in the e2e
// step's same lock grant (src/execution/e2e-step.ts) and before its end is applied. Nothing of it is
// an event, a record or a result of its own: the comparison goes onto the job's run's result
// (baseline-comparison.txt) and decides that run's route (src/workflow-e2e-baseline.ts).
// The run: the leftovers of earlier comparisons of the ticket removed (the job's runner owns them);
// a detached worktree at the target commit with its submodules (merge-check.ts's helpers, each Git
// call under the workspace's Git lock, bounded by the Git timeout and cancelled by the step's
// signal); the job's path denials and the guard's protected paths rebuilt for that worktree; the
// job worktree's root node_modules bound read-only into it, the job run's own hides inside it mounted
// after the bind so a read denial wins (hiddenUnder), only while package-lock.json has the
// same bytes in both (sharedDependencies; otherwise no run, the comparison inconclusive with the
// reason; no install, no network); the command through the job's own guarded launch without its hooks (its during.started hooks signalled
// once, by the job's run), with its own SF_E2E_TIMEOUT_MS from its own start, E2E_BASE_COMMIT the
// target and E2E_SPEC_SELECTION the failed specs; the job's worktree's watched paths fingerprinted
// around it (configFingerprint, firstChange): a change there, or a protected path the target run
// changed, is the guard's integrity stop. The worktree goes however it ends, a partial one too, and a
// removal that fails makes the comparison inconclusive. A cancellation (the step's abort) publishes
// no comparison.
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { DEFAULT_E2E_TIMEOUT_MS } from '../config.js';
import { compareTarget, type E2eBaselineComparison, e2eBaselineFixContent, inconclusive, primaryFailures } from '../e2e-baseline-report.js';
import type { SpecReportRead } from '../e2e-artifacts.js';
import { type DependencyMount, E2E_UNAVAILABLE, e2eFixContent, type E2eRecord, type E2eResult, runE2eCommand } from '../e2e-command.js';
import { targetBranch } from '../continues.js';
import type { DecisionNote } from '../decision-records.js';
import { FactoryError } from '../errors.js';
import type { MrTarget } from './mr-guards.js';
import type { FixOptions } from './shared.js';
import { TESTS_TITLE } from './test-step.js';
import {
  appliedFailure, comparisonRequest, e2eAttemptOf, e2eStepOf, failureRecord, failureVerdict, fixableLabels, lostJoinProof, stagedProofHolds, stepOptsIn, storedPin,
} from '../workflow-e2e-baseline.js';
import type { RecoveryOptions } from '../workflow-recovery.js';
import type { WorkflowDecisionRequestV1 } from '../workflow-decision-records.js';
import type { WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import { budgetOf } from '../workflow-checkpoint-budget.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { evaluateCommand, type WorkflowDecision } from '../workflow-evaluator.js';
import type { EffectiveWorkflow } from '../workflow.js';
import type { Job } from '../jobs.js';
import { addCheckWorktree, type CheckWorktreeOptions, checkWorktreePath, removeCheckWorktree, removeLeftovers } from '../merge-check.js';
import { pathDenials } from '../sandbox-denials.js';
import { configFingerprint, firstChange } from '../test-command.js';
import { failedRunFix } from './onto-target.js';
import { GuardedCommand } from './workflow-command-launch.js';
import { jobEngine, runEngine } from './workflow-dispatch.js';
import { contextOf, RECOVERY_INVALID, stopInvalidRecovery, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { commandFacts, comparisonRetryFrom, stepHandler, stockEdge, usageKeysOf } from './workflow-dispatch-adapters.js';
import { positionOf } from '../workflow-checkpoint.js';
import { readBoundResult } from '../review-result-store.js';
import { E2E_TITLE, unavailableMessage } from './e2e-step.js';
import type { VerifiedSnapshot } from '../workflow-snapshot.js';

// The folder name of a comparison's worktree starts with this, then the ticket, "-" and 12 hex digits.
export const E2E_BASELINE_PREFIX = '.e2e-baseline-';

// What runE2eBaseline needs beside the job: the workspace's checkout and the factory's folders, the
// workspace's Git lock, the e2e command and its ports, the job's failed run (its spec report), the
// job's guarded launch, the step's signal and the run's limit (SF_E2E_TIMEOUT_MS).
export interface E2eBaselineRun {
  job: Pick<Job, 'workspace' | 'ticket' | 'worktree' | 'target_commit'>;
  checkout: string;
  worktreeRoot: string;
  stateDir: string;
  gitLocked: <T>(work: () => Promise<T>) => Promise<T>;
  command: string;
  ports: readonly number[];
  primary: SpecReportRead | undefined;
  // The job's run timed out: whatever report it left, the comparison is inconclusive and nothing runs at the target.
  primaryTimedOut?: boolean;
  // The paths the job's own e2e run hides (its path denials' denyRead: the job's .env files, ignored
  // ones included); those under its node_modules are hidden at the same place of the bound copy.
  primaryHidden: readonly string[];
  guard: GuardedCommand;
  signal: AbortSignal;
  timeoutMs?: number;
  // Seams: the run of the command, the clock, the Git bound, the run directory's parent and the
  // environment the path denials and the run read (default: the process's).
  run?: typeof runE2eCommand;
  now?: () => number;
  gitTimeoutMs?: number;
  tmp?: string;
  env?: NodeJS.ProcessEnv;
}

// How a comparison ended: cancelled (nothing published; changed: a watched path of the job's
// worktree the cancelled run changed), an integrity stop of the guard (the path that changed), or compared.
export type E2eBaselineOutcome = { kind: 'aborted'; changed?: string } | { kind: 'integrity'; changed: string } | { kind: 'compared'; comparison: E2eBaselineComparison };

// A full Git object id.
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

// Logs an error whole and returns what a comparison's reason keeps of it: its string code alone ("an
// error inside the factory" without one), since its message may name a path of the host and the
// reason reaches the job's stop and the evidence.
function loggedCode(error: unknown): string {
  console.error(error);
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' ? code : 'an error inside the factory';
}

// Whether the job's frozen workflow opts its e2e command into the comparison: a workflow claim (its
// stored engine) not pinned to classic, whose verified snapshot's e2e step (stepId when given, else
// the one the job's e2e run belongs to: e2eStepOf, the running or stopped one of several) names a
// command binding of the registry's e2e_command with baseline frozen_target (stepOptsIn). False
// whenever that cannot be read.
export async function baselineOptIn(ports: WorkflowPorts, job: Job, stepId?: string): Promise<boolean> {
  if (job.engine !== 'workflow' || job.workflow_superseded !== undefined) {
    return false;
  }
  try {
    const recovery = await validateRecovery(ports, job);
    if (recovery.checkpoint?.superseded !== undefined) {
      return false;
    }
    const workflow = recovery.snapshot.payload.workflow;
    return stepOptsIn(workflow, stepId ?? e2eStepOf(recovery.checkpoint, workflow));
  } catch (error) {
    console.error(`${job.workspace}/${job.ticket}: the workflow's e2e comparison setting could not be read: ${loggedCode(error)}`);
    return false;
  }
}

// The stored target an e2e Retry prepares on (MrPart.prepareMr's pin): for a workflow claim stopped at
// e2e_unavailable that opts into the comparison (baselineOptIn), the target its last Clean resolved
// (its ref, commit and whether it is a part's prepared commit), so its new run and its comparison run
// at the same commit. Undefined for every other Retry (classic, and a claim that does not opt in).
// An opted-in Retry whose stored pin is gone, or differs from the target its stop's comparison ran at
// (the e2e attempt the cursor's stop originates from), is refused (invalid_state) before any target
// is resolved: only a new Clean repins.
export async function e2eRetryPin(ports: WorkflowPorts, job: Job): Promise<MrTarget | undefined> {
  if (job.engine !== 'workflow' || job.error?.code !== E2E_UNAVAILABLE || !(await baselineOptIn(ports, job))) {
    return undefined;
  }
  const compared = await stopComparisonTarget(ports, job);
  if (job.target_commit === null || compared === null || (compared !== undefined && compared !== job.target_commit)) {
    throw new FactoryError('invalid_state', E2E_RETRY_PIN_LOST);
  }
  return { ref: targetBranch(job), commit: job.target_commit, onPart: job.builds_on !== null && job.builds_on_commit === job.target_commit };
}

export const E2E_RETRY_PIN_LOST = "This E2E Retry's stored target is missing or is not the one its comparison ran at; only a new Clean sets it again.";

// The target the comparison of the cursor's stop ran at (its originating e2e attempt's): undefined
// when that attempt carries none (its run could not run, nothing compared), null when the recovery
// data cannot be read.
async function stopComparisonTarget(ports: WorkflowPorts, job: Job): Promise<string | undefined | null> {
  try {
    const recovery = await validateRecovery(ports, job);
    const checkpoint = recovery.checkpoint;
    if (checkpoint === undefined) {
      return undefined;
    }
    const attempt = e2eAttemptOf(checkpoint, recovery.snapshot.payload.workflow, checkpoint.position.attempt);
    return attempt === undefined ? undefined : checkpoint.attempts[attempt]?.e2eBaseline?.target_commit;
  } catch (error) {
    console.error(`${job.workspace}/${job.ticket}: the E2E Retry's comparison could not be read: ${loggedCode(error)}`);
    return null;
  }
}

// The stop a recovery publishes for a result_needs_human decision whose e2e run could not run, as the
// live gate publishes it (e2e_unavailable with the run's message), so a pickup between the run's
// completion and its publication keeps the infrastructure stop, its request and its Retry. The run is
// the decision's source attempt's e2e attempt (a join's e2e child, or a standalone e2e step's own),
// completed, its bound result read back verified: an e2e result of the job's iteration at needs_human
// whose command_proof outcome is unavailable, with the iteration's e2e record unavailable too. Nothing
// is compared. Undefined otherwise (the generic stop), and when the recovery data cannot be read.
export async function recoveredE2eStop(ports: WorkflowPorts, job: Job, decision: Extract<WorkflowDecision, { kind: 'needs_human' }>): Promise<{ code: string; message: string } | undefined> {
  const source = decision.source.attempt;
  if (decision.reason.code !== 'result_needs_human' || source === null) {
    return undefined;
  }
  const recovery = await validateRecovery(ports, job).catch((error: unknown) => (console.error(`${job.workspace}/${job.ticket}: ${loggedCode(error)}`), undefined));
  const checkpoint = recovery?.checkpoint;
  if (recovery === undefined || checkpoint === undefined) {
    return undefined;
  }
  const workflow = recovery.snapshot.payload.workflow;
  const join = checkpoint.joins?.[source];
  const ids = join === undefined ? [source] : join.plan.childIds.map((childId) => join.childAttempts[childId]);
  const attempt = ids.find((id) => id !== undefined && stepHandler(workflow, checkpoint.attempts[id]?.stepId ?? '') === 'e2e');
  const record = attempt === undefined ? undefined : checkpoint.attempts[attempt];
  if (record?.disposition !== 'completed' || record.resultRef === undefined) {
    return undefined;
  }
  const result = await readBoundResult(ports.store.jobs.dir(job.workspace, job.ticket), record.resultRef);
  const proof = result !== undefined && 'command_proof' in result ? result.command_proof : undefined;
  if (result === undefined || result.step !== 'e2e' || result.iteration !== job.iteration || result.status !== 'needs_human' || proof?.outcome !== 'unavailable') {
    return undefined;
  }
  const run = await ports.store.jobs.readTests<E2eRecord>(job.workspace, job.ticket, job.iteration, 'e2e').catch(() => undefined);
  return run?.outcome === 'unavailable' ? { code: E2E_UNAVAILABLE, message: unavailableMessage(run, job.iteration, runEngine(ports.settings.engine ?? jobEngine, job)) } : undefined;
}

// The refusal of an opted-in e2e step's Retry the workflow routes by no declared edge (WorkflowRecovery.command).
export const OPTED_RETRY_REFUSAL = 'sf retry of an e2e step that compares against the pinned target needs a Retry route the workflow declares from this step; tell the Implementer what to do, or abort the job.';

// Whether a command is an opted-in e2e step's Retry at e2e_unavailable (a live checkpoint, the step opting into the
// comparison), which runs on a Retry route the workflow declares only: its stored target, a fresh run and comparison.
// The classic Retry would pin the run and resolve a new target, so one the workflow declares no Retry edge for is
// refused (invalid_state) here, never handed to the classic fallback.
export async function optedRetryAt(ports: WorkflowPorts, job: Job, kind: string, checkpoint: WorkflowCheckpointV1 | undefined, declared: boolean): Promise<boolean> {
  const opted = kind === 'retry' && job.error?.code === E2E_UNAVAILABLE && checkpoint !== undefined && checkpoint.superseded === undefined && (await baselineOptIn(ports, job));
  if (opted && !declared) {
    throw new FactoryError('invalid_state', OPTED_RETRY_REFUSAL);
  }
  return opted;
}

// An Accept at e2e_unavailable over a failed run is an inconclusive E2E comparison's (no other stop leaves one):
// refused (invalid_state) whatever its proof reads back now (a lost sidecar included), since the comparison proved
// nothing to accept. check: the stop's check; record: the iteration's record of it.
export function comparisonAccept(check: 'tests' | 'e2e', record: { outcome?: string } | undefined): void {
  if (check === 'e2e' && record?.outcome === 'failed') {
    throw new FactoryError('invalid_state', 'An Accept counts only over a proved failure; the E2E comparison with the pinned target proved nothing. Run the e2e specs again with sf retry.');
  }
}

// MR preparation's join at a pickup whose runner ended during it (WorkflowRecovery's replay): each child not completed
// replaced (no failure, no counter); 'e2e' when a replaced e2e child opts into the E2E comparison, so the replayed
// preparation runs it afresh whatever its record says (only a new run and its comparison on the stored target count).
export async function replaceUnfinished(ports: WorkflowPorts, job: Job, store: WorkflowCheckpointStore, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, group: string, at: string): Promise<'e2e' | undefined> {
  const join = checkpoint.joins![group]!;
  let fresh: 'e2e' | undefined;
  for (const childId of join.plan.childIds) {
    if (checkpoint.attempts[join.childAttempts[childId]!]?.disposition !== 'completed') {
      await store.replaceChild(group, childId, at, {}, usageKeysOf(workflow, childId));
      fresh = stepHandler(workflow, childId) === 'e2e' && (await baselineOptIn(ports, job, childId)) ? 'e2e' : fresh;
    }
  }
  return fresh;
}

// WorkflowSide.workflowRetry: whether the decision request's Retry goes the workflow's route, by its own record in
// the checkpoint (workflowRetryRequest); none, or data that cannot be read: false.
export async function workflowRetryOf(ports: WorkflowPorts, job: Job, requestId: string): Promise<boolean> {
  const checkpoint = (await validateRecovery(ports, job).catch(() => undefined))?.checkpoint;
  const entry = checkpoint?.decision_requests?.[requestId];
  return entry !== undefined && (await workflowRetryRequest(ports, job, entry.request));
}

// The comparison's part of a workflow recovery (recoverWorkflow's options): a decision on an opted-in e2e failure
// routed by its comparison, verified against the job's stored target (its pin), a lost proof as unverified
// (failureVerdict); a staged decision it routed applied only while its proof holds, the pin read back from job.json
// at the check; a join whose opted-in e2e child completed on a failure without its exact completion ends the recovery.
export function baselineRecovery(ports: WorkflowPorts, job: Job, workflow: EffectiveWorkflow): Pick<RecoveryOptions, 'baseline' | 'holds' | 'lostJoinProof'> {
  const dir = ports.store.jobs.dir(job.workspace, job.ticket);
  return {
    baseline: (checkpoint, attempt) => failureVerdict(dir, job, workflow, checkpoint, attempt),
    holds: (checkpoint, id, decision) => stagedProofHolds(dir, () => storedPin(ports.store.jobs, job), workflow, checkpoint, id, decision),
    lostJoinProof: (checkpoint, groupAttempt) => lostJoinProof(dir, workflow, checkpoint, groupAttempt),
  };
}

// A live gate's join whose evaluation stays pending: when it cannot finish on its proof (lostJoinProof: an opted-in
// e2e child completed on a failure without its exact join completion), the job stops at the guarded recovery stop
// (stopInvalidRecovery) and true; false otherwise (the join waits for its children as before).
export async function stopLostJoinProof(ports: WorkflowPorts, job: Job, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, groupAttempt: string): Promise<boolean> {
  if (!(await lostJoinProof(ports.store.jobs.dir(job.workspace, job.ticket), workflow, checkpoint, groupAttempt))) {
    return false;
  }
  await stopInvalidRecovery(ports, job);
  return true;
}

// The refusal of an opted-in e2e step's Retry that the workflow routes by its own declared edge, not
// a stock one (WorkflowRecovery.command): such a Retry is not carried out live.
export const STANDALONE_RETRY_REFUSAL = "sf retry of this workflow's own e2e step is not carried out here; restart the job (sf restart) or abort it (sf abort).";

// Whether a request at an e2e_unavailable stop may offer Retry: always for a step that does not opt
// into the comparison (its Retry is the classic one); for an opted-in step only when a stock Retry edge
// the workflow declares matches here, as WorkflowRecovery.command evaluates it (the commandFacts of the
// stop, on the result comparisonRetryFrom projects), since that Retry is refused otherwise.
export async function retryOffered(ports: WorkflowPorts, job: Job, payload: VerifiedSnapshot['payload'], checkpoint: WorkflowCheckpointV1): Promise<boolean> {
  if (!(await baselineOptIn(ports, job))) {
    return true;
  }
  const from = await comparisonRetryFrom(ports.store.jobs.dir(job.workspace, job.ticket), job, checkpoint, payload.workflow, 'retry', E2E_UNAVAILABLE);
  const context = contextOf(checkpoint, Date.now(), budgetOf({ payload }));
  const facts = payload.template_id === 'classic' ? commandFacts(checkpoint, payload.workflow, E2E_UNAVAILABLE) : {};
  const evaluated = evaluateCommand(payload.workflow, positionOf(checkpoint), 'retry', { ...context, facts: { ...context.facts, ...facts } }, from);
  return evaluated.kind === 'decision' && evaluated.decision.kind !== 'needs_human' && stockEdge(payload, evaluated.decision) !== undefined;
}

// Whether a decision request's Retry goes on through the workflow's own declared Retry route (its stored
// target, a fresh run and comparison), never the classic Retry, which would pin the run and resolve a
// new target: an e2e_unavailable request of an opted-in e2e step, an inconclusive comparison's
// (comparisonRequest) or one whose primary run could not run (no comparison: baselineOptIn of the e2e
// step the job stopped at).
export async function workflowRetryRequest(ports: WorkflowPorts, job: Job, request: Pick<WorkflowDecisionRequestV1, 'cause' | 'evidence'>): Promise<boolean> {
  if (request.cause.kind !== 'infrastructure' || request.cause.code !== 'e2e_unavailable') {
    return false;
  }
  return comparisonRequest(request) || (await baselineOptIn(ports, job));
}

// WorkflowRecovery's replayCheckFix: a check's Fix decision applied, its Fix turn never sent, sent now through launch
// (the decision charged its iteration and edge; the replay charges nothing more). The applied decision's source is
// read first (appliedFailure: the latest applied ID with its source from decisions.last when that entry is the ID's;
// when the two disagree, either empty included, every ID decisions.applied holds and decisions.last's, each with a
// null source): when it turns on
// an opted-in e2e failure (decisionFailure, at the attempt the decision's ID names; in a workflow with more than one e2e step the step whose run failed,
// whichever the cursor stands on now), only the compared E2E Fix goes: its comparison verified fixable at the stored
// pin with at least one spec that passed there (baselineFixContent) over the iteration's failed e2e record, that
// record the failure's own run (failureRecord: its command, times and attachment the bound result's). Without any of
// them (a parallel group's decision whose join record is gone, a standalone attempt whose record is gone, a bound
// failure without its command proof, a decision whose source attempt is missing or not the one its ID names,
// decisions.applied and decisions.last that disagree, included),
// or with recovery data that does not validate, the job stops at the
// guarded recovery stop (stopInvalidRecovery) and neither Fix is sent. Every other
// replay (a run pinned to classic, superseded, included) is the classic Fix of the failed run: the Tests Fix of a
// failed tests record first (onto the target where the worktree may go there: failedRunFix), else the E2E Fix of a
// failed e2e record, each noting its record's file. A Fix saved already goes on as saved, whatever this one says.
// With no failed record, resume: the Fix a merge's conflict saved (test-step.ts), whose decision no failed run made.
export async function replayCheckFix(
  ports: WorkflowPorts, job: Job, launch: (job: Job, content: string, options: FixOptions, note: DecisionNote) => Promise<unknown>, resume?: (job: Job) => Promise<unknown>,
): Promise<void> {
  const recovery = await validateRecovery(ports, job).catch((error: unknown) => {
    if (error instanceof FactoryError && error.code === RECOVERY_INVALID) {
      return undefined;
    }
    throw error;
  });
  if (recovery === undefined) {
    await stopInvalidRecovery(ports, job);
    return;
  }
  const checkpoint = recovery.checkpoint?.superseded === undefined ? recovery.checkpoint : undefined;
  const failure = checkpoint === undefined ? undefined : await appliedFailure(ports.store.jobs.dir(job.workspace, job.ticket), recovery.snapshot.payload.workflow, checkpoint);
  const tests = await ports.store.jobs.readTests(job.workspace, job.ticket, job.iteration, 'tests').catch(() => undefined);
  const e2e = await ports.store.jobs.readTests<E2eRecord>(job.workspace, job.ticket, job.iteration, 'e2e').catch(() => undefined);
  const own = failure !== undefined && e2e?.outcome === 'failed' && (await failureRecord(ports.store.jobs.dir(job.workspace, job.ticket), checkpoint!, failure, e2e));
  const compared = own ? await baselineFixContent(ports, job, e2e!) : undefined;
  if (failure !== undefined && compared === undefined) {
    await stopInvalidRecovery(ports, job);
    return;
  }
  const failed = compared !== undefined ? { content: compared, title: E2E_TITLE, file: `e2e-${job.iteration}.json` }
    : tests?.outcome === 'failed' ? { ...(await failedRunFix(ports, job, tests)), title: TESTS_TITLE, file: `tests-${job.iteration}.json` }
      : e2e?.outcome === 'failed' ? { content: e2eFixContent(e2e), title: E2E_TITLE, file: `e2e-${job.iteration}.json` } : undefined;
  if (failed === undefined) {
    await resume?.(job);
    return;
  }
  const { content, file, ...options } = failed;
  await launch(job, content, { ...options, fromTests: true }, { results: [file] });
}

// The E2E Fix of a compared failure (e2eBaselineFixContent): the specs a verified fixable comparison
// of the job's checkpoint passed at the job's target (fixableLabels); undefined when there is none,
// or its proof no longer holds. The target is the pin job.json stores at this check (storedPin), read
// back just before the comparison is verified, never the caller's copy of the job: a job that cannot
// be read, another run of the ticket or no pin give no Fix.
export async function baselineFixContent(ports: WorkflowPorts, job: Job, record: E2eRecord): Promise<string | undefined> {
  const recovery = await validateRecovery(ports, job).catch((error: unknown) => (console.error(error), undefined));
  const pin = recovery?.checkpoint === undefined ? undefined : await storedPin(ports.store.jobs, job);
  if (recovery?.checkpoint === undefined || pin === undefined || pin === null) {
    return undefined;
  }
  const labels = await fixableLabels(ports.store.jobs.dir(job.workspace, job.ticket), { target_commit: pin }, recovery.checkpoint, recovery.snapshot.payload.workflow);
  return labels === undefined ? undefined : e2eBaselineFixContent(record, pin, labels);
}

// A gate's decision staged, its proof rechecked between its staging and its application
// (stagedProofHolds: the pin as job.json stores it now, the bound result and the comparison's bytes of
// the e2e attempt an E2E comparison routed it on), then applied. One whose proof does not hold is left pending, the
// job at the guarded recovery stop (stopInvalidRecovery); the checkpoint as staged is returned then.
export async function stagedApply(ports: WorkflowPorts, job: Job, store: WorkflowCheckpointStore, workflow: EffectiveWorkflow, id: string, decision: WorkflowDecision): Promise<WorkflowCheckpointV1> {
  const staged = await store.stageDecision(id, decision);
  if (!(await stagedProofHolds(ports.store.jobs.dir(job.workspace, job.ticket), () => storedPin(ports.store.jobs, job), workflow, staged, id, decision))) {
    await stopInvalidRecovery(ports, job);
    return staged;
  }
  return store.applyDecision(id);
}

// The comparison (the file's header). Never throws: every failure but a cancellation is an
// inconclusive comparison with its reason.
export async function runE2eBaseline(input: E2eBaselineRun): Promise<E2eBaselineOutcome> {
  const { job, signal } = input;
  const target = job.target_commit ?? '';
  if (signal.aborted) {
    return { kind: 'aborted' };
  }
  if (!FULL_SHA.test(target)) {
    return { kind: 'compared', comparison: inconclusive(target === '' ? '0'.repeat(40) : target, 'the job has no frozen delivery target') };
  }
  // A job's run that timed out may have left a report of only the specs it reached: it names no complete failed selection.
  if (input.primaryTimedOut === true) {
    return { kind: 'compared', comparison: inconclusive(target, "the job's run timed out, so its spec report cannot name every failed spec") };
  }
  const failed = primaryFailures(input.primary);
  if ('invalid' in failed) {
    return { kind: 'compared', comparison: inconclusive(target, failed.invalid) };
  }
  const ids = failed.failed;
  const options: CheckWorktreeOptions = {
    checkout: input.checkout, worktreeRoot: input.worktreeRoot, workspace: job.workspace, ticket: job.ticket, signal, gitLocked: input.gitLocked, prefix: E2E_BASELINE_PREFIX,
    ...(input.gitTimeoutMs !== undefined ? { gitTimeoutMs: input.gitTimeoutMs } : {}),
  };
  const leftover = await removeLeftovers(options);
  if (leftover !== undefined) {
    return { kind: 'compared', comparison: inconclusive(target, 'an earlier comparison left a worktree that could not be removed', ids) };
  }
  const path = checkWorktreePath(options);
  let outcome: E2eBaselineOutcome;
  try {
    outcome = await atTarget(input, path, target, ids, options);
  } catch (error) {
    outcome = signal.aborted ? { kind: 'aborted' } : { kind: 'compared', comparison: inconclusive(target, `the comparison could not run: ${loggedCode(error)}`, ids) };
  }
  // However it ended, a partial worktree too; a cancelled comparison removes it and publishes nothing.
  const left = await removeCheckWorktree(options, path);
  if (left !== undefined && outcome.kind === 'compared') {
    return { kind: 'compared', comparison: { ...outcome.comparison, disposition: 'inconclusive', reason: 'the worktree at the target could not be removed' } };
  }
  return outcome;
}

// The folder of a worktree's npm dependencies and the lockfile that fixes them.
export const DEPENDENCIES_FOLDER = 'node_modules';
export const LOCKFILE = 'package-lock.json';

// A regular file's bytes, read without following a link: undefined when it is missing, a link or
// anything but a regular file, or cannot be read.
async function regularBytes(path: string): Promise<Buffer | undefined> {
  const found = await lstat(path).catch(() => undefined);
  if (found === undefined || !found.isFile()) {
    return undefined;
  }
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch { // gone, or a link since the lstat: no lockfile to compare
    return undefined;
  }
  try {
    const opened = await handle.stat();
    return opened.isFile() && opened.ino === found.ino && opened.dev === found.dev ? await handle.readFile() : undefined;
  } finally {
    await handle.close();
  }
}

// The dependencies the target run takes from the job's worktree (own, its real path): its root
// node_modules bound read-only at the same place of the target's worktree (path), only when it is a
// folder of its own (no link) and package-lock.json is a regular file with the same bytes in both;
// the folder in the target's worktree made empty first, as the mount's place (one the target commit
// has already, or a link there, is refused). Otherwise why not, and no run: no install step, no
// network.
async function sharedDependencies(own: string, path: string): Promise<{ source: string; target: string } | { reason: string }> {
  const source = join(own, DEPENDENCIES_FOLDER);
  const found = await lstat(source).catch(() => undefined);
  if (found === undefined) {
    return { reason: `the job's worktree has no ${DEPENDENCIES_FOLDER} to run the specs at the target with` };
  }
  if (found.isSymbolicLink() || !found.isDirectory()) {
    return { reason: `the job's worktree's ${DEPENDENCIES_FOLDER} is not a folder of its own` };
  }
  const [mine, theirs] = await Promise.all([regularBytes(join(own, LOCKFILE)), regularBytes(join(path, LOCKFILE))]);
  if (mine === undefined || theirs === undefined) {
    return { reason: `${LOCKFILE} is missing in the job's worktree or at the target, so its ${DEPENDENCIES_FOLDER} may not fit the target` };
  }
  if (!mine.equals(theirs)) {
    return { reason: `${LOCKFILE} differs between the job's worktree and the target, so its ${DEPENDENCIES_FOLDER} may not fit the target` };
  }
  const target = join(path, DEPENDENCIES_FOLDER);
  try {
    await mkdir(target, { mode: 0o700 });
  } catch { // there already (the target commit has it, or a link in its place): not the job's dependencies to bind over
    return { reason: `the target has its own ${DEPENDENCIES_FOLDER}` };
  }
  return { source, target };
}

// The hides of the bound node_modules (target: its place in the target's worktree): each path the
// job's own run hides (hidden) that lies under the job worktree's node_modules, by the worktree as
// given (worktree) or by its real path (own), hidden at the same relative place under target, once
// each, in hidden's order; a folder as an empty read-only one, anything else as an empty file. A
// path gone since the job's denials were built is left out (nothing to mount over, as the job's run
// leaves it out).
export async function hiddenUnder(own: string, worktree: string, target: string, hidden: readonly string[]): Promise<DependencyMount[]> {
  const roots = [...new Set([join(resolve(worktree), DEPENDENCIES_FOLDER), join(own, DEPENDENCIES_FOLDER)])];
  const mounts = new Map<string, DependencyMount>();
  for (const path of hidden) {
    const root = roots.find((each) => path.startsWith(`${each}${sep}`));
    if (root === undefined) {
      continue;
    }
    const found = await lstat(path).catch(() => undefined);
    const at = join(target, relative(root, path));
    if (found !== undefined && !mounts.has(at)) {
      mounts.set(at, { kind: 'hide', target: at, directory: found.isDirectory() });
    }
  }
  return [...mounts.values()];
}

// The run in the target's worktree at path (the file's header), once its leftovers are gone.
async function atTarget(input: E2eBaselineRun, path: string, target: string, ids: string[], options: CheckWorktreeOptions): Promise<E2eBaselineOutcome> {
  const { job, signal } = input;
  try {
    await addCheckWorktree(options, path, target);
  } catch (error) {
    return signal.aborted ? { kind: 'aborted' } : { kind: 'compared', comparison: inconclusive(target, `the worktree at the target could not be set up: ${loggedCode(error)}`.slice(0, 300), ids) };
  }
  let hidden: string[];
  try {
    hidden = (await pathDenials({
      session: 'job', workspace: job.workspace, checkout: input.checkout, worktree: path, stateDir: input.stateDir, worktreeRoot: input.worktreeRoot, ...(input.env !== undefined ? { env: input.env } : {}),
    })).sandbox.denyRead;
  } catch (error) {
    return signal.aborted ? { kind: 'aborted' } : { kind: 'compared', comparison: inconclusive(target, `the sandbox at the target could not be built: ${loggedCode(error)}`.slice(0, 300), ids) };
  }
  if (signal.aborted) {
    return { kind: 'aborted' };
  }
  // The job's own worktree is never the target run's to change.
  const own = job.worktree === null ? undefined : await realpath(job.worktree);
  // The job worktree's dependencies, read-only, or no run at all (its reason makes the comparison inconclusive).
  const dependencies = own === undefined ? { reason: 'the job has no worktree to take its dependencies from' } : await sharedDependencies(own, path);
  if ('reason' in dependencies) {
    return { kind: 'compared', comparison: inconclusive(target, dependencies.reason, ids) };
  }
  const before = own === undefined ? undefined : await configFingerprint(own);
  let read: SpecReportRead | undefined;
  // The job's guarded launch without its hooks: the job's run signalled its started hooks once.
  const guard = new GuardedCommand({ ...input.guard.launch, hooks: undefined });
  const run = input.run ?? runE2eCommand;
  const clock = input.now ?? Date.now;
  const result: E2eResult = await run({
    command: input.command, cwd: path, hidden, ports: input.ports, changed: [], baseCommit: target, timeoutMs: input.timeoutMs ?? DEFAULT_E2E_TIMEOUT_MS, since: clock(), signal,
    ...(input.now !== undefined ? { now: input.now } : {}), ...(input.tmp !== undefined ? { tmp: input.tmp } : {}), ...(input.env !== undefined ? { env: input.env } : {}),
    guard, specReport: true, selection: ids, onArtifacts: (artifacts) => (read = artifacts.specReport), boundedProbes: true,
    // The bind first, then the job run's own hides inside it: a read denial wins over the bind.
    dependencyMounts: [{ kind: 'bind', ...dependencies }, ...(await hiddenUnder(own!, job.worktree!, dependencies.target, input.primaryHidden))],
  });
  const changed = own === undefined || before === undefined ? undefined : firstChange(before, await configFingerprint(own));
  if (result.aborted || signal.aborted) {
    // Cancelled: no comparison; a watched path of the job's worktree it changed, else a protected path of the target worktree the
    // guarded run found changed (its own result's changed), goes with it (the step's integrity stop).
    const lost = changed ?? (result.aborted ? result.changed : undefined);
    return lost === undefined ? { kind: 'aborted' } : { kind: 'aborted', changed: lost };
  }
  if (changed !== undefined) {
    return { kind: 'integrity', changed };
  }
  if (result.record.stop_code === 'sandbox_integrity_changed') {
    return { kind: 'integrity', changed: 'a protected path of the target worktree' };
  }
  // The command's ending only for the verdict: no record keeps it.
  return { kind: 'compared', comparison: compareTarget(ids, result.record, read, target, result.ending) };
}
