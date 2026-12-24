// The delivery builtins both engines share (ADR 0006, Snapshot and restart: delivery goes the
// classic way on both): the commit and rebase at Clean, the hand-over to the user's checkout and the
// push, each one attempt with its own unified result (src/review-results.ts, DeliveryResult) in the
// job's directory (src/review-result-store.ts, recordDeliveryResult). An attempt has an id and a
// start; the classic engine opens it where the step begins, a caller may supply its own. An attempt
// is settled once, under the operation lock: the job is read again and, unless it is still the job
// and the iteration the attempt began on (created_at and iteration), nothing is written and nothing
// logged. A result that cannot be written logs resultGapLine once; the classic outcome stands either
// way. No checkpoint, intent, receipt or probe: an interrupted delivery goes the classic way.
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
// The conflict turn's continue records through it too (MrPart.conflictIdle).
export { recordedContinue } from './base-preparation.js';
import type { MrContent, MrOutcome } from './dto.js';
import type { HandoverPart } from './handover-steps.js';
import type { MrPart } from './mr-steps.js';
import type { LockPort } from './ports.js';
import { bindCommit, moveBinding, needsProof, provedCommit, rebindCommit, unboundCommit } from './workflow-design-proof.js';

// One delivery attempt: its id (attemptId of its start) and its start (ISO UTC).
export interface DeliveryAttempt {
  id: string;
  startedAt: string;
}

// The job and the iteration an attempt began on, which its settlement matches.
export type DeliveryOrigin = Pick<Job, 'workspace' | 'ticket' | 'created_at' | 'iteration'>;

// A new attempt that starts at startedAt (now by default).
export function openAttempt(startedAt: string = now()): DeliveryAttempt {
  return { id: attemptId(startedAt), startedAt };
}

// Settles the attempt of step that began on origin with outcome: its result written into the job's
// directory, its seconds through now. Nothing is written or logged when the job is gone, unreadable
// or not the one the attempt began on (another created_at or iteration); a write that fails logs
// resultGapLine once. Returns the result's reference when written. Never throws. Only under the
// operation lock. endedAt: the end the caller took already.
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

// The object a revision names; undefined when there is none.
export async function oidOf(cwd: string, revision: string): Promise<string | undefined> {
  const { code, stdout } = await runGit(cwd, ['rev-parse', '--verify', '--quiet', revision]);
  return code === 0 ? stdout.toString('utf8').trim() : undefined;
}

// Whether HEAD is on the job's branch.
export async function onOwnBranch(cwd: string, job: Pick<Job, 'branch'>): Promise<boolean> {
  const { code, stdout } = await runGit(cwd, ['symbolic-ref', '--quiet', 'HEAD']);
  return code === 0 && stdout.toString('utf8').trim() === `refs/heads/${job.branch}`;
}

// The commits the factory made on the branch of a run that needs a design proof: a file of the job's
// folder, one full OID a line, each written before the branch moves onto that commit. So a commit a
// crash left there is known by its exact OID, and one amended since, whatever it kept, is not.
const OWN_COMMITS = 'own-commits';
const recordOwn = (jobDir: string, oid: string): Promise<void> => appendFile(join(jobDir, OWN_COMMITS), `${oid}\n`, { mode: 0o600 });

const git = (cwd: string, args: string[], env?: Record<string, string>): ReturnType<typeof runGit> => runGit(cwd, args, undefined, GIT_TIMEOUT_MS, env);
const text = ({ stdout }: { stdout: Buffer }): string => stdout.toString('utf8').trim();

// The commit `git commit` would make of tree on parents (the user's identity and commit.gpgSign, which
// commit-tree does not read itself; the message file verbatim), without a ref. env: another author.
async function commitTree(cwd: string, tree: string, parents: readonly string[], messagePath: string, env?: Record<string, string>): ReturnType<typeof runGit> {
  const signed = text(await git(cwd, ['config', '--type=bool', '--get', 'commit.gpgSign'])) === 'true';
  return git(cwd, ['commit-tree', ...(signed ? ['-S'] : []), ...parents.flatMap((parent) => ['-p', parent]), '-F', messagePath, tree], env);
}

