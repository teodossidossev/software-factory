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
// origin's) are checked to be the attempted commit before the worktree is attached again. The route is
// chosen before Git changes (workflow-landing-recovery.ts): a run on the workflow engine goes back to its
// Implementer step, for a merge conflict turn too, or the recovery is refused; a classic one recovers the
// classic way. The prepared commit is cleared. The base is fetched
// (resolveTarget) and, when it moved, merged into the branch in the worktree (`git merge --no-ff
// origin/<base>`). A clean merge, or a base already in the branch, goes straight to the Fix; a
// conflict is the merge conflict turn first (the merge left in progress, MERGE_HEAD), whose end
// (mergeConflictIdle) refuses remaining markers, stages and commits the merge (`git commit
// --no-edit`), or aborts it, the turn's edits with it (giveUp), and stops the job (needs_human, mr_conflict). The
// job's base_commit becomes the merged base, so the Fix is reviewed against it; landing_recovery
// records the landing, the pushed commit, the base, the commit the Clean commit sits on (fix_parent_sha:
// after a conflict only the write that applies the Fix sets it) and the merge request. The Fix is sent
// once per landing (a second request of the same id is refused); a failure before the job works puts the
// branch and the job back, local changes kept (putBack), and for a workflow run its checkpoint and the
// worktree, removed when the take-back made it and nothing in it would be lost (landing_rollback_failed
// when a part of it fails or is left out for that, the others done all the same). MR preparation then
// prepares against that base (MrPart's #target), commits one Clean
// commit on fix_parent_sha (recoveryCommitEffect), is ready without a hand-over (readyStep), and the
// push (checkRecoveryPush, before the plain push) checks the chain again. The merge and the end of its
// conflict turn are recorded as base_preparation events of the landing (base-preparation.ts):
// unchanged current, merged or resolved done, a conflict or a failure failed with its files.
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
import { readJobRules } from '../rules-docs.js';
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
import { checkNotStarted, enterFix, landingRoute, leaveFix, onWorkflow, RECOVER_STARTED } from './workflow-landing-recovery.js';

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

const said = (error: unknown): string => (error instanceof Error ? error.message : String(error));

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

// Why merging baseCommit into cwd would lose an ignored file: it stands at a path the base brings (added or
// changed since the merge base), in a folder where the base has a file, or as a file where it has a folder.
// Asked before the merge: Git refuses over a new file, but overwrites an ignored one without a word, with
// --no-overwrite-ignore too (its merge strategy does not heed it). Lists that cannot be read are a reason too. Undefined: none is lost.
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
  // Each path with the folders it is in.
  const within = (path: string): string[] => path.split('/').map((_part, index, parts) => parts.slice(0, index + 1).join('/'));
  const files = new Set(incoming);
  const folders = new Set(incoming.flatMap((path) => within(path).slice(0, -1)));
  const lost = ignored.filter((path) => folders.has(path) || within(path).some((part) => files.has(part)));
  return lost.length === 0 ? undefined : `it would overwrite ignored files of the worktree (${someOf(lost)})`;
}

// The first paths of a list as a message names them.
const someOf = (paths: string[]): string => `${paths.slice(0, 5).map(scrubText).join(', ')}${paths.length > 5 ? `, and ${paths.length - 5} more` : ''}`;

