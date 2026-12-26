// Recover a pushed job after a merge check conflict or repeated failure or timeout.
// ADR 0005, Git after the push. Merge the base into the pushed branch, then add one Fix commit.
// Check the workflow route and budget before changing Git. A recorded take-back blocks replay
// while the job is pushed. Once the job is working, pickup owns the attempt.
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ownedImplementerSession } from '../agent-scratch.js';
import { writeFileAtomic } from '../atomic.js';
import { pushedBranch, targetBranch } from '../continues.js';
import { FactoryError } from '../errors.js';
import { type Forge, forgeFor, type MergeRequest } from '../forge.js';
import { runGit } from '../git.js';
import { attachWorktree } from '../handoff.js';
import { type Job, type JobMr, type JobState, sameMr } from '../jobs.js';
import type { MergeCheckObservation } from '../merge-check.js';
import { type BaseOutcome, filesWithMarkers, gitFailure, type MrFailure, originUrl, resolveTarget, unmergedPaths } from '../mr.js';
import { DENIED_TOOLS } from '../rules.js';
import type { Workspace } from '../registry.js';
import type { IdleOutcome, ImplementerSession } from '../session.js';
import { TASK_DIR } from '../task-file.js';
import { removeOwnWorktree } from '../worktree.js';
import type { DecisionNote } from '../decision-records.js';
import { readLanding, scrubText, writeLanding } from './auto-land.js';
import { recordBasePreparation } from './base-preparation.js';
import { sameRequest } from './mr-landing.js';
import type { JobStorePort, LockPort, SettingsPort } from './ports.js';
import { mergeConflictTurn, readJobFindings, sessionBlocks } from './prompts.js';
import type { FixOptions, Live } from './shared.js';
import { budgetStopNow, settledBeforeStop } from './workflow-budget.js';
import { checkpointStore, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { checkNotStarted, enterFix, landingRoute, leaveFix, RECOVER_STARTED } from './workflow-landing-recovery.js';

// Keep the Fix on disk across the merge conflict turn and runner restarts.
export const LANDING_FIX_FILE = 'landing-fix.md';

export const RECOVERY_NOTE: DecisionNote = { by: 'rule', note: 'auto_land: recovery' };

const mismatch = (job: Pick<Job, 'workspace' | 'ticket'>, why: string): FactoryError =>
  new FactoryError('landing_recovery_mismatch', `The automatic landing's recovery of ${job.workspace}/${job.ticket} refused: ${why}.`);

// An empty tip means the remote branch is absent or unreadable.
async function remoteTip(checkout: string, branch: string): Promise<string> {
  const listed = await runGit(checkout, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], 1024 * 1024, 60_000);
  return listed.code === 0 ? listed.stdout.toString('utf8').split('\t')[0]!.trim() : '';
}

const said = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const isAncestor = async (cwd: string, ancestor: string, commit: string): Promise<boolean> => (await runGit(cwd, ['merge-base', '--is-ancestor', ancestor, commit])).code === 0;

const git = (cwd: string, args: string[]): ReturnType<typeof runGit> => runGit(cwd, args, 1024 * 1024, 60_000);
async function gitOk(cwd: string, args: string[]): Promise<string> {
  const result = await git(cwd, args);
  if (result.code !== 0) {
    throw new Error(gitFailure(args, result));
  }
  return result.stdout.toString('utf8').trim();
}

// A conflict leaves MERGE_HEAD for the conflict turn. An unsuccessful abort can leave it too.
export type BaseMerge = { kind: 'unchanged' } | { kind: 'merged'; commit: string } | { kind: 'conflict'; files: string[] } | { kind: 'failed'; failure: MrFailure };

