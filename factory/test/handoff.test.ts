// End-to-end tests of the hand-over to the user's checkout (SF-073) on real repositories: a work
// checkout cloned from a bare origin, the job's worktree, the fake Claude Code as the Implementer.
// SF_HANDOFF=checkout here (the harness turns it off for every other test); a workspace's own
// handoff in workspaces.json wins over it (SF-083).
// recover() of a hand-over and the sandbox's leftover config lock (SF-085) are
// test/handoff-recover.test.ts's (SF-152: one file ran near run-tests' per-file limit).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { handoffOffNotice } from '../src/config.js';
import type { FactoryError } from '../src/errors.js';
import { checkBranchFree, commentCharFor, undoHandover } from '../src/handoff.js';
import { mrMessage } from '../src/mr.js';
import { saveRegistry } from '../src/registry.js';
import { call, codexScript, fakeLog, git, newEnv, newRepo, putTask, readyCheck, refused, reviewScript, runCli, script, serve, stop, temp, turnsStarted, waitFor, wholeFlow } from './support/harness.js';
import { CLAUDE_CLEAN, GATE_CLEAN, GATE_FIX, gateEnv, until } from './support/gate.js';
import { approving, config, exists, gitCode, head, job, mrText, mrTurn, refusedSocket, remoteTip, rev, seconds, type Setup, setup, status, toClean, withPassedTests, worktreeOf } from './support/handoff.js';

wholeFlow();

// git stripspace --strip-comments on text in the checkout, as an IDE filters comment lines: the
// checkout's own core.commentChar, no global or system config.
function stripComments(repo: string, text: string): string {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  return execFileSync('git', ['-C', repo, 'stripspace', '--strip-comments'], { input: text, encoding: 'utf8', env });
}

// The MR text turn of mrTurn with lines added at the end of the body.
const mrTurnWith = (ticket: string, title: string, lines: string[]): Record<string, unknown> => ({
  write: { [`.software-factory/${ticket}.mr.md`]: `${mrText(`feat(${ticket}): ${title}`)}${lines.join('\n')}\n` }, text: 'MR text',
});

test('commentCharFor: the first of ; % | @ that starts no line of the message, the title too; none when each starts one', () => {
  assert.equal(commentCharFor('feat: x\n\n## What\nbody'), ';');
  assert.equal(commentCharFor('; title\n\nbody'), '%');
  assert.equal(commentCharFor('t\n\n;a\n%b'), '|');
  assert.equal(commentCharFor('t\n\n;a\n%b\n|c'), '@');
  assert.equal(commentCharFor('t\n\n;a\n%b\n|c\n@d'), undefined);
  // Only the first character of a line counts.
  assert.equal(commentCharFor('t\n\n a;\n x %'), ';');
});

// A checkout on main with the job's commit saved as refs/factory/C-1, its branch at the base (as a cut-off
// hand-over leaves them) and the job's worktree detached at the commit.
async function cutOff(name: string) {
  const env = await newEnv(name);
  const repo = await newRepo(env, `${name}-repo`, false);
  const branch = 'C-1-cut-off';
  const worktree = join(temp, `${name}-worktree`);
  const base = rev(repo, 'main');
  git(repo, 'worktree', 'add', '-q', '--detach', worktree, 'main');
  await writeFile(join(worktree, 'job.txt'), 'job\n');
  git(worktree, 'add', '.');
  git(worktree, 'commit', '-q', '-m', 'the job');
  const saved = rev(worktree, 'HEAD');
  git(repo, 'update-ref', 'refs/factory/C-1', saved);
  git(repo, 'branch', branch, base);
  const free = (): Promise<void> => checkBranchFree(repo, worktree, branch, 'C-1');
  const undo = (commit = saved): Promise<boolean> => undoHandover(repo, worktree, 'C-1', {
    branch, saved: commit, base, previous: { branch: 'main' }, untracked: [], template: null, cleanup: null, at: '2026-12-24T10:00:00.000Z', checked_at: null, step: 'handing_over',
  });
  // The branch, the worktree's commit and the branch it is on (null: detached).
  const at = (): [string, string, string | null] => [rev(repo, branch), rev(worktree, 'HEAD'), gitCode(worktree, 'symbolic-ref', '-q', 'HEAD') === 0 ? head(worktree) : null];
  return { repo, worktree, branch, own: `refs/heads/${branch}`, base, saved, free, undo, at };
}

