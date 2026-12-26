// Rerun failed E2E specs at the frozen delivery target under the primary run's lock.
// Keep the comparison as evidence on the primary result because its verdict routes that run.
// Rebuild sandbox denials for the target and preserve denials inside the borrowed dependencies.
// The command can reach the same configured host ports as the primary run.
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
import { contextOf, RECOVERY_INVALID, stopInvalidRecovery, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { commandFacts, comparisonRetryFrom, stepHandler, stockEdge, usageKeysOf } from './workflow-dispatch-adapters.js';
import { positionOf } from '../workflow-checkpoint.js';
import { readBoundResult } from '../review-result-store.js';
import { E2E_TITLE, unavailableMessage } from './e2e-step.js';
import type { VerifiedSnapshot } from '../workflow-snapshot.js';

export const E2E_BASELINE_PREFIX = '.e2e-baseline-';

export interface E2eBaselineRun {
  job: Pick<Job, 'workspace' | 'ticket' | 'worktree' | 'target_commit'>;
  checkout: string;
  worktreeRoot: string;
  stateDir: string;
  gitLocked: <T>(work: () => Promise<T>) => Promise<T>;
  command: string;
  ports: readonly number[];
  primary: SpecReportRead | undefined;
  primaryTimedOut?: boolean;
  // Preserve the primary run's denials inside the mounted node_modules.
  primaryHidden: readonly string[];
  guard: GuardedCommand;
  signal: AbortSignal;
  timeoutMs?: number;
  run?: typeof runE2eCommand;
  now?: () => number;
  gitTimeoutMs?: number;
  tmp?: string;
  env?: NodeJS.ProcessEnv;
}

// A cancelled run can report a changed path so the caller can stop for an integrity failure.
export type E2eBaselineOutcome = { kind: 'aborted'; changed?: string } | { kind: 'integrity'; changed: string } | { kind: 'compared'; comparison: E2eBaselineComparison };

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

// Comparison reasons reach the job's stop and evidence, so omit messages that may name host paths.
function loggedCode(error: unknown): string {
  console.error(error);
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' ? code : 'an error inside the factory';
}

// An unreadable workflow counts as no opt-in. With no stepId, select the step from the checkpoint.
export async function baselineOptIn(ports: WorkflowPorts, job: Job, stepId?: string): Promise<boolean> {
  try {
    const recovery = await validateRecovery(ports, job);
    const workflow = recovery.snapshot.payload.workflow;
    return stepOptsIn(workflow, stepId ?? e2eStepOf(recovery.checkpoint, workflow));
  } catch (error) {
    console.error(`${job.workspace}/${job.ticket}: the workflow's e2e comparison setting could not be read: ${loggedCode(error)}`);
    return false;
  }
}

// At e2e_unavailable, an opted-in Retry must compare against the target pinned at Clean.
// Refuse a missing or mismatched pin so the retry cannot change the comparison target.
export async function e2eRetryPin(ports: WorkflowPorts, job: Job): Promise<MrTarget | undefined> {
  if (job.error?.code !== E2E_UNAVAILABLE || !(await baselineOptIn(ports, job))) {
    return undefined;
  }
  const compared = await stopComparisonTarget(ports, job);
  if (job.target_commit === null || compared === null || (compared !== undefined && compared !== job.target_commit)) {
    throw new FactoryError('invalid_state', E2E_RETRY_PIN_LOST);
  }
  return { ref: targetBranch(job), commit: job.target_commit, onPart: job.builds_on !== null && job.builds_on_commit === job.target_commit };
}

export const E2E_RETRY_PIN_LOST = "This E2E Retry's stored target is missing or is not the one its comparison ran at; only a new Clean sets it again.";

// Undefined allows Retry on the saved pin without a comparison. Null signals bad recovery data.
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

// Recover the infrastructure stop from the bound result so pickup preserves its request and Retry.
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
  return run?.outcome === 'unavailable' ? { code: E2E_UNAVAILABLE, message: unavailableMessage(run, job.iteration) } : undefined;
}

export const OPTED_RETRY_REFUSAL = 'sf retry of an e2e step that compares against the pinned target needs a Retry route the workflow declares from this step; tell the Implementer what to do, or abort the job.';