// Git can overwrite ignored files even with --no-overwrite-ignore. Check the paths the base
// brings, including file and directory collisions. If either listing fails, refuse the merge.
export async function ignoredInTheWay(cwd: string, baseCommit: string): Promise<string | undefined> {
  const list = async (args: string[]): Promise<string[] | undefined> => {
    const listed = await runGit(cwd, args, 64 * 1024 * 1024, 60_000);
    return listed.code === 0 ? listed.stdout.toString('utf8').split('\0').filter((path) => path !== '') : undefined;
  };
  const ignored = await list(['ls-files', '--others', '--ignored', '--exclude-standard', '-z']);
  const incoming = await list(['diff', '--name-only', '-z', '--no-renames', '--diff-filter=d', `HEAD...${baseCommit}`]);
  if (ignored === undefined || incoming === undefined) {
    return 'the worktree\'s ignored files could not be compared with it';
  }
  const within = (path: string): string[] => path.split('/').map((_part, index, parts) => parts.slice(0, index + 1).join('/'));
  const files = new Set(incoming);
  const folders = new Set(incoming.flatMap((path) => within(path).slice(0, -1)));
  const lost = ignored.filter((path) => folders.has(path) || within(path).some((part) => files.has(part)));
  return lost.length === 0 ? undefined : `it would overwrite ignored files of the worktree (${someOf(lost)})`;
}

const someOf = (paths: string[]): string => `${paths.slice(0, 5).map(scrubText).join(', ')}${paths.length > 5 ? `, and ${paths.length - 5} more` : ''}`;

// Verify the fetched ref before merging so a moved ref cannot change the base.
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
  const refused = await ignoredInTheWay(cwd, baseCommit);
  if (refused !== undefined) {
    return { kind: 'failed', failure: { code: 'mr_merge_failed', message: `${ref} was not merged: ${refused}.` } };
  }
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

export const mergeInProgress = async (cwd: string): Promise<boolean> => (await git(cwd, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])).code === 0;

// Never throws. Check the worktree separately if you need to verify that the abort succeeded.
export async function abortMerge(cwd: string): Promise<void> {
  if (await mergeInProgress(cwd).catch(() => false)) {
    await git(cwd, ['merge', '--abort']).catch(() => undefined);
  }
}

// Require a clean tracked worktree on the job branch or a detached HEAD before reattaching it.
// Return the detached commit so rollback can restore it. Git checks for untracked collisions,
// and ignoredInTheWay checks paths that Git can overwrite.
async function checkUnchanged(job: Job, worktree: string): Promise<string | undefined> {
  if (!existsSync(worktree)) {
    return undefined;
  }
  const refuse = (why: string): FactoryError =>
    new FactoryError('landing_worktree_changed', `The automatic landing's recovery of ${job.workspace}/${job.ticket} refused: its worktree ${why}. Nothing was changed.`);
  const status = await git(worktree, ['status', '--porcelain', '--untracked-files=no']);
  const on = await git(worktree, ['symbolic-ref', '-q', 'HEAD']);
  if (status.code !== 0 || (on.code !== 0 && on.code !== 1)) {
    throw refuse('cannot be read');
  }
  if (status.stdout.length > 0 || (await mergeInProgress(worktree))) {
    throw refuse('has changes that are not committed');
  }
  const ref = on.stdout.toString('utf8').trim();
  if (on.code === 0 && ref !== `refs/heads/${job.branch}`) {
    throw refuse(`is on ${ref.replace(/^refs\/heads\//u, '')}, not on ${job.branch}`);
  }
  return on.code === 0 ? undefined : gitOk(worktree, ['rev-parse', 'HEAD']);
}

