// Record delivery attempts for commit, hand-over and push.
// Settle under the operation lock so a result cannot attach to a replacement run or iteration.
// The record observes the outcome. A commit that needs a design proof also requires its result.
import { appendFile, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { writeFileAtomic } from '../atomic.js';
import { FactoryError } from '../errors.js';
import { runGit } from '../git.js';
import { worktreeTree } from '../guard.js';
import type { Job, JobStore } from '../jobs.js';
import { now } from '../jobs.js';
import { commitAndRebase, commitOnPushedBranch, gitFailure, GIT_TIMEOUT_MS, isUnreviewedReport, messageText, type MrFailure, type OwnCommits, type Prepared, REBASE_ACTION, worktreesOn } from '../mr.js';
import type { Workspace } from '../registry.js';
import { type DeliveryResultRef, recordDeliveryResult, resultGapLine } from '../review-result-store.js';
import { attemptId, type DeliveryOutcome, deliveryResult, type DeliveryStep } from '../review-results.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { cleanRecorder } from './base-preparation.js';
import type { MrContent, MrOutcome } from './dto.js';
import type { HandoverPart } from './handover-steps.js';
import type { MrPart } from './mr-steps.js';
import type { LockPort } from './ports.js';
import { bindCommit, moveBinding, needsProof, provedCommit, rebindCommit, unboundCommit } from './workflow-design-proof.js';

// startedAt is an ISO UTC timestamp.
export interface DeliveryAttempt {
  id: string;
  startedAt: string;
}

export type DeliveryOrigin = Pick<Job, 'workspace' | 'ticket' | 'created_at' | 'iteration'>;

export function openAttempt(startedAt: string = now()): DeliveryAttempt {
  return { id: attemptId(startedAt), startedAt };
}

// Call under the operation lock. An unreadable or replaced job gets no result or gap log.
// A result write failure calls the supplied gap logger, which can throw.
export async function settleDelivery(jobs: JobStore, origin: DeliveryOrigin, step: DeliveryStep, attempt: DeliveryAttempt, outcome: DeliveryOutcome, log: (line: string) => void = (line) => console.error(line), endedAt = now()): Promise<DeliveryResultRef | undefined> {
  const current = await jobs.read(origin.workspace, origin.ticket).catch(() => undefined);
  if (current === undefined || current.created_at !== origin.created_at || current.iteration !== origin.iteration) {
    return undefined;
  }
  const ref = await recordDeliveryResult(jobs.dir(origin.workspace, origin.ticket), deliveryResult(step, origin.iteration, outcome, { startedAt: attempt.startedAt, endedAt }, attempt.id));
  if (ref === undefined) {
    log(resultGapLine(origin, step));
  }
  return ref;
}

export async function oidOf(cwd: string, revision: string): Promise<string | undefined> {
  const { code, stdout } = await runGit(cwd, ['rev-parse', '--verify', '--quiet', revision]);
  return code === 0 ? stdout.toString('utf8').trim() : undefined;
}

export async function onOwnBranch(cwd: string, job: Pick<Job, 'branch'>): Promise<boolean> {
  const { code, stdout } = await runGit(cwd, ['symbolic-ref', '--quiet', 'HEAD']);
  return code === 0 && stdout.toString('utf8').trim() === `refs/heads/${job.branch}`;
}

// Store one full OID per line. Record each new commit before moving the branch so recovery
// can recognize that exact commit after a crash. See ADR 0006, A design proof.
const OWN_COMMITS = 'own-commits';
const recordOwn = (jobDir: string, oid: string): Promise<void> => appendFile(join(jobDir, OWN_COMMITS), `${oid}\n`, { mode: 0o600 });

const git = (cwd: string, args: string[], env?: Record<string, string>): ReturnType<typeof runGit> => runGit(cwd, args, undefined, GIT_TIMEOUT_MS, env);
const text = ({ stdout }: { stdout: Buffer }): string => stdout.toString('utf8').trim();

// git commit-tree needs explicit signing even when commit.gpgSign is enabled.
// Pass author overrides in env when rewriting an existing commit.
async function commitTree(cwd: string, tree: string, parents: readonly string[], messagePath: string, env?: Record<string, string>): ReturnType<typeof runGit> {
  const signed = text(await git(cwd, ['config', '--type=bool', '--get', 'commit.gpgSign'])) === 'true';
  return git(cwd, ['commit-tree', ...(signed ? ['-S'] : []), ...parents.flatMap((parent) => ['-p', parent]), '-F', messagePath, tree], env);
}

// Pass the verified branch and tip. Use the held tip as the parent and update the named ref
// only from that tip, so an edit or branch switch cannot redirect the commit.
export function ownCommits(jobDir: string, cwd: string, branch: string, from: string): OwnCommits {
  let held = from;
  const moved = async (to: string, what: string): ReturnType<typeof runGit> => {
    const head = await git(cwd, ['symbolic-ref', '--quiet', 'HEAD']);
    if (head.code !== 0 || text(head) !== `refs/heads/${branch}`) {
      return { ...head, code: 1, stderr: `the worktree is no longer on ${branch}` };
    }
    const done = await git(cwd, ['update-ref', '-m', what, `refs/heads/${branch}`, to, held]);
    held = done.code === 0 ? to : held;
    return done;
  };
  return {
    start: async (commit) => {
      const done = await moved(commit, 'reset: the reviewed change');
      // Passing a path makes reset update only the index.
      return done.code === 0 ? git(cwd, ['reset', '-q', commit, '--', '.']) : done;
    },
    commit: async (messagePath, tree) => {
      const made = await commitTree(cwd, tree, [held], messagePath);
      if (made.code !== 0) {
        return made;
      }
      await recordOwn(jobDir, text(made));
      return moved(text(made), 'commit: the reviewed change');
    },
    rebase: () => ({ branch, from: held, exec: (target) => rebasedExec(join(jobDir, OWN_COMMITS), held, target) }),
  };
}

// Use the tagged reflog entry because HEAD may hold a hand edit by the time --exec runs.
// Record the commit only if its parent is the target or the previous recorded commit.
// Fail --exec if the rebase started from a different commit.
function rebasedExec(record: string, from: string, target: string): string {
  const file = `'${record.replaceAll('\'', '\'\\\'\'')}'`;
  return [
    `test "$(cat "$(git rev-parse --git-path rebase-merge/orig-head)")" = '${from}' || exit 1`,
    `made=$(git log -g -1 --no-show-signature --grep-reflog='^${REBASE_ACTION} ' --format=%H HEAD --) && under=$(git rev-parse --verify --quiet "$made^") || exit 0`,
    `test "$under" != '${target}' && test "$under" != "$(tail -n 1 ${file})" || printf '%s\\n' "$made" >> ${file}`,
  ].join('; ');
}

// Treat an unreadable record as empty.
export const recordedCommits = async (jobDir: string): Promise<string[]> => (await readFile(join(jobDir, OWN_COMMITS), 'utf8').catch(() => '')).split('\n').filter((line) => line !== '');

export async function withMade<T>(jobDir: string, work: () => Promise<T>): Promise<{ done: T; made: string[] }> {
  const earlier = (await recordedCommits(jobDir)).length;
  const done = await work();
  return { done, made: (await recordedCommits(jobDir)).slice(earlier) };
}

// Git may drop the whole change during rebase and leave HEAD at the target.
export async function leftAtHead(cwd: string, job: Pick<Job, 'branch'>, made: readonly string[], target: string | undefined): Promise<string | undefined> {
  const head = (await onOwnBranch(cwd, job)) ? await oidOf(cwd, 'HEAD^{commit}') : undefined;
  return head !== undefined && [made.at(-1), target].includes(head) ? head : undefined;
}

export const branchTip = (cwd: string, job: Pick<Job, 'branch'>): Promise<string | undefined> => oidOf(cwd, `refs/heads/${job.branch}^{commit}`);

// Call under the Git lock. Refuse the push if the saved ref no longer proves the handed-over OID.
// Send the OID itself so a subsequent ref change cannot redirect the push.
export async function checkSavedCommit(checkout: string, ref: string, commit: string): Promise<void> {
  const held = await oidOf(checkout, `${ref}^{commit}`);
  if (held !== commit) {
    throw new FactoryError('branch_changed', `The saved commit ${ref} is ${held === undefined ? 'missing' : held.slice(0, 12)}, not ${commit.slice(0, 12)}, the one handed over; nothing was pushed.`);
  }
}

export const strayed = async (cwd: string, job: Pick<Job, 'branch'>, known: readonly (string | undefined)[]): Promise<boolean> =>
  !(await onOwnBranch(cwd, job)) || !known.includes((await branchTip(cwd, job)) ?? 'missing');

export async function untouched(cwd: string, job: Pick<Job, 'branch'>, made: string): Promise<boolean> {
  return (await onOwnBranch(cwd, job)) && (await oidOf(cwd, 'HEAD^{commit}')) === made
    && (await runGit(cwd, ['diff', '--cached', '--quiet', '--no-ext-diff', made])).code === 0 && (await worktreeTree(cwd, made)) === (await oidOf(cwd, `${made}^{tree}`));
}

// Call under the workspace's Git lock. Reset only from the base or a known factory commit
// so a user's commit cannot be lost. Landing recovery checks its own parent.
export async function ownStart(cwd: string, job: Job, checkpoint: WorkflowCheckpointV1, jobDir: string): Promise<string | undefined> {
  const head = (await onOwnBranch(cwd, job)) ? await oidOf(cwd, 'HEAD^{commit}') : undefined;
  return head === undefined || job.landing_recovery !== undefined || [job.base_commit, checkpoint.delivered_commit?.oid, checkpoint.branch_tip].includes(head) || (await recordedCommits(jobDir)).includes(head) ? head : undefined;
}

// Keep mr-change.json from before a proved branch edit until job.json records it.
// A crash between those writes leaves the exact ref and OIDs needed to undo the edit.
interface MrChange { run: string; branch: string; renamed: string; from: string; to: string }
const MR_CHANGE = 'mr-change.json';
const changePath = (jobs: JobStore, job: Job): string => join(jobs.dir(job.workspace, job.ticket), MR_CHANGE);
export const mrChangeDone = (jobs: JobStore, job: Job): Promise<void> => rm(changePath(jobs, job), { force: true });

// Undo a rename only from the expected tip, then restore the proof before moving the ref.
// Return rollback errors and keep mr-change.json so the next Save can retry.
async function takeBack(jobs: JobStore, job: Job, checkout: string, { branch, renamed, from, to }: MrChange): Promise<FactoryError | undefined> {
  const ok = async (args: string[]): Promise<void> => {
    const done = await git(checkout, args);
    if (done.code !== 0) {
      throw new Error(gitFailure(args, done));
    }
  };
  try {
    if (renamed !== branch && (await branchTip(checkout, { branch })) === undefined) {
      const held = await branchTip(checkout, { branch: renamed });
      if (held !== to) {
        throw new Error(`${branch} was renamed to ${renamed}, which ${held === undefined ? 'is missing' : `holds ${held.slice(0, 12)}`} now, not ${to.slice(0, 12)}; put ${renamed} back at ${to.slice(0, 12)}, then save again`);
      }
      await ok(['branch', '-m', renamed, branch]);
    }
    if (to !== from) {
      await ((await needsProof(jobs, job)) ? moveBinding(jobs, job, to, from) : undefined);
      await ((await branchTip(checkout, { branch })) === from ? undefined : ok(['update-ref', '-m', 'reset: the prepared commit', `refs/heads/${branch}`, from, to]));
    }
    await mrChangeDone(jobs, job);
    return undefined;
  } catch (error) {
    const { message } = error as Error;
    console.error(`${job.workspace}/${job.ticket}: the change of the MR to ${renamed} at ${to.slice(0, 12)} was not taken back: ${message}`);
    return error instanceof FactoryError ? error : new FactoryError('branch_changed', `An earlier change of the MR did not finish and could not be taken back: ${message}.`);
  }
}

// Under the Git lock, undo a recorded edit before validating the next one.
// Only a record matching this run, branch and prepared commit can authorize a rollback.
export async function settleMrChange(jobs: JobStore, job: Job, checkout: string): Promise<void> {
  const change = await readFile(changePath(jobs, job), 'utf8').then((read) => JSON.parse(read) as Partial<MrChange> | null).catch(() => undefined);
  if (change?.run === job.created_at && change.branch === job.branch && change.from === job.prepared_commit && [change.renamed, change.to].every((each) => typeof each === 'string')) {
    const refusal = await takeBack(jobs, job, checkout, change as MrChange);
    if (refusal !== undefined) {
      throw refusal;
    }
  }
}

// Hold both the Git and operation locks. Record proved edits before moving the ref.
// Recheck the tip after renaming because Git renames the branch with whatever tip it finds.
export async function changedMr(jobs: JobStore, job: Job, checkout: string, message: MrContent | undefined, renamed: string): Promise<Job> {
  const { branch, prepared_commit: prepared } = job;
  const to = message === undefined ? prepared : await rewrittenCommit(job, message);
  const change: MrChange = { run: job.created_at, branch, renamed, from: prepared ?? '', to: to ?? '' };
  const proved = prepared !== null && (message !== undefined || renamed !== branch) && (await needsProof(jobs, job));
  if (proved) {
    await recordOwn(jobs.dir(job.workspace, job.ticket), to!);
    await writeFileAtomic(changePath(jobs, job), Buffer.from(`${JSON.stringify(change)}\n`));
  }
  if (message !== undefined) {
    const args = ['update-ref', '-m', 'commit (amend): the MR text', `refs/heads/${branch}`, to!, prepared!];
    const moved = await git(job.worktree!, args);
    if (moved.code !== 0) {
      await mrChangeDone(jobs, job);
      throw new FactoryError('branch_changed', `${branch} does not hold the prepared ${prepared!.slice(0, 12)} any more, so the commit message was not changed (${gitFailure(args, moved)}).`);
    }
    try {
      await rebindCommit(jobs, job, prepared!, to!, checkout);
    } catch (error) {
      await takeBack(jobs, job, checkout, change);
      throw error;
    }
  }
  if (renamed !== branch) {
    const args = ['branch', '-m', branch, renamed];
    const done = await runGit(checkout, args);
    if (done.code !== 0) {
      await (prepared === null ? undefined : takeBack(jobs, job, checkout, change));
      throw new FactoryError('branch_locked', `The branch cannot be renamed to ${renamed}: ${gitFailure(args, done)}.`);
    }
  }
  if (proved && (await branchTip(checkout, { branch: renamed })) !== to) {
    // Restore the branch name even if a concurrent edit made the tip unsafe to reset.
    await (renamed === branch ? undefined : git(checkout, ['branch', '-m', renamed, branch]));
    await takeBack(jobs, job, checkout, change);
    throw new FactoryError('branch_changed', `${branch} was edited by hand while the MR was saved, and that commit was left on it; nothing was saved. Put the branch back at ${prepared.slice(0, 12)}, then save again.`);
  }
  return { ...job, branch: renamed, prepared_commit: to };
}

// Preserve the author and author date when rewriting the message.
async function rewrittenCommit(job: Job, message: MrContent): Promise<string> {
  const [prepared, cwd] = [job.prepared_commit!, job.worktree!];
  const failed = (args: string[], result: Awaited<ReturnType<typeof runGit>>): FactoryError => new FactoryError('mr_commit_failed', `The commit message could not be changed: ${gitFailure(args, result)}.`);
  const read = ['log', '-1', '--no-show-signature', '--encoding=UTF-8', '--date=raw', '--format=%T%x00%P%x00%an%x00%ae%x00%ad', prepared, '--'];
  const [shown, path] = [await git(cwd, read), await git(cwd, ['rev-parse', '--git-path', 'factory-commit-msg'])];
  if (shown.code !== 0 || path.code !== 0) {
    throw failed(read, shown.code !== 0 ? shown : path);
  }
  const [tree, parents, name, email, date] = text(shown).split('\0') as [string, string, string, string, string];
  const messagePath = resolve(cwd, text(path));
  let made: Awaited<ReturnType<typeof runGit>>;
  try {
    await writeFile(messagePath, messageText(message));
    made = await commitTree(cwd, tree, parents.split(' ').filter((parent) => parent !== ''), messagePath, { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: `@${date}` });
  } finally {
    await rm(messagePath, { force: true });
  }
  if (made.code !== 0) {
    throw failed(['commit'], made);
  }
  return text(made);
}

// repeated means MR preparation already published this iteration as an unreviewed change.
// Another unreviewed change on that iteration stops for the user.
export type CommitEffectResult = Exclude<Prepared, { kind: 'unreviewed' }> | (Extract<Prepared, { kind: 'unreviewed' }> & { repeated: boolean });

export function commitOutcome(result: CommitEffectResult): DeliveryOutcome {
  switch (result.kind) {
    case 'ready':
      return { status: 'pass', reason: null };
    case 'conflict':
      return { status: 'needs_human', reason: 'rebase conflict' };
    case 'unreviewed':
      return { status: result.repeated ? 'needs_human' : 'fail', reason: 'unreviewed change' };
    case 'failed':
      return { status: 'fail', reason: result.failure.code === 'mr_empty' ? 'commit empty' : result.failure.code === 'mr_rebase_failed' ? 'rebase failed' : 'commit failed' };
  }
}

// Call under the operation lock. Record conflicts on detection, before a Fix or stop.
// By default the base_preparation event records the rebase outside a landing.
export function commitEffect(jobs: JobStore, locks: Pick<LockPort, 'gitLocked'>, job: Job, cwd: string, input: Parameters<typeof commitAndRebase>[1], attempt?: DeliveryAttempt): Promise<CommitEffectResult> {
  return commitAttempt(jobs, locks, job, cwd, attempt ?? openAttempt(), (own) => commitAndRebase(cwd, { ...input, onBase: input.onBase ?? cleanRecorder(jobs, job), ...(own !== undefined ? { own } : {}) }), input.targetCommit);
}

// Check under the Git lock so a reset cannot move another branch or a branch that is
// checked out in the user's worktree.
async function misplaced(cwd: string, job: Job): Promise<Extract<Prepared, { kind: 'failed' }> | undefined> {
  const on = (await runGit(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.toString('utf8').trim();
  const holders = await worktreesOn(cwd, job.branch);
  const why = on !== job.branch ? `the job's worktree is on ${on === '' ? 'no branch' : on}, not on ${job.branch}` : holders.length > 1 ? `the branch ${job.branch} is checked out in your checkout` : undefined;
  return why === undefined ? undefined : { kind: 'failed', failure: { code: 'mr_commit_failed', message: `Nothing was committed: ${why}. Switch it back, then retry.` } };
}

// Hold the Git lock across the proof check, commit and any rollback of a proved commit.
async function commitAttempt(jobs: JobStore, locks: Pick<LockPort, 'gitLocked'>, job: Job, cwd: string, own: DeliveryAttempt, commit: Parameters<typeof provedCommit>[3], target?: string): Promise<CommitEffectResult> {
  let result: CommitEffectResult;
  try {
    const { prepared, settled } = await locks.gitLocked(job.workspace, async () => {
      const made = await provedCommit(jobs, job, cwd, async (proved) => (await misplaced(cwd, job)) ?? commit(proved), target);
      return { prepared: made.prepared, settled: made.proved === undefined ? undefined : await settleProved(jobs, job, own, made.proved) };
    });
    if (settled !== undefined) {
      return settled;
    }
    result = prepared.kind === 'unreviewed' ? { ...prepared, repeated: isUnreviewedReport((await jobs.readIteration(job.workspace, job.ticket, job.iteration)).report) } : prepared;
  } catch (error) {
    await settleDelivery(jobs, job, 'commit', own, { status: 'fail', reason: 'commit failed' });
    throw error;
  }
  await settleDelivery(jobs, job, 'commit', own, commitOutcome(result));
  return result;
}

// Bind the commit before writing the passing result. If either write fails, try to undo it.
// Use the same end timestamp for the bound digest and the result on disk.
// Return the proof refusal even if rollback cannot restore the branch.
async function settleProved(jobs: JobStore, job: Job, own: DeliveryAttempt, { oid, undo }: NonNullable<Awaited<ReturnType<typeof provedCommit>>['proved']>): Promise<CommitEffectResult> {
  const endedAt = now();
  const ready: CommitEffectResult = { kind: 'ready' };
  const outcome = commitOutcome(ready);
  let refused = await bindCommit(jobs, job, deliveryResult('commit', job.iteration, outcome, { startedAt: own.startedAt, endedAt }, own.id), oid);
  const ref = await settleDelivery(jobs, job, 'commit', own, refused === undefined ? outcome : { status: 'fail', reason: 'commit failed' }, undefined, endedAt);
  refused ??= ref === undefined ? unboundCommit(job) : undefined;
  if (refused === undefined) {
    return ready;
  }
  await undo();
  return { kind: 'failed', failure: refused };
}

// Recovery adds one commit on top of the landing's merge without rebasing.
export function recoveryCommitEffect(jobs: JobStore, locks: Pick<LockPort, 'gitLocked'>, job: Job, cwd: string, input: Parameters<typeof commitOnPushedBranch>[1], attempt?: DeliveryAttempt): Promise<CommitEffectResult> {
  return commitAttempt(jobs, locks, job, cwd, attempt ?? openAttempt(), (own) => commitOnPushedBranch(cwd, { ...input, ...(own !== undefined ? { own } : {}) }));
}

const HANDOVER_REFUSALS: readonly string[] = ['checkout_dirty', 'checkout_busy', 'config_locked', 'handover_refused', 'design_proof_required'];

export function handoverOutcome(code: string | undefined): DeliveryOutcome {
  if (code === undefined) {
    return { status: 'pass', reason: null };
  }
  if (code === 'handover_mismatch') {
    return { status: 'fail', reason: 'handover undone' };
  }
  return HANDOVER_REFUSALS.includes(code) ? { status: 'needs_human', reason: 'handover refused' } : { status: 'fail', reason: 'handover failed' };
}

export function handoverEffect(part: Pick<HandoverPart, 'handOver'>, job: Job, workspace: Workspace, content: MrContent, attempt: DeliveryAttempt): ReturnType<HandoverPart['handOver']> {
  return part.handOver(job, workspace, content, attempt);
}

export function pushOutcome(failure: MrFailure | undefined): DeliveryOutcome {
  if (failure === undefined) {
    return { status: 'pass', reason: null };
  }
  return failure.code === 'mr_push_protected' ? { status: 'needs_human', reason: 'push refused' } : { status: 'fail', reason: 'push failed' };
}

// asIs permits pushing a tip the user edited.
export type PushRequest = { kind: 'approve'; asIs: boolean } | { kind: 'create_mr' };

// run is job.created_at and oid is the full commit ID.
export interface PushApproval {
  run: string;
  oid: string;
}

// Without a supplied approval, use the approval from the request.
export interface PushDelivery {
  job: Job;
  attempt: DeliveryAttempt;
  approval?: PushApproval;
}

// Check the run and iteration after the runner settles. Refusals before send leave no result.
export function pushEffect(part: Pick<MrPart, 'approve' | 'createMergeRequest'>, job: Job, request: PushRequest, attempt: DeliveryAttempt, approval?: PushApproval): Promise<MrOutcome> {
  const delivery: PushDelivery = { job, attempt, ...(approval !== undefined ? { approval } : {}) };
  return request.kind === 'approve' ? part.approve(job.workspace, job.ticket, request.asIs, delivery) : part.createMergeRequest(job.workspace, job.ticket, delivery);
}