// commitAndRebase's and rebaseOnto's moves of the job's branch (OwnCommits), from the commit the caller
// verified there (from). The branch is named, never read from HEAD: each move goes from the commit held
// before to the new one, only while the worktree is on that branch, so neither another branch nor a
// commit put on this one meanwhile is touched or built upon; the commit's parent is the one held. A
// rebase that began at another commit stops at its exec, recording nothing, and is aborted, as one cut
// off before its end is.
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
      return done.code === 0 ? git(cwd, ['reset', '-q', commit, '--', '.']) : done; // the index alone: with paths, no ref moves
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

// The --exec after each pick of a rebase of from onto target: appends to record the very commit that pick
// (or the continue of a conflict) made, read from the entry this rebase wrote with it in HEAD's reflog
// (REBASE_ACTION), never from HEAD, which may hold one amended by hand since. A commit that does not sit on
// the target or on the one recorded before it (one by hand got under it) is not recorded, so the branch then
// holds none of the factory's; it stops the rebase only when that began at another commit.
function rebasedExec(record: string, from: string, target: string): string {
  const file = `'${record.replaceAll('\'', '\'\\\'\'')}'`;
  return [
    `test "$(cat "$(git rev-parse --git-path rebase-merge/orig-head)")" = '${from}' || exit 1`,
    `made=$(git log -g -1 --no-show-signature --grep-reflog='^${REBASE_ACTION} ' --format=%H HEAD --) && under=$(git rev-parse --verify --quiet "$made^") || exit 0`,
    `test "$under" != '${target}' && test "$under" != "$(tail -n 1 ${file})" || printf '%s\\n' "$made" >> ${file}`,
  ].join('; ');
}

// The OIDs recorded so far, oldest first; none when the record cannot be read.
export const recordedCommits = async (jobDir: string): Promise<string[]> => (await readFile(join(jobDir, OWN_COMMITS), 'utf8').catch(() => '')).split('\n').filter((line) => line !== '');

// A Git operation (work) with the exact OIDs of the commits it recorded, oldest first: what it made,
// whatever the branch holds once it returned.
export async function withMade<T>(jobDir: string, work: () => Promise<T>): Promise<{ done: T; made: string[] }> {
  const earlier = (await recordedCommits(jobDir)).length;
  const done = await work();
  return { done, made: (await recordedCommits(jobDir)).slice(earlier) };
}

// The commit an operation left at HEAD, on the job's branch: the last one it made or, of a rebase that
// dropped the change as already there, its target; undefined when the branch holds anything else now.
export async function leftAtHead(cwd: string, job: Pick<Job, 'branch'>, made: readonly string[], target: string | undefined): Promise<string | undefined> {
  const head = (await onOwnBranch(cwd, job)) ? await oidOf(cwd, 'HEAD^{commit}') : undefined;
  return head !== undefined && [made.at(-1), target].includes(head) ? head : undefined;
}

// The commit the job's branch holds, wherever the worktree is; undefined when it is missing.
export const branchTip = (cwd: string, job: Pick<Job, 'branch'>): Promise<string | undefined> => oidOf(cwd, `refs/heads/${job.branch}^{commit}`);

// The saved ref a handed-over branch's commit is pushed from still holds exactly that commit
// (branch_changed otherwise): the push then sends the OID, never the ref. Only under the Git lock.
export async function checkSavedCommit(checkout: string, ref: string, commit: string): Promise<void> {
  const held = await oidOf(checkout, `${ref}^{commit}`);
  if (held !== commit) {
    throw new FactoryError('branch_changed', `The saved commit ${ref} is ${held === undefined ? 'missing' : held.slice(0, 12)}, not ${commit.slice(0, 12)}, the one handed over; nothing was pushed.`);
  }
}

// Whether the worktree left the job's branch, or that branch holds none of the commits known there.
export const strayed = async (cwd: string, job: Pick<Job, 'branch'>, known: readonly (string | undefined)[]): Promise<boolean> =>
  !(await onOwnBranch(cwd, job)) || !known.includes((await branchTip(cwd, job)) ?? 'missing');

