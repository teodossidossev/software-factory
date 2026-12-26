// The checks of Clean and of a push that both engines share (MrPart's prepareMr and the workflow's
// Clean builtin, src/execution/workflow-builtin-guards.ts): MR preparation's target, the guard's
// terms, the guard's scan of the change at Clean with its Fix limit (GUARD_MAX_FIXES), and the push
// guard. prepareWorkflowClean runs Clean's checks and reports the outcome without acting on it: its
// caller (the dispatch, MrPart.prepareMr) owns the Fix, the stop and the one transition into
// preparing_mr.
//
// Clean's checks, in order: the state (checkPrepareMr, or checkRetryMr for sf retry), the sensitive
// paths of the reviewed iteration each accepted (neither for a part's move onto its base, whose handler
// checked the state and whose change was accepted before), the worktree, no turn of the Implementer running, a
// saved Fix not applied yet (it starts as saved: staged), a rebase left in progress aborted under the
// Git lock, beforeGuard (an Accept's settlement), the guard's scan of the change (journaledGuard: a
// replay applies the saved branch and scan), then under the Git lock the rebase aborted again, the
// branch free of the user's checkout and the target resolved, and last onAccepted (the user's Accept
// recorded once every check passed).
//
// A Retry's checks before MR preparation (retryReady: the worktree on disk, then retryAccepted: the
// clean verdict it needs and the paths it accepts), shared by the Retry and its admission.
import { buildsOnPoint, buildsOnTarget, notReadyAtPreparation } from '../builds-on.js';
import { targetBranch } from '../continues.js';
import type { DecisionNote } from '../decision-records.js';
import { envFilePaths } from '../env-file.js';
import { FactoryError } from '../errors.js';
import { appliedFixHeadings } from '../fix-history.js';
import {
  checkTerms, commitsToCheck, GUARD_MAX_FIXES, guardFixContent, guardFixCount, guardMessage, type GuardHit, type GuardTerm, MAX_GUARD_MESSAGE, scanBranch, scanChange, scanCommits,
  scanMrText, withheldHit, worktreeTree,
} from '../guard.js';
import { checkBranchFree } from '../handoff.js';
import { claudeReviews, type Job, type JobStore } from '../jobs.js';
import { actedVerdict } from '../review.js';
import { withoutDropped } from '../stops.js';
import { abortRebase, refuseGuardedLfs, resolveTarget } from '../mr.js';
import { configDir, type Workspace } from '../registry.js';
import { readTask } from '../task-file.js';
import { journaledGuard } from './continuation-journal.js';
import type { JobStorePort, LivePort, LockPort, SettingsPort } from './ports.js';
import { markedGroups } from './prompts.js';
import { exists } from './shared.js';

// What MR preparation takes beside the job and the accepted sensitive paths (prepareMr,
// prepareWorkflowClean and ControlMr share it): beforeGuard, an Accept's settlement written just
// before the guard; onAccepted, the user's Accept recorded once every check passed; retry, sf retry's
// state check (checkRetryMr) in place of checkPrepareMr; note, the transition's decision row.
export interface PrepareMrOptions {
  beforeGuard?: () => Promise<void>;
  onAccepted?: () => Promise<void>;
  retry?: boolean;
  // A finished part's move onto its base, on the workflow engine (MrPart.moveInRunner): neither checkPrepareMr nor the question
  // about sensitive paths, which the iteration's first preparation answered; the MR text turn is told no earlier error.
  move?: boolean;
  note?: DecisionNote;
  // The guarded Clean's cancellation (a failed hook of the step): Clean stops before each of its
  // steps (the rebase's abort, the guard's scan, the target's resolution), throwing the signal's reason.
  signal?: AbortSignal;
  // The stored target an opted-in E2E Retry prepares on (src/execution/e2e-baseline.ts's e2eRetryPin):
  // every check of Clean runs, but no target is resolved (no fetch, no builds_on resolution).
  pinned?: MrTarget;
}