// `git merge --no-ff --no-edit origin/<base>` in cwd, origin/<base> being baseCommit (resolveTarget
// fetched it), without automatic maintenance; failed, nothing merged, when an ignored file is in its way.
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
// removal failed at the push) that holds changes of tracked files or a merge in progress, is on a branch
// other than the job's, or cannot be read: the merge, the Fix or a rollback would take the changes, or
// leave it off that branch. Untracked files are no reason: a merge that would take one is refused (mergeBase). Else the commit it is detached at,
// undefined when it is on the job's branch or not there.
async function checkUnchanged(job: Job, worktree: string): Promise<string | undefined> {
  if (!existsSync(worktree)) {
    return undefined;
  }
  const refuse = (why: string): FactoryError =>
    new FactoryError('landing_worktree_changed', `The automatic landing's recovery of ${job.workspace}/${job.ticket} refused: its worktree ${why}. Nothing was changed.`);
  const status = await git(worktree, ['status', '--porcelain', '--untracked-files=no']);
  const on = await git(worktree, ['symbolic-ref', '-q', 'HEAD']); // 1: detached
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

// Why the forced removal of a worktree the take-back made would lose something: a change of a tracked
// file, or a file Git does not track, ignored or not, made there meanwhile; the Task's copy, which the Fix
// puts there, is none. Undefined: nothing would be lost.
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

// The take-back undone: a merge in progress aborted and the branch checked out in cwd back on sha, with
// `git reset --keep`, which leaves local changes and fails rather than lose one. Only while the worktree is
// on that branch, and the branch on sha or a merge into it: a commit made there meanwhile stays. Why it is
// not back, or undefined.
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

// A merge conflict turn given up: its merge aborted, and the branch checked out in cwd and its tracked
// files as sha has them (`git reset --hard`), the turn's edits of them gone, those of a file the merge
// never touched too. Untracked files stay. Why they are not, or undefined.
async function giveUp(cwd: string, branch: string, sha: string): Promise<string | undefined> {
  try {
    await abortMerge(cwd);
    const on = await gitOk(cwd, ['rev-parse', '--symbolic-full-name', 'HEAD']);
    if (on !== `refs/heads/${branch}`) {
      return `the worktree is on ${on}`; // another branch is never reset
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

// Each part of a rollback run, whatever became of the ones before it: what failed, and why.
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

// After the merge conflict turn: a file still holding a marker aborts the merge (mr_conflict); else
// the conflicted files and every tracked change are staged and the merge committed (`git commit
// --no-edit`), whose failure aborts it too. The merge commit, or the failure.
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
// into the base too (recoveryRequest); origin's branch is still the pushed commit, or commit already: an
// earlier push of it that origin took and that was cut off before the job was saved as pushed, which the
// plain push then finds up to date. landing_recovery_mismatch otherwise.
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

// TurnsPart.fix with fromLanding, the recovery Fix (a saved one cut off before its turn too): only from pushed, or from working after
// the merge conflict turn (invalid_state otherwise).
export function checkRecoveryFix(job: Job): void {
  if (job.landing_recovery === undefined || (job.state !== 'pushed' && job.state !== 'working')) {
    throw new FactoryError('invalid_state', `The automatic landing's recovery Fix needs a recovering pushed or working job; the job is ${job.state}.`);
  }
}

// The recovery Fix applied (TurnsPart.fix, the job with its counts): after the merge conflict turn the job works on with no state
// change, the merge that turn's end committed (the worktree's HEAD) recorded as fix_parent_sha in the same write: until then the
// job stands in that turn (finishMerge); from pushed it goes to working.
export async function applyRecoveryFix(store: JobStorePort, job: Job, note: DecisionNote | undefined): Promise<Job> {
  if (job.state === 'working') {
    const next: Job = { ...job, landing_recovery: { ...job.landing_recovery!, fix_parent_sha: await gitOk(job.worktree!, ['rev-parse', 'HEAD']) } };
    await store.jobs.write(next);
    return next;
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

  // The ports of the workflow's side: both locks are held where they are used.
  #ports(): WorkflowPorts {
    return { store: this.#store, settings: this.#settings, locks: { locked: (work) => work(), gitLocked: (_workspace, work) => work() } };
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
      const ports = this.#ports();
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
      const worktree = job.worktree ?? peers.worktreePath(workspaceName, ticket);
      const branch = job.branch;
      // The route, before Git changes at all; its refusal (a budget's too) ends the recovery here.
      const route = await landingRoute(ports, job);
      let before = job;
      let undo = false; // whether a failure has something to roll back
      let attached = false;
      // The worktree before the take-back, on the workflow route: made by it (nothing stood at its path), or there on a
      // detached commit.
      let made = false;
      let detached: string | undefined;
      let working: Job;
      try {
        await this.#locks.gitLocked(workspaceName, async () => {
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
          before = job;
          if (route !== undefined) {
            detached = await checkUnchanged(job, worktree);
            made = !existsSync(worktree);
            await this.#markStarted(job, request.landing_id);
            undo = true;
          }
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
        undo = true;
        // Written with the state change to working (the dispatch), not before: a job still pushed never counts as recovered.
        const parent = merged.kind === 'conflict' ? null : merged.kind === 'merged' ? merged.commit : sha;
        job = { ...job, worktree, prepared_commit: null, base_commit: target.commit, landing_recovery: { landing_id: request.landing_id, pushed_sha: sha, base_sha: target.commit, fix_parent_sha: parent, mr: record.mr } };
        if (route !== undefined) {
          await enterFix(ports, route, job, request.landing_id);
        }
        if (merged.kind !== 'conflict') {
          // from: pushed (check): recover_landing
          const sent = await this.#peers().fix(job, request.fix, { fromLanding: true }, RECOVERY_NOTE);
          return { state: 'working' as const, iteration: sent.iteration - 1 };
        }
        await writeFileAtomic(this.#fixPath(job), Buffer.from(request.fix));
        if (route !== undefined && (await ownedImplementerSession(this.#store.jobs.dir(workspaceName, ticket), job).catch(() => undefined)) !== job.session_id) {
          job = { ...job, session_id: null }; // its scratch was released: the turn starts a new session
        }
        // from: pushed (check)
        working = await this.#store.transition(job, 'working', 'recover_landing', undefined, undefined, RECOVERY_NOTE);
      } catch (error) {
        // Dispatched once the job works: its attempt is the pickup's to run again.
        if (route !== undefined && (await this.#store.jobs.read(workspaceName, ticket))?.state === 'working') {
          throw error;
        }
        if (undo) {
          // Nothing of the recovery stays: the branch back on the pushed commit, a worktree it made removed unless that would lose
          // something (one that was there stays, detached again where it was), the Fix's text, the checkpoint and the job as they were.
          let back = !attached; // whether the branch is; a worktree is kept while it is not, with what is left in it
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
            ['the workflow\'s checkpoint could not be put back', async () => (route === undefined ? undefined : leaveFix(ports, route, job))],
          ]);
          // Not all back: said on the job and as the landing's end, never passed off as restored.
          const kept = route === undefined || (made && existsSync(worktree));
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
      const dir = this.#store.jobs.dir(workspaceName, ticket);
      const blocks = working.session_id === null ? sessionBlocks(await readJobRules(dir), await readJobFindings(dir)) : [];
      peers.session(working, workspace).send([...blocks, (await mergeConflictTurn(working))!].join('\n\n'), DENIED_TOOLS);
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
  // stops the job (needs_human, mr_conflict), its branch back on the pushed commit (#aborted; the stop
  // says so when it is not); else the merge is committed and the Fix sent, which records fix_parent_sha.
  // Only under the lock.
  async mergeConflictIdle(job: Job, live: Live, outcome: IdleOutcome): Promise<void> {
    const cwd = live.cwd;
    const recovery = job.landing_recovery!;
    const merging = await mergeInProgress(cwd);
    const stop = async (message: string, files: string[] = []): Promise<void> => {
      await recordBasePreparation(this.#store.jobs, job, 'merge', { state: 'failed', files }, recovery.landing_id);
      const { job: left, stuck } = await this.#aborted(job, cwd);
      // A workflow run's finished sessions settled first: past the cap its budget stop is the stop. It is published on the
      // stored job, so the aborted merge's fields are written before it: a cut in between keeps them.
      if (await this.#overBudget(left)) {
        await this.#store.jobs.write(left);
      }
      if (await settledBeforeStop(this.#ports(), left)) {
        const stopped = await this.#store.job(job.workspace, job.ticket);
        await (stuck === undefined || stopped.error === undefined ? undefined
          : this.#store.jobs.write({ ...stopped, error: { ...stopped.error, message: `${stopped.error.message} ${stuck}`.slice(0, 1000) } }));
        return;
      }
      // from: working (TurnsPart's #idle)
      await this.#store.transition(left, 'needs_human', 'mr_turn_end', { code: 'mr_conflict', message: (stuck !== undefined ? `${stuck} ${message}` : merging ? `${message} The merge was aborted.` : message).slice(0, 1000) }, undefined, RECOVERY_NOTE);
    };
    if (!merging) {
      // The turn of a message at a stop after the merge was committed (its Fix could not be sent then): the Fix is still due.
      if (outcome.ok && (await this.finishMerge(job))) {
        return;
      }
      // The merge undone in the turn: nothing to commit, the change stays off the reviewers.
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

  // The Fix over the merge just committed (applyRecoveryFix records it), its text kept until the Fix is sent.
  async #sendFix(job: Job, files: string[]): Promise<void> {
    await recordBasePreparation(this.#store.jobs, job, 'merge', { state: 'done', files }, job.landing_recovery!.landing_id);
    const fix = await readFile(this.#fixPath(job), 'utf8').catch(() => recoveryFix({ outcome: 'conflict', diagnostic: undefined, outputTail: [] }));
    await this.#peers().fix(job, fix, { fromLanding: true }, RECOVERY_NOTE);
    await this.#dropFix(job);
  }

  // The Fix's kept text gone once the conflict turn is over; one that cannot be removed is logged and does no harm: only a
  // conflict turn reads it, and the next one writes it anew.
  async #dropFix(job: Job): Promise<void> {
    await rm(this.#fixPath(job), { force: true }).catch((error: unknown) => console.error(error));
  }

  // Whether the run's frozen budget stops it now, its finished sessions counted (what settledBeforeStop will find).
  async #overBudget(job: Job): Promise<boolean> {
    const ports = this.#ports();
    if (!onWorkflow(ports, job)) {
      return false;
    }
    const store = await checkpointStore(ports, job);
    const snapshot = await store.snapshot().catch(() => undefined); // data the recovery has to judge, as settledBeforeStop
    const checkpoint = snapshot === undefined ? undefined : await store.load().catch(() => undefined);
    return snapshot !== undefined && (await budgetStopNow(this.#store.jobs, job, snapshot, checkpoint))?.code === 'cost_cap';
  }

  // A merge conflict turn cut off after its end committed the merge (the pushed commit and the base are its HEAD's
  // parents) and before its Fix was applied: the Fix goes on, a saved one as saved. False: the turn itself goes on. Only under the lock.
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
    const { job: left, stuck } = await this.#aborted(job, job.worktree);
    // from: working (StartPart's recovery)
    await this.#store.transition(left, 'needs_human', 'recover', {
      code: 'mr_conflict', message: `sf serve restarted during the merge conflict turn of the automatic landing's recovery; ${stuck ?? 'the merge was aborted.'}`.slice(0, 1000),
    }, undefined, RECOVERY_NOTE);
  }

  // The job after an aborted merge: the merge aborted in cwd with the turn's edits (giveUp), the Fix's text gone, and the branch
  // kept on the pushed branch's path, never the first push's commit and rebase: landing_recovery stays with the Clean commit to sit
  // on the pushed commit and the base the pushed commit already holds (its merge base with the merged base), which is also
  // base_commit again; nothing prepared. stuck: Git could not put the branch back, and why. The job is then as it was, in its
  // conflict turn with the Fix's text kept: the end of the next turn tries again.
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
