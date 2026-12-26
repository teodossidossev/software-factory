// Clean checks whether MR preparation can proceed. Its caller applies the outcome.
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

export interface PrepareMrOptions {
  // Settle a ledger Accept before the guard scan.
  beforeGuard?: () => Promise<void>;
  // Record the Accept once Clean has passed.
  onAccepted?: () => Promise<void>;
  retry?: boolean;
  // The move handler checks state. The earlier preparation checked sensitive paths.
  move?: boolean;
  note?: DecisionNote;
  // A failed hook can stop Clean between its checks.
  signal?: AbortSignal;
  // An E2E retry can reuse a target without fetching or resolving builds_on.
  pinned?: MrTarget;
}

export interface MrTarget {
  ref: string;
  commit: string;
  onPart: boolean;
}

const GUARD_ERRORS: readonly string[] = ['guard_terms_invalid', 'guard_failed'];

export async function retryReady(jobs: Pick<JobStore, 'readGate' | 'readGateOverride' | 'readReview'>, job: Job): Promise<string[]> {
  if (!(await exists(job.worktree!))) {
    throw new FactoryError('invalid_state', `sf retry needs the job's worktree; the job is ${job.state} (${job.error!.code}) and its worktree ${job.worktree} is missing.`);
  }
  return retryAccepted(jobs, job);
}

// After a gate override, accept paths from the Claude review alone, regardless of verdict.
// Jobs without Claude can take paths from the overridden gate verdict.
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

export const isGuardError = (error: unknown): error is FactoryError => error instanceof FactoryError && GUARD_ERRORS.includes(error.code);

// Call under the workspace's Git lock.
export async function mrTarget(jobs: JobStorePort['jobs'], job: Job, checkout: string): Promise<MrTarget> {
  // Keep the base from the recovered push so Clean does not rebase that merge onto a new target.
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

// Use the registry's guard setting if it can be read. Secrets always count.
// For guarded workspaces, add the private list and names from other unguarded workspaces.
export async function guardTermsOf(settings: Pick<SettingsPort, 'config' | 'resolve'>, workspace: Workspace): Promise<{ terms: GuardTerm[]; guarded: boolean }> {
  const guarded = (await settings.resolve(workspace.name).catch(() => workspace)).guard === true;
  return { terms: (await checkTerms({ workspace, guarded, configDir: configDir(), stateDir: settings.config.stateDir, envFiles: envFilePaths() })).terms, guarded };
}

// Use the workspace settings that approval just resolved.
export async function pushTerms(settings: Pick<SettingsPort, 'config'>, workspace: Workspace): Promise<GuardTerm[]> {
  return (await checkTerms({ workspace, guarded: workspace.guard === true, configDir: configDir(), stateDir: settings.config.stateDir, envFiles: envFilePaths() })).terms;
}

// Without a commit, check only the branch and saved MR text.
// Guard refusals name the match locations and withhold the terms.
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

const FULL_OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

// Approval binds the run and full OID even for an as-is or handed-over push.
// Use compare=false only until the exact commit to send can be checked.
export function checkPushApproval(job: Pick<Job, 'workspace' | 'ticket' | 'created_at' | 'branch'>, commit: string | undefined, approval: { run: string; oid: string } | undefined, compare = true): void {
  const sends = commit ?? `the tip of ${job.branch}, its full OID`;
  const again = `sf approve --commit ${commit ?? `<the full OID of the tip of ${job.branch}>`}`;
  if (approval === undefined) {
    throw new FactoryError('push_approval_required', `The push of ${job.workspace}/${job.ticket} needs your approval of this run and of the commit it sends (${sends}): approve it with that commit (${again}).`);
  }
  if (approval.run !== job.created_at || !FULL_OID.test(approval.oid) || (compare && approval.oid !== commit)) {
    throw new FactoryError('push_approval_required', `The push of ${job.workspace}/${job.ticket} was approved for ${approval.oid} of the run started at ${approval.run}; it would send ${sends} of the run started at ${job.created_at}. Approve it again with that commit (${again}).`);
  }
}

// On a stop, guarded is null if loading the guard terms failed before scanning.
export type CleanOutcome =
  | { kind: 'pass'; workspace: Workspace; target: MrTarget; afterTextTurn: boolean }
  | { kind: 'fix'; workspace: Workspace; content: string; guarded: boolean }
  | { kind: 'stop'; workspace: Workspace; code: string; message: string; guarded: boolean | null }
  | { kind: 'staged' };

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

// Call under the operation lock.
export async function prepareWorkflowClean(deps: CleanDeps, job: Job, sensitive: string[], options: PrepareMrOptions = {}): Promise<CleanOutcome> {
  const { workspace: workspaceName, ticket } = job;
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
  // Apply the staged Fix before scanning so the guard checks the next iteration.
  if (await deps.stagedFix(job)) {
    return { kind: 'staged' };
  }
  const workspace = live?.workspace ?? (await deps.settings.resolve(workspaceName));
  const cwd = job.worktree;
  options.signal?.throwIfAborted();
  // Abort the rebase so the guard reads the change on its own base.
  await deps.locks.gitLocked(workspaceName, () => abortRebase(cwd));
  options.signal?.throwIfAborted();
  await options.beforeGuard?.();
  const scanned = await scanClean(deps, job, workspace, cwd);
  if (scanned !== undefined) {
    return scanned;
  }
  options.signal?.throwIfAborted();
  const target = await deps.locks.gitLocked(workspaceName, async () => {
    await abortRebase(cwd);
    await checkBranchFree(workspace.workCheckout, cwd, job.branch, ticket);
    return options.pinned ?? mrTarget(deps.store.jobs, job, workspace.workCheckout);
  });
  await options.onAccepted?.();
  return { kind: 'pass', workspace, target, afterTextTurn };
}

// Journal the guard decision and scan before applying them so replay can skip a fresh scan.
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
    // Count original headings even if the Task dropped their pointers.
    const fixes = failed === null && hits.length > 0 ? guardFixCount(await appliedFixHeadings(deps.store.jobs, job, await readTask(workspace, job.ticket))) : 0;
    return { choice: failed !== null ? 'guard_stop' : hits.length === 0 ? 'prepare' : fixes < GUARD_MAX_FIXES ? 'guard_fix' : 'guard_stop', inputs: { hits, failed, fixes, guarded } };
  });
  if (inputs === undefined || branch === 'prepare') return undefined; // A staged Fix has no scan.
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