// Opted-in Retry requires a workflow edge so the run can keep its stored target.
export async function optedRetryAt(ports: WorkflowPorts, job: Job, kind: string, checkpoint: WorkflowCheckpointV1 | undefined, declared: boolean): Promise<boolean> {
  const opted = kind === 'retry' && job.error?.code === E2E_UNAVAILABLE && checkpoint !== undefined && (await baselineOptIn(ports, job));
  if (opted && !declared) {
    throw new FactoryError('invalid_state', OPTED_RETRY_REFUSAL);
  }
  return opted;
}

// At e2e_unavailable, a failed run means the comparison was inconclusive. Refuse Accept
// even if the comparison evidence is missing.
export function comparisonAccept(check: 'tests' | 'e2e', record: { outcome?: string } | undefined): void {
  if (check === 'e2e' && record?.outcome === 'failed') {
    throw new FactoryError('invalid_state', 'An Accept counts only over a proved failure; the E2E comparison with the pinned target proved nothing. Run the e2e specs again with sf retry.');
  }
}

// Return e2e to force a new primary run and comparison even if an old run record survived.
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

export function baselineRecovery(ports: WorkflowPorts, job: Job, workflow: EffectiveWorkflow): Pick<RecoveryOptions, 'baseline' | 'holds' | 'lostJoinProof'> {
  const dir = ports.store.jobs.dir(job.workspace, job.ticket);
  return {
    baseline: (checkpoint, attempt) => failureVerdict(dir, job, workflow, checkpoint, attempt),
    holds: (checkpoint, id, decision) => stagedProofHolds(dir, () => storedPin(ports.store.jobs, job), workflow, checkpoint, id, decision),
    lostJoinProof: (checkpoint, groupAttempt) => lostJoinProof(dir, workflow, checkpoint, groupAttempt),
  };
}

// Stop the job if an opted-in E2E attempt completed with a failure but the join lacks
// a failure completion for that attempt. Waiting cannot supply the missing proof.
export async function stopLostJoinProof(ports: WorkflowPorts, job: Job, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, groupAttempt: string): Promise<boolean> {
  if (!(await lostJoinProof(ports.store.jobs.dir(job.workspace, job.ticket), workflow, checkpoint, groupAttempt))) {
    return false;
  }
  await stopInvalidRecovery(ports, job);
  return true;
}

export const STANDALONE_RETRY_REFUSAL = "sf retry of this workflow's own e2e step is not carried out here; restart the job (sf restart) or abort it (sf abort).";

// Offer Retry for a step that compares against the pin only when a built-in Retry route can run.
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

// Use the workflow Retry route to keep the target pin even if the primary run never compared.
export async function workflowRetryRequest(ports: WorkflowPorts, job: Job, request: Pick<WorkflowDecisionRequestV1, 'cause' | 'evidence'>): Promise<boolean> {
  if (request.cause.kind !== 'infrastructure' || request.cause.code !== 'e2e_unavailable') {
    return false;
  }
  return comparisonRequest(request) || (await baselineOptIn(ports, job));
}

// Identify an opted-in E2E failure from the applied decision because the cursor may have moved.
// Without that attempt's verified comparison and matching run record, stop without sending a Fix.
// With no failed run to replay, resume can send a saved merge-conflict Fix.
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
  const { checkpoint } = recovery;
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

// Re-read the pin from job.json because the caller's copy may predate a target change.
// A different run or unverified comparison yields no Fix.
export async function baselineFixContent(ports: WorkflowPorts, job: Job, record: E2eRecord): Promise<string | undefined> {
  const recovery = await validateRecovery(ports, job).catch((error: unknown) => (console.error(error), undefined));
  const pin = recovery?.checkpoint === undefined ? undefined : await storedPin(ports.store.jobs, job);
  if (recovery?.checkpoint === undefined || pin === undefined || pin === null) {
    return undefined;
  }
  const labels = await fixableLabels(ports.store.jobs.dir(job.workspace, job.ticket), { target_commit: pin }, recovery.checkpoint, recovery.snapshot.payload.workflow);
  return labels === undefined ? undefined : e2eBaselineFixContent(record, pin, labels);
}

// Recheck the comparison proof after staging. If it fails, leave the decision pending.
export async function stagedApply(ports: WorkflowPorts, job: Job, store: WorkflowCheckpointStore, workflow: EffectiveWorkflow, id: string, decision: WorkflowDecision): Promise<WorkflowCheckpointV1> {
  const staged = await store.stageDecision(id, decision);
  if (!(await stagedProofHolds(ports.store.jobs.dir(job.workspace, job.ticket), () => storedPin(ports.store.jobs, job), workflow, staged, id, decision))) {
    await stopInvalidRecovery(ports, job);
    return staged;
  }
  return store.applyDecision(id);
}