// MR preparation's target: its ref, its commit and whether it is a part's prepared commit.
export interface MrTarget {
  ref: string;
  commit: string;
  onPart: boolean;
}

const GUARD_ERRORS: readonly string[] = ['guard_terms_invalid', 'guard_failed'];

// A Retry's checks in the runner before MR preparation (MrPart.retryMrInRunner, and its admission
// with no effect, MrPart.admitRetry): the worktree on disk and the clean verdict it needs
// (retryAccepted); the paths that preparation accepts.
export async function retryReady(jobs: Pick<JobStore, 'readGate' | 'readGateOverride' | 'readReview'>, job: Job): Promise<string[]> {
  if (!(await exists(job.worktree!))) {
    throw new FactoryError('invalid_state', `sf retry needs the job's worktree; the job is ${job.state} (${job.error!.code}) and its worktree ${job.worktree} is missing.`);
  }
  return retryAccepted(jobs, job);
}

// The paths a Retry's MR preparation accepts (MrPart.retryMrInRunner's header): those of the last
// iteration's Claude review, and of its gate when the gate's verdict was clean; after a gate override,
// the review's alone, whatever its verdict; without the Claude review the gate's (a clean one, or any
// after an override). invalid_state without the clean verdict it needs.
export async function retryAccepted(jobs: Pick<JobStore, 'readGate' | 'readGateOverride' | 'readReview'>, job: Job): Promise<string[]> {
  const { workspace: workspaceName, ticket } = job;
  const gate = job.iteration > 0 ? await jobs.readGate(workspaceName, ticket, job.iteration) : undefined;
  const overridden = (await jobs.readGateOverride(workspaceName, ticket, job.iteration)) !== undefined;
  const gateClean = gate !== undefined && 'verdict' in gate && actedVerdict(withoutDropped(gate)) === 'clean';
  if (claudeReviews(job)) {
    const review = job.iteration > 0 ? await jobs.readReview(workspaceName, ticket, job.iteration) : undefined;
    if (review === undefined || !('verdict' in review) || (!overridden && actedVerdict(withoutDropped(review)) !== 'clean')) {
      throw new FactoryError('invalid_state', `sf retry needs a clean Claude review of the last iteration (${job.iteration}); tell the Implementer to go on.`);
    }
    return [...new Set([...review.accepted_sensitive, ...(!overridden && gateClean ? gate.accepted_sensitive : [])])];
  }
  if (!overridden && !gateClean) {
    throw new FactoryError('invalid_state', `sf retry needs a clean gate verdict of the last iteration (${job.iteration}); tell the Implementer to go on.`);
  }
  return gate !== undefined && 'verdict' in gate ? gate.accepted_sensitive : [];
}

// Whether an error is one of the guard's own (its terms could not be read, or its scan failed).
export const isGuardError = (error: unknown): error is FactoryError => error instanceof FactoryError && GUARD_ERRORS.includes(error.code);

// The target of MR preparation, under the workspace's Git lock: a recovered pushed branch's base;
// for a job that builds on a ticket not merged yet, that ticket's current prepared commit
// (builds_on_not_ready when it has none: it is being changed); otherwise targetBranch on origin.
export async function mrTarget(jobs: JobStorePort['jobs'], job: Job, checkout: string): Promise<MrTarget> {
  // A recovered pushed branch is prepared against the base it merged, never a newer one: its Clean commit goes on that merge, not rebased.
  if (job.landing_recovery !== undefined) {
    return { ref: targetBranch(job), commit: job.landing_recovery.base_sha, onPart: false };
  }
  const buildsOn = job.builds_on;
  if (buildsOn !== null) {
    const point = await buildsOnPoint(jobs, job.workspace, checkout, buildsOn);
    if (point === undefined) {
      throw notReadyAtPreparation(job.ticket, buildsOn);
    }
    if (point !== 'merged') {
      return { ...(await buildsOnTarget(checkout, point)), onPart: true };
    }
  }
  return { ...(await resolveTarget(checkout, targetBranch(job))), onPart: false };
}

