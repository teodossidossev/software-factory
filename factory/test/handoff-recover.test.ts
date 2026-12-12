// End-to-end tests of the hand-over to the user's checkout (SF-073), split from
// test/handoff.test.ts (SF-152: one file ran near run-tests' per-file limit): recover() of a
// hand-over cut off midway, and the sandbox's leftover config lock (SF-085). SF_HANDOFF=checkout
// here; the shared helpers are test/support/handoff.ts's.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { JobStore } from '../src/jobs.js';
import { call, fakeLog, git, holdOpen, newEnv, newRepo, putTask, refused, runCli, script, serve, stop, task, turnsStarted, waitFor } from './support/harness.js';
import { config, exists, gitCode, head, job, mrTurn, refusedSocket, remoteTip, rev, type Setup, setup, status, toClean, waitState, worktreeOf } from './support/handoff.js';
import { READY_FILE, readReadyToTest, type ReadyToTestRecord } from '../src/ready-to-test.js';
import { saveRegistry } from '../src/registry.js';
import type { DeliveryResult } from '../src/review-results.js';
import { writeTask } from '../src/task-file.js';
import { CHECKPOINT_FILE } from '../src/workflow-checkpoint-schema.js';

// The delivery results of a job (SF-378), oldest attempt first.
async function delivery(jobs: JobStore, ticket: string): Promise<DeliveryResult[]> {
  const dir = jobs.dir('app', ticket);
  const names = (await readdir(dir)).filter((name) => /^(mr|job)\.result-.+\.json$/.test(name));
  const results = await Promise.all(names.map(async (name) => JSON.parse(await readFile(join(dir, name), 'utf8')) as DeliveryResult));
  return results.sort((a, b) => (a.attempt < b.attempt ? -1 : 1));
}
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
  // iteration; the cut-off attempt stays without a result; no workflow checkpoint.
  const results = (await delivery(jobs, 'R-1')).filter((result) => result.step === 'handover');
  assert.equal(results.length, 2);
  assert.notEqual(results[0]!.attempt, results[1]!.attempt);
  assert.deepEqual([results[1]!.status, results[1]!.reason, results[1]!.details, results[1]!.iteration], ['pass', null, 'handover undone', repaired!.iteration]);
  assert.equal(results[0]!.details, undefined);
  assert.equal((await readdir(jobs.dir('app', 'R-1'))).includes(CHECKPOINT_FILE), false);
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
  const failed = await runCli(s.env, ['approve', 'app', 'N-1']);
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
  const notApprovable = await runCli(s.env, ['approve', 'app', 'N-1']);
  assert.equal(notApprovable.code, 1);
  assert.match(notApprovable.stderr, /approve needs ready_for_human_review/);
  assert.equal(remoteTip(s.origin, 'N-1-hand-it-over'), undefined);
  await stop(s.served);
});

test('recover() of a hand-over it cannot undo safely: needs_human handover_interrupted with the checkout untouched; no turn runs while the checkout holds the branch (branch_in_checkout), and once it lets go the detached worktree is put back on the branch and the turn runs', async () => {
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
  assert.equal((await readdir(jobs.dir('app', 'X-1'))).includes(CHECKPOINT_FILE), false);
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
  // worktree, which is on the branch again.
  git(repo, 'switch', '-q', 'main');
  const said = await runCli(env, ['say', 'app', 'X-1', 'go', 'on']);
  assert.equal(said.code, 0, said.stdout + said.stderr);
  assert.equal(git(worktree, 'symbolic-ref', '-q', 'HEAD').trim(), `refs/heads/${branch}`);
  await waitFor(served, 'X-1', 'awaiting_review', 2);
  assert.equal((await fakeLog(env)).at(-1)!.cwd, worktree);
  await stop(served);
});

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
    { write: { 'README.md': 'one more\n' }, text: 'iteration 2' },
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

  // Nobody holds it any more: the next turn end removes it.
  await release();
  const said = await runCli(s.env, ['say', 'app', 'L-1', 'one more']);
  assert.equal(said.code, 0, said.stdout + said.stderr);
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
    { write: { 'more.txt': 'm\n' }, text: 'the other job again' },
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

  // R-1 leaves preparing_mr: R-2's next turn end removes the lock.
  const aborted = await runCli(s.env, ['abort', 'app', 'R-1']);
  assert.equal(aborted.code, 0, aborted.stdout + aborted.stderr);
  const said = await runCli(s.env, ['say', 'app', 'R-2', 'one more']);
  assert.equal(said.code, 0, said.stdout + said.stderr);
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

// What the hand-over left in a checkout: the staged and unstaged diffs and the commit template's bytes.
async function checkoutState(repo: string): Promise<[string, string, string]> {
  return [git(repo, 'diff', '--cached'), git(repo, 'diff'), await readFile(config(repo, 'commit.template')!, 'utf8')];
}

test('the delivery package never holds up a hand-over: with ready-to-test.json blocked by a directory in product-frontend, both jobs reach handed_over and leave the same staged and unstaged diffs and template bytes; a restart of sf serve keeps a finished hand-over\'s package; Ask for changes, the push and Restart take its links away', async () => {
  const env = await newEnv('readypkg', { SF_HANDOFF: 'checkout' });
  const front = await newRepo(env, 'readypkg-front', true);
  const app = await newRepo(env, 'readypkg-app', true);
  await saveRegistry({ workspaces: { app: { read_checkout: app, work_checkout: app }, 'product-frontend': { read_checkout: front, work_checkout: front } } }, env.config);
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
  // No approval and no test command in this workspace: handed over with those gaps, never ready.
  assert.deepEqual(await viewOf(jobs, 'R-1').then((view) => [view?.status, view?.gaps]), ['handed_over', [{ code: 'no_approval', step: null }, { code: 'command_unavailable', step: 'tests' }]]);

  // sf serve restarts: a finished hand-over is left as it is, its package too.
  const before = await readFile(join(jobs.dir('app', 'R-1'), READY_FILE), 'utf8');
  await stop(served);
  served = await serve(env);
  assert.equal((await job({ env, repo: app, origin: '', served, jobs }, 'R-1')).state, 'handed_over');
  assert.equal(await readFile(join(jobs.dir('app', 'R-1'), READY_FILE), 'utf8'), before);
  assert.equal(await packageMatches(jobs, 'R-1'), true);

  // The push: no hand-over any more, no view.
  const pushed = await runCli(env, ['approve', 'app', 'R-1']);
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
