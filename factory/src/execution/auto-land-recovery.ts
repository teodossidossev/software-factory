// The automatic landing's recovery of a pushed job whose merge check failed twice or conflicted
// (src/execution/auto-land.ts): the runner's recover_landing request, factory-only, carries the
// landing's id and the Fix's text.
//
// The user's decision of 2026-12-13 11:50: when a pushed branch conflicts with main, the factory
// merges main into the branch with a merge commit, Claude resolves the conflict, then the Fix, one
// commit on top and a plain push, without rebase and without force push.
//
// Under the operation lock and the workspace's Git lock the run (created_at), the iteration, the open
// merge request's identity (the record's, the host's status) and both branch tips (the local branch,
// origin's) are checked to be the attempted commit before the worktree is attached again, and the
// engine of the recovery is chosen (workflow-landing-recovery.ts): after a retry that failed or timed
// out, a workflow run that can go back from its completed flow to its Fix stays on the workflow
// engine; any other is pinned to the classic engine (delivery) before the merge, and one that stayed
// is pinned before a conflict turn. The prepared commit is cleared. The base is fetched
// (resolveTarget) and, when it moved, merged into the branch in the worktree (`git merge --no-ff
// origin/<base>`). A clean merge, or a base already in the branch, goes straight to the Fix; a
// conflict is the merge conflict turn first (the merge left in progress, MERGE_HEAD), whose end
// (mergeConflictIdle) refuses remaining markers, stages and commits the merge (`git commit
// --no-edit`), or aborts it (`git merge --abort`) and stops the job (needs_human, mr_conflict). The
// job's base_commit becomes the merged base, so the Fix is reviewed against it; landing_recovery
// records the landing, the pushed commit, the base, the commit the Clean commit sits on (fix_parent_sha)
// and the merge request. The Fix is sent once per landing (a second request of the same id is
// refused); a failure before the job works puts the branch and the job back, local changes kept
// (putBack; landing_rollback_failed when it cannot). MR preparation then
// prepares against that base (MrPart's #target), commits one Clean
// commit on fix_parent_sha (recoveryCommitEffect), is ready without a hand-over (readyStep), and the
// push (checkRecoveryPush, before the plain push) checks the chain again. The merge and the end of its
// conflict turn are recorded as base_preparation events of the landing (base-preparation.ts):
// unchanged current, merged or resolved done, a conflict or a failure failed with its files.
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '../atomic.js';
import { pushedBranch, targetBranch } from '../continues.js';
import { FactoryError } from '../errors.js';
import { type Forge, forgeFor, type MergeRequest } from '../forge.js';
import { runGit } from '../git.js';
import { attachWorktree } from '../handoff.js';
import { type Job, type JobMr, type JobState, sameMr } from '../jobs.js';
import type { MergeCheckObservation } from '../merge-check.js';
import { type BaseOutcome, filesWithMarkers, gitFailure, type MrFailure, originUrl, resolveTarget, unmergedPaths } from '../mr.js';
import { mergeConflictPrompt } from '../prompts.js';
import { DENIED_TOOLS } from '../rules.js';
import type { Workspace } from '../registry.js';
import type { IdleOutcome, ImplementerSession } from '../session.js';
import type { DecisionNote } from '../decision-records.js';
import { readLanding, scrubText, writeLanding } from './auto-land.js';
import { recordBasePreparation } from './base-preparation.js';
import { sameRequest } from './mr-landing.js';
import type { JobStorePort, LockPort, SettingsPort } from './ports.js';
import type { FixOptions, Live } from './shared.js';
import { pinClassic, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { checkNotStarted, enterFix, forgetFix, landingRoute, onWorkflow, RECOVER_STARTED } from './workflow-landing-recovery.js';

// The Fix's text kept in the job's directory while the merge conflict turn runs.
export const LANDING_FIX_FILE = 'landing-fix.md';

// The decision note of every recovery transition.
export const RECOVERY_NOTE: DecisionNote = { by: 'rule', note: 'auto_land: recovery' };

const mismatch = (job: Pick<Job, 'workspace' | 'ticket'>, why: string): FactoryError =>
  new FactoryError('landing_recovery_mismatch', `The automatic landing's recovery of ${job.workspace}/${job.ticket} refused: ${why}.`);

// origin's tip of the branch (ls-remote), '' when it cannot be read.
async function remoteTip(checkout: string, branch: string): Promise<string> {
  const listed = await runGit(checkout, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], 1024 * 1024, 60_000);
  return listed.code === 0 ? listed.stdout.toString('utf8').split('\t')[0]!.trim() : '';
}