// The terms of a check of the guard: the secrets, and the names of the user's other workspaces when
// the workspace is guarded as the registry holds it now (when it cannot be read, as in hand), and that guarded.
export async function guardTermsOf(settings: Pick<SettingsPort, 'config' | 'resolve'>, workspace: Workspace): Promise<{ terms: GuardTerm[]; guarded: boolean }> {
  const guarded = (await settings.resolve(workspace.name).catch(() => workspace)).guard === true;
  return { terms: (await checkTerms({ workspace, guarded, configDir: configDir(), stateDir: settings.config.stateDir, envFiles: envFilePaths() })).terms, guarded };
}

// The terms of the push check: the workspace as approve resolved it, just before.
export async function pushTerms(settings: Pick<SettingsPort, 'config'>, workspace: Workspace): Promise<GuardTerm[]> {
  return (await checkTerms({ workspace, guarded: workspace.guard === true, configDir: configDir(), stateDir: settings.config.stateDir, envFiles: envFilePaths() })).terms;
}

// The guard's check before a push or a merge request the factory makes: with commit, the commits the
// push of it to origin publishes, and in a guarded workspace no LFS file (guard_failed); always the
// branch name and the job's MR text. A hit refuses with guard_hit, naming the places only; nothing is
// pushed and the job is not changed.
export async function checkPushGuard(jobs: JobStorePort['jobs'], settings: Pick<SettingsPort, 'config'>, job: Job, workspace: Workspace, commit: string | undefined): Promise<void> {
  const checkout = workspace.workCheckout;
  const terms = await pushTerms(settings, workspace);
  const hits: GuardHit[] = [];
  if (commit !== undefined) {
    await (workspace.guard === true ? refuseGuardedLfs(checkout, job.base, commit) : undefined);
    hits.push(...(await scanCommits(checkout, await commitsToCheck(checkout, { rev: commit, remote: 'origin', history: false }), terms)));
  }
  hits.push(...scanBranch(job.branch, terms));
  const text = await jobs.readMrText(job.workspace, job.ticket);
  if (text !== undefined) {
    hits.push(...scanMrText(text, terms));
  }
  if (hits.length === 0) {
    return;
  }
  const key = `${job.workspace}/${job.ticket}`;
  const message = commit !== undefined
    ? `The guard refused the push of ${key}: ${guardMessage(hits, terms)}. See the matches with: sf guard ${job.workspace} ${commit.slice(0, 12)} --mr ${job.ticket}`
    : `The guard refused the merge request of ${key}: ${guardMessage(hits, terms)}. See the matches with: sf guard ${job.workspace} --mr ${job.ticket}`;
  throw new FactoryError('guard_hit', message.slice(0, MAX_GUARD_MESSAGE));
}

// A full lowercase commit OID (SHA-1 or SHA-256).
const FULL_OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

// The push's explicit approval (MrPart's #prepareApprovedPush, under the lock, just before the send):
// the run (the job's created_at) and the full commit OID the request carries, as the user saw and chose
// them (the dashboard's Approve and Create MR, sf approve and sf mr create --commit), or as the automatic
// landing verified them under the user's standing delegation. On a workflow claim every push needs one,
// and both must be the job's run and the exact commit it sends, a tip pushed as it is (asIs) and a
// handed-over branch's commit included: none, or a stale run or commit, is push_approval_required. A
// classic claim keeps its behaviour: no approval is checked. An approved commit that is not a full
// lowercase OID never is the commit sent. commit: the commit the push sends, undefined while it is not
// known yet (the tip of a push as it is, a handed-over branch's): the refusal names the branch's tip.
// compare: false before the commit is known for sure (MrPart's #guardedPush): the run and the form only.
export function checkPushApproval(job: Pick<Job, 'workspace' | 'ticket' | 'created_at' | 'engine' | 'branch'>, commit: string | undefined, approval: { run: string; oid: string } | undefined, compare = true): void {
  if (job.engine !== 'workflow') {
    return;
  }
  const sends = commit ?? `the tip of ${job.branch}, its full OID`;
  const again = `sf approve --commit ${commit ?? `<the full OID of the tip of ${job.branch}>`}`;
  if (approval === undefined) {
    throw new FactoryError('push_approval_required', `The push of ${job.workspace}/${job.ticket} needs your approval of this run and of the commit it sends (${sends}): approve it with that commit (${again}).`);
  }
  if (approval.run !== job.created_at || !FULL_OID.test(approval.oid) || (compare && approval.oid !== commit)) {
    throw new FactoryError('push_approval_required', `The push of ${job.workspace}/${job.ticket} was approved for ${approval.oid} of the run started at ${approval.run}; it would send ${sends} of the run started at ${job.created_at}. Approve it again with that commit (${again}).`);
  }
}

