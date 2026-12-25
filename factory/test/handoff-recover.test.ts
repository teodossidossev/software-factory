// End-to-end tests of the hand-over to the user's checkout (SF-073), split from
// test/handoff.test.ts (SF-152: one file ran near run-tests' per-file limit): recover() of a
// hand-over cut off midway, and the sandbox's leftover config lock (SF-085). SF_HANDOFF=checkout
// here; the shared helpers are test/support/handoff.ts's.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, link, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Config } from '../src/config.js';
import { Core } from '../src/execution/core.js';
import { HandoverPart } from '../src/execution/handover-steps.js';
import { type Job, JobStore } from '../src/jobs.js';
import { checkoutDigest, PREVIEW_CHECKOUT_FILE, readPreviewCheckout, verifyPreviewCheckout } from '../src/preview-checkout.js';
import { resolveWorkspace } from '../src/registry.js';
import { call, fakeLog, git, holdOpen, newEnv, newRepo, putTask, refused, runCli, script, serve, stop, task, turnsStarted, waitFor, wholeFlow } from './support/harness.js';
import { approving, config, exists, gitCode, head, job, mrTurn, refusedSocket, remoteTip, rev, seconds, type Setup, setup, status, toClean, waitState, worktreeOf } from './support/handoff.js';
import { READY_FILE, readReadyToTest, type ReadyToTestRecord } from '../src/ready-to-test.js';
import { saveRegistry } from '../src/registry.js';
import type { DeliveryResult } from '../src/review-results.js';
import { writeTask } from '../src/task-file.js';
import { CHECKPOINT_FILE } from '../src/workflow-checkpoint-schema.js';
import { checkpointStore } from '../src/execution/workflow-dispatch-recovery.js';
import { workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { buildWorkflow } from '../src/workflow.js';
import { until } from './support/gate.js';
import { asRunner } from './support/triage-world.js';

wholeFlow();

// The delivery results of a job (SF-378), oldest attempt first.
async function delivery(jobs: JobStore, ticket: string): Promise<DeliveryResult[]> {
  const dir = jobs.dir('app', ticket);
  const names = (await readdir(dir)).filter((name) => /^(mr|job)\.result-.+\.json$/.test(name));
  const results = await Promise.all(names.map(async (name) => JSON.parse(await readFile(join(dir, name), 'utf8')) as DeliveryResult));
  return results.sort((a, b) => (a.attempt < b.attempt ? -1 : 1));
}
const checkpointOf = async (jobs: JobStore, ticket: string): Promise<Record<string, unknown>> => JSON.parse(await readFile(join(jobs.dir('app', ticket), CHECKPOINT_FILE), 'utf8')) as Record<string, unknown>;
// The hand-over and push results of a job as [step, status, reason].
const handed = async (jobs: JobStore, ticket: string): Promise<Array<[string, string, string | null]>> =>
  (await delivery(jobs, ticket)).filter((result) => result.step === 'handover' || result.step === 'push').map((result) => [result.step, result.status, result.reason]);
// The job's delivery package (ready-to-test.json) as written; undefined when there is none.
async function packageOf(jobs: JobStore, ticket: string, workspace = 'app'): Promise<ReadyToTestRecord | undefined> {
  const text = await readFile(join(jobs.dir(workspace, ticket), READY_FILE), 'utf8').catch(() => undefined);
  return text === undefined ? undefined : (JSON.parse(text) as ReadyToTestRecord);
}
// The job's ready-to-test view as the dashboard derives it now.
const viewOf = async (jobs: JobStore, ticket: string, workspace = 'app') => readReadyToTest(jobs, (await jobs.read(workspace, ticket))!);
// Whether the job's package is the one of its current hand-over: its time and commit, its run and iteration.
async function packageMatches(jobs: JobStore, ticket: string): Promise<boolean> {
  const current = (await jobs.read('app', ticket))!;
  const found = await packageOf(jobs, ticket);
  return found !== undefined && current.handover !== undefined && found.handover_at === current.handover.at && found.commit === current.handover.saved
    && found.run === current.created_at && found.iteration === current.iteration;
}

// The files the patch of an iteration changes.
async function patchFiles(jobs: JobStore, ticket: string, iteration: number): Promise<string[]> {
  const patch = (await jobs.readIteration('app', ticket, iteration)).patch.toString('utf8');
  return [...patch.matchAll(/^diff --git a\/(\S+) /gm)].map((match) => match[1]!).sort();
}

test('recover(): a hand-over cut off after the checkout switch goes back to ready_for_human_review with the checkout on main and the worktree on the branch; a cut-off Ask for changes leaves the edits in the worktree, needs_human ask_interrupted', async () => {
  const env = await newEnv('handrecover', { SF_HANDOFF: 'checkout' });
  const repo = await newRepo(env, 'handrecover-repo', true);
  const jobs = new JobStore(env.state);
  let served = await serve(env);
  let s: Setup = { env, repo, origin: '', served, jobs };
  await script(env, [
    { write: { 'README.md': 'cut\n', 'new.txt': 'new\n' }, text: 'iteration 1' }, mrTurn('R-1'),
    { write: { 'a.txt': 'a\n' }, text: 'iteration 1' }, mrTurn('R-2'),
  ]);
  // The user's own local commit.cleanup and comment character, replaced during the hand-over.
  git(repo, 'config', '--local', 'commit.cleanup', 'strip');
  git(repo, 'config', '--local', 'core.commentChar', '*');
  await toClean(s, 'R-1');
  await waitFor(served, 'R-1', 'handed_over');
  assert.deepEqual([config(repo, 'commit.cleanup'), config(repo, 'core.commentChar')], ['scissors', ';']);
  // The automatic hand-over at ready: one passing result after the draft's and the commit's.
  assert.deepEqual((await delivery(jobs, 'R-1')).map((result) => [result.step, result.status, result.reason]), [['mr_text', 'pass', null], ['commit', 'pass', null], ['handover', 'pass', null]]);
  // Its package, published before the checkout changed, is the hand-over's own.
  assert.equal(await packageMatches(jobs, 'R-1'), true);
  assert.equal((await viewOf(jobs, 'R-1'))?.status, 'handed_over');
  await stop(served);
  // As if sf serve stopped between the reset to B and the staging of the added files (step 7 done, step 8 not):
  // the added file untracked, the record with its step, the state the hand-over started in, the
  // worktree path it had.
  git(repo, 'reset', '-q', '--', 'new.txt');
  assert.equal(status(repo), ' M README.md\n?? new.txt\n');
  const cut = await jobs.read('app', 'R-1');
  const checkpoint = await checkpointOf(jobs, 'R-1');
  await jobs.write({ ...cut!, state: 'preparing_mr', worktree: worktreeOf(env, 'R-1'), handover: { ...cut!.handover!, step: 'handing_over' } });
  served = await serve(env);
  s = { ...s, served };
  const ready = await waitState(s, 'R-1', 'ready_for_human_review', 'needs_human');
  assert.equal(ready.state, 'ready_for_human_review', JSON.stringify(ready));
  const repaired = await jobs.read('app', 'R-1');
  assert.deepEqual([repaired!.handoff_skipped?.code, repaired!.handover, repaired!.worktree], ['handover_interrupted', undefined, worktreeOf(env, 'R-1')]);
  // The repair publishes nothing; the dashboard shows the cut-off hand-over, no files.
  assert.deepEqual(await viewOf(jobs, 'R-1').then((view) => [view?.status, view?.evidence]), ['interrupted', []]);
  assert.equal(head(repo), 'refs/heads/main');
  assert.equal(status(repo), '');
  assert.equal(git(worktreeOf(env, 'R-1'), 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'R-1-hand-it-over');
  assert.equal(rev(repo, 'R-1-hand-it-over'), repaired!.prepared_commit);
  assert.deepEqual([config(repo, 'commit.template'), config(repo, 'commit.cleanup'), config(repo, 'core.commentChar')], [null, 'strip', '*']);
  // The repair: an attempt of its own, a pass with its details and no reason, of the job's
  // iteration; the cut-off attempt stays without a result; the run's workflow checkpoint is as it was.
  const results = (await delivery(jobs, 'R-1')).filter((result) => result.step === 'handover');
  assert.equal(results.length, 2);
  assert.notEqual(results[0]!.attempt, results[1]!.attempt);
  assert.deepEqual([results[1]!.status, results[1]!.reason, results[1]!.details, results[1]!.iteration], ['pass', null, 'handover undone', repaired!.iteration]);
  assert.equal(results[0]!.details, undefined);
  assert.deepEqual(await checkpointOf(jobs, 'R-1'), checkpoint);
  await runCli(env, ['abort', 'app', 'R-1']);

  // Ask for changes cut off after its snapshot was saved.
  await toClean(s, 'R-2', 'Second');
  await waitFor(served, 'R-2', 'handed_over');
  await writeFile(join(repo, 'a.txt'), 'a, edited by the user\n');
  assert.equal(await packageMatches(jobs, 'R-2'), true);
  await stop(served);
  const index = join(await mkdtemp(join(tmpdir(), 'sf-index-')), 'index');
  const withIndex = { cwd: repo, encoding: 'utf8' as const, env: { ...process.env, GIT_INDEX_FILE: index } };
  execFileSync('git', ['read-tree', 'HEAD'], withIndex);
  execFileSync('git', ['add', '-A'], withIndex);
  const tree = execFileSync('git', ['write-tree'], withIndex).trim();
  const snapshot = git(repo, 'commit-tree', tree, '-p', 'HEAD', '-m', 'R-2: your checkout at Ask for changes').trim();
  git(repo, 'update-ref', 'refs/factory/R-2-ask', snapshot);
  const asking = await jobs.read('app', 'R-2');
  // As an older factory's record: no comment_char, so its repair leaves core.commentChar alone.
  assert.deepEqual(asking!.handover!.comment_char, { previous: '*', set: ';' });
  const { comment_char: _commentChar, ...legacy } = asking!.handover!;
  await jobs.write({ ...asking!, handover: { ...legacy, step: 'asking', snapshot } });
  // While Ask for changes runs, the package is not offered: no files, package_unavailable.
  assert.deepEqual(await viewOf(jobs, 'R-2').then((view) => [view?.status, view?.evidence, view?.gaps.at(-1)]), ['handed_over', [], { code: 'package_unavailable', step: null }]);
  // A saved ref of a ticket without a job goes when sf serve starts; R-1's (aborted just now) stays.
  git(repo, 'update-ref', 'refs/factory/GHOST-1', snapshot);
  git(repo, 'update-ref', 'refs/factory/GHOST-1-ask', snapshot);
  served = await serve(env);
  s = { ...s, served };
  const interrupted = await waitFor(served, 'R-2', 'needs_human');
  assert.equal(interrupted.error.code, 'ask_interrupted');
  assert.equal(interrupted.error.message, "sf serve restarted during Ask for changes; your edits are in the job's worktree; use sf say to go on.");
  assert.equal(head(repo), 'refs/heads/main');
  assert.equal(status(repo), '');
  const worktree = worktreeOf(env, 'R-2');
  assert.equal(await readFile(join(worktree, 'a.txt'), 'utf8'), 'a, edited by the user\n');
  assert.equal(rev(worktree, 'HEAD'), asking!.handover!.base);
  const after = await jobs.read('app', 'R-2');
  assert.deepEqual([after!.handover, after!.prepared_commit, after!.worktree], [undefined, null, worktree]);
  assert.deepEqual([config(repo, 'commit.template'), config(repo, 'commit.cleanup'), config(repo, 'core.commentChar')], [null, 'strip', ';']);
  assert.equal(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/factory/'), 'refs/factory/R-1\nrefs/factory/R-2\nrefs/factory/R-2-ask\n');
  await stop(served);
});

test('a needs_human after a failed push is approvable with the worktree kept and is not taken as the MR preparation retry; after sf say on it and a later needs_human it is not approvable', async () => {
  const s = await setup('handneeds', { SF_HANDOFF: 'off' });
  await script(s.env, [
    { write: { 'README.md': 'job\n' }, text: 'iteration 1' }, mrTurn('N-1'),
    { startupFailure: 'sandbox: bubblewrap is not installed' },
  ]);
  await toClean(s, 'N-1');
  await waitFor(s.served, 'N-1', 'ready_for_human_review');
  const hook = join(s.origin, 'hooks', 'pre-receive');
  await writeFile(hook, '#!/bin/sh\nexit 1\n');
  await chmod(hook, 0o755);
  const failed = await runCli(s.env, ['approve', 'app', 'N-1', ...await approving(s.env, 'N-1')]);
  assert.equal(failed.code, 1);
  const stopped = await job(s, 'N-1');
  assert.deepEqual([stopped.state, stopped.error?.code, stopped.worktree], ['needs_human', 'mr_push_failed', worktreeOf(s.env, 'N-1')]);
  // Hand-over off: no hand-over attempt; the push the origin rejected failed.
  assert.deepEqual(await handed(s.jobs, 'N-1'), [['push', 'fail', 'push failed']]);
  assert.ok((await stat(stopped.worktree!)).isDirectory());
  // Not the retry of MR preparation.
  assert.equal((await refused(s.served, 'mark_clean', { workspace: 'app', ticket: 'N-1' })).code, 'invalid_state');
  // sf say on it: the prepared commit is dropped before the turn; the turn fails, needs_human again.
  const said = await runCli(s.env, ['say', 'app', 'N-1', 'one', 'more']);
  assert.equal(said.code, 0, said.stdout + said.stderr);
  await waitFor(s.served, 'N-1', 'needs_human');
  const again = await job(s, 'N-1');
  assert.deepEqual([again.prepared_commit, again.error?.code], [null, 'sandbox_unavailable']);
  await rm(hook);
  const approval = ['approve', 'app', 'N-1', ...await approving(s.env, 'N-1', stopped.prepared_commit!)];
  let notApprovable!: Awaited<ReturnType<typeof runCli>>;
  // The message counts as a command under way until sf serve has settled it, which refuses first.
  await until('the message to be settled', async () => !/A command of this job is not carried out yet/.test((notApprovable = await runCli(s.env, approval)).stderr));
  assert.equal(notApprovable.code, 1);
  assert.match(notApprovable.stderr, /approve needs ready_for_human_review/);
  assert.equal(remoteTip(s.origin, 'N-1-hand-it-over'), undefined);
  await stop(s.served);
});

test('recover() of a hand-over it cannot undo safely: needs_human handover_interrupted with the checkout untouched; no turn runs while the checkout holds the branch (branch_in_checkout), and once it lets go the branch goes forward to the job\'s commit, the detached worktree is put back on it and the turn goes on from the first change', async () => {
  const env = await newEnv('handunsafe', { SF_HANDOFF: 'checkout' });
  const repo = await newRepo(env, 'handunsafe-repo', true);
  const jobs = new JobStore(env.state);
  let served = await serve(env);
  let s: Setup = { env, repo, origin: '', served, jobs };
  await script(env, [
    { write: { 'README.md': 'unsafe\n' }, text: 'iteration 1' }, mrTurn('X-1'),
    { write: { 'after.txt': 'after\n' }, text: 'iteration 2 once the branch was free' },
  ]);
  await toClean(s, 'X-1');
  await waitFor(served, 'X-1', 'handed_over');
  await stop(served);
  const branch = 'X-1-hand-it-over';
  const worktree = worktreeOf(env, 'X-1');
  const cut = (await jobs.read('app', 'X-1'))!;
  const checkpoint = await checkpointOf(jobs, 'X-1');
  assert.equal(config(repo, 'core.commentChar'), ';');
  // The user edited the checkout, so it no longer holds exactly the job's commit; the worktree is
  // still there, detached, as after a hand-over cut off before step 11.
  await writeFile(join(repo, 'README.md'), 'unsafe, and edited by the user\n');
  git(repo, 'worktree', 'add', '-q', '--detach', worktree, cut.prepared_commit!);
  await jobs.write({ ...cut, state: 'preparing_mr', worktree, handover: { ...cut.handover!, step: 'handing_over' } });
  served = await serve(env);
  s = { ...s, served };
  const stopped = await waitFor(served, 'X-1', 'needs_human');
  assert.equal(stopped.error.code, 'handover_interrupted');
  // The automatic hand-over passed; the repair that could not undo it safely failed, an attempt of its own.
  assert.deepEqual(await handed(jobs, 'X-1'), [['handover', 'pass', null], ['handover', 'fail', 'handover failed']]);
  assert.deepEqual(await checkpointOf(jobs, 'X-1'), checkpoint);
  assert.equal(head(repo), `refs/heads/${branch}`);
  assert.equal(await readFile(join(repo, 'README.md'), 'utf8'), 'unsafe, and edited by the user\n');
  assert.equal(gitCode(worktree, 'symbolic-ref', '-q', 'HEAD'), 1);
  // The config-only fallback: all three settings back to unset, as before the hand-over.
  assert.deepEqual(cut.handover!.comment_char, { previous: null, set: ';' });
  assert.deepEqual([config(repo, 'commit.template'), config(repo, 'commit.cleanup'), config(repo, 'core.commentChar')], [null, null, null]);

  // sf say is refused while the checkout holds the branch; nothing changes, no turn starts.
  const refusedSay = await refusedSocket(s, 'say', ['app', 'X-1', 'go on']);
  assert.equal(refusedSay.code, 'branch_in_checkout');
  assert.match(refusedSay.message, new RegExp(`^X-1: the branch ${branch} is checked out in your checkout; `));
  const still = (await jobs.read('app', 'X-1'))!;
  assert.deepEqual([still.state, still.prepared_commit], ['needs_human', cut.prepared_commit]);
  assert.equal(gitCode(worktree, 'symbolic-ref', '-q', 'HEAD'), 1);
  assert.equal((await fakeLog(env)).length, 2);

  // The user switches the checkout away (main is at B, the edit comes along): the turn runs in the
  // worktree, which is on the branch again, at the job's commit.
  git(repo, 'switch', '-q', 'main');
  assert.equal(rev(repo, branch), cut.handover!.base);
  const said = await runCli(env, ['say', 'app', 'X-1', 'go', 'on']);
  assert.equal(said.code, 0, said.stdout + said.stderr);
  assert.equal(git(worktree, 'symbolic-ref', '-q', 'HEAD').trim(), `refs/heads/${branch}`);
  await waitFor(served, 'X-1', 'awaiting_review', 2);
  assert.equal((await fakeLog(env)).at(-1)!.cwd, worktree);
  assert.equal(rev(repo, branch), cut.prepared_commit);
  assert.equal(await readFile(join(worktree, 'README.md'), 'utf8'), 'unsafe\n');
  assert.deepEqual(await patchFiles(jobs, 'X-1', 2), ['README.md', 'after.txt']);
  // The user's edit is still theirs, in the checkout.
  assert.equal(await readFile(join(repo, 'README.md'), 'utf8'), 'unsafe, and edited by the user\n');
  await stop(served);
});

for (const kept of [true, false]) {
  test(`recover() of a hand-over cut off with the branch at the base, after the user switched the checkout back, the worktree ${kept ? 'still there, detached' : 'gone'}: ready with handover_interrupted, the branch and the worktree at the job's commit, and a message keeps both changes`, async () => {
    const name = kept ? 'handback-kept' : 'handback-gone';
    const env = await newEnv(name, { SF_HANDOFF: 'checkout' });
    const repo = await newRepo(env, `${name}-repo`, true);
    const jobs = new JobStore(env.state);
    let served = await serve(env);
    let s: Setup = { env, repo, origin: '', served, jobs };
    await script(env, [
      { write: { 'README.md': 'first\n' }, text: 'iteration 1' }, mrTurn('B-1'),
      { write: { 'after.txt': 'after\n' }, text: 'iteration 2' },
    ]);
    await toClean(s, 'B-1');
    await waitFor(served, 'B-1', 'handed_over');
    await stop(served);
    const branch = 'B-1-hand-it-over';
    const worktree = worktreeOf(env, 'B-1');
    const cut = (await jobs.read('app', 'B-1'))!;
    if (kept) {
      git(repo, 'worktree', 'add', '-q', '--detach', worktree, cut.prepared_commit!);
    }
    assert.equal(await exists(worktree), kept);
    await jobs.write({ ...cut, state: 'preparing_mr', worktree, handover: { ...cut.handover!, step: 'handing_over' } });
    // main is at the base, so the job's change comes along and stays in the checkout.
    git(repo, 'switch', '-q', 'main');
    assert.equal(rev(repo, branch), cut.handover!.base);
    served = await serve(env);
    s = { ...s, served };
    await waitState(s, 'B-1', 'ready_for_human_review');
    const ready = await job(s, 'B-1');
    assert.deepEqual([ready.handoff_skipped?.code, ready.handover, ready.worktree], ['handover_interrupted', undefined, worktree]);
    assert.deepEqual([rev(repo, branch), rev(worktree, 'HEAD'), head(worktree)], [cut.prepared_commit, cut.prepared_commit, `refs/heads/${branch}`]);
    assert.equal(git(worktree, 'status', '--porcelain'), '');
    assert.deepEqual([head(repo), status(repo)], ['refs/heads/main', ' M README.md\n']);

    const said = await runCli(env, ['say', 'app', 'B-1', 'go', 'on']);
    assert.equal(said.code, 0, said.stdout + said.stderr);
    await waitFor(served, 'B-1', 'awaiting_review', 2);
    assert.deepEqual(await patchFiles(jobs, 'B-1', 2), ['README.md', 'after.txt']);
    await stop(served);
  });
}

// The config lock Claude Code's sandbox leaves in the checkout's Git directory (SF-085): empty and
// read-only, as the sandbox makes it; a held lock is not empty.
async function sandboxLock(repo: string, content = ''): Promise<string> {
  const path = join(repo, '.git', 'config.lock');
  await writeFile(path, content);
  await chmod(path, content === '' ? 0o444 : 0o644);
  return path;
}

// The sandbox_lock_removed events of the job's log.
async function lockEvents(s: Setup, ticket: string): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(join(s.jobs.dir('app', ticket), 'events.jsonl'), 'utf8');
  return text.trim().split('\n').map((line) => JSON.parse(line)).filter((record) => record.type === 'sandbox_lock_removed');
}

test('the sandbox\'s leftover config lock (SF-085): kept at a job\'s turn end while a process has it open; removed when a job\'s turn ends, nobody holds it and no other job runs, an event in its log; kept while another job of the workspace awaits review', async () => {
  const s = await setup('lockturn', { SF_HANDOFF: 'off' });
  await script(s.env, [
    { write: { 'README.md': 'one\n' }, text: 'iteration 1' },
    { write: { 'README.md': 'one more\n' }, text: 'iteration 2', startFile: 'l-1-again', waitFile: 'l-1-go' },
    { write: { 'two.txt': 'two\n' }, text: 'the other job' },
  ]);
  const lock = await sandboxLock(s.repo);
  // A process has the lock open (the job's runner scans the test's fake /proc, SF-105): kept.
  const release = await holdOpen(s.env, lock);
  await putTask(s.env, s.repo, 'L-1', 'First');
  await call(s.served, 'start', { workspace: 'app', ticket: 'L-1' });
  await waitFor(s.served, 'L-1', 'awaiting_review');
  assert.equal(await exists(lock), true);
  assert.deepEqual(await lockEvents(s, 'L-1'), []);

  // The review's session ends while the process still has it open: kept too. Then nobody holds it
  // any more: the next turn end removes it.
  await call(s.served, 'request_fix', { workspace: 'app', ticket: 'L-1', content: 'one more' });
  await until('the second turn to start', () => exists(join(s.env.home, 'l-1-again')));
  assert.deepEqual([await exists(lock), await lockEvents(s, 'L-1')], [true, []]);
  await release();
  await writeFile(join(s.env.home, 'l-1-go'), '');
  await waitFor(s.served, 'L-1', 'awaiting_review', 2);
  assert.equal(await exists(lock), false);
  assert.deepEqual((await lockEvents(s, 'L-1')).map((event) => [event.path, event.iteration]), [[lock, 2]]);

  // L-1 awaits review: its sandbox may be using the lock, so L-2's turn end leaves it.
  await sandboxLock(s.repo);
  await putTask(s.env, s.repo, 'L-2', 'Second');
  await call(s.served, 'start', { workspace: 'app', ticket: 'L-2' });
  await waitFor(s.served, 'L-2', 'awaiting_review');
  assert.equal(await exists(lock), true);
  assert.deepEqual(await lockEvents(s, 'L-2'), []);
  await stop(s.served);
});

test('sf handover and Take it back meet a stale sandbox lock (SF-085): it is removed and they succeed; a lock that is not stale (not empty, or open in a process) is never touched and the hand-over refuses with Git\'s message', async () => {
  const s = await setup('lockhand', { SF_HANDOFF: 'off' });
  await script(s.env, [{ write: { 'README.md': 'locked\n' }, text: 'iteration 1' }, mrTurn('M-1')]);
  await toClean(s, 'M-1');
  await waitFor(s.served, 'M-1', 'ready_for_human_review');

  // A lock in use (not empty): untouched, handover_failed with Git's message, nothing changed.
  const held = await sandboxLock(s.repo, 'held\n');
  const refusedHeld = await runCli(s.env, ['handover', 'app', 'M-1']);
  assert.equal(refusedHeld.code, 1);
  assert.match(refusedHeld.stderr, /git config failed: error: could not lock config file .*: File exists/);
  assert.equal(await readFile(held, 'utf8'), 'held\n');
  assert.deepEqual([(await job(s, 'M-1')).state, head(s.repo), status(s.repo)], ['ready_for_human_review', 'refs/heads/main', '']);
  // Rolled back: the package that try published belongs to no hand-over; the job awaits it.
  const rolledBack = await packageOf(s.jobs, 'M-1');
  assert.ok(rolledBack !== undefined);
  assert.deepEqual(await viewOf(s.jobs, 'M-1').then((view) => [view?.status, view?.evidence]), ['awaiting', []]);
  await rm(held);

  // A stale-looking lock a process has open (sf serve scans the test's fake /proc, SF-105): not
  // stale, untouched, the same refusal.
  const lock = await sandboxLock(s.repo);
  const release = await holdOpen(s.env, lock);
  const refusedOpen = await runCli(s.env, ['handover', 'app', 'M-1']);
  assert.equal(refusedOpen.code, 1);
  assert.match(refusedOpen.stderr, /git config failed: error: could not lock config file .*: File exists/);
  assert.equal(await exists(lock), true);
  assert.deepEqual([(await job(s, 'M-1')).state, head(s.repo), status(s.repo)], ['ready_for_human_review', 'refs/heads/main', '']);
  assert.deepEqual(await lockEvents(s, 'M-1'), []);
  await release();

  const handedOver = await runCli(s.env, ['handover', 'app', 'M-1']);
  assert.equal(handedOver.code, 0, handedOver.stdout + handedOver.stderr);
  assert.equal(await exists(lock), false);
  assert.equal(head(s.repo), 'refs/heads/M-1-hand-it-over');
  assert.equal(config(s.repo, 'commit.cleanup'), 'scissors');
  assert.equal((await lockEvents(s, 'M-1')).length, 1);
  // sf handover by hand: each try one attempt, the two Git refused failed, the last one passed.
  assert.deepEqual(await handed(s.jobs, 'M-1'), [['handover', 'fail', 'handover failed'], ['handover', 'fail', 'handover failed'], ['handover', 'pass', null]]);
  // The manual transfer published its package anew, for its own time.
  assert.equal(await packageMatches(s.jobs, 'M-1'), true);
  assert.notEqual((await packageOf(s.jobs, 'M-1'))!.handover_at, rolledBack.handover_at);

  await sandboxLock(s.repo);
  const taken = await runCli(s.env, ['takeback', 'app', 'M-1']);
  assert.equal(taken.code, 0, taken.stdout + taken.stderr);
  // Taken back: the package's links are gone with the hand-over.
  assert.deepEqual(await viewOf(s.jobs, 'M-1').then((view) => [view?.status, view?.evidence]), ['awaiting', []]);
  assert.equal(await exists(lock), false);
  assert.deepEqual([head(s.repo), config(s.repo, 'commit.template'), config(s.repo, 'commit.cleanup')], ['refs/heads/main', null, null]);
  assert.equal((await lockEvents(s, 'M-1')).length, 2);
  await stop(s.served);
});

test('a hand-over that meets a stale sandbox lock while another job of the workspace works (SF-085): config_locked, the lock and the checkout untouched; when that job leaves working the lock goes and the factory hands over by itself', async () => {
  const s = await setup('lockbusy');
  await script(s.env, [
    { write: { 'README.md': 'waits\n' }, text: 'iteration 1' },
    { delayMs: 60_000, write: { 'busy.txt': 'b\n' }, text: 'the busy job' },
    mrTurn('N-1'),
  ]);
  await putTask(s.env, s.repo, 'N-1', 'Hand it over');
  await putTask(s.env, s.repo, 'N-2', 'Busy');
  await call(s.served, 'start', { workspace: 'app', ticket: 'N-1' });
  await waitFor(s.served, 'N-1', 'awaiting_review');
  await call(s.served, 'start', { workspace: 'app', ticket: 'N-2' });
  await turnsStarted(s.env, 2);
  const lock = await sandboxLock(s.repo);
  await call(s.served, 'mark_clean', { workspace: 'app', ticket: 'N-1' });
  await waitFor(s.served, 'N-1', 'ready_for_human_review');
  const ready = await job(s, 'N-1');
  assert.deepEqual(ready.handoff_skipped, { code: 'config_locked', message: 'Another job of this workspace is running; the hand-over runs when it ends.' });
  assert.equal(await exists(lock), true);
  assert.deepEqual([head(s.repo), status(s.repo), config(s.repo, 'commit.template')], ['refs/heads/main', '', null]);
  assert.deepEqual(await lockEvents(s, 'N-1'), []);
  // The automatic hand-over at ready met config_locked: refused for now, one attempt.
  assert.deepEqual(await handed(s.jobs, 'N-1'), [['handover', 'needs_human', 'handover refused']]);
  // Refused before anything was published.
  assert.equal(await packageOf(s.jobs, 'N-1'), undefined);
  assert.deepEqual(await viewOf(s.jobs, 'N-1').then((view) => [view?.status, view?.reason]), ['awaiting', 'Another job of this workspace is running; the hand-over runs when it ends.']);
  assert.match((await runCli(s.env, ['status', 'app', 'N-1'])).stdout, /not handed over to your checkout: Another job of this workspace is running; the hand-over runs when it ends\. \(config_locked\)/);

  // N-2 leaves working: N-1 is handed over without anyone asking.
  const aborted = await runCli(s.env, ['abort', 'app', 'N-2']);
  assert.equal(aborted.code, 0, aborted.stdout + aborted.stderr);
  const handedJob = await waitState(s, 'N-1', 'handed_over');
  assert.equal(handedJob.state, 'handed_over');
  assert.equal(await exists(lock), false);
  assert.equal(head(s.repo), 'refs/heads/N-1-hand-it-over');
  assert.equal(config(s.repo, 'commit.cleanup'), 'scissors');
  assert.equal((await job(s, 'N-1')).handoff_skipped, undefined);
  // The factory's own retry once the lock was free: a second attempt, passed.
  assert.deepEqual(await handed(s.jobs, 'N-1'), [['handover', 'needs_human', 'handover refused'], ['handover', 'pass', null]]);
  assert.equal(await packageMatches(s.jobs, 'N-1'), true);
  // The abort of N-2 ended the last running session: the lock went then, logged in N-2's log.
  assert.deepEqual((await lockEvents(s, 'N-2')).map((event) => event.path), [lock]);
  assert.deepEqual(await lockEvents(s, 'N-1'), []);
  await stop(s.served);
});

test('the sandbox\'s leftover config lock (SF-085) is kept while another job of the workspace is in preparing_mr, whose MR turn runs under the sandbox; removed once it has left', async () => {
  const s = await setup('lockmr', { SF_HANDOFF: 'off' });
  await script(s.env, [
    { write: { 'README.md': 'preparing\n' }, text: 'iteration 1' },
    { delayMs: 60_000, ...mrTurn('R-1') },
    { write: { 'other.txt': 'o\n' }, text: 'the other job' },
    { write: { 'more.txt': 'm\n' }, text: 'the other job again', startFile: 'r-2-again', waitFile: 'r-2-go' },
  ]);
  await toClean(s, 'R-1');
  await turnsStarted(s.env, 2);
  assert.equal((await job(s, 'R-1')).state, 'preparing_mr');
  const lock = await sandboxLock(s.repo);
  await putTask(s.env, s.repo, 'R-2', 'Other');
  await call(s.served, 'start', { workspace: 'app', ticket: 'R-2' });
  await waitFor(s.served, 'R-2', 'awaiting_review');
  assert.equal(await exists(lock), true);
  assert.deepEqual(await lockEvents(s, 'R-2'), []);

  // The end of R-2's review leaves it as well. R-1 leaves preparing_mr: R-2's next turn end removes the lock.
  await call(s.served, 'request_fix', { workspace: 'app', ticket: 'R-2', content: 'one more' });
  await until("R-2's second turn to start", () => exists(join(s.env.home, 'r-2-again')));
  assert.deepEqual([(await job(s, 'R-1')).state, await exists(lock), await lockEvents(s, 'R-2')], ['preparing_mr', true, []]);
  const aborted = await runCli(s.env, ['abort', 'app', 'R-1']);
  assert.equal(aborted.code, 0, aborted.stdout + aborted.stderr);
  assert.equal(await exists(lock), true);
  await writeFile(join(s.env.home, 'r-2-go'), '');
  await waitFor(s.served, 'R-2', 'awaiting_review', 2);
  assert.equal(await exists(lock), false);
  assert.deepEqual((await lockEvents(s, 'R-2')).map((event) => [event.path, event.iteration]), [[lock, 2]]);
  await stop(s.served);
});

test('an Implementer session stopped by abort or pause (SF-085): the stale sandbox lock is kept while another job of the workspace works, removed once none runs, an event in the stopped job\'s log', async () => {
  const s = await setup('lockstop', { SF_HANDOFF: 'off' });
  await script(s.env, [{ delayMs: 60_000, write: { 'a.txt': 'a\n' } }, { delayMs: 60_000, write: { 'b.txt': 'b\n' } }]);
  await putTask(s.env, s.repo, 'U-1', 'Aborted');
  await putTask(s.env, s.repo, 'U-2', 'Paused');
  await call(s.served, 'start', { workspace: 'app', ticket: 'U-1' });
  await call(s.served, 'start', { workspace: 'app', ticket: 'U-2' });
  await turnsStarted(s.env, 2);
  const lock = await sandboxLock(s.repo);

  // U-2 still works: the abort of U-1 leaves the lock.
  const aborted = await runCli(s.env, ['abort', 'app', 'U-1']);
  assert.equal(aborted.code, 0, aborted.stdout + aborted.stderr);
  assert.equal(await exists(lock), true);
  assert.deepEqual(await lockEvents(s, 'U-1'), []);

  // The pause stops the last running session: the lock goes.
  const paused = await runCli(s.env, ['pause', 'app', 'U-2']);
  assert.equal(paused.code, 0, paused.stdout + paused.stderr);
  assert.equal((await job(s, 'U-2')).state, 'paused');
  assert.equal(await exists(lock), false);
  assert.deepEqual((await lockEvents(s, 'U-2')).map((event) => [event.path, event.iteration]), [[lock, 1]]);
  await stop(s.served);
});

// The state of a job of any workspace, once it is in state (waitFor reads workspace app only).
async function settle(served: Awaited<ReturnType<typeof serve>>, workspace: string, ticket: string, state: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const checked = await call(served, 'check', { workspace, ticket });
    if (checked.state === state) {
      return;
    }
    assert.ok(Date.now() < deadline, `timed out waiting for ${workspace}/${ticket} ${state}: ${JSON.stringify(checked)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// What the hand-over left in a checkout: the staged and unstaged diffs and the commit template's bytes,
// but for the time that the job's own run of the tests took.
async function checkoutState(repo: string): Promise<[string, string, string]> {
  const template = await readFile(config(repo, 'commit.template')!, 'utf8');
  assert.match(template, /^- Tests: passed in \d+ s\.$/m);
  return [git(repo, 'diff', '--cached'), git(repo, 'diff'), seconds(template)];
}

test('the delivery package never holds up a hand-over: with ready-to-test.json blocked by a directory in product-frontend, both jobs reach handed_over and leave the same staged and unstaged diffs and template bytes; a restart of sf serve keeps a finished hand-over\'s package; Ask for changes, the push and Restart take its links away', async () => {
  const env = await newEnv('readypkg', { SF_HANDOFF: 'checkout' });
  const front = await newRepo(env, 'readypkg-front', true);
  const app = await newRepo(env, 'readypkg-app', true);
  await saveRegistry({ workspaces: { app: { read_checkout: app, work_checkout: app, test_command: 'echo all tests passed' }, 'product-frontend': { read_checkout: front, work_checkout: front, test_command: 'echo all tests passed' } } }, env.config);
  const jobs = new JobStore(env.state);
  const change = { write: { 'README.md': 'same change\n', 'new.txt': 'new\n' }, text: 'iteration 1' };
  await script(env, [change, mrTurn('R-1'), change, mrTurn('R-1'), { write: { 'more.txt': 'm\n' }, text: 'after Ask for changes' }, { write: { 'again.txt': 'a\n' }, text: 'restarted' }]);
  let served = await serve(env);
  let stderr = '';
  served.child.stderr!.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  await writeTask({ name: 'product-frontend', readCheckout: front, workCheckout: front }, 'R-1', task('R-1', 'Hand it over'), jobs);
  await call(served, 'start', { workspace: 'product-frontend', ticket: 'R-1' });
  await settle(served, 'product-frontend', 'R-1', 'awaiting_review');
  await mkdir(join(jobs.dir('product-frontend', 'R-1'), READY_FILE));
  await call(served, 'mark_clean', { workspace: 'product-frontend', ticket: 'R-1' });
  await settle(served, 'product-frontend', 'R-1', 'handed_over');
  // The job's runner logs the failed write (runner.log), or sf serve when it handed over itself.
  const runnerLog = await readFile(join(jobs.dir('product-frontend', 'R-1'), 'runner.log'), 'utf8').catch(() => '');
  assert.match(`${stderr}\n${runnerLog}`, /^Could not save delivery evidence\.$/m);

  await putTask(env, app, 'R-1', 'Hand it over');
  await call(served, 'start', { workspace: 'app', ticket: 'R-1' });
  await waitFor(served, 'R-1', 'awaiting_review');
  await call(served, 'mark_clean', { workspace: 'app', ticket: 'R-1' });
  await waitFor(served, 'R-1', 'handed_over');

  // The same change in both checkouts, published or not.
  assert.deepEqual(await checkoutState(front), await checkoutState(app));
  assert.match((await checkoutState(app))[2], /^feat\(R-1\): Hand it over$/m);
  assert.equal(await packageMatches(jobs, 'R-1'), true);
  assert.deepEqual(await viewOf(jobs, 'R-1', 'product-frontend').then((view) => [view?.status, view?.evidence, view?.gaps.at(-1)]), ['handed_over', [], { code: 'package_unavailable', step: null }]);
  // No approval in this workspace: handed over with that gap, never ready.
  assert.deepEqual(await viewOf(jobs, 'R-1').then((view) => [view?.status, view?.gaps]), ['handed_over', [{ code: 'no_approval', step: null }]]);

  // sf serve restarts: a finished hand-over is left as it is, its package too.
  const before = await readFile(join(jobs.dir('app', 'R-1'), READY_FILE), 'utf8');
  await stop(served);
  served = await serve(env);
  assert.equal((await job({ env, repo: app, origin: '', served, jobs }, 'R-1')).state, 'handed_over');
  assert.equal(await readFile(join(jobs.dir('app', 'R-1'), READY_FILE), 'utf8'), before);
  assert.equal(await packageMatches(jobs, 'R-1'), true);

  // The push: no hand-over any more, no view.
  const pushed = await runCli(env, ['approve', 'app', 'R-1', ...await approving(env, 'R-1')]);
  assert.equal(pushed.code, 0, pushed.stdout + pushed.stderr);
  assert.equal(await viewOf(jobs, 'R-1'), undefined);

  // Ask for changes on product-frontend: the job works again, no view.
  const asked = await runCli(env, ['say', 'product-frontend', 'R-1', 'One', 'more']);
  assert.equal(asked.code, 0, asked.stdout + asked.stderr);
  assert.equal(await viewOf(jobs, 'R-1', 'product-frontend'), undefined);
  await settle(served, 'product-frontend', 'R-1', 'awaiting_review');
  // Restart: a new job with a new run; the old package went with the old directory.
  assert.equal((await runCli(env, ['abort', 'product-frontend', 'R-1'])).code, 0);
  const restarted = await runCli(env, ['restart', 'product-frontend', 'R-1']);
  assert.equal(restarted.code, 0, restarted.stdout + restarted.stderr);
  await settle(served, 'product-frontend', 'R-1', 'awaiting_review');
  assert.equal(await exists(join(jobs.dir('product-frontend', 'R-1'), READY_FILE)), false);
  assert.equal(await viewOf(jobs, 'R-1', 'product-frontend'), undefined);
  await stop(served);
});

// ---------- The managed preview's checkout receipt (src/preview-checkout.ts) ----------

const RECEIPT_CREATED = '2026-12-14T10:00:00.000Z';
const previewConfig = (state: string): Config => ({
  stateDir: state, checkAfterStartMin: 15, checkAfterFixMin: 5, maxTurns: 10, turnLimitContinues: 1, maxIterations: 5, quickFixMaxLines: 30, quickFixMaxFiles: 2, claudePath: 'claude',
  sandbox: undefined, model: undefined, worktreeRoot: join(state, 'worktrees'), maxJobs: 3, sensitivePaths: [],
  review: false, reviewModel: undefined, reviewMaxTurns: 60, simplify: false, taskCheckMaxTurns: 30, taskCheckAuto: false, taskCheckParallel: 1, rulesMaxBytes: 49152,
  gate: { on: false, reason: 'SF_GATE=off' }, codexModel: undefined, gateMaxRounds: 3, gateMaxTokens: 5_000_000, gateTimeoutMs: 900_000, gateLevel: 'auto', gateFullPaths: [],
  forge: { githubToken: undefined, githubApi: 'https://api.github.com', gitlabToken: undefined, gitlabUrl: undefined }, handoff: 'checkout', smokeProbeAllow: undefined,
});

// The records every workflow claim writes before its job.json, here of a Task without a design claim:
// a snapshot of a one-step workflow and the run's first checkpoint. Without them no hand-over can tell
// that the run needs no design proof.
const ONE_STEP = JSON.stringify({
  schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null }, facts: [],
  bindings: { executors: { builtin: { kind: 'builtin', handler: 'builtin' } }, actions: { commit: { executor: 'builtin', handler: 'commit' } } },
  flow: { id: 'job', kind: 'sequential', children: [{ id: 'commit', executor: 'builtin', action: 'commit' }] },
});
async function claimRecords(core: Core, job: Job): Promise<void> {
  const dir = core.jobs.dir(job.workspace, job.ticket);
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow: buildWorkflow('mini', ONE_STEP).workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
  await writeWorkflowSnapshot(dir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
  const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
  await asRunner(dir, async () => (await checkpointStore({ store: core, locks: core, settings: core }, job)).initialize({ stepId: 'commit',attempt: null, iterations: 1, edgeUses: {} }, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} }));
}

// A prepared job of ticket on its own worktree (one commit), with HandoverPart on a Core of its own.
async function receiptWorld(name: string) {
  const env = await newEnv(name);
  const repo = await newRepo(env, `${name}-repo`, false);
  const core = new Core(previewConfig(env.state), (workspace) => resolveWorkspace(workspace, env.config), () => {}, '', { lockProc: env.proc });
  const handover = new HandoverPart(core, core, core, { mr: { mrContent: async () => ({ title: 'feat(P-1): Preview', body: 'Body' }), settled: async () => undefined }, status: { lastFiles: async () => [] } });
  const prepare = async (ticket: string): Promise<Job> => {
    const worktree = join(env.state, 'worktrees', 'app', ticket);
    await mkdir(join(env.state, 'worktrees', 'app'), { recursive: true });
    git(repo, 'worktree', 'add', '-q', '-b', `${ticket}-branch`, worktree, 'main');
    await writeFile(join(worktree, `${ticket}.txt`), `${ticket}\n`);
    git(worktree, 'add', '.');
    git(worktree, 'commit', '-q', '-m', `feat(${ticket}): Preview`);
    const base = git(repo, 'rev-parse', 'main').trim();
    const job: Job = {
      workspace: 'app', ticket, branch: `${ticket}-branch`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: base, target_commit: base, worktree,
      prepared_commit: git(worktree, 'rev-parse', 'HEAD').trim(), mr_attempts: 1, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state: 'ready_for_human_review',
      iteration: 1, session_id: null, mr: null, created_at: RECEIPT_CREATED, updated_at: RECEIPT_CREATED, engine: 'workflow',
    };
    await core.jobs.write(job);
    await claimRecords(core, job);
    return job;
  };
  const workspace = await resolveWorkspace('app', env.config);
  // The hand-over as every caller makes it (the automatic one at ready, sf handover, the retry after config_locked): HandoverPart.handOver.
  const handOver = async (job: Job) => handover.handOver(job, workspace, { title: 'feat(P-1): Preview', body: 'Body' });
  const handedOver = async (ticket: string): Promise<Job> => {
    const job = (await core.jobs.read('app', ticket))!;
    const next = { ...job, state: 'handed_over' as const };
    await core.jobs.write(next);
    return next;
  };
  const verified = async (ticket: string): Promise<boolean> => verifyPreviewCheckout((await core.jobs.read('app', ticket))!, core.jobs.dir('app', ticket), repo);
  return { env, repo, jobs: core.jobs, prepare, handOver, handedOver, verified, dir: (ticket: string) => core.jobs.dir('app', ticket) };
}

test('a hand-over writes its checkout receipt (0600, the hand-over\'s own time and commit, the checkout only as a digest); a config_locked refusal writes none and its retry does', async () => {
  const w = await receiptWorld('receipt-write');
  const job = await w.prepare('P-1');
  // A stale sandbox lock while another job of the workspace works: config_locked before any receipt.
  await writeFile(join(w.repo, '.git', 'config.lock'), '', { mode: 0o444 });
  await w.jobs.write({ ...job, ticket: 'P-9', branch: 'P-9-branch', state: 'working', prepared_commit: null, worktree: null });
  const locked = await w.handOver(job);
  assert.deepEqual([locked.ok, !locked.ok && locked.error.code], [false, 'config_locked']);
  assert.equal(await exists(join(w.dir('P-1'), PREVIEW_CHECKOUT_FILE)), false);
  // The other job ends: the retry hands over and writes the receipt.
  await w.jobs.write({ ...(await w.jobs.read('app', 'P-9'))!, state: 'aborted' });
  const done = await w.handOver((await w.jobs.read('app', 'P-1'))!);
  assert.equal(done.ok, true);
  const handover = (await w.jobs.read('app', 'P-1'))!.handover!;
  const receipt = await readPreviewCheckout(w.dir('P-1'));
  assert.deepEqual(receipt, { version: 1, workspace: 'app', ticket: 'P-1', created_at: RECEIPT_CREATED, handover: { at: handover.at, saved: handover.saved }, checkout_sha256: await checkoutDigest(w.repo) });
  assert.equal((await stat(join(w.dir('P-1'), PREVIEW_CHECKOUT_FILE))).mode & 0o777, 0o600);
  assert.doesNotMatch(await readFile(join(w.dir('P-1'), PREVIEW_CHECKOUT_FILE), 'utf8'), new RegExp(w.repo.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')));
  await w.handedOver('P-1');
  assert.equal(await w.verified('P-1'), true);
});

test('the receipt is advisory: a write that fails is logged without detail and the hand-over goes on; a refused hand-over\'s receipt never verifies, and a fresh hand-over replaces it', async () => {
  const w = await receiptWorld('receipt-advisory');
  const job = await w.prepare('P-1');
  await mkdir(join(w.dir('P-1'), PREVIEW_CHECKOUT_FILE));
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(' '));
  try {
    assert.equal((await w.handOver(job)).ok, true);
  } finally {
    console.error = original;
  }
  assert.ok(logged.includes('Could not save the preview\'s checkout receipt.'), logged.join('\n'));
  await w.handedOver('P-1');
  assert.equal(await w.verified('P-1'), false);

  // Refused (a tracked change in the checkout): the receipt written before the refusal names a hand-over that never was.
  const r = await receiptWorld('receipt-refused');
  const second = await r.prepare('P-2');
  await writeFile(join(r.repo, 'README.md'), 'dirty\n');
  const refusedOnce = await r.handOver(second);
  assert.deepEqual([refusedOnce.ok, !refusedOnce.ok && refusedOnce.error.code], [false, 'checkout_dirty']);
  const stale = await readPreviewCheckout(r.dir('P-2'));
  assert.notEqual(stale, undefined);
  assert.equal((await r.jobs.read('app', 'P-2'))!.handover, undefined);
  await r.jobs.write({ ...(await r.jobs.read('app', 'P-2'))!, state: 'handed_over', handover: { ...((await w.jobs.read('app', 'P-1'))!.handover!), branch: 'P-2-branch' } });
  assert.equal(await r.verified('P-2'), false);
  // A fresh hand-over replaces it.
  git(r.repo, 'checkout', '-q', '--', 'README.md');
  await r.jobs.write(second);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await r.handOver((await r.jobs.read('app', 'P-2'))!)).ok, true);
  const fresh = await readPreviewCheckout(r.dir('P-2'));
  assert.notDeepEqual(fresh, stale);
  await r.handedOver('P-2');
  assert.equal(await r.verified('P-2'), true);
});

test('the receipt verifies only a finished hand-over in the same checkout: interrupted, stale, lost, linked, another checkout, a branch switch or a moved saved ref do not; edits and commits on the branch and a restart with the same proof do', async () => {
  const w = await receiptWorld('receipt-verify');
  assert.equal((await w.handOver(await w.prepare('P-1'))).ok, true);
  const job = await w.handedOver('P-1');
  const path = join(w.dir('P-1'), PREVIEW_CHECKOUT_FILE);
  assert.equal(await w.verified('P-1'), true);
  // Interrupted: the step is still recorded.
  await w.jobs.write({ ...job, handover: { ...job.handover!, step: 'handing_over' } });
  assert.equal(await w.verified('P-1'), false);
  await w.jobs.write(job);
  // Edits and a commit on the branch keep it; a later process (sf serve's restart) reads the same proof.
  await writeFile(join(w.repo, 'edit.txt'), 'edit\n');
  git(w.repo, 'add', 'edit.txt');
  git(w.repo, 'commit', '-q', '-m', 'mine');
  assert.equal(await verifyPreviewCheckout((await new JobStore(w.env.state).read('app', 'P-1'))!, w.dir('P-1'), w.repo), true);
  // Not handed over: never.
  assert.equal(await verifyPreviewCheckout({ ...job, state: 'pushed' }, w.dir('P-1'), w.repo), false);
  // A branch switch.
  git(w.repo, 'switch', '-q', 'main');
  assert.equal(await w.verified('P-1'), false);
  git(w.repo, 'switch', '-q', job.branch);
  assert.equal(await w.verified('P-1'), true);
  // The saved ref moved.
  git(w.repo, 'update-ref', `refs/factory/P-1`, 'main');
  assert.equal(await w.verified('P-1'), false);
  git(w.repo, 'update-ref', `refs/factory/P-1`, job.handover!.saved);
  // Stale proof: another hand-over time, another run.
  const good = await readFile(path, 'utf8');
  for (const edit of [(text: string) => text.replace(job.handover!.at, '2026-12-14T11:00:00.000Z'), (text: string) => text.replace(RECEIPT_CREATED, '2026-12-14T09:00:00.000Z'), (text: string) => text.replace('"version": 1', '"version": 2'), (text: string) => text.replace('}\n', ', "extra": 1}\n')]) {
    await writeFile(path, edit(good));
    assert.equal(await w.verified('P-1'), false);
  }
  await writeFile(path, good, { mode: 0o600 });
  assert.equal(await w.verified('P-1'), true);
  // Another checkout at the same path (a new folder): the digest changes.
  const other = await mkdtemp(join(tmpdir(), 'receipt-other-'));
  assert.equal(await verifyPreviewCheckout(job, w.dir('P-1'), other), false);
  // A linked or hard-linked receipt, and a lost one.
  const elsewhere = join(other, 'receipt.json');
  await writeFile(elsewhere, good);
  await rm(path);
  await symlink(elsewhere, path);
  assert.equal(await readPreviewCheckout(w.dir('P-1')), undefined);
  await rm(path);
  await link(elsewhere, path);
  assert.equal(await readPreviewCheckout(w.dir('P-1')), undefined);
  await rm(path);
  assert.equal(await w.verified('P-1'), false);
  await rm(other, { recursive: true, force: true });
});