const isAncestor = async (cwd: string, ancestor: string, commit: string): Promise<boolean> => (await runGit(cwd, ['merge-base', '--is-ancestor', ancestor, commit])).code === 0;

// Git in the worktree as MR preparation runs it: each call bounded; one that must succeed throws.
const git = (cwd: string, args: string[]): ReturnType<typeof runGit> => runGit(cwd, args, 1024 * 1024, 60_000);
async function gitOk(cwd: string, args: string[]): Promise<string> {
  const result = await git(cwd, args);
  if (result.code !== 0) {
    throw new Error(gitFailure(args, result));
  }
  return result.stdout.toString('utf8').trim();
}

// How the merge of the base into the branch checked out in cwd ended: unchanged (the base already in
// it), merged (the merge commit), conflict (left in progress, MERGE_HEAD, with the unmerged files),
// failed (after the merge was aborted).
export type BaseMerge = { kind: 'unchanged' } | { kind: 'merged'; commit: string } | { kind: 'conflict'; files: string[] } | { kind: 'failed'; failure: MrFailure };

// `git merge --no-ff --no-edit origin/<base>` in cwd, origin/<base> being baseCommit (resolveTarget
// fetched it), without automatic maintenance.
export async function mergeBase(cwd: string, base: string, baseCommit: string): Promise<BaseMerge> {
  const ref = `origin/${base}`;
  const named = await git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (named.code !== 0 || named.stdout.toString('utf8').trim() !== baseCommit) {
    return { kind: 'failed', failure: { code: 'mr_merge_failed', message: `${ref} is not ${baseCommit}; nothing was merged.` } };
  }
  if (await isAncestor(cwd, baseCommit, 'HEAD')) {
    return { kind: 'unchanged' };
  }
  const args = ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'merge', '--no-ff', '--no-edit', ref];
  const merged = await git(cwd, args);
  if (merged.code === 0) {
    return { kind: 'merged', commit: await gitOk(cwd, ['rev-parse', 'HEAD']) };
  }
  const files = merged.code !== null && (await mergeInProgress(cwd)) ? await unmergedPaths(cwd) : [];
  if (files.length > 0) {
    return { kind: 'conflict', files };
  }
  await abortMerge(cwd);
  return { kind: 'failed', failure: { code: 'mr_merge_failed', message: `${gitFailure(args, merged)}.` } };
}

// A merge of the base as its base_preparation event records it: unchanged is current, merged done, a conflict (its files) or a
// failure failed.
export function baseMergeOutcome(merged: BaseMerge): BaseOutcome {
  switch (merged.kind) {
    case 'unchanged':
      return { state: 'current', files: [] };
    case 'merged':
      return { state: 'done', files: [] };
    case 'conflict':
      return { state: 'failed', files: merged.files };
    case 'failed':
      return { state: 'failed', files: [] };
  }
}

// Whether a merge is in progress in cwd (MERGE_HEAD exists).
export const mergeInProgress = async (cwd: string): Promise<boolean> => (await git(cwd, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])).code === 0;

// `git merge --abort` when a merge is in progress; never throws.
export async function abortMerge(cwd: string): Promise<void> {
  if (await mergeInProgress(cwd).catch(() => false)) {
    await git(cwd, ['merge', '--abort']).catch(() => undefined);
  }
}