// How Clean ended: passed (the workspace, the target and whether an MR text turn ran before: the
// next is told the previous error), a Guard Fix to write (its content), a stop (its code and message),
// or a saved Fix that started as saved. guarded: the workspace's guard as the scan read it (null
// when the scan did not get that far).
export type CleanOutcome =
  | { kind: 'pass'; workspace: Workspace; target: MrTarget; afterTextTurn: boolean }
  | { kind: 'fix'; workspace: Workspace; content: string; guarded: boolean }
  | { kind: 'stop'; workspace: Workspace; code: string; message: string; guarded: boolean | null }
  | { kind: 'staged' };

// What Clean reads and runs beside the job: the store, the locks, the settings, the live sessions,
// the state checks (checkPrepareMr's accepted, checkRetryMr), the unaccepted sensitive paths, and a
// saved Fix started as saved (TurnsPart.resumeFix, in the continuation's journal).
export interface CleanDeps {
  store: JobStorePort;
  locks: Pick<LockPort, 'gitLocked'>;
  settings: Pick<SettingsPort, 'config' | 'resolve'>;
  sessions: LivePort;
  checkPrepare(job: Job, accepted: boolean): boolean;
  checkRetry(job: Job): void;
  unaccepted(job: Job, sensitive: string[]): Promise<Parameters<typeof markedGroups>[0]>;
  stagedFix(job: Job): Promise<boolean>;
}

// Clean's checks (the file's header), its outcome reported, nothing acted on. Only under the lock.
export async function prepareWorkflowClean(deps: CleanDeps, job: Job, sensitive: string[], options: PrepareMrOptions = {}): Promise<CleanOutcome> {
  const { workspace: workspaceName, ticket } = job;
  // Whether the MR text turn is told the previous error: an earlier MR text turn ran.
  let afterTextTurn: boolean;
  if (options.move === true) {
    afterTextTurn = false;
  } else if (options.retry === true) {
    deps.checkRetry(job);
    afterTextTurn = job.mr_attempts > 0;
  } else {
    afterTextTurn = deps.checkPrepare(job, options.onAccepted !== undefined);
  }
  const unacknowledged = options.move === true ? [] : markedGroups(await deps.unaccepted(job, sensitive));
  if (unacknowledged.length > 0) {
    const lines = unacknowledged.map((group) => `${group.label.charAt(0).toUpperCase()}${group.label.slice(1)} in the reviewed iteration: ${group.paths.join(', ')}.`);
    throw new FactoryError('sensitive_unacknowledged', `${lines.join(' ')} Each must be named in the accepted sensitive paths with the reason it is needed; otherwise it is a fix item.`);
  }
  if (job.worktree === null || !(await exists(job.worktree))) {
    throw new FactoryError('worktree_missing', `The worktree of ${workspaceName}/${ticket} is missing; sf reset the ticket and start again.`);
  }
  const live = deps.sessions.live.get(`${workspaceName}/${ticket}`);
  if (live?.session.busy === true) {
    throw new FactoryError('turn_running', 'A turn of the Implementer is running; wait for it to end.');
  }
  // A Fix of this iteration saved and not applied goes first, before the guard, the gate and any check: the guard reads its next iteration.
  if (await deps.stagedFix(job)) {
    return { kind: 'staged' };
  }
  const workspace = live?.workspace ?? (await deps.settings.resolve(workspaceName));
  const cwd = job.worktree;
  options.signal?.throwIfAborted();
  // A rebase left in progress when sf serve restarted during a conflict turn: aborted before the guard reads the worktree, so it sees the change and not the target's files.
  await deps.locks.gitLocked(workspaceName, () => abortRebase(cwd));
  options.signal?.throwIfAborted();
  await options.beforeGuard?.();
  const scanned = await scanClean(deps, job, workspace, cwd);
  if (scanned !== undefined) {
    return scanned;
  }
  options.signal?.throwIfAborted();
  const target = await deps.locks.gitLocked(workspaceName, async () => {
    // A rebase left in progress when sf serve restarted during a conflict turn.
    await abortRebase(cwd);
    // No turn while the user's checkout holds the branch.
    await checkBranchFree(workspace.workCheckout, cwd, job.branch, ticket);
    // A pinned Retry keeps its stored target: only a new Clean resolves one.
    return options.pinned ?? mrTarget(deps.store.jobs, job, workspace.workCheckout);
  });
  await options.onAccepted?.();
  return { kind: 'pass', workspace, target, afterTextTurn };
}