// Return an inconclusive verdict for comparison errors and an aborted outcome for cancellation.
export async function runE2eBaseline(input: E2eBaselineRun): Promise<E2eBaselineOutcome> {
  const { job, signal } = input;
  const target = job.target_commit ?? '';
  if (signal.aborted) {
    return { kind: 'aborted' };
  }
  if (!FULL_SHA.test(target)) {
    return { kind: 'compared', comparison: inconclusive(target === '' ? '0'.repeat(40) : target, 'the job has no frozen delivery target') };
  }
  // A timed-out primary run may have reported only the specs it reached.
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
  // Try cleanup after cancellation or partial worktree setup too.
  const left = await removeCheckWorktree(options, path);
  if (left !== undefined && outcome.kind === 'compared') {
    return { kind: 'compared', comparison: { ...outcome.comparison, disposition: 'inconclusive', reason: 'the worktree at the target could not be removed' } };
  }
  return outcome;
}

export const DEPENDENCIES_FOLDER = 'node_modules';
export const LOCKFILE = 'package-lock.json';

// Check inode and device after opening because the lockfile may have been replaced.
async function regularBytes(path: string): Promise<Buffer | undefined> {
  const found = await lstat(path).catch(() => undefined);
  if (found === undefined || !found.isFile()) {
    return undefined;
  }
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch { // The file may be gone or a link. There is no lockfile to compare.
    return undefined;
  }
  try {
    const opened = await handle.stat();
    return opened.isFile() && opened.ino === found.ino && opened.dev === found.dev ? await handle.readFile() : undefined;
  } finally {
    await handle.close();
  }
}

// Borrow dependencies only with matching regular lockfiles. The target run uses
// a read-only mount and has no install step.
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
  } catch { // An occupied or unusable mount point rules out the comparison.
    return { reason: `the target has its own ${DEPENDENCIES_FOLDER}` };
  }
  return { source, target };
}

// Match both the worktree path and its real path so a read denial survives the bind.
// Skip vanished paths because there is nothing to mount over.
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
  const own = job.worktree === null ? undefined : await realpath(job.worktree);
  const dependencies = own === undefined ? { reason: 'the job has no worktree to take its dependencies from' } : await sharedDependencies(own, path);
  if ('reason' in dependencies) {
    return { kind: 'compared', comparison: inconclusive(target, dependencies.reason, ids) };
  }
  const before = own === undefined ? undefined : await configFingerprint(own);
  let read: SpecReportRead | undefined;
  // Suppress hooks because the primary run already fired them.
  const guard = new GuardedCommand({ ...input.guard.launch, hooks: undefined });
  const run = input.run ?? runE2eCommand;
  const clock = input.now ?? Date.now;
  const result: E2eResult = await run({
    command: input.command, cwd: path, hidden, ports: input.ports, changed: [], baseCommit: target, timeoutMs: input.timeoutMs ?? DEFAULT_E2E_TIMEOUT_MS, since: clock(), signal,
    ...(input.now !== undefined ? { now: input.now } : {}), ...(input.tmp !== undefined ? { tmp: input.tmp } : {}), ...(input.env !== undefined ? { env: input.env } : {}),
    guard, specReport: true, selection: ids, onArtifacts: (artifacts) => (read = artifacts.specReport), boundedProbes: true,
    // Apply the primary run's hides after the bind so read denials win.
    dependencyMounts: [{ kind: 'bind', ...dependencies }, ...(await hiddenUnder(own!, job.worktree!, dependencies.target, input.primaryHidden))],
  });
  const changed = own === undefined || before === undefined ? undefined : firstChange(before, await configFingerprint(own));
  if (result.aborted || signal.aborted) {
    // Keep a changed path on cancellation for the integrity stop. Prefer the job's worktree.
    const lost = changed ?? (result.aborted ? result.changed : undefined);
    return lost === undefined ? { kind: 'aborted' } : { kind: 'aborted', changed: lost };
  }
  if (changed !== undefined) {
    return { kind: 'integrity', changed };
  }
  if (result.record.stop_code === 'sandbox_integrity_changed') {
    return { kind: 'integrity', changed: 'a protected path of the target worktree' };
  }
  // Use the ending proof to distinguish an exit code from a signal.
  // The ending is used for the verdict only and is not saved with the comparison.
  return { kind: 'compared', comparison: compareTarget(ids, result.record, read, target, result.ending) };
}