// Whether the checkout is still exactly as the factory's commit left it: made at HEAD, on the job's
// branch, nothing staged beyond it and the worktree of its tree.
export async function untouched(cwd: string, job: Pick<Job, 'branch'>, made: string): Promise<boolean> {
  return (await onOwnBranch(cwd, job)) && (await oidOf(cwd, 'HEAD^{commit}')) === made
    && (await runGit(cwd, ['diff', '--cached', '--quiet', '--no-ext-diff', made])).code === 0 && (await worktreeTree(cwd, made)) === (await oidOf(cwd, `${made}^{tree}`));
}

// The commit where the commit and rebase of a run that needs a design proof may start here, since they
// reset the branch: the tip of the job's own, which HEAD is on, at its base or at a commit the factory
// left there (the bound one, branch_tip, or one ownCommits recorded and a crash left). Undefined for
// anything else, which may be the user's; a record that cannot be read names none. A recovered pushed
// branch's parent is its own commit step's to check (mr.ts's commitOnPushedBranch, before it changes
// anything). Only under the workspace's Git lock.
export async function ownStart(cwd: string, job: Job, checkpoint: WorkflowCheckpointV1, jobDir: string): Promise<string | undefined> {
  const head = (await onOwnBranch(cwd, job)) ? await oidOf(cwd, 'HEAD^{commit}') : undefined;
  return head === undefined || job.landing_recovery !== undefined || [job.base_commit, checkpoint.delivered_commit?.oid, checkpoint.branch_tip].includes(head) || (await recordedCommits(jobDir)).includes(head) ? head : undefined;
}

// ---------- The prepared commit's message, before any push ----------

// A Save or a Reset under way: of the run (the job's created_at), the job's branch and the name it gets
// (the same without a rename), the prepared commit and the one that replaces it (the same without a new
// message). A run that needs a design proof keeps it in its job's folder from before the first of them
// changes until the job's record says so (mrChangeDone), so one a crash cut off is known by exactly this.
interface MrChange { run: string; branch: string; renamed: string; from: string; to: string }
const MR_CHANGE = 'mr-change.json';
const changePath = (jobs: JobStore, job: Job): string => join(jobs.dir(job.workspace, job.ticket), MR_CHANGE);
export const mrChangeDone = (jobs: JobStore, job: Job): Promise<void> => rm(changePath(jobs, job), { force: true });

// A change taken back, whatever of it was done: the name, while the job's branch is gone, only from a
// new one that holds the commit it was given; then the design proof, then the branch, only from that
// commit to the prepared one. A branch that holds anything else, an amendment included, stays as it is.
// What could not be taken back is logged and returned, nothing after it done and the record kept, a rename
// still outstanding among them: the next change of the MR takes it back once it can. Never throws.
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

// A change of the MR that a crash cut off before the job's record, taken back before the next one checks
// anything: only the very one recorded, of this run, from the branch and the prepared commit the job
// still names. One that cannot be taken back refuses the next, its record kept. No record, one that
// cannot be read or one of anything else changes nothing: the next change then checks the branch and the
// proof as they are. Only under the Git lock.
export async function settleMrChange(jobs: JobStore, job: Job, checkout: string): Promise<void> {
  const change = await readFile(changePath(jobs, job), 'utf8').then((read) => JSON.parse(read) as Partial<MrChange> | null).catch(() => undefined);
  if (change?.run === job.created_at && change.branch === job.branch && change.from === job.prepared_commit && [change.renamed, change.to].every((each) => typeof each === 'string')) {
    const refusal = await takeBack(jobs, job, checkout, change as MrChange);
    if (refusal !== undefined) {
      throw refusal;
    }
  }
}