// The guard's check of the change at Clean: the worktree's change as the factory would commit it.
// Hits are a Guard Fix (the usual iteration and its reviews) until GUARD_MAX_FIXES were written, then
// a stop; undefined when nothing was found. In a continuation's journal the branch is saved before
// its writes with the scan it was chosen on (journaledGuard); a replay applies the saved branch and
// scan and scans nothing again.
async function scanClean(deps: CleanDeps, job: Job, workspace: Workspace, cwd: string): Promise<CleanOutcome | undefined> {
  const { choice: branch, inputs } = await journaledGuard(job, async () => {
    let terms: GuardTerm[] = [], guarded: boolean | null = null, hits: GuardHit[] = [], failed: { code: string; message: string } | null = null;
    try {
      ({ terms, guarded } = await guardTermsOf(deps.settings, workspace));
      hits = (await scanChange(cwd, job.base_commit!, await worktreeTree(cwd, job.base_commit!), terms)).map((hit) => withheldHit(hit, terms));
    } catch (error) {
      if (!isGuardError(error)) throw error;
      failed = { code: error.code, message: error.message };
    }
    // Counted on the original headings of the job's applied Fixes, pointers the Task dropped included (src/fix-history.ts).
    const fixes = failed === null && hits.length > 0 ? guardFixCount(await appliedFixHeadings(deps.store.jobs, job, await readTask(workspace, job.ticket))) : 0;
    return { choice: failed !== null ? 'guard_stop' : hits.length === 0 ? 'prepare' : fixes < GUARD_MAX_FIXES ? 'guard_fix' : 'guard_stop', inputs: { hits, failed, fixes, guarded } };
  });
  if (inputs === undefined || branch === 'prepare') return undefined; // a replay of a staged Fix's branch has no guard step
  const { hits, failed, fixes, guarded } = inputs;
  if (failed !== null) {
    return { kind: 'stop', workspace, code: failed.code, message: failed.message, guarded };
  }
  if (branch === 'guard_fix') {
    return { kind: 'fix', workspace, content: guardFixContent(hits, []), guarded: guarded === true };
  }
  const message = `The guard found text that must not be published in this repository, after ${fixes} Guard fixes: ${guardMessage(hits, [])}. Remove it (sf say, or by hand and sf say), or drop a false positive with a "!" line in guard-terms.txt and sf retry. See the matches with: sf guard ${job.workspace} --worktree ${job.ticket}`;
  return { kind: 'stop', workspace, code: 'guard_hit', message: message.slice(0, MAX_GUARD_MESSAGE), guarded };
}