// Runs work with a git first on PATH that moves the branch to commit just before the command that would move it runs.
async function movedMeanwhile<T>(name: string, repo: string, branch: string, commit: string, work: () => Promise<T>): Promise<T> {
  const bin = join(temp, `${name}-bin`);
  await mkdir(bin);
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  await writeFile(join(bin, 'git'), `#!/bin/sh\nfor arg; do case "$arg" in fetch|branch) '${real}' -C '${repo}' update-ref 'refs/heads/${branch}' ${commit} ;; esac; done\nexec '${real}' "$@"\n`);
  await chmod(join(bin, 'git'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${path ?? ''}`;
  return work().finally(() => (process.env.PATH = path));
}

test('checkBranchFree, the worktree detached at the saved commit and the branch at the base: the branch goes forward to the commit, and an uncommitted change in the worktree stays', async () => {
  const c = await cutOff('free-forward');
  await writeFile(join(c.worktree, 'job.txt'), 'job, edited\n');
  await c.free();
  assert.deepEqual(c.at(), [c.saved, c.saved, c.own]);
  assert.equal(git(c.worktree, 'status', '--porcelain'), ' M job.txt\n');
  assert.equal(await readFile(join(c.worktree, 'job.txt'), 'utf8'), 'job, edited\n');
});

test('checkBranchFree, the branch at the saved commit already: the worktree is switched to it, and the branch does not move', async () => {
  const c = await cutOff('free-there');
  git(c.repo, 'branch', '-f', c.branch, c.saved);
  const moves = git(c.repo, 'reflog', 'show', c.own);
  await c.free();
  assert.deepEqual(c.at(), [c.saved, c.saved, c.own]);
  assert.equal(git(c.repo, 'reflog', 'show', c.own), moves);
});

test('checkBranchFree, a commit of the user\'s on the branch, made on the base: the worktree goes to it, and refs/factory/<ticket> keeps the job\'s', async () => {
  const c = await cutOff('free-user');
  git(c.repo, 'switch', '-q', c.branch);
  await writeFile(join(c.repo, 'user.txt'), 'user\n');
  git(c.repo, 'add', 'user.txt');
  git(c.repo, 'commit', '-q', '-m', 'the user');
  const user = rev(c.repo, 'HEAD');
  git(c.repo, 'switch', '-q', 'main');
  await c.free();
  assert.deepEqual(c.at(), [user, user, c.own]);
  assert.deepEqual([await exists(join(c.worktree, 'user.txt')), await exists(join(c.worktree, 'job.txt'))], [true, false]);
  assert.equal(rev(c.repo, 'refs/factory/C-1'), c.saved);
});

test('checkBranchFree, the branch in the middle of a rebase in another worktree: branch_in_checkout with Git\'s words, and neither the branch nor the job\'s worktree moves', async () => {
  const c = await cutOff('free-rebase');
  const other = join(temp, 'free-rebase-other');
  git(c.repo, 'worktree', 'add', '-q', other, c.branch);
  // The rebase stops at the command that fails: it has the branch, which is checked out nowhere meanwhile.
  assert.equal(gitCode(other, 'rebase', '-q', '--exec', 'false', '--root'), 1);
  assert.equal(gitCode(other, 'symbolic-ref', '-q', 'HEAD'), 1);
  await assert.rejects(c.free(), (error: FactoryError) => {
    assert.equal(error.code, 'branch_in_checkout');
    assert.match(error.message, /^C-1: the job's worktree could not be put back on C-1-cut-off \(fatal: .*free-rebase-other.*\); /);
    return true;
  });
  assert.deepEqual(c.at(), [c.base, c.saved, null]);
});

test('undoHandover, the checkout back on main and the branch in the middle of a rebase in another worktree: not safe, and nothing moves', async () => {
  const c = await cutOff('undo-rebase');
  const other = join(temp, 'undo-rebase-other');
  git(c.repo, 'worktree', 'add', '-q', other, c.branch);
  assert.equal(gitCode(other, 'rebase', '-q', '--exec', 'false', '--root'), 1);
  assert.equal(await c.undo(), false);
  assert.deepEqual(c.at(), [c.base, c.saved, null]);
  assert.equal(head(c.repo), 'refs/heads/main');
});

test('checkBranchFree and undoHandover, the user\'s commit on the branch while it is about to go forward: refused, the commit stays on the branch and the job\'s worktree does not move', async () => {
  const c = await cutOff('free-race');
  // A user's setting with which a fetch takes every update for a fast-forward.
  git(c.repo, 'config', 'fetch.showForcedUpdates', 'false');
  const user = git(c.repo, 'commit-tree', '-p', c.base, '-m', 'the user', `${c.base}^{tree}`).trim();
  await assert.rejects(movedMeanwhile('free-race', c.repo, c.branch, user, c.free), (error: FactoryError) => {
    assert.equal(error.code, 'branch_in_checkout');
    assert.match(error.message, /could not be put back on C-1-cut-off \([^)]*rejected.*non-fast-forward/s);
    return true;
  });
  assert.deepEqual(c.at(), [user, c.saved, null]);
  git(c.repo, 'branch', '-f', c.branch, c.base);
  assert.equal(await movedMeanwhile('undo-race', c.repo, c.branch, user, c.undo), false);
  assert.deepEqual(c.at(), [user, c.saved, null]);
});

test('checkBranchFree and undoHandover, Git unable to compare the branch with the job\'s commit (a commit between them cannot be read): refused with Git\'s words, and neither the branch nor the job\'s worktree moves', async () => {
  const c = await cutOff('free-unreadable');
  git(c.worktree, 'commit', '-q', '--allow-empty', '-m', 'the job, going on');
  const saved = rev(c.worktree, 'HEAD');
  git(c.repo, 'update-ref', 'refs/factory/C-1', saved);
  await rm(join(c.repo, '.git', 'objects', c.saved.slice(0, 2), c.saved.slice(2)));
  await assert.rejects(c.free(), (error: FactoryError) => {
    assert.equal(error.code, 'branch_in_checkout');
    assert.match(error.message, /could not be put back on C-1-cut-off \(git merge-base .* failed: /);
    assert.ok(error.message.includes(`Could not read ${c.saved}`), error.message);
    return true;
  });
  assert.deepEqual(c.at(), [c.base, saved, null]);
  assert.equal(await c.undo(saved), false);
  assert.deepEqual(c.at(), [c.base, saved, null]);
  assert.equal(await readFile(join(c.worktree, 'job.txt'), 'utf8'), 'job\n');
});

test('checkBranchFree, the worktree detached at a commit that is not the saved one: the branch does not go there', async () => {
  const c = await cutOff('free-other');
  git(c.worktree, 'commit', '-q', '--allow-empty', '-m', 'not the saved one');
  await c.free();
  assert.deepEqual(c.at(), [c.base, c.base, c.own]);
});

test('automatic hand-over at ready: the checkout on the branch at B with the job\'s changes as Local Changes, added files staged so git stash works, the message prefilled, the worktree gone, no slot held; Approve without a user commit pushes the saved commit', async () => {
  const s = await setup('handauto', { SF_MAX_JOBS: '1' });
  await script(s.env, [
    { write: { 'README.md': 'hello handed\n', 'src/new.txt': 'new\n' }, text: 'iteration 1' },
    mrTurn('H-1'),
    { delayMs: 300, write: { 'other.txt': 'o\n' }, text: 'the other job' },
  ]);
  await toClean(s, 'H-1');
  await waitFor(s.served, 'H-1', 'handed_over');
  const branch = 'H-1-hand-it-over';
  const handed = await job(s, 'H-1');
  const saved = handed.prepared_commit!;
  const base = handed.base_commit!;
  assert.deepEqual([handed.worktree, handed.handover?.saved, handed.handover?.base, handed.handover?.previous, handed.handover?.step], [null, saved, base, { branch: 'main' }, null]);
  // The job's commit is one commit on B, saved as refs/factory/H-1.
  assert.equal(rev(s.repo, `${saved}~1`), base);
  assert.equal(rev(s.repo, 'refs/factory/H-1'), saved);
  // The checkout: the branch at B, the changes uncommitted, the new file staged in full (its blob in
  // the index, not intent-to-add), the changed one unstaged.
  assert.equal(head(s.repo), `refs/heads/${branch}`);
  assert.equal(rev(s.repo, 'HEAD'), base);
  assert.equal(status(s.repo), ' M README.md\nA  src/new.txt\n');
  assert.equal(git(s.repo, 'diff', '--cached', '--name-only'), 'src/new.txt\n');
  assert.equal(git(s.repo, 'ls-files', '--stage', '--', 'src/new.txt'), `100644 ${rev(s.repo, `${saved}:src/new.txt`)} 0\tsrc/new.txt\n`);
  assert.equal(gitCode(s.repo, 'diff', '--quiet', 'refs/factory/H-1'), 0);
  assert.equal(await readFile(join(s.repo, 'src', 'new.txt'), 'utf8'), 'new\n');
  // git stash works in the checkout, and git stash pop brings the job's change back as it was.
  assert.match(git(s.repo, 'stash', 'create'), /^[0-9a-f]{40}\n$/);
  git(s.repo, 'stash', 'push', '-q');
  assert.equal(status(s.repo), '');
  git(s.repo, 'stash', 'pop', '-q');
  assert.equal(status(s.repo), ' M README.md\nA  src/new.txt\n');
  assert.equal(gitCode(s.repo, 'diff', '--quiet', 'refs/factory/H-1'), 0);
  // The commit message, # headings kept, with the run of the tests under Testing.
  const template = config(s.repo, 'commit.template')!;
  const message = mrMessage(withPassedTests(mrText('feat(H-1): Hand it over')));
  assert.equal(seconds(await readFile(template, 'utf8')), `${message.title}\n\n${message.body}`);
  assert.equal(template, join(s.repo, '.git', 'factory', 'H-1.commit-msg'));
  assert.equal(config(s.repo, 'commit.cleanup'), 'scissors');
  // The comment character starts no line of the message (; for the usual one), recorded with the
  // unset value it replaced: Git's comment filter, as an IDE applies it, keeps every line.
  assert.equal(config(s.repo, 'core.commentChar'), ';');
  assert.deepEqual(handed.handover?.comment_char, { previous: null, set: ';' });
  const templateText = await readFile(template, 'utf8');
  assert.match(templateText, /^## What$/m);
  assert.equal(stripComments(s.repo, templateText), `${templateText}\n`);
  // The worktree is gone; sf status says where the job is.
  assert.equal(await exists(worktreeOf(s.env, 'H-1')), false);
  assert.ok(!git(s.repo, 'worktree', 'list').includes(worktreeOf(s.env, 'H-1')));
  assert.match((await runCli(s.env, ['status', 'app', 'H-1'])).stdout, /\nin your checkout on H-1-hand-it-over\nMR title: feat\(H-1\): Hand it over\n/);
  // handed_over is not running (SF-071): with the run limit 1 (SF_MAX_JOBS=1) the queue starts another job.
  await putTask(s.env, s.repo, 'H-2', 'Other');
  await readyCheck(s.env, s.repo, 'H-2');
  assert.equal((await runCli(s.env, ['queue', 'add', 'app', 'H-2'])).code, 0);
  for (const deadline = Date.now() + 20_000; (await s.jobs.read('app', 'H-2')) === undefined;) {
    assert.ok(Date.now() < deadline, 'H-2 did not start');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await waitFor(s.served, 'H-2', 'awaiting_review');
  await runCli(s.env, ['abort', 'app', 'H-2']);

  // Approve: the user did not commit, so the saved commit is pushed and the branch moves to it.
  const pushed = await runCli(s.env, ['approve', 'app', 'H-1', ...await approving(s.env, 'H-1')]);
  assert.equal(pushed.code, 0, pushed.stdout + pushed.stderr);
  assert.match(pushed.stdout, new RegExp(`^message: Pushed the factory's commit ${saved.slice(0, 12)}\\.$`, 'm'));
  assert.equal(remoteTip(s.origin, branch), saved);
  assert.equal(rev(s.repo, 'HEAD'), saved);
  assert.equal(status(s.repo), '');
  const done = await job(s, 'H-1');
  assert.deepEqual([done.state, done.prepared_commit, done.handover, done.worktree], ['pushed', saved, undefined, null]);
  // The config the factory set is gone, and the prefilled message with it.
  assert.deepEqual([config(s.repo, 'commit.template'), config(s.repo, 'commit.cleanup'), config(s.repo, 'core.commentChar')], [null, null, null]);
  assert.equal(await exists(template), false);
  // With the default comment character back, the same filter drops the # headings.
  const stripped = stripComments(s.repo, templateText);
  assert.doesNotMatch(stripped, /^#/m);
  assert.match(stripped, /^feat\(H-1\): Hand it over\n/);
  await stop(s.served);
});

test('a checkout with a tracked change: no hand-over, ready_for_human_review with handoff_skipped checkout_dirty and the worktree kept; sf handover once the change is committed elsewhere', async () => {
  const s = await setup('handdirty');
  await script(s.env, [{ write: { 'README.md': 'job\n', 'added.txt': 'a\n' }, text: 'iteration 1' }, mrTurn('D-1')]);
  await putTask(s.env, s.repo, 'D-1', 'Hand it over');
  await call(s.served, 'start', { workspace: 'app', ticket: 'D-1' });
  await waitFor(s.served, 'D-1', 'awaiting_review');
  await writeFile(join(s.repo, '.gitignore'), '*.log\nlocal/\n');
  await call(s.served, 'mark_clean', { workspace: 'app', ticket: 'D-1' });
  await waitFor(s.served, 'D-1', 'ready_for_human_review');
  const ready = await job(s, 'D-1');
  assert.deepEqual(ready.handoff_skipped, { code: 'checkout_dirty', message: 'D-1: ready, but your checkout has changes; hand it over when you are ready' });
  assert.equal(ready.worktree, worktreeOf(s.env, 'D-1'));
  assert.equal(git(ready.worktree!, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'D-1-hand-it-over');
  assert.equal(head(s.repo), 'refs/heads/main');
  assert.equal(status(s.repo), ' M .gitignore\n');
  assert.equal(git(s.repo, 'for-each-ref', 'refs/factory/'), '');
  assert.match((await runCli(s.env, ['status', 'app', 'D-1'])).stdout, /not handed over to your checkout: D-1: ready, but your checkout has changes/);
  const dirty = await runCli(s.env, ['handover', 'app', 'D-1']);
  assert.equal(dirty.code, 1);
  assert.match(dirty.stderr, /your checkout has changes/);

  // The change committed on a branch of its own: the hand-over goes, from that branch.
  git(s.repo, 'switch', '-q', '-c', 'mine');
  git(s.repo, 'commit', '-q', '-am', 'my ignore rule');
  const handed = await runCli(s.env, ['handover', 'app', 'D-1']);
  assert.equal(handed.code, 0, handed.stdout + handed.stderr);
  assert.match(handed.stdout, /^state: handed_over$/m);
  const after = await job(s, 'D-1');
  assert.deepEqual([after.state, after.handoff_skipped, after.handover?.previous, after.worktree], ['handed_over', undefined, { branch: 'mine' }, null]);
  assert.equal(head(s.repo), 'refs/heads/D-1-hand-it-over');
  assert.equal(gitCode(s.repo, 'diff', '--quiet', 'refs/factory/D-1'), 0);
  await stop(s.served);
});

test('a file in the way where the job adds one, untracked or ignored: handover_refused naming it, the file unchanged, nothing else changed', async () => {
  const s = await setup('handway');
  await script(s.env, [
    { write: { 'notes.txt': 'job notes\n', 'gen/out.txt': 'job output\n' }, text: 'iteration 1' }, mrTurn('W-1'),
  ]);
  await putTask(s.env, s.repo, 'W-1', 'Hand it over');
  await call(s.served, 'start', { workspace: 'app', ticket: 'W-1' });
  await waitFor(s.served, 'W-1', 'awaiting_review');
  // An untracked file of the user at a path the job adds.
  await writeFile(join(s.repo, 'notes.txt'), 'my notes\n');
  await call(s.served, 'mark_clean', { workspace: 'app', ticket: 'W-1' });
  await waitFor(s.served, 'W-1', 'ready_for_human_review');
  let ready = await job(s, 'W-1');
  assert.deepEqual(ready.handoff_skipped, { code: 'handover_refused', message: 'These files in your checkout are in the way: notes.txt.' });
  assert.equal(await readFile(join(s.repo, 'notes.txt'), 'utf8'), 'my notes\n');
  assert.equal(head(s.repo), 'refs/heads/main');
  assert.equal(git(s.repo, 'for-each-ref', 'refs/factory/'), '');
  assert.deepEqual([config(s.repo, 'commit.template'), config(s.repo, 'commit.cleanup')], [null, null]);
  assert.equal(git(ready.worktree!, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'W-1-hand-it-over');

  // An ignored file: the checkout is on a branch whose .gitignore ignores gen/, with gen/out.txt.
  await rm(join(s.repo, 'notes.txt'));
  git(s.repo, 'switch', '-q', '-c', 'local');
  await writeFile(join(s.repo, '.gitignore'), '*.log\ngen/\n');
  git(s.repo, 'commit', '-q', '-am', 'ignore gen');
  await mkdir(join(s.repo, 'gen'));
  await writeFile(join(s.repo, 'gen', 'out.txt'), 'my generated file\n');
  assert.equal(status(s.repo), '');
  const refusedIgnored = await runCli(s.env, ['handover', 'app', 'W-1']);
  assert.equal(refusedIgnored.code, 1);
  assert.match(refusedIgnored.stderr, /^sf: These files in your checkout are in the way: gen\/out\.txt\.$/m);
  assert.equal(await readFile(join(s.repo, 'gen', 'out.txt'), 'utf8'), 'my generated file\n');
  assert.equal(head(s.repo), 'refs/heads/local');
  assert.equal(git(s.repo, 'for-each-ref', 'refs/factory/'), '');
  ready = await job(s, 'W-1');
  assert.deepEqual([ready.state, ready.handover], ['ready_for_human_review', undefined]);
  await stop(s.served);
});

test('SF_HANDOFF=off: ready_for_human_review with the worktree; Approve pushes and then removes it', async () => {
  const s = await setup('handoff-off', { SF_HANDOFF: 'off' });
  await script(s.env, [{ write: { 'README.md': 'off\n' }, text: 'iteration 1' }, mrTurn('O-1')]);
  await toClean(s, 'O-1');
  await waitFor(s.served, 'O-1', 'ready_for_human_review');
  const ready = await job(s, 'O-1');
  // A workspace without its own handoff follows SF_HANDOFF, and the notice names it (SF-083).
  assert.deepEqual([ready.worktree, ready.handoff_skipped, ready.handover], [worktreeOf(s.env, 'O-1'), { code: 'handoff_off', message: 'O-1: ready; hand-over off (SF_HANDOFF=off)' }, undefined]);
  assert.equal(head(s.repo), 'refs/heads/main');
  const pushed = await runCli(s.env, ['approve', 'app', 'O-1', ...await approving(s.env, 'O-1')]);
  assert.equal(pushed.code, 0, pushed.stdout + pushed.stderr);
  assert.equal(remoteTip(s.origin, 'O-1-hand-it-over'), ready.prepared_commit);
  assert.equal(await exists(worktreeOf(s.env, 'O-1')), false);
  assert.equal((await job(s, 'O-1')).worktree, null);
  await stop(s.served);
});

test('handoffOffNotice (SF-083): the workspace\'s handoff wins over SF_HANDOFF; without it SF_HANDOFF decides; off names the setting that decided', () => {
  const workspaceOff = { code: 'handoff_off', message: 'T-1: ready; hand-over off for this workspace (handoff "off" in workspaces.json)' };
  const globalOff = { code: 'handoff_off', message: 'T-1: ready; hand-over off (SF_HANDOFF=off)' };
  assert.deepEqual(handoffOffNotice('off', 'checkout', 'T-1'), workspaceOff);
  assert.deepEqual(handoffOffNotice('off', 'off', 'T-1'), workspaceOff);
  assert.equal(handoffOffNotice('checkout', 'off', 'T-1'), undefined);
  assert.equal(handoffOffNotice('checkout', 'checkout', 'T-1'), undefined);
  assert.equal(handoffOffNotice(undefined, 'checkout', 'T-1'), undefined);
  assert.deepEqual(handoffOffNotice(undefined, 'off', 'T-1'), globalOff);
});

test('a workspace with handoff "off" under SF_HANDOFF=checkout (SF-083), set while sf serve runs: the job stays in ready_for_human_review with its worktree, the checkout untouched, and sf status names the workspace\'s setting', async () => {
  const s = await setup('ws-handoff-off');
  await saveRegistry({ workspaces: { app: { read_checkout: s.repo, test_command: 'echo all tests passed', handoff: 'off' } } }, s.env.config);
  await script(s.env, [{ write: { 'README.md': 'workspace off\n' }, text: 'iteration 1' }, mrTurn('P-1')]);
  await toClean(s, 'P-1');
  await waitFor(s.served, 'P-1', 'ready_for_human_review');
  const ready = await job(s, 'P-1');
  assert.deepEqual(
    [ready.worktree, ready.handoff_skipped, ready.handover],
    [worktreeOf(s.env, 'P-1'), { code: 'handoff_off', message: 'P-1: ready; hand-over off for this workspace (handoff "off" in workspaces.json)' }, undefined],
  );
  assert.deepEqual([head(s.repo), status(s.repo), git(s.repo, 'for-each-ref', 'refs/factory/')], ['refs/heads/main', '', '']);
  const shown = await runCli(s.env, ['status', 'app', 'P-1']);
  assert.equal(shown.code, 0, shown.stdout + shown.stderr);
  assert.match(shown.stdout, /not handed over to your checkout: P-1: ready; hand-over off for this workspace \(handoff "off" in workspaces\.json\) \(handoff_off\); sf handover hands it over/);
  await stop(s.served);
});

test('a workspace with handoff "checkout" under SF_HANDOFF=off (SF-083): the job is handed over to its checkout', async () => {
  const s = await setup('ws-handoff-on', { SF_HANDOFF: 'off' });
  await saveRegistry({ workspaces: { app: { read_checkout: s.repo, test_command: 'echo all tests passed', handoff: 'checkout' } } }, s.env.config);
  await script(s.env, [{ write: { 'README.md': 'workspace on\n' }, text: 'iteration 1' }, mrTurn('Q-1')]);
  await toClean(s, 'Q-1');
  await waitFor(s.served, 'Q-1', 'handed_over');
  const handed = await job(s, 'Q-1');
  assert.deepEqual([handed.handoff_skipped, handed.worktree, head(s.repo)], [undefined, null, 'refs/heads/Q-1-hand-it-over']);
  await stop(s.served);
});

test('Ask for changes: not held by the run limit while another job runs, refused with checkout_moved off the branch, nothing changed; then the user\'s edit and new file reach the worktree, refs/factory/<ticket>-ask holds them, the checkout is back on main without leftovers, and the next ready hands over again', async () => {
  const s = await setup('handask', { SF_MAX_JOBS: '1' });
  await script(s.env, [
    { write: { 'README.md': 'job readme\n', 'job.txt': 'job\n' }, text: 'iteration 1' },
    mrTurnWith('A-1', 'Hand it over', ['; a line of the MR text that starts with a semicolon']),
    { delayMs: 1500, write: { 'busy.txt': 'b\n' }, text: 'the busy job' },
    { write: { 'second.txt': 'second\n' }, text: 'iteration 2 after the user asked' },
    mrTurnWith('A-1', 'Hand it over again', ['; a semicolon line', '% a percent line']),
  ]);
  // The user's own untracked file from before the hand-over: never touched, never in the job.
  await writeFile(join(s.repo, 'mine.txt'), 'mine\n');
  // The user's own local comment character, which the hand-over replaces and gives back.
  git(s.repo, 'config', '--local', 'core.commentChar', '*');
  await toClean(s, 'A-1');
  await waitFor(s.served, 'A-1', 'handed_over');
  const branch = 'A-1-hand-it-over';
  const { base_commit: base } = await job(s, 'A-1');
  assert.deepEqual((await job(s, 'A-1')).handover!.untracked, ['mine.txt']);
  // A line starts with ;, so the comment character is %.
  assert.deepEqual((await job(s, 'A-1')).handover!.comment_char, { previous: '*', set: '%' });
  assert.equal(config(s.repo, 'core.commentChar'), '%');
  const askTemplate = await readFile(config(s.repo, 'commit.template')!, 'utf8');
  assert.equal(stripComments(s.repo, askTemplate), `${askTemplate}\n`);

  // A job runs and the run limit is 1 (SF_MAX_JOBS=1): Ask for changes is the user's own, so the
  // limit does not hold it (SF-071); it goes on below while A-2 runs.
  await putTask(s.env, s.repo, 'A-2', 'Busy');
  await call(s.served, 'start', { workspace: 'app', ticket: 'A-2' });
  await turnsStarted(s.env, 3);

  // The user's edits: a change to the job's README and a new file.
  await writeFile(join(s.repo, 'README.md'), 'job readme, edited by the user\n');
  await writeFile(join(s.repo, 'user.txt'), 'from the user\n');
  // Off the branch (main is at B, so the edits come along): checkout_moved, nothing changed.
  git(s.repo, 'switch', '-q', 'main');
  const moved = await refusedSocket(s, 'say', ['app', 'A-1', 'Please change']);
  assert.deepEqual(moved, { code: 'checkout_moved', message: `Your checkout is not on ${branch}; switch back to it, or use Take it back.` });
  assert.equal((await job(s, 'A-1')).state, 'handed_over');
  assert.equal(git(s.repo, 'for-each-ref', 'refs/factory/A-1-ask'), '');
  git(s.repo, 'switch', '-q', branch);
  assert.equal(head(s.repo), `refs/heads/${branch}`);

  const asked = await runCli(s.env, ['say', 'app', 'A-1', 'Keep', 'my', 'edit']);
  assert.equal(asked.code, 0, asked.stdout + asked.stderr);
  assert.match(asked.stdout, /^state: working$/m);
  // The checkout is back on main, clean, the user's own file untouched.
  assert.equal(head(s.repo), 'refs/heads/main');
  assert.equal(status(s.repo), '?? mine.txt\n');
  assert.equal(await readFile(join(s.repo, 'mine.txt'), 'utf8'), 'mine\n');
  assert.deepEqual([config(s.repo, 'commit.template'), config(s.repo, 'commit.cleanup'), config(s.repo, 'core.commentChar')], [null, null, '*']);
  // The snapshot holds the edits, not the user's own file.
  const ask = rev(s.repo, 'refs/factory/A-1-ask');
  assert.equal(git(s.repo, 'show', `${ask}:README.md`), 'job readme, edited by the user\n');
  assert.equal(git(s.repo, 'show', `${ask}:user.txt`), 'from the user\n');
  assert.equal(git(s.repo, 'show', `${ask}:job.txt`), 'job\n');
  assert.notEqual(gitCode(s.repo, 'cat-file', '-e', `${ask}:mine.txt`), 0);
  // The worktree has the edits as uncommitted changes on B.
  const worktree = worktreeOf(s.env, 'A-1');
  assert.equal(rev(worktree, 'HEAD'), base);
  assert.equal(await readFile(join(worktree, 'README.md'), 'utf8'), 'job readme, edited by the user\n');
  assert.equal(await readFile(join(worktree, 'user.txt'), 'utf8'), 'from the user\n');
  assert.equal(await exists(join(worktree, 'mine.txt')), false);
  const asking = await job(s, 'A-1');
  assert.deepEqual([asking.handover, asking.prepared_commit, asking.worktree], [undefined, null, worktree]);
  assert.ok(['working', 'awaiting_review'].includes((await job(s, 'A-2')).state));
  await waitFor(s.served, 'A-2', 'awaiting_review');
  await runCli(s.env, ['abort', 'app', 'A-2']);
  await waitFor(s.served, 'A-1', 'awaiting_review', 2);
  // A-1's turn: A-2's delayed busy turn logs when its delay ends, which may be after A-1's.
  const log = (await fakeLog(s.env)).filter((entry) => entry.cwd !== worktreeOf(s.env, 'A-2'));
  assert.match(log.at(-1)!.prompt, /Keep my edit/);
  assert.equal(log.at(-1)!.cwd, worktree);

  // The next ready hands over again: nothing is in the way.
  await call(s.served, 'mark_clean', { workspace: 'app', ticket: 'A-1' });
  await waitFor(s.served, 'A-1', 'handed_over');
  const again = await job(s, 'A-1');
  assert.equal(head(s.repo), `refs/heads/${branch}`);
  assert.equal(git(s.repo, 'show', `${again.prepared_commit}:user.txt`), 'from the user\n');
  assert.equal(git(s.repo, 'show', `${again.prepared_commit}:second.txt`), 'second\n');
  assert.notEqual(gitCode(s.repo, 'cat-file', '-e', `${again.prepared_commit}:mine.txt`), 0);
  assert.equal(await readFile(join(s.repo, 'mine.txt'), 'utf8'), 'mine\n');
  // Lines start with ; and %, so the comment character is |.
  assert.deepEqual([again.handover?.comment_char, config(s.repo, 'core.commentChar')], [{ previous: '*', set: '|' }, '|']);
  await stop(s.served);
});

// The checkout of a handed-over job: origin's main gains a commit (upstream.txt, named) from
// another clone, the user commits the job's change, rebases the branch onto origin's main and
// edits README.md and a new user.txt. Returns origin's new main.
async function rebaseInCheckout(s: Setup, upstream: string): Promise<string> {
  const other = join(temp, `${upstream}-clone`);
  git(temp, 'clone', '-q', s.origin, other);
  await writeFile(join(other, `${upstream}.txt`), 'up\n');
  git(other, 'add', '.');
  git(other, 'commit', '-q', '-m', 'upstream');
  git(other, 'push', '-q', 'origin', 'main');
  // The job's change: tracked, its new files intent-to-add.
  git(s.repo, 'add', '-u');
  git(s.repo, 'commit', '-q', '-m', 'the job');
  git(s.repo, 'fetch', '-q', 'origin');
  git(s.repo, 'rebase', '-q', 'origin/main');
  await writeFile(join(s.repo, 'README.md'), 'edited by the user\n');
  await writeFile(join(s.repo, 'user.txt'), 'from the user\n');
  return rev(s.repo, 'origin/main');
}

// Every file of the snapshot (refs/factory/<ticket>-ask) has its content in the worktree, and the
// worktree's uncommitted changes are paths, none of them upstream.
async function assertAtSnapshot(s: Setup, ticket: string, paths: string[]): Promise<void> {
  const worktree = worktreeOf(s.env, ticket);
  const snapshot = rev(s.repo, `refs/factory/${ticket}-ask`);
  for (const path of git(s.repo, 'ls-tree', '-r', '--name-only', snapshot).split('\n').filter((line) => line !== '' && !line.startsWith('.software-factory/'))) {
    assert.equal(await readFile(join(worktree, path), 'utf8'), git(s.repo, 'show', `${snapshot}:${path}`), path);
  }
  assert.deepEqual(status(worktree).split('\n').filter((line) => line !== '').map((line) => line.slice(3)).sort(), paths);
}

test('Ask for changes after a rebase in the checkout: the worktree\'s HEAD and the job\'s base_commit are the newer base, and only the job\'s change and the user\'s edit are uncommitted', async () => {
  const s = await setup('handrebase');
  await script(s.env, [
    { write: { 'README.md': 'job readme\n', 'job.txt': 'job\n' }, text: 'iteration 1' },
    mrTurn('RB-1'),
    { write: { 'second.txt': 'second\n' }, text: 'iteration 2 after the user asked' },
    { write: { 'two.txt': 'two\n' }, text: 'iteration 1' },
    mrTurn('RB-3', 'Second'),
  ]);
  await toClean(s, 'RB-1');
  await waitFor(s.served, 'RB-1', 'handed_over');
  const { base_commit: old } = await job(s, 'RB-1');
  const newer = await rebaseInCheckout(s, 'upstream');
  assert.notEqual(newer, old);
  const asked = await runCli(s.env, ['say', 'app', 'RB-1', 'Keep', 'my', 'edit']);
  assert.equal(asked.code, 0, asked.stdout + asked.stderr);
  const worktree = worktreeOf(s.env, 'RB-1');
  assert.equal(rev(worktree, 'HEAD'), newer);
  assert.equal((await job(s, 'RB-1')).base_commit, newer);
  assert.equal(await readFile(join(worktree, 'upstream.txt'), 'utf8'), 'up\n');
  await assertAtSnapshot(s, 'RB-1', ['README.md', 'job.txt', 'user.txt']);
  // The next iteration is measured against it: no upstream file in its Patch.
  await waitFor(s.served, 'RB-1', 'awaiting_review', 2);
  const meta = await s.jobs.readMeta('app', 'RB-1', 2);
  assert.equal(meta.base_commit, newer);
  assert.deepEqual(meta.changed_files.map((file) => file.path).sort(), ['README.md', 'job.txt', 'second.txt', 'user.txt']);
  await runCli(s.env, ['abort', 'app', 'RB-1']);
  git(s.repo, 'switch', '-q', 'main');

  // The same through the repair after a restart cut Ask for changes off: the checkout still on the
  // branch, changed since the recorded snapshot (the rebased tip).
  await toClean(s, 'RB-3', 'Second');
  await waitFor(s.served, 'RB-3', 'handed_over');
  const third = await rebaseInCheckout(s, 'upstream-two');
  await stop(s.served);
  const asking = await job(s, 'RB-3');
  await s.jobs.write({ ...asking, handover: { ...asking.handover!, step: 'asking', snapshot: rev(s.repo, 'HEAD') } });
  const served = await serve(s.env);
  try {
    const interrupted = await waitFor(served, 'RB-3', 'needs_human');
    assert.equal(interrupted.error.code, 'ask_interrupted');
    assert.equal(head(s.repo), 'refs/heads/main');
    assert.equal(rev(worktreeOf(s.env, 'RB-3'), 'HEAD'), third);
    assert.equal((await job(s, 'RB-3')).base_commit, third);
    await assertAtSnapshot(s, 'RB-3', ['README.md', 'two.txt', 'user.txt']);
  } finally {
    await stop(served);
  }
});

test('Ask for changes starts the round counts again', async () => {
  const s = await setup('handask-counts', gateEnv({ SF_GATE_MAX_ROUNDS: '2' }));
  // SF_GATE_MAX_ROUNDS=2: a gate fix of two items, a new low of one, a gate fix without progress
  // (gate_stalled 1), then clean to the hand-over at iteration 4; the user's turn waits for release.
  await script(s.env, [
    { write: { 'a.txt': '1\n' } }, { write: { 'a.txt': '2\n' }, text: '| R1 | fixed | Done. |\n| R2 | fixed | Done. |' },
    { write: { 'c.txt': '1\n' }, text: '| R3 | fixed | Done. |' }, { write: { 'c.txt': '2\n' }, text: '| R4 | fixed | Done. |' },
    mrTurn('A-3'), { write: { 'c.txt': '3\n' }, text: 'Answered.', startFile: 'started', waitFile: 'release' }, mrTurn('A-3'),
  ]);
  const usage = { input_tokens: 90, cached_input_tokens: 0, output_tokens: 10 };
  const missing = { output: { ...GATE_FIX, summary: 'Still wrong.', items: [{ path: 'c.txt', problem: 'Missing.', expected: 'A file.', severity: 'major' }] }, usage };
  const two = [{ path: 'a.txt', problem: 'Wrong.', expected: 'Right.', severity: 'major' }, { path: 'b.txt', problem: 'Wrong.', expected: 'Right.', severity: 'major' }];
  await codexScript(s.env, [{ ...missing, output: { ...GATE_FIX, items: two } }, missing, missing, { output: GATE_CLEAN, usage }, { output: GATE_CLEAN }]);
  await reviewScript(s.env, Array.from({ length: 5 }, () => ({ output: CLAUDE_CLEAN })));
  await putTask(s.env, s.repo, 'A-3', 'Hand it over');
  await call(s.served, 'start', { workspace: 'app', ticket: 'A-3' });
  await waitFor(s.served, 'A-3', 'handed_over', 4);
  const handed = await job(s, 'A-3');
  assert.deepEqual([handed.gate_stalled, handed.least_open, handed.gate_tokens], [1, 1, 400]);

  const asked = await runCli(s.env, ['say', 'app', 'A-3', 'One', 'more', 'file.']);
  assert.equal(asked.code, 0, asked.stdout + asked.stderr);
  await until('the user\'s turn to start', () => exists(join(s.env.home, 'started')));
  const turn = await job(s, 'A-3');
  assert.deepEqual([turn.state, turn.stalled_fixes, turn.gate_stalled, turn.gate_budget_from, turn.least_open, turn.gate_fixes], ['working', 0, 0, 400, 1, handed.gate_fixes]);
  await writeFile(join(s.env.home, 'release'), '');
  await waitFor(s.served, 'A-3', 'handed_over', 5);
  await stop(s.served);
});

test('Take it back: refused after an edit (takeback_changed, the files named) and with a previous branch that cannot be checked out (takeback_switch_failed, nothing changed); allowed without an edit, with the user\'s own untracked file', async () => {
  const s = await setup('handback');
  await script(s.env, [{ write: { 'README.md': 'job\n', 'added.txt': 'added\n' }, text: 'iteration 1' }, mrTurnWith('B-1', 'Hand it over', [';one', '%two', '|three'])]);
  // scratch tracks app.log, a path the job's branch ignores (*.log).
  git(s.repo, 'switch', '-q', '-c', 'scratch');
  await writeFile(join(s.repo, 'app.log'), 'tracked on scratch\n');
  git(s.repo, 'add', '-f', 'app.log');
  git(s.repo, 'commit', '-q', '-m', 'track app.log');
  await writeFile(join(s.repo, 'mine.txt'), 'mine\n');
  await toClean(s, 'B-1');
  await waitFor(s.served, 'B-1', 'handed_over');
  const branch = 'B-1-hand-it-over';
  const { prepared_commit: saved, base_commit: base } = await job(s, 'B-1');
  assert.deepEqual((await job(s, 'B-1')).handover!.previous, { branch: 'scratch' });
  // Lines start with ;, % and |, so the comment character is @; the user sets one of their own
  // meanwhile, which Take it back leaves.
  assert.deepEqual([(await job(s, 'B-1')).handover!.comment_char, config(s.repo, 'core.commentChar')], [{ previous: null, set: '@' }, '@']);
  git(s.repo, 'config', '--local', 'core.commentChar', '!');

  await writeFile(join(s.repo, 'README.md'), 'edited\n');
  const changed = await refusedSocket(s, 'takeback', ['app', 'B-1']);
  assert.deepEqual(changed, { code: 'takeback_changed', message: 'Your checkout changed since the hand-over: README.md. Use Ask for changes to send your edits to the job, or undo them.' });
  await writeFile(join(s.repo, 'README.md'), 'job\n');
  // An edit of the staged new file counts by its working-tree version, not the staged blob.
  await writeFile(join(s.repo, 'added.txt'), 'added, edited\n');
  const changedNew = await refusedSocket(s, 'takeback', ['app', 'B-1']);
  assert.deepEqual(changedNew, { code: 'takeback_changed', message: 'Your checkout changed since the hand-over: added.txt. Use Ask for changes to send your edits to the job, or undo them.' });
  await writeFile(join(s.repo, 'added.txt'), 'added\n');
  // An ignored file of the user where scratch has app.log: the switch back would overwrite it.
  assert.equal(await exists(join(s.repo, 'app.log')), false);
  await writeFile(join(s.repo, 'app.log'), 'my log\n');
  const inTheWay = await refusedSocket(s, 'takeback', ['app', 'B-1']);
  assert.equal(inTheWay.code, 'handover_refused', inTheWay.message);
  assert.match(inTheWay.message, /^These files in your checkout are in the way: app\.log\. /);
  assert.equal(await readFile(join(s.repo, 'app.log'), 'utf8'), 'my log\n');
  assert.equal(head(s.repo), `refs/heads/${branch}`);
  await rm(join(s.repo, 'app.log'));

  // The previous branch is gone: the switch back fails and is undone.
  git(s.repo, 'branch', '-q', '-D', 'scratch');
  const before = status(s.repo);
  assert.equal(before, ' M README.md\nA  added.txt\n?? mine.txt\n');
  const failed = await refusedSocket(s, 'takeback', ['app', 'B-1']);
  assert.equal(failed.code, 'takeback_switch_failed');
  assert.equal(head(s.repo), `refs/heads/${branch}`);
  assert.equal(rev(s.repo, branch), base);
  assert.equal(status(s.repo), before);
  assert.equal(config(s.repo, 'commit.cleanup'), 'scissors');
  assert.equal((await job(s, 'B-1')).state, 'handed_over');
  git(s.repo, 'branch', '-q', 'scratch', base!);

  const back = await runCli(s.env, ['takeback', 'app', 'B-1']);
  assert.equal(back.code, 0, back.stdout + back.stderr);
  assert.match(back.stdout, /^state: ready_for_human_review$/m);
  assert.equal(head(s.repo), 'refs/heads/scratch');
  assert.equal(status(s.repo), '?? mine.txt\n');
  assert.equal(await readFile(join(s.repo, 'mine.txt'), 'utf8'), 'mine\n');
  assert.equal(rev(s.repo, branch), saved);
  assert.deepEqual([config(s.repo, 'commit.template'), config(s.repo, 'commit.cleanup'), config(s.repo, 'core.commentChar')], [null, null, '!']);
  const ready = await job(s, 'B-1');
  assert.deepEqual([ready.state, ready.prepared_commit, ready.worktree, ready.handover], ['ready_for_human_review', saved, worktreeOf(s.env, 'B-1'), undefined]);
  assert.equal(git(ready.worktree!, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), branch);
  assert.equal(await exists(join(ready.worktree!, 'mine.txt')), false);
  await stop(s.served);
});

test('Approve on a handed-over job: a rejected push keeps the job handed_over with error and the checkout untouched; a user commit is pushed; a tip that does not descend from B is branch_changed', async () => {
  const s = await setup('handpush');
  await script(s.env, [{ write: { 'README.md': 'job\n' }, text: 'iteration 1' }, mrTurn('P-1')]);
  await toClean(s, 'P-1');
  await waitFor(s.served, 'P-1', 'handed_over');
  const branch = 'P-1-hand-it-over';
  const { base_commit: base } = await job(s, 'P-1');
  // origin rejects every push.
  const hook = join(s.origin, 'hooks', 'pre-receive');
  await writeFile(hook, '#!/bin/sh\necho rejected by the test >&2\nexit 1\n');
  await chmod(hook, 0o755);
  const before = [head(s.repo), rev(s.repo, 'HEAD'), status(s.repo), config(s.repo, 'commit.template')];
  const rejected = await runCli(s.env, ['approve', 'app', 'P-1', ...await approving(s.env, 'P-1')]);
  assert.equal(rejected.code, 1);
  assert.match(rejected.stdout, /^state: handed_over$/m);
  assert.match(rejected.stdout, /The push failed/);
  const kept = await job(s, 'P-1');
  assert.equal(kept.state, 'handed_over');
  assert.equal(kept.error?.code, 'mr_push_failed');
  assert.notEqual(kept.handover, undefined);
  assert.deepEqual([head(s.repo), rev(s.repo, 'HEAD'), status(s.repo), config(s.repo, 'commit.template')], before);
  assert.equal(rev(s.repo, 'refs/factory/P-1'), kept.prepared_commit);
  await rm(hook);

  // The user commits on the branch (another line on top of the job's change): that is pushed.
  await writeFile(join(s.repo, 'README.md'), 'job, and mine\n');
  git(s.repo, 'commit', '-q', '-am', 'feat(P-1): mine');
  const tip = rev(s.repo, 'HEAD');
  // A tip that does not descend from B first: refused.
  git(s.repo, 'update-ref', `refs/heads/${branch}`, git(s.repo, 'commit-tree', `${tip}^{tree}`, '-m', 'orphan').trim());
  const orphan = await runCli(s.env, ['approve', 'app', 'P-1', ...await approving(s.env, 'P-1', rev(s.repo, branch))]);
  assert.equal(orphan.code, 1);
  assert.match(orphan.stderr, new RegExp(`^sf: The tip of ${branch} does not descend from the job's base ${base!.slice(0, 12)}; push it yourself or take it back\\.$`, 'm'));
  git(s.repo, 'update-ref', `refs/heads/${branch}`, tip);
  const pushed = await runCli(s.env, ['approve', 'app', 'P-1', ...await approving(s.env, 'P-1', tip)]);
  assert.equal(pushed.code, 0, pushed.stdout + pushed.stderr);
  assert.match(pushed.stdout, new RegExp(`^message: Pushed your commit ${tip.slice(0, 12)} \\(feat\\(P-1\\): mine\\)\\.$`, 'm'));
  assert.equal(remoteTip(s.origin, branch), tip);
  const done = await job(s, 'P-1');
  assert.deepEqual([done.state, done.prepared_commit, done.error], ['pushed', tip, undefined]);
  await stop(s.served);
});

test('the user\'s own push: sf handed-done before it is not_pushed; the job detail finds the push (same_tree true, and false with an extra change); fix, reset, restart and abort --discard are refused with handed_over', async () => {
  const s = await setup('handuser');
  await script(s.env, [
    { write: { 'README.md': 'job one\n', 'added.txt': 'added\n' }, text: 'iteration 1' }, mrTurn('U-1'),
    { write: { 'README.md': 'job two\n' }, text: 'iteration 1' }, mrTurnWith('U-2', 'Second', [';a', '%b', '|c', '@d']),
    { write: { 'README.md': 'job three\n' }, text: 'iteration 1' }, mrTurn('U-3', 'Third'),
  ]);
  await toClean(s, 'U-1');
  await waitFor(s.served, 'U-1', 'handed_over');
  for (const [args, code] of [[['reset', 'app', 'U-1'], 1], [['restart', 'app', 'U-1'], 1], [['abort', 'app', 'U-1', '--discard'], 1]] as const) {
    const result = await runCli(s.env, [...args]);
    assert.equal(result.code, code, args.join(' '));
    assert.match(result.stderr, /^sf: U-1 is in your checkout on U-1-hand-it-over; take it back first\.$/m, args.join(' '));
  }
  // The refusals left the factory's comment character in place.
  assert.equal(config(s.repo, 'core.commentChar'), ';');
  assert.deepEqual(await refused(s.served, 'request_fix', { workspace: 'app', ticket: 'U-1', content: 'x' }), { code: 'handed_over', message: 'U-1 is in your checkout on U-1-hand-it-over; take it back first.' });
  assert.equal((await refusedSocket(s, 'pause', ['app', 'U-1'])).code, 'invalid_state');
  assert.equal((await refused(s.served, 'mark_clean', { workspace: 'app', ticket: 'U-1' })).code, 'invalid_state');
  const notYet = await refusedSocket(s, 'handed-done', ['app', 'U-1']);
  assert.deepEqual(notYet, { code: 'not_pushed', message: 'The branch U-1-hand-it-over is not on origin with your changes; push it first. If you merged it another way, use Merged — archive (sf handed-done --merged).' });

  // The user commits the job's changes as they are and pushes from the checkout.
  const template = config(s.repo, 'commit.template')!;
  git(s.repo, 'commit', '-q', '-a', '-F', template, '--cleanup=scissors');
  git(s.repo, 'push', '-q', 'origin', 'U-1-hand-it-over');
  const pushedOne = rev(s.repo, 'HEAD');
  const dashboard = s.served.dashboard!;
  await fetch(new URL('api/jobs/app/U-1', dashboard));
  await waitFor(s.served, 'U-1', 'pushed');
  const one = await job(s, 'U-1');
  assert.deepEqual([one.prepared_commit, one.handover], [pushedOne, undefined]);
  assert.equal(await exists(template), false);
  assert.equal(config(s.repo, 'core.commentChar'), null);
  const events = (await readFile(s.jobs.eventsPath('app', 'U-1'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(events.filter((event) => event.type === 'handover_pushed').map((event) => [event.commit, event.same_tree]), [[pushedOne, true]]);

  // Another job, pushed by the user with an extra change. Every candidate starts a line of its MR
  // text: no comment character is recorded or set, and the user's own stays throughout.
  git(s.repo, 'switch', '-q', 'main');
  git(s.repo, 'config', '--local', 'core.commentChar', '*');
  await toClean(s, 'U-2', 'Second');
  await waitFor(s.served, 'U-2', 'handed_over');
  assert.equal('comment_char' in (await job(s, 'U-2')).handover!, false);
  assert.equal(config(s.repo, 'core.commentChar'), '*');
  await writeFile(join(s.repo, 'extra.txt'), 'extra\n');
  git(s.repo, 'add', 'extra.txt');
  git(s.repo, 'commit', '-q', '-am', 'feat(U-2): with more');
  git(s.repo, 'push', '-q', 'origin', 'U-2-second');
  const done = await runCli(s.env, ['handed-done', 'app', 'U-2']);
  assert.equal(done.code, 0, done.stdout + done.stderr);
  assert.match(done.stdout, /^state: pushed\n[^]*same_tree: false$/m);
  assert.equal((await job(s, 'U-2')).prepared_commit, rev(s.repo, 'HEAD'));
  assert.equal(config(s.repo, 'core.commentChar'), '*');

  // A third job over the user's own value: abort without --discard gives it back, and the reset
  // after it keeps it.
  git(s.repo, 'switch', '-q', 'main');
  await toClean(s, 'U-3', 'Third');
  await waitFor(s.served, 'U-3', 'handed_over');
  assert.deepEqual([(await job(s, 'U-3')).handover!.comment_char, config(s.repo, 'core.commentChar')], [{ previous: '*', set: ';' }, ';']);
  const aborted = await runCli(s.env, ['abort', 'app', 'U-3']);
  assert.equal(aborted.code, 0, aborted.stdout + aborted.stderr);
  assert.deepEqual([config(s.repo, 'commit.template'), config(s.repo, 'commit.cleanup'), config(s.repo, 'core.commentChar')], [null, null, '*']);
  const reset = await runCli(s.env, ['reset', 'app', 'U-3']);
  assert.equal(reset.code, 0, reset.stdout + reset.stderr);
  assert.equal(await s.jobs.read('app', 'U-3'), undefined);
  assert.equal(config(s.repo, 'core.commentChar'), '*');
  await stop(s.served);
});