// Refuses (landing_worktree_changed) a take-back on the workflow engine into a worktree still there (its
// removal failed at the push) that holds changes of tracked files or a merge in progress, or cannot be
// read: the merge, the Fix or a rollback would take them. Untracked files stay through all three.
async function checkUnchanged(job: Job, worktree: string): Promise<void> {
  if (!existsSync(worktree)) {
    return;
  }
  const status = await git(worktree, ['status', '--porcelain', '--untracked-files=no']);
  if (status.code !== 0 || status.stdout.length > 0 || (await mergeInProgress(worktree))) {
    throw new FactoryError('landing_worktree_changed', `The automatic landing's recovery of ${job.workspace}/${job.ticket} refused: its worktree ${status.code !== 0 ? 'cannot be read' : 'has changes that are not committed'}. Nothing was changed.`);
  }
}

// The take-back undone: a merge in progress aborted and the branch checked out in cwd back on sha, with
// `git reset --keep`, which leaves local changes and fails rather than lose one. Why it is not back, or
// undefined.
async function putBack(cwd: string, sha: string): Promise<string | undefined> {
  try {
    await abortMerge(cwd);
    const args = ['reset', '-q', '--keep', sha];
    const reset = await git(cwd, args);
    if (reset.code !== 0) {
      return gitFailure(args, reset);
    }
    const head = await gitOk(cwd, ['rev-parse', 'HEAD']);
    return head !== sha || (await mergeInProgress(cwd)) ? `the branch is on ${head}` : undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

// After the merge conflict turn: a file still holding a marker aborts the merge (mr_conflict); else
// the conflicted files and every tracked change are staged and the merge committed (`git commit
// --no-edit`), whose failure aborts it too. The merge commit, or the failure.
export async function commitMerge(cwd: string, files: string[]): Promise<{ commit: string } | { failure: MrFailure }> {
  const conflict = (detail: string): { failure: MrFailure } => ({ failure: { code: 'mr_conflict', message: `Merging main had conflicts in ${files.join(', ')}; ${detail} The merge was aborted.` } });
  const marked = await filesWithMarkers(cwd, files);
  if (marked.length > 0) {
    await abortMerge(cwd);
    return conflict(`conflict markers are left in ${marked.join(', ')}.`);
  }
  for (const file of files) {
    await gitOk(cwd, ['add', '--all', '--', `:(literal)${file}`]);
  }
  await gitOk(cwd, ['add', '--update']);
  const args = ['-c', 'core.editor=true', 'commit', '-q', '--no-edit'];
  const committed = await git(cwd, args);
  if (committed.code !== 0) {
    await abortMerge(cwd);
    return conflict(`${gitFailure(args, committed)}.`);
  }
  return { commit: await gitOk(cwd, ['rev-parse', 'HEAD']) };
}

// The Fix the recovery sends with the merge check's failure: its diagnostic and the last lines of
// its run's output (OBSERVED_TAIL_LINES), scrubbed (scrubText).
export function recoveryFix(observed: Pick<MergeCheckObservation, 'outcome' | 'diagnostic' | 'outputTail'>): string {
  const lines = [observed.outcome === 'conflict'
    ? 'The merge check of the pushed branch conflicted with the base. The factory merged the base into the branch with a merge commit; make the change work on the merged result.'
    : `The merge check of the pushed branch ${observed.outcome === 'timed_out' ? 'timed out' : 'failed'} twice on the change merged into the base. Make it pass on the merged result.`];
  if (observed.diagnostic !== undefined && observed.diagnostic.trim() !== '') {
    lines.push('', 'Diagnostic:', '', '```text', scrubText(observed.diagnostic.trim()), '```');
  }
  if (observed.outputTail.length > 0) {
    lines.push('', 'The last lines of the test command\'s output:', '', '```text', ...observed.outputTail.map(scrubText), '```');
  }
  return lines.join('\n');
}

// The landing's merge request of a recovered job (once pushed, the job's own), looked up on the host (GET only) among the open ones
// from the pushed branch into the job's base; landing_recovery_mismatch when it is not one of them
// (closed, retargeted): no other is taken and none is opened. merged: one merged from that branch into
// that base is taken too, with its merge commit and time.
export async function recoveryRequest(forge: Forge, job: Job, merged = false): Promise<JobMr & { reused: boolean }> {
  const mr = job.landing_recovery?.mr ?? job.mr!;
  const branch = pushedBranch(job);
  const same = (entry: MergeRequest): boolean => sameRequest(mr, forge.kind, entry);
  const open = (await forge.findOpen(branch, job.base)).find(same);
  const landed = open === undefined && merged ? (await forge.findMerged(branch, job.base)).find(same) : undefined;
  const found = open ?? landed;
  if (found === undefined) {
    throw mismatch(job, `merge request #${mr.number} is not open${merged ? ' or merged' : ''} from ${branch} into ${job.base} on the host`);
  }
  return {
    host: forge.kind, number: found.number, url: found.url, state: found.state, reused: true,
    ...(landed !== undefined ? { merge_commit: landed.merge_commit ?? null, merged_at: landed.merged_at } : {}),
  };
}

// The checks of a recovered branch's push (MrPart's #approve, before the plain push): commit's sole
// parent is fix_parent_sha; the pushed commit and the base are in it; the job's merge request is the
// landing's and open on the host, with exact (a recovery on the workflow engine) from the pushed branch
// into the base too (recoveryRequest); origin's branch is still the pushed commit.
// landing_recovery_mismatch otherwise. interrupted: called first when origin's branch is the commit
// already, an earlier push of it cut off before the job was pushed (the run's pin, ADR 0006; its failure,
// a runner holding the pin off, is thrown in place of the mismatch), and so before the request's state
// recorded on the job is asked: a status refresh may have closed it since.
export async function checkRecoveryPush(ports: { forge(): Promise<Forge>; gitLocked<T>(work: () => Promise<T>): Promise<T>; interrupted?(): Promise<unknown> }, job: Job, checkout: string, commit: string, exact = false): Promise<void> {
  const recovery = job.landing_recovery;
  if (recovery === undefined) {
    return;
  }
  if (recovery.fix_parent_sha === null) {
    throw mismatch(job, 'the base was not merged into the branch yet');
  }
  const parent = recovery.fix_parent_sha;
  await ports.gitLocked(async () => {
    const listed = await runGit(checkout, ['rev-list', '--parents', '-n', '1', commit]);
    const parents = listed.code === 0 ? listed.stdout.toString('utf8').trim().split(' ').slice(1) : [];
    if (parents.length !== 1 || parents[0] !== parent) {
      throw mismatch(job, `the commit to push is not one commit on ${parent}`);
    }
    if (!(await isAncestor(checkout, recovery.pushed_sha, commit)) || !(await isAncestor(checkout, recovery.base_sha, commit))) {
      throw mismatch(job, 'the commit to push does not contain the pushed commit and the base');
    }
    const tip = await remoteTip(checkout, pushedBranch(job));
    if (tip !== recovery.pushed_sha) {
      if (tip === commit) await ports.interrupted?.();
      throw mismatch(job, `origin's branch is ${tip === '' ? 'not readable' : tip}, not the pushed ${recovery.pushed_sha}`);
    }
  });
  if (job.mr === null || job.mr.state !== 'open' || !sameMr(job.mr, recovery.mr)) {
    throw mismatch(job, 'its merge request is not the landing\'s open one');
  }
  const forge = await ports.forge();
  const status = await forge.status(recovery.mr.number);
  if (status.state !== 'open' || !sameRequest(recovery.mr, forge.kind, status)) {
    throw mismatch(job, `merge request #${recovery.mr.number} is not open on the host`);
  }
  if (exact) {
    await recoveryRequest(forge, job);
  }
}

// TurnsPart.fix with fromLanding, the recovery Fix (a saved one cut off before its turn too): only from pushed, or from working after
// the merge conflict turn (invalid_state otherwise).
export function checkRecoveryFix(job: Job): void {
  if (job.landing_recovery === undefined || (job.state !== 'pushed' && job.state !== 'working')) {
    throw new FactoryError('invalid_state', `The automatic landing's recovery Fix needs a recovering pushed or working job; the job is ${job.state}.`);
  }
}

// The recovery Fix applied (TurnsPart.fix, the job with its counts): after the merge conflict turn the job works on with no state
// change; from pushed it goes to working.
export async function applyRecoveryFix(store: JobStorePort, job: Job, note: DecisionNote | undefined): Promise<Job> {
  if (job.state === 'working') {
    await store.jobs.write(job);
    return job;
  }
  // from: pushed (TurnsPart.fix, fromLanding)
  return store.transition(job, 'working', 'recover_landing', undefined, undefined, note);
}

// The landing's fence, for the parts that reach the recovery already (ControlPart's Archive and reset).
export { checkLandingFence } from './auto-land.js';

// ControlPart's recovery: its ports, and the peers it reaches late (the hand-over's worktree path, the Fix and the session of TurnsPart).
export function landingRecovery(store: JobStorePort, locks: LockPort, settings: SettingsPort, peers: () => { handover: Pick<RecoveryPeers, 'worktreePath'>; turns: Pick<RecoveryPeers, 'fix' | 'session'> }): LandingRecovery {
  return new LandingRecovery(store, locks, settings, () => ({
    worktreePath: (w, t) => peers().handover.worktreePath(w, t), fix: (job, content, options, note) => peers().turns.fix(job, content, options, note), session: (job, workspace) => peers().turns.session(job, workspace),
  }));
}

// What the recovery calls of the other parts.
export interface RecoveryPeers {
  worktreePath(workspace: string, ticket: string): string;
  fix(job: Job, content: string, options: FixOptions, note: DecisionNote): Promise<{ iteration: number; check_after_minutes: number }>;
  session(job: Job, workspace: Workspace): ImplementerSession;
  // The workspace's Forge (default: its checkout's origin, forgeFor).
  forge?(checkout: string): Promise<Forge>;
}

// The recovery's steps in the runner (see the top of this file): recover_landing, the merge conflict turn's end, and its orphan at sf serve's start.
export class LandingRecovery {
  readonly #store: JobStorePort;
  readonly #locks: LockPort;
  readonly #settings: SettingsPort;
  readonly #peers: () => RecoveryPeers;

  constructor(store: JobStorePort, locks: LockPort, settings: SettingsPort, peers: () => RecoveryPeers) {
    this.#store = store;
    this.#locks = locks;
    this.#settings = settings;
    this.#peers = peers;
  }

  // The checks of a recover_landing request, the same in sf serve and in the runner: a pushed job
  // with an open merge request, not recovering from this landing already.
  // A pushed job that already holds this landing's record was cut off before its Fix went out (the state change to working is
  // the dispatch): it is taken up again (recoverInRunner).
  // The request of a run on the workflow engine may be recorded closed or merged here (a status refresh): whether its take-back was
  // cut off, on the landing's record, is asked first (recoverInRunner, checkNotStarted), then that it is open.
  check(job: Job, landingId: string): void {
    if (job.landing_recovery?.landing_id === landingId && job.state !== 'pushed') {
      throw new FactoryError('landing_recovered', `${job.workspace}/${job.ticket} recovers from this landing already.`);
    }
    if (job.state !== 'pushed' || job.mr === null || !onWorkflow({ settings: this.#settings }, job)) {
      this.#checkOpen(job);
    }
  }

  #checkOpen(job: Job): void {
    if (job.state !== 'pushed' || job.mr?.state !== 'open') {
      throw new FactoryError('invalid_state', `The automatic landing's recovery needs a pushed job with an open merge request; the job is ${job.state}${job.mr === null ? '' : `, its merge request ${job.mr.state}`}.`);
    }
  }

  #fixPath(job: Pick<Job, 'workspace' | 'ticket'>): string {
    return join(this.#store.jobs.dir(job.workspace, job.ticket), LANDING_FIX_FILE);
  }

  // The runner's recover_landing: see the top of this file. Returns the job's state and iteration.
  recoverInRunner(workspaceName: string, ticket: string, request: { landing_id: string; fix: string }): Promise<{ state: JobState; iteration: number }> {
    return this.#locks.locked(async () => {
      let job = await this.#store.job(workspaceName, ticket);
      this.check(job, request.landing_id);
      // An attempt cut off before its Fix went out: still pushed, its prepared commit is the pushed one.
      const interrupted = job.landing_recovery?.landing_id === request.landing_id ? job.landing_recovery : undefined;
      const record = await readLanding(this.#settings.config.stateDir, request.landing_id);
      if (record === undefined || record.status !== 'recovering' || record.key.workspace !== workspaceName || record.key.ticket !== ticket
        || record.key.created_at !== job.created_at || record.key.iteration !== job.iteration || record.key.sha !== (interrupted?.pushed_sha ?? job.prepared_commit)) {
        throw mismatch(job, 'the job is not the run and iteration the landing attempted');
      }
      if (record.mr === null || job.mr === null || !sameMr(job.mr, record.mr)) {
        throw mismatch(job, 'its merge request is not the landing\'s');
      }
      const ports: WorkflowPorts = { store: this.#store, settings: this.#settings, locks: { locked: (work) => work(), gitLocked: (_workspace, work) => work() } }; // both locks are held where they are used
      checkNotStarted(ports, job, record);
      this.#checkOpen(job);
      const sha = record.key.sha;
      const workspace = await this.#settings.resolve(workspaceName);
      const checkout = workspace.workCheckout;
      const peers = this.#peers();
      const forge = peers.forge !== undefined ? await peers.forge(checkout) : forgeFor(await originUrl(checkout), this.#settings.config.forge);
      const status = await forge.status(record.mr.number);
      if (status.state !== 'open' || !sameRequest(record.mr, forge.kind, status)) {
        throw mismatch(job, `merge request #${record.mr.number} is not open on the host`);
      }
      const worktree = job.worktree ?? this.#peers().worktreePath(workspaceName, ticket);
      const branch = job.branch;
      const { target, route } = await this.#locks.gitLocked(workspaceName, async () => {
        if (interrupted !== undefined) {
          // The interrupted attempt's merge (never pushed) undone: the branch back on the pushed commit, then the attempt again.
          if (job.worktree !== null && (await runGit(job.worktree, ['rev-parse', '--git-dir']).catch(() => undefined))?.code === 0) {
            await abortMerge(job.worktree);
            await runGit(job.worktree, ['reset', '-q', '--hard', sha]);
          } else {
            await runGit(checkout, ['branch', '-f', branch, sha]);
          }
          const { landing_recovery: _interrupted, ...rest } = job;
          job = { ...rest, prepared_commit: sha };
        }
        const local = (await runGit(checkout, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).stdout.toString('utf8').trim();
        const remote = await remoteTip(checkout, pushedBranch(job));
        if (local !== sha || remote !== sha) {
          throw mismatch(job, `the branch tips (local ${local === '' ? 'missing' : local}, origin ${remote === '' ? 'not readable' : remote}) are not the attempted ${sha}`);
        }
        // The route, before anything of the take-back; a budget's refusal ends the recovery here. An interrupted attempt goes the classic way again.
        const chosen = interrupted === undefined ? await landingRoute(ports, job, record) : undefined;
        if (chosen !== undefined) {
          await checkUnchanged(job, worktree);
          await this.#markStarted(job, request.landing_id);
        }
        await attachWorktree(checkout, worktree, branch);
        return { target: await resolveTarget(worktree, targetBranch(job)), route: chosen };
      });
      if (route === undefined) {
        // The run leaves the workflow for the classic engine (delivery), under the lock held here.
        job = await pinClassic(ports, job, 'delivery');
      }
      let before = job;
      let undo = route !== undefined; // whether a failure has something to roll back
      let conflicted: { working: Job; files: string[] };
      try {
        const merged = await this.#locks.gitLocked(workspaceName, () => mergeBase(worktree, targetBranch(job), target.commit));
        await recordBasePreparation(this.#store.jobs, job, 'merge', baseMergeOutcome(merged), request.landing_id);
        if (merged.kind === 'failed') {
          throw new FactoryError(merged.failure.code, merged.failure.message);
        }
        undo = true;
        const recovery = { landing_id: request.landing_id, pushed_sha: sha, base_sha: target.commit, fix_parent_sha: null, mr: record.mr };
        if (merged.kind !== 'conflict') {
          const parent = merged.kind === 'merged' ? merged.commit : sha;
          // Written with the Fix's state change to working (the dispatch), not before: a job still pushed never counts as recovered.
          job = { ...job, worktree, prepared_commit: null, base_commit: target.commit, landing_recovery: { ...recovery, fix_parent_sha: parent } };
          if (route !== undefined) {
            await enterFix(ports, route, job, request.landing_id);
          }
          // from: pushed (check): recover_landing
          const sent = await this.#peers().fix(job, request.fix, { fromLanding: true }, RECOVERY_NOTE);
          return { state: 'working' as const, iteration: sent.iteration - 1 };
        }
        // The conflict turn is the classic engine's: a run still on the workflow is pinned before it.
        job = await pinClassic(ports, job, 'delivery');
        before = job;
        await writeFileAtomic(this.#fixPath(job), Buffer.from(request.fix));
        // from: pushed (check)
        const working = await this.#store.transition({ ...job, worktree, prepared_commit: null, base_commit: target.commit, landing_recovery: recovery }, 'working', 'recover_landing', undefined, undefined, RECOVERY_NOTE);
        conflicted = { working, files: merged.files };
      } catch (error) {
        if (route !== undefined) {
          forgetFix(ports, job);
          // The Fix is dispatched once the job works: its attempt is the pickup's to run again.
          if ((await this.#store.jobs.read(workspaceName, ticket))?.state === 'working') {
            throw error;
          }
        }
        if (undo) {
          // Nothing of the recovery stays: the merge aborted, the branch back on the pushed commit, the job as it was (its pin kept).
          const stuck = await this.#locks.gitLocked(workspaceName, () => putBack(worktree, sha));
          await rm(this.#fixPath(job), { force: true });
          if (stuck !== undefined) {
            // Not back: said on the job and as the landing's end, never passed off as restored.
            const failure = { code: 'landing_rollback_failed', message: `The automatic landing's recovery failed (${error instanceof Error ? error.message : String(error)}) and the branch ${branch} could not be put back on the pushed ${sha}: ${stuck}. Its worktree is ${worktree}.`.slice(0, 1000) };
            await this.#store.jobs.write({ ...before, worktree, error: failure });
            throw new FactoryError(failure.code, failure.message);
          }
          await this.#store.jobs.write({ ...before, worktree });
        }
        throw error;
      }
      const { working, files } = conflicted;
      this.#peers().session(working, workspace).send(mergeConflictPrompt({ ticket, targetRef: target.ref, targetCommit: target.commit, files }), DENIED_TOOLS);
      return { state: working.state, iteration: working.iteration };
    });
  }

  // The workflow route's take-back about to begin, on the landing's record as it is now: still recovering, else refused.
  async #markStarted(job: Job, landingId: string): Promise<void> {
    const { stateDir } = this.#settings.config;
    const record = await readLanding(stateDir, landingId);
    if (record?.status !== 'recovering') {
      throw mismatch(job, 'the landing no longer recovers');
    }
    await writeLanding(stateDir, landingId, { ...record, steps: { ...record.steps, [RECOVER_STARTED]: 1 } });
  }

  // The end of the merge conflict turn (TurnsPart's #idle, a merge in progress in a recovering job's
  // worktree): a failed turn, a file still holding a marker or a failing commit aborts the merge and
  // stops the job (needs_human, mr_conflict; the recovery's record goes, the pushed commit is the
  // prepared one again); else the merge is committed, fix_parent_sha recorded, and the Fix sent.
  // Only under the lock.
  async mergeConflictIdle(job: Job, live: Live, outcome: IdleOutcome): Promise<void> {
    const cwd = live.cwd;
    const recovery = job.landing_recovery!;
    const stop = async (message: string, files: string[] = []): Promise<void> => {
      await recordBasePreparation(this.#store.jobs, job, 'merge', { state: 'failed', files }, recovery.landing_id);
      // from: working (TurnsPart's #idle)
      await this.#store.transition(await this.#aborted(job, cwd), 'needs_human', 'mr_turn_end', { code: 'mr_conflict', message: message.slice(0, 1000) }, undefined, RECOVERY_NOTE);
    };
    // The merge undone in the turn: nothing to commit, the change stays off the reviewers.
    if (!(await mergeInProgress(cwd))) {
      await stop('Merging main had conflicts; the merge is no longer in progress after the conflict turn, so nothing was committed.');
      return;
    }
    const files = await unmergedPaths(cwd);
    if (!outcome.ok) {
      await stop(`Merging main had conflicts in ${files.join(', ')}; the conflict turn failed (${outcome.code}: ${outcome.message}). The merge was aborted.`, files);
      return;
    }
    const committed = await this.#locks.gitLocked(job.workspace, () => commitMerge(cwd, files));
    if ('failure' in committed) {
      await stop(committed.failure.message, files);
      return;
    }
    await recordBasePreparation(this.#store.jobs, job, 'merge', { state: 'done', files }, recovery.landing_id);
    const fix = await readFile(this.#fixPath(job), 'utf8').catch(() => recoveryFix({ outcome: 'conflict', diagnostic: undefined, outputTail: [] }));
    const next: Job = { ...job, landing_recovery: { ...recovery, fix_parent_sha: committed.commit } };
    await this.#store.jobs.write(next);
    await rm(this.#fixPath(job), { force: true });
    await this.#peers().fix(next, fix, { fromLanding: true }, RECOVERY_NOTE);
  }

  // Whether the idle of a working job is its merge conflict turn's: a recovering job whose merge is not committed yet.
  async inMergeConflict(job: Job, _cwd: string): Promise<boolean> {
    return job.landing_recovery !== undefined && job.landing_recovery.fix_parent_sha === null;
  }

  // TurnsPart's #idle: the end of the merge conflict turn (inMergeConflict) taken here (mergeConflictIdle); whether it was one.
  async idleIfMergeConflict(job: Job, live: Live, outcome: IdleOutcome): Promise<boolean> {
    if (!(await this.inMergeConflict(job, live.cwd))) {
      return false;
    }
    await this.mergeConflictIdle(job, live, outcome);
    return true;
  }

  // A merge conflict turn whose runner ended (sf serve's start): the merge aborted, the job stopped
  // (needs_human, mr_conflict), still on the pushed branch's path (#aborted). Only under the lock.
  async orphaned(job: Job): Promise<void> {
    // from: working (StartPart's recovery)
    await this.#store.transition(await this.#aborted(job, job.worktree), 'needs_human', 'recover', {
      code: 'mr_conflict', message: 'sf serve restarted during the merge conflict turn of the automatic landing\'s recovery; the merge was aborted.',
    }, undefined, RECOVERY_NOTE);
  }

  // The job after an aborted merge: the merge aborted in cwd, the Fix's text gone, and the branch kept on the pushed branch's
  // path, never the first push's commit and rebase: landing_recovery stays with the Clean commit to sit on the pushed commit and
  // the base the pushed commit already holds (its merge base with the merged base), which is also base_commit again; nothing prepared.
  async #aborted(job: Job, cwd: string | null): Promise<Job> {
    const recovery = job.landing_recovery!;
    const base = cwd === null ? undefined : await this.#locks.gitLocked(job.workspace, async () => {
      await abortMerge(cwd);
      const found = await git(cwd, ['merge-base', recovery.pushed_sha, recovery.base_sha]);
      return found.code === 0 ? found.stdout.toString('utf8').trim() : undefined;
    });
    await rm(this.#fixPath(job), { force: true });
    const held = base !== undefined && /^[0-9a-f]{40}([0-9a-f]{24})?$/u.test(base) ? base : recovery.pushed_sha;
    return { ...job, prepared_commit: null, base_commit: held, landing_recovery: { ...recovery, base_sha: held, fix_parent_sha: recovery.pushed_sha } };
  }
}