// A Save's or a Reset's change of the job's branch: the prepared commit replaced by one with message (a
// new message only), then the branch renamed (another name only). The branch moves only from exactly the
// prepared commit, and the design proof follows to that very OID, recorded first. A branch that holds
// another commit by then is branch_changed, a failed rename branch_locked; after either, or a proof that
// did not follow, everything is as before (takeBack). So it is, for a run that needs a proof, when the
// branch holds another commit once all is done: a rename takes along whatever it finds, so the name goes
// back with it. The job as its record is to be written. Only under the Git lock and the operation lock.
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
    await (renamed === branch ? undefined : git(checkout, ['branch', '-m', renamed, branch])); // a failure leaves the rename to takeBack
    await takeBack(jobs, job, checkout, change);
    throw new FactoryError('branch_changed', `${branch} was edited by hand while the MR was saved, and that commit was left on it; nothing was saved. Put the branch back at ${prepared.slice(0, 12)}, then save again.`);
  }
  return { ...job, branch: renamed, prepared_commit: to };
}

// The prepared commit with another message: a new commit of its tree, parents, author and author date,
// signed as at Clean, on no branch yet. mr_commit_failed when it cannot be made.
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

// How the commit and rebase at Clean ended (mr.ts's Prepared); an unreviewed change also says
// whether the iteration it would commit was itself published by MR preparation (repeated: the job
// then stops for the user instead of going back to review).
export type CommitEffectResult = Exclude<Prepared, { kind: 'unreviewed' }> | (Extract<Prepared, { kind: 'unreviewed' }> & { repeated: boolean });

// The commit attempt's outcome: ready passes; nothing to commit, a failed rebase, any other failure
// and a first unreviewed change (back to review) fail; a repeated unreviewed change and a conflict
// (the conflict turn) need the user.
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

// The commit and rebase at Clean (mr.ts's commitAndRebase, as it is) under the workspace's Git
// lock, as one commit attempt: attempt, or one opened at entry. Settled at once (a conflict at its
// detection, before the conflict turn; an unreviewed change before its iteration is published); a
// failure inside is settled as commit failed and thrown as it was. How the change was brought onto
// the target is recorded as the job's base_preparation event (base-preparation.ts: a rebase outside
// a landing), unless input names its own onBase. Only under the operation lock.
export function commitEffect(jobs: JobStore, locks: Pick<LockPort, 'gitLocked'>, job: Job, cwd: string, input: Parameters<typeof commitAndRebase>[1], attempt?: DeliveryAttempt): Promise<CommitEffectResult> {
  return commitAttempt(jobs, locks, job, cwd, attempt ?? openAttempt(), (own) => commitAndRebase(cwd, { ...input, onBase: input.onBase ?? cleanRecorder(jobs, job), ...(own !== undefined ? { own } : {}) }), input.targetCommit);
}