// Ignore the generated Task copy when deciding if removing a new worktree would lose changes.
async function madeMeanwhile(worktree: string, ticket: string): Promise<string | undefined> {
  if (!existsSync(worktree)) {
    return undefined;
  }
  const status = await git(worktree, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all', '--ignored=traditional', '--ignore-submodules=none']);
  if (status.code !== 0) {
    return 'it cannot be read, so it was not removed';
  }
  const paths = status.stdout.toString('utf8').split('\0').map((entry) => entry.slice(3)).filter((path) => path !== '' && path !== `${TASK_DIR}/${ticket}.md`);
  return paths.length === 0 ? undefined
    : `it has changes made meanwhile (${someOf(paths)}), so it was not removed`;
}

// Use reset --keep to preserve local changes. Reset only the job branch, at the pushed commit
// or a merge whose first parent is that commit. Return the reason if restoration fails.
async function putBack(cwd: string, branch: string, sha: string): Promise<string | undefined> {
  try {
    const on = await gitOk(cwd, ['rev-parse', '--symbolic-full-name', 'HEAD']);
    if (on !== `refs/heads/${branch}`) {
      return `the worktree is on ${on}`;
    }
    const [tip, first, second] = (await gitOk(cwd, ['rev-list', '--parents', '-n', '1', 'HEAD'])).split(' ');
    if (tip !== sha && (first !== sha || second === undefined)) {
      return `the branch has a commit made meanwhile, ${tip}`;
    }
    await abortMerge(cwd);
    const args = ['reset', '-q', '--keep', sha];
    const reset = await git(cwd, args);
    if (reset.code !== 0) {
      return gitFailure(args, reset);
    }
    const head = await gitOk(cwd, ['rev-parse', 'HEAD']);
    return head !== sha || (await mergeInProgress(cwd)) ? `the branch is on ${head}` : undefined;
  } catch (error) {
    return said(error);
  }
}

// Abort the merge and discard the conflict turn's tracked edits, including edits outside
// the merge. A hard reset can remove untracked paths in the way. Return any rollback failure.
async function giveUp(cwd: string, branch: string, sha: string): Promise<string | undefined> {
  try {
    await abortMerge(cwd);
    const on = await gitOk(cwd, ['rev-parse', '--symbolic-full-name', 'HEAD']);
    if (on !== `refs/heads/${branch}`) {
      return `the worktree is on ${on}`;
    }
    await gitOk(cwd, ['reset', '-q', '--hard', sha]);
    const head = await gitOk(cwd, ['rev-parse', 'HEAD']);
    if (head !== sha || (await mergeInProgress(cwd))) {
      return `the branch is on ${head}`;
    }
    return (await gitOk(cwd, ['status', '--porcelain', '--untracked-files=no'])) === '' ? undefined : 'the worktree still has changes';
  } catch (error) {
    return said(error);
  }
}

// Try every rollback part even if an earlier part failed.
async function eachPart(parts: Array<[failed: string, part: () => Promise<string | undefined | void>]>): Promise<string[]> {
  const failures: string[] = [];
  for (const [failed, part] of parts) {
    const why = await part().catch(said);
    if (typeof why === 'string') {
      failures.push(`${failed}: ${why}`);
    }
  }
  return failures;
}

export async function commitMerge(cwd: string, files: string[]): Promise<{ commit: string } | { failure: MrFailure }> {
  const conflict = (detail: string): { failure: MrFailure } => ({ failure: { code: 'mr_conflict', message: `Merging main had conflicts in ${files.join(', ')}; ${detail}` } });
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

// Look up the original merge request from the pushed branch into the job's base.
// Refuse a retargeted request rather than opening or adopting another one.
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

// Allow the remote tip to equal the new commit so a push interrupted before the job write
// can be retried. Exact mode also verifies the merge request's source and target branches.
export async function checkRecoveryPush(ports: { forge(): Promise<Forge>; gitLocked<T>(work: () => Promise<T>): Promise<T> }, job: Job, checkout: string, commit: string, exact = false): Promise<void> {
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
    if (tip !== recovery.pushed_sha && tip !== commit) {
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

export function checkRecoveryFix(job: Job): void {
  if (job.landing_recovery === undefined || (job.state !== 'pushed' && job.state !== 'working')) {
    throw new FactoryError('invalid_state', `The automatic landing's recovery Fix needs a recovering pushed or working job; the job is ${job.state}.`);
  }
}

// After a conflict, recording the Fix parent marks the end of the conflict turn.
export async function applyRecoveryFix(store: JobStorePort, job: Job, note: DecisionNote | undefined): Promise<Job> {
  if (job.state === 'working') {
    const next: Job = { ...job, landing_recovery: { ...job.landing_recovery!, fix_parent_sha: await gitOk(job.worktree!, ['rev-parse', 'HEAD']) } };
    await store.jobs.write(next);
    return next;
  }
  return store.transition(job, 'working', 'recover_landing', undefined, undefined, note);
}

export { checkLandingFence } from './auto-land.js';

export function landingRecovery(store: JobStorePort, locks: LockPort, settings: SettingsPort, peers: () => { handover: Pick<RecoveryPeers, 'worktreePath'>; turns: Pick<RecoveryPeers, 'fix' | 'session'> }): LandingRecovery {
  return new LandingRecovery(store, locks, settings, () => ({
    worktreePath: (w, t) => peers().handover.worktreePath(w, t), fix: (job, content, options, note) => peers().turns.fix(job, content, options, note), session: (job, workspace) => peers().turns.session(job, workspace),
  }));
}

export interface RecoveryPeers {
  worktreePath(workspace: string, ticket: string): string;
  fix(job: Job, content: string, options: FixOptions, note: DecisionNote): Promise<{ iteration: number; check_after_minutes: number }>;
  session(job: Job, workspace: Workspace): ImplementerSession;
  forge?(checkout: string): Promise<Forge>;
}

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

  // Defer checking a pushed job's recorded request status until the runner reads the start marker.
  check(job: Job, landingId: string): void {
    if (job.landing_recovery?.landing_id === landingId && job.state !== 'pushed') {
      throw new FactoryError('landing_recovered', `${job.workspace}/${job.ticket} recovers from this landing already.`);
    }
    if (job.state !== 'pushed' || job.mr === null) {
      this.#checkOpen(job);
    }
  }

  #checkOpen(job: Job): void {
    if (job.state !== 'pushed' || job.mr?.state !== 'open') {
      throw new FactoryError('invalid_state', `The automatic landing's recovery needs a pushed job with an open merge request; the job is ${job.state}${job.mr === null ? '' : `, its merge request ${job.mr.state}`}.`);
    }
  }

  // These adapters take no locks. Acquire any required locks before calling through them.
  #ports(): WorkflowPorts {
    return { store: this.#store, settings: this.#settings, locks: { locked: (work) => work(), gitLocked: (_workspace, work) => work() } };
  }

  #fixPath(job: Pick<Job, 'workspace' | 'ticket'>): string {
    return join(this.#store.jobs.dir(job.workspace, job.ticket), LANDING_FIX_FILE);
  }

  recoverInRunner(workspaceName: string, ticket: string, request: { landing_id: string; fix: string }): Promise<{ state: JobState; iteration: number }> {
    return this.#locks.locked(async () => {
      let job = await this.#store.job(workspaceName, ticket);
      this.check(job, request.landing_id);
      const interrupted = job.landing_recovery?.landing_id === request.landing_id ? job.landing_recovery : undefined;
      const record = await readLanding(this.#settings.config.stateDir, request.landing_id);
      if (record === undefined || record.status !== 'recovering' || record.key.workspace !== workspaceName || record.key.ticket !== ticket
        || record.key.created_at !== job.created_at || record.key.iteration !== job.iteration || record.key.sha !== (interrupted?.pushed_sha ?? job.prepared_commit)) {
        throw mismatch(job, 'the job is not the run and iteration the landing attempted');
      }
      if (record.mr === null || job.mr === null || !sameMr(job.mr, record.mr)) {
        throw mismatch(job, 'its merge request is not the landing\'s');
      }
      const ports = this.#ports();
      // An interrupted take-back takes precedence over a later refresh to closed or merged.
      checkNotStarted(record);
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
      const worktree = job.worktree ?? peers.worktreePath(workspaceName, ticket);
      const branch = job.branch;
      const route = await landingRoute(ports, job);
      let before = job;
      let undo = false;
      let attached = false;
      // Remember whether rollback should remove the worktree or restore its detached commit.
      let made = false;
      let detached: string | undefined;
      let working: Job;
      try {
        await this.#locks.gitLocked(workspaceName, async () => {
          if (interrupted !== undefined) {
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
          before = job;
          detached = await checkUnchanged(job, worktree);
          made = !existsSync(worktree);
          await this.#markStarted(job, request.landing_id);
          undo = true;
          await attachWorktree(checkout, worktree, branch);
          attached = true;
        });
        const { target, merged } = await this.#locks.gitLocked(workspaceName, async () => {
          const found = await resolveTarget(worktree, targetBranch(job));
          return { target: found, merged: await mergeBase(worktree, targetBranch(job), found.commit) };
        });
        await recordBasePreparation(this.#store.jobs, job, 'merge', baseMergeOutcome(merged), request.landing_id);
        if (merged.kind === 'failed') {
          throw new FactoryError(merged.failure.code, merged.failure.message);
        }
        // The transition to working publishes dispatch with the recovery fields.
        const parent = merged.kind === 'conflict' ? null : merged.kind === 'merged' ? merged.commit : sha;
        job = { ...job, worktree, prepared_commit: null, base_commit: target.commit, landing_recovery: { landing_id: request.landing_id, pushed_sha: sha, base_sha: target.commit, fix_parent_sha: parent, mr: record.mr } };
        await enterFix(ports, route, job, request.landing_id);
        if (merged.kind !== 'conflict') {
          const sent = await this.#peers().fix(job, request.fix, { fromLanding: true }, RECOVERY_NOTE);
          return { state: 'working' as const, iteration: sent.iteration - 1 };
        }
        // Save the Fix before entering working so pickup can send it after conflict resolution.
        await writeFileAtomic(this.#fixPath(job), Buffer.from(request.fix));
        if ((await ownedImplementerSession(this.#store.jobs.dir(workspaceName, ticket), job).catch(() => undefined)) !== job.session_id) {
          job = { ...job, session_id: null }; // Without owned scratch, start a new session.
        }
        working = await this.#store.transition(job, 'working', 'recover_landing', undefined, undefined, RECOVERY_NOTE);
      } catch (error) {
        // Once working is durable, pickup owns the attempt.
        if ((await this.#store.jobs.read(workspaceName, ticket))?.state === 'working') {
          throw error;
        }
        if (undo) {
          let back = !attached; // Keep the worktree if its branch could not be restored.
          const failures = await eachPart([
            [`the branch ${branch} could not be put back on the pushed ${sha}`, () => this.#locks.gitLocked(workspaceName, async () => {
              const stuck = attached ? await putBack(worktree, branch, sha) : undefined;
              back = stuck === undefined;
              return stuck;
            })],
            [`the worktree ${worktree} could not be put back`, () => this.#locks.gitLocked(workspaceName, async () => {
              if (back && made) {
                return (await madeMeanwhile(worktree, ticket)) ?? removeOwnWorktree(checkout, worktree);
              }
              await (back && attached && detached !== undefined ? gitOk(worktree, ['switch', '-q', '--detach', detached]) : undefined);
              return undefined;
            })],
            [`the file ${LANDING_FIX_FILE} could not be removed`, () => rm(this.#fixPath(job), { force: true })],
            ['the workflow\'s checkpoint could not be put back', () => leaveFix(ports, route, job)],
          ]);
          const kept = made && existsSync(worktree);
          const failure = (): { code: string; message: string } => ({
            code: 'landing_rollback_failed',
            message: `The automatic landing's recovery failed (${said(error).slice(0, 300)}) and was not all undone: ${failures.join('; ')}.${kept ? ` Its worktree is ${worktree}.` : ''}`.slice(0, 1000),
          });
          failures.push(...await eachPart([['the job could not be written', () => this.#store.jobs.write({ ...before, ...(kept ? { worktree } : {}), ...(failures.length === 0 ? {} : { error: failure() }) })]]));
          if (failures.length > 0) {
            throw new FactoryError(failure().code, failure().message);
          }
        }
        throw error;
      }
      const blocks = working.session_id === null ? sessionBlocks(await readJobFindings(this.#store.jobs.dir(workspaceName, ticket))) : [];
      peers.session(working, workspace).send([...blocks, (await mergeConflictTurn(working))!].join('\n\n'), DENIED_TOOLS);
      return { state: working.state, iteration: working.iteration };
    });
  }

  // Persist the take-back marker before attaching the worktree so a crash cannot replay it.
  async #markStarted(job: Job, landingId: string): Promise<void> {
    const { stateDir } = this.#settings.config;
    const record = await readLanding(stateDir, landingId);
    if (record?.status !== 'recovering') {
      throw mismatch(job, 'the landing no longer recovers');
    }
    await writeLanding(stateDir, landingId, { ...record, steps: { ...record.steps, [RECOVER_STARTED]: 1 } });
  }

  // Call under the operation lock.
  async mergeConflictIdle(job: Job, live: Live, outcome: IdleOutcome): Promise<void> {
    const cwd = live.cwd;
    const recovery = job.landing_recovery!;
    const merging = await mergeInProgress(cwd);
    const stop = async (message: string, files: string[] = []): Promise<void> => {
      await recordBasePreparation(this.#store.jobs, job, 'merge', { state: 'failed', files }, recovery.landing_id);
      const { job: left, stuck } = await this.#aborted(job, cwd);
      // The budget stop takes precedence over a merge conflict. Save the rollback fields first
      // because the budget stop is published from the stored job.
      if (await this.#overBudget(left)) {
        await this.#store.jobs.write(left);
      }
      if (await settledBeforeStop(this.#ports(), left)) {
        const stopped = await this.#store.job(job.workspace, job.ticket);
        await (stuck === undefined || stopped.error === undefined ? undefined
          : this.#store.jobs.write({ ...stopped, error: { ...stopped.error, message: `${stopped.error.message} ${stuck}`.slice(0, 1000) } }));
        return;
      }
      await this.#store.transition(left, 'needs_human', 'mr_turn_end', { code: 'mr_conflict', message: (stuck !== undefined ? `${stuck} ${message}` : merging ? `${message} The merge was aborted.` : message).slice(0, 1000) }, undefined, RECOVERY_NOTE);
    };
    if (!merging) {
      // A reply at the stop after a successful merge can resume the unsent Fix.
      if (outcome.ok && (await this.finishMerge(job))) {
        return;
      }
      await stop('Merging main had conflicts; the merge is no longer in progress after the conflict turn, so nothing was committed.');
      return;
    }
    const files = await unmergedPaths(cwd);
    if (!outcome.ok) {
      await stop(`Merging main had conflicts in ${files.join(', ')}; the conflict turn failed (${outcome.code}: ${outcome.message}).`, files);
      return;
    }
    const committed = await this.#locks.gitLocked(job.workspace, () => commitMerge(cwd, files));
    if ('failure' in committed) {
      await stop(committed.failure.message, files);
      return;
    }
    await this.#sendFix(job, files);
  }

  async #sendFix(job: Job, files: string[]): Promise<void> {
    await recordBasePreparation(this.#store.jobs, job, 'merge', { state: 'done', files }, job.landing_recovery!.landing_id);
    const fix = await readFile(this.#fixPath(job), 'utf8').catch(() => recoveryFix({ outcome: 'conflict', diagnostic: undefined, outputTail: [] }));
    await this.#peers().fix(job, fix, { fromLanding: true }, RECOVERY_NOTE);
    await this.#dropFix(job);
  }

  // A failed removal is harmless because each conflict turn writes its own Fix before it starts.
  async #dropFix(job: Job): Promise<void> {
    await rm(this.#fixPath(job), { force: true }).catch((error: unknown) => console.error(error));
  }

  async #overBudget(job: Job): Promise<boolean> {
    const store = await checkpointStore(this.#ports(), job);
    const snapshot = await store.snapshot().catch(() => undefined);
    const checkpoint = snapshot === undefined ? undefined : await store.load().catch(() => undefined);
    return snapshot !== undefined && (await budgetStopNow(this.#store.jobs, job, snapshot, checkpoint))?.code === 'cost_cap';
  }

  // A crash can leave a committed merge with the Fix unapplied. Verify both parents
  // in order before sending the saved Fix. Call under the operation lock.
  async finishMerge(job: Job): Promise<boolean> {
    if (job.worktree === null || !(await this.inMergeConflict(job, job.worktree))) {
      return false;
    }
    const { pushed_sha, base_sha } = job.landing_recovery!;
    const head = await gitOk(job.worktree, ['rev-list', '--parents', '-n', '1', 'HEAD']);
    if (head.split(' ').slice(1).join(' ') !== `${pushed_sha} ${base_sha}`) {
      return false;
    }
    await this.#sendFix(job, []);
    return true;
  }

  // A null Fix parent keeps the job in the conflict turn even after the merge commit exists.
  async inMergeConflict(job: Job, _cwd: string): Promise<boolean> {
    return job.landing_recovery !== undefined && job.landing_recovery.fix_parent_sha === null;
  }

  async idleIfMergeConflict(job: Job, live: Live, outcome: IdleOutcome): Promise<boolean> {
    if (!(await this.inMergeConflict(job, live.cwd))) {
      return false;
    }
    await this.mergeConflictIdle(job, live, outcome);
    return true;
  }

  // Call under the operation lock.
  async orphaned(job: Job): Promise<void> {
    const { job: left, stuck } = await this.#aborted(job, job.worktree);
    await this.#store.transition(left, 'needs_human', 'recover', {
      code: 'mr_conflict', message: `sf serve restarted during the merge conflict turn of the automatic landing's recovery; ${stuck ?? 'the merge was aborted.'}`.slice(0, 1000),
    }, undefined, RECOVERY_NOTE);
  }

  // If Git cannot restore the pushed branch, keep the conflict turn and its saved Fix.
  // On success, use the pushed tip as the Fix parent and recover the review base with merge-base.
  async #aborted(job: Job, cwd: string | null): Promise<{ job: Job; stuck?: string }> {
    const recovery = job.landing_recovery!;
    const { base, stuck } = cwd === null ? {} : await this.#locks.gitLocked(job.workspace, async (): Promise<{ base?: string; stuck?: string }> => {
      const why = await giveUp(cwd, job.branch, recovery.pushed_sha);
      if (why !== undefined) {
        return { stuck: why };
      }
      const found = await git(cwd, ['merge-base', recovery.pushed_sha, recovery.base_sha]);
      return found.code === 0 ? { base: found.stdout.toString('utf8').trim() } : {};
    });
    if (stuck !== undefined) {
      return { job, stuck: `The branch ${job.branch} could not be put back on the pushed ${recovery.pushed_sha}: ${stuck}.` };
    }
    await this.#dropFix(job);
    const held = base !== undefined && /^[0-9a-f]{40}([0-9a-f]{24})?$/u.test(base) ? base : recovery.pushed_sha;
    return { job: { ...job, prepared_commit: null, base_commit: held, landing_recovery: { ...recovery, base_sha: held, fix_parent_sha: recovery.pushed_sha } } };
  }
}
