// The base a review measures a job's change against after a rebase made outside the job
// (src/review-base.ts): reviewBase on real repositories, and a ready job rebased in its worktree
// onto a newer origin, through sf serve.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { JobStore } from '../src/jobs.js';
import { reviewBase } from '../src/review-base.js';
import { writeTask } from '../src/task-file.js';
import { CLAUDE_CLEAN, iterationDir, mrText, worktreeOf } from './support/gate.js';
import { call, git, newEnv, newRepo, reviewScript, runCli, script, serve, stop, temp, waitFor, wholeFlow } from './support/harness.js';

wholeFlow();

// A commit on the current branch of repo that writes path.
async function commit(repo: string, path: string, content: string): Promise<string> {
  await writeFile(join(repo, path), content);
  git(repo, 'add', '--', path);
  git(repo, 'commit', '-q', '-m', `write ${path}`);
  return git(repo, 'rev-parse', 'HEAD').trim();
}

test('reviewBase: the merge-base with the target on origin when the recorded base is its strict ancestor; the recorded base when it is newer, equal, diverged, or origin or the ref is missing', async () => {
  const root = join(temp, 'review-base');
  await mkdir(root);
  const bare = join(root, 'origin.git');
  const work = join(root, 'work');
  git(root, 'init', '-q', '--bare', '-b', 'main', bare);
  git(root, 'clone', '-q', bare, work);
  const base = await commit(work, 'README.md', 'base\n');
  git(work, 'push', '-q', 'origin', 'main');
  // A diverged commit on the old base, never on origin.
  git(work, 'switch', '-q', '-c', 'side');
  const diverged = await commit(work, 'side.txt', 'side\n');
  // origin's main gains an upstream commit; the job's branch is rebased onto it.
  git(work, 'switch', '-q', 'main');
  const upstream = await commit(work, 'upstream.txt', 'up\n');
  git(work, 'push', '-q', 'origin', 'main');
  git(work, 'switch', '-q', '-c', 'job');
  const prepared = await commit(work, 'part.txt', 'the unmerged ticket\n');
  const tip = await commit(work, 'job.txt', 'job\n');
  const at = (recorded: string, target = 'main', head = tip, cwd = work): Promise<string> => reviewBase(cwd, { recorded, tip: head, target });

  // The recorded base is a strict ancestor: the merge-base, also from HEAD.
  assert.equal(await at(base), upstream);
  assert.equal(await at(base, 'main', 'HEAD'), upstream);
  // A part on an unmerged ticket's prepared commit (newer than the merge-base) keeps it; equal stays.
  assert.equal(await at(prepared), prepared);
  assert.equal(await at(upstream), upstream);
  // Diverged: the recorded base is no ancestor of the merge-base.
  assert.equal(await at(diverged), diverged);
  // The ref on origin missing, a target that is not a branch name, an unknown tip or base.
  assert.equal(await at(base, 'nope'), base);
  assert.equal(await at(base, '--output=x'), base);
  assert.equal(await at(base, 'main', 'f'.repeat(40)), base);
  assert.equal(await at('0'.repeat(40)), '0'.repeat(40));
  // Not a repository: the recorded base, nothing thrown.
  assert.equal(await at(base, 'main', tip, root), base);
  // A checkout without origin.
  git(work, 'remote', 'remove', 'origin');
  assert.equal(await at(base), base);
});

test('a ready job rebased in its worktree onto a newer origin is reviewed against it after sf say', async () => {
  const env = await newEnv('review-base-flow', { SF_HANDOFF: 'off', SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'review-base-flow-repo', true);
  const content = '---\nticket: RB-2\ntitle: Greet the reader\nbase: main\nscope: [README.md, job.txt]\n---\n\n# RB-2: Greet the reader\n\nChange the README.\n';
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, 'RB-2', content, new JobStore(env.state));
  await script(env, [
    { write: { 'README.md': 'hello reader\n' }, text: 'iteration 1' },
    { write: { '.software-factory/RB-2.mr.md': mrText('feat(RB-2): Greet the reader') }, text: 'prepared' },
    { write: { 'job.txt': 'job\n' }, text: 'iteration 2' },
    { write: { '.software-factory/RB-2.mr.md': mrText('feat(RB-2): Greet the reader') }, text: 'prepared again' },
  ]);
  await reviewScript(env, [{ output: CLAUDE_CLEAN }, { output: CLAUDE_CLEAN }]);
  const served = await serve(env);
  try {
    const jobs = new JobStore(env.state);
    await call(served, 'start', { workspace: 'app', ticket: 'RB-2' });
    await waitFor(served, 'RB-2', 'ready_for_human_review', 1);
    const old = (await jobs.read('app', 'RB-2'))!.base_commit!;
    // origin's main gains a commit that changes other files; the branch is rebased onto it in the
    // job's worktree.
    const other = join(temp, 'review-base-flow-upstream');
    execFileSync('git', ['clone', '-q', join(temp, 'review-base-flow-repo-origin.git'), other]);
    await mkdir(join(other, 'lib'));
    await writeFile(join(other, 'lib', 'up.ts'), 'export {};\n');
    git(other, 'add', 'lib');
    const newer = await commit(other, 'upstream.txt', 'up\n');
    git(other, 'push', '-q', 'origin', 'main');
    const worktree = worktreeOf(env, 'RB-2');
    git(worktree, 'fetch', '-q', 'origin');
    git(worktree, 'rebase', '-q', 'origin/main');
    assert.equal(git(worktree, 'rev-parse', 'HEAD~1').trim(), newer);

    const said = await runCli(env, ['say', 'app', 'RB-2', 'Add', 'job.txt']);
    assert.equal(said.code, 0, said.stdout + said.stderr);
    await waitFor(served, 'RB-2', 'ready_for_human_review', 2);
    const meta = JSON.parse(await readFile(join(iterationDir(env, 'RB-2', 2), 'meta.json'), 'utf8'));
    assert.notEqual(old, newer);
    assert.equal(meta.base_commit, newer);
    assert.equal((await jobs.read('app', 'RB-2'))!.base_commit, newer);
    assert.deepEqual(meta.changed_files.map((file: { path: string }) => file.path), ['README.md', 'job.txt']);
    assert.deepEqual(meta.files.map((file: { path: string }) => file.path).sort(), ['README.md', 'job.txt']);
    const patch = await readFile(join(iterationDir(env, 'RB-2', 2), 'patch.diff'), 'utf8');
    assert.ok(!patch.includes('upstream.txt') && !patch.includes('lib/up.ts'), patch);
    assert.match(patch, /README\.md/);
    // No scope item names an upstream file: neither in the ledger nor in the Task file's Fix sections.
    assert.ok(!JSON.stringify(await jobs.readLedger('app', 'RB-2')).includes('upstream.txt'));
    const task = await readFile(join(repo, '.software-factory', 'RB-2.md'), 'utf8');
    assert.ok(!/Outside the Task's scope\./.test(task), task);
  } finally {
    await stop(served);
  }
});