// Why nothing may be committed in the worktree now, as the commit's failure (its Retry commits once the branch is
// back); undefined when it may. A commit resets and moves the branch HEAD is on: on another branch it would move the
// user's, on none it would leave the job's branch behind, and with the job's branch checked out elsewhere too it would
// move that checkout's branch under its files. Changes nothing. Only under the Git lock the commit is made under.
async function misplaced(cwd: string, job: Job): Promise<Extract<Prepared, { kind: 'failed' }> | undefined> {
  const on = (await runGit(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.toString('utf8').trim();
  const holders = await worktreesOn(cwd, job.branch);
  const why = on !== job.branch ? `the job's worktree is on ${on === '' ? 'no branch' : on}, not on ${job.branch}` : holders.length > 1 ? `the branch ${job.branch} is checked out in your checkout` : undefined;
  return why === undefined ? undefined : { kind: 'failed', failure: { code: 'mr_commit_failed', message: `Nothing was committed: ${why}. Switch it back, then retry.` } };
}

// One commit attempt (commitEffect's and recoveryCommitEffect's); target: the commit it is rebased
// onto. Nothing is committed while the worktree is misplaced, asked right before the commit and after the
// design proof, whose own hold comes first. A run that needs a design proof
// commits only the tree that proof passed, from where the factory left its branch, each commit
// recorded before the branch holds it (provedCommit), and its commit is settled with it
// (settleProved): the check, the commit, its settlement and its taking back are one hold of the Git lock.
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

// The settlement of a proved commit: ready only once it is kept beside the result it is settled with
// (bindCommit, before that result is written); else settled as failed, taken back (undo) and ended
// with the proof's hold. Never throws. Only under the Git lock the commit was made under.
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

// The Clean commit of a recovered pushed branch (mr.ts's commitOnPushedBranch: one commit on top of
// the recovery's merge, no rebase) as one commit attempt, settled as commitEffect settles its own: a
// first push uses commitEffect; only a branch the automatic landing recovers comes here.
export function recoveryCommitEffect(jobs: JobStore, locks: Pick<LockPort, 'gitLocked'>, job: Job, cwd: string, input: Parameters<typeof commitOnPushedBranch>[1], attempt?: DeliveryAttempt): Promise<CommitEffectResult> {
  return commitAttempt(jobs, locks, job, cwd, attempt ?? openAttempt(), (own) => commitOnPushedBranch(cwd, { ...input, ...(own !== undefined ? { own } : {}) }));
}

// The refusals of a hand-over that leave the checkout to the user (checkout_dirty, checkout_busy,
// config_locked, handover_refused, and a commit without its design proof); handover_mismatch is a
// hand-over the factory undid.
const HANDOVER_REFUSALS: readonly string[] = ['checkout_dirty', 'checkout_busy', 'config_locked', 'handover_refused', 'design_proof_required'];

// The hand-over attempt's outcome from its refusal's code (none: it passed).
export function handoverOutcome(code: string | undefined): DeliveryOutcome {
  if (code === undefined) {
    return { status: 'pass', reason: null };
  }
  if (code === 'handover_mismatch') {
    return { status: 'fail', reason: 'handover undone' };
  }
  return HANDOVER_REFUSALS.includes(code) ? { status: 'needs_human', reason: 'handover refused' } : { status: 'fail', reason: 'handover failed' };
}

// The hand-over of a prepared job (HandoverPart.handOver) as the attempt given, which it records.
export function handoverEffect(part: Pick<HandoverPart, 'handOver'>, job: Job, workspace: Workspace, content: MrContent, attempt: DeliveryAttempt): ReturnType<HandoverPart['handOver']> {
  return part.handOver(job, workspace, content, attempt);
}

// The push attempt's outcome from pushBranch's failure (none: sent): a protected branch is refused
// for the user, a send or Git LFS failure fails.
export function pushOutcome(failure: MrFailure | undefined): DeliveryOutcome {
  if (failure === undefined) {
    return { status: 'pass', reason: null };
  }
  return failure.code === 'mr_push_protected' ? { status: 'needs_human', reason: 'push refused' } : { status: 'fail', reason: 'push failed' };
}

// What a push is asked as: approve (asIs: a tip edited by hand is pushed as it is) or sf mr create
// from ready_for_human_review (the push, then the merge request).
export type PushRequest = { kind: 'approve'; asIs: boolean } | { kind: 'create_mr' };

// The user's explicit approval of a push: the run (the job's created_at) and the exact commit (its
// full OID) it sends.
export interface PushApproval {
  run: string;
  oid: string;
}

// What a caller of the push hands MrPart: the job it began on (its origin), its attempt, and the
// approval it carries (absent: the request's own, as MrPart read it when it was asked).
export interface PushDelivery {
  job: Job;
  attempt: DeliveryAttempt;
  approval?: PushApproval;
}

// The push of the job (MrPart.approve or MrPart.createMergeRequest) as the attempt given, with the
// user's explicit approval of the run and commit (MrPart's #prepareApprovedPush checks it under the
// lock; absent: the approval of the request as MrPart reads it when asked; the guarded push builtin
// always gives one): refused with invalid_state once the runner has settled when the job is no
// longer the one given (another created_at or iteration); every refusal before the send records nothing.
export function pushEffect(part: Pick<MrPart, 'approve' | 'createMergeRequest'>, job: Job, request: PushRequest, attempt: DeliveryAttempt, approval?: PushApproval): Promise<MrOutcome> {
  const delivery: PushDelivery = { job, attempt, ...(approval !== undefined ? { approval } : {}) };
  return request.kind === 'approve' ? part.approve(job.workspace, job.ticket, request.asIs, delivery) : part.createMergeRequest(job.workspace, job.ticket, delivery);
}
