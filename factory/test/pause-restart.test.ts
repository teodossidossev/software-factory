// End to end, split from test/pause.test.ts so that no file runs near run-tests' per-file limit:
// Restart (the archive, the branch deleted only when safe, the refusals for a branch with commits
// and a pushed one, --keep-files) and the coding rules of a Resume that opens a new session and of
// a Restart (SF-059), and the Task's points a Restart freezes anew, and the workflow snapshot a
// Restart refuses, archives and freezes anew while a Resume keeps it. Pause and Resume themselves are
// test/pause.test.ts's; the shared helpers are test/support/pause.ts's.
import assert from 'node:assert/strict';
import { chmod, mkdir, open, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import type { Config } from '../src/config.js';
import { JobStore, TERMINAL_STATES } from '../src/jobs.js';
import { Execution, firstPrompt } from '../src/execution.js';
import { copyEntry, copyKept, saveKept } from '../src/execution/kept-files.js';
import { callSocket, listenSocket } from '../src/ipc.js';
import { resolveWorkspace } from '../src/registry.js';
import { runnerLauncher } from '../src/runner.js';
import { taskSha256, writeTask } from '../src/task-file.js';
import { type OverlayService, readWorkflowOverlay, saveWorkflowOverlay } from '../src/workflow-overlay.js';
import { call, FAKE, fakeLog, git, newEnv, newRepo, processEnv, putRules, putTask, runCli, script, serve, stop, task, turnsStarted, waitFor, jobPrompt } from './support/harness.js';
import { exists, LONG, worktreeOf } from './support/pause.js';

test('Restart: a new job from the current Task file on a fresh branch; the old job archived and its branch deleted; --keep-files copies the old files in', async () => {
  const env = await newEnv('restart');
  const repo = await newRepo(env, 'restart-repo', false);
  await putTask(env, repo, 'R-1', 'Old title');
  await script(env, [
    { write: { 'a.txt': 'a\n', 'README.md': 'changed\n', 'dir/b.txt': 'b\n' }, run: [['rm', '.gitignore']] },
    { write: { 'c.txt': 'c\n' } },
    { write: { 'd.txt': 'd\n' } },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'R-1' });
    await waitFor(served, 'R-1', 'awaiting_review', 1);
    // Refused while the job runs or waits for review.
    const early = await runCli(env, ['restart', 'app', 'R-1']);
    assert.equal(early.code, 1);
    assert.match(early.stderr, /^sf: sf restart needs paused, waiting_limit, aborted, failed or needs_human; the job is awaiting_review\./);
    assert.equal((await runCli(env, ['abort', 'app', 'R-1'])).code, 0);
    await putTask(env, repo, 'R-1', 'New title');

    // --keep-files: the old worktree's changed and new files go into the new one before its first turn.
    const restarted = await runCli(env, ['restart', 'app', 'R-1', '--keep-files']);
    assert.equal(restarted.code, 0, restarted.stderr);
    assert.match(restarted.stdout, /^branch: R-1-new-title\nstate: working\n/);
    assert.match(restarted.stdout, /^branch_deleted: R-1-old-title$/m);
    assert.match(restarted.stdout, /^kept: \["README\.md","a\.txt","dir\/b\.txt"\]$/m);
    assert.match(restarted.stdout, /The old job is archived and its branch deleted/);
    await waitFor(served, 'R-1', 'awaiting_review', 1);
    assert.equal(git(repo, 'branch', '--list', 'R-1-old-title').trim(), '');
    assert.notEqual(git(repo, 'branch', '--list', 'R-1-new-title').trim(), '');
    const archived = (await readdir(join(env.state, 'jobs', 'app'))).filter((name) => name.startsWith('R-1.'));
    assert.equal(archived.length, 1);
    const jobs = new JobStore(env.state);
    const job = (await jobs.read('app', 'R-1'))!;
    assert.deepEqual([job.branch, job.iteration, job.task_sha256], ['R-1-new-title', 1, taskSha256(task('R-1', 'New title'))]);
    const worktree = worktreeOf(env, 'R-1');
    assert.equal(await readFile(join(worktree, 'a.txt'), 'utf8'), 'a\n');
    assert.equal(await readFile(join(worktree, 'README.md'), 'utf8'), 'changed\n');
    assert.equal(await readFile(join(worktree, 'dir', 'b.txt'), 'utf8'), 'b\n');
    // A deleted file is not carried over: .gitignore is there again.
    assert.equal(await exists(join(worktree, '.gitignore')), true);
    const first = (await fakeLog(env)).at(-1)!;
    assert.match(first.prompt, /^\/implement \.software-factory\/R-1\.md\n\nThis job restarts an earlier job of R-1\. The files that job had changed or added were copied into this worktree before this turn, uncommitted: README\.md, a\.txt, dir\/b\.txt\./);
    assert.match((await readFile(join(env.state, 'jobs', 'app', archived[0]!, 'job.json'), 'utf8')), /"state": "aborted"/);
    assert.equal((await readdir(join(env.state, 'tmp'))).length, 0);

    // A plain Restart of a paused job: nothing kept, the first prompt as at Start.
    assert.equal((await runCli(env, ['pause', 'app', 'R-1'])).code, 0);
    const plain = await runCli(env, ['restart', 'app', 'R-1']);
    assert.equal(plain.code, 0, plain.stderr);
    assert.match(plain.stdout, /^kept: \[\]$/m);
    await waitFor(served, 'R-1', 'awaiting_review', 1);
    assert.match((await fakeLog(env)).at(-1)!.prompt, /^\/implement \.software-factory\/R-1\.md\n\nRules from the Software Factory:/);
    assert.equal(await exists(join(worktreeOf(env, 'R-1'), 'a.txt')), false);
  } finally {
    await stop(served);
  }
});

test('Restart --keep-files: a kept file under a folder the new start commit tracks as a link out of the worktree is not copied, nor named; the kept directory stays; under a real folder it is copied', async () => {
  const env = await newEnv('restart-linked');
  const repo = await newRepo(env, 'restart-linked-repo', false);
  await mkdir(join(repo, 'conf'));
  await writeFile(join(repo, 'conf', 'readme.txt'), 'conf\n');
  git(repo, 'add', 'conf');
  git(repo, 'commit', '-q', '-m', 'conf');
  await putTask(env, repo, 'K-1', 'Keep');
  await script(env, [
    { write: { 'conf/sub/x.txt': 'x\n', 'keep.txt': 'k\n' } },
    { write: { 'other.txt': 'o\n' } },
    { write: { 'last.txt': 'l\n' } },
  ]);
  const outside = join(env.home, 'outside');
  await mkdir(outside);
  const served = await serve(env);
  // sf serve's log after its start.
  let log = '';
  served.child.stderr!.on('data', (chunk: Buffer) => (log += chunk.toString('utf8')));
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'K-1' });
    await waitFor(served, 'K-1', 'awaiting_review', 1);
    assert.equal((await runCli(env, ['abort', 'app', 'K-1'])).code, 0);
    // Control: conf is a real folder of the start commit, so conf/sub/x.txt is copied in.
    const control = await runCli(env, ['restart', 'app', 'K-1', '--keep-files']);
    assert.equal(control.code, 0, control.stderr);
    assert.match(control.stdout, /^kept: \["conf\/sub\/x\.txt","keep\.txt"\]$/m);
    await waitFor(served, 'K-1', 'awaiting_review', 1);
    assert.equal(await readFile(join(worktreeOf(env, 'K-1'), 'conf', 'sub', 'x.txt'), 'utf8'), 'x\n');
    assert.equal((await readdir(join(env.state, 'tmp'))).length, 0);
    assert.equal((await runCli(env, ['abort', 'app', 'K-1'])).code, 0);

    // The next start commit tracks conf as a link to a folder outside the worktree.
    git(repo, 'rm', '-q', '-r', 'conf');
    await symlink(outside, join(repo, 'conf'));
    git(repo, 'add', 'conf');
    git(repo, 'commit', '-q', '-m', 'conf as a link');
    const linked = await runCli(env, ['restart', 'app', 'K-1', '--keep-files']);
    assert.equal(linked.code, 0, linked.stderr);
    const kept = JSON.parse(/^kept: (.*)$/m.exec(linked.stdout)![1]!) as string[];
    assert.ok(kept.includes('keep.txt') && kept.includes('other.txt') && !kept.some((path) => path.startsWith('conf/')), linked.stdout);
    await waitFor(served, 'K-1', 'awaiting_review', 1);
    assert.deepEqual(await readdir(outside, { recursive: true }), []);
    const first = (await fakeLog(env)).at(-1)!;
    assert.match(first.prompt, /This job restarts an earlier job of K-1\./);
    assert.ok(!first.prompt.includes('conf/sub/x.txt'), first.prompt);
    assert.equal(await readFile(join(worktreeOf(env, 'K-1'), 'keep.txt'), 'utf8'), 'k\n');
    // The kept directory stays under <state>/tmp, with the file that was not copied, and the log names both.
    const left = await readdir(join(env.state, 'tmp'));
    assert.equal(left.length, 1);
    assert.equal(await readFile(join(env.state, 'tmp', left[0]!, 'conf', 'sub', 'x.txt'), 'utf8'), 'x\n');
    assert.match(log, /the kept file conf\/sub\/x\.txt was not copied into the worktree: conf is a link or not a folder/);
    assert.ok(log.includes(`the files kept from the previous job stay in ${join(env.state, 'tmp', left[0]!)}`), log);
  } finally {
    await stop(served);
  }
});

test('Restart --keep-files: a file the save skips (its folder made a link in the old worktree) is not saved and keeps the kept directory after the copy, named in the log', async () => {
  const env = await newEnv('restart-save-skip');
  const repo = await newRepo(env, 'restart-save-skip-repo', false);
  await mkdir(join(repo, 'conf'));
  await writeFile(join(repo, 'conf', 'x.txt'), 'x\n');
  git(repo, 'add', 'conf');
  git(repo, 'commit', '-q', '-m', 'conf');
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  // The old worktree: conf replaced by a link to a folder outside it, and a new keep.txt.
  const outside = join(env.home, 'save-outside');
  await mkdir(outside);
  await writeFile(join(outside, 'x.txt'), 'outside\n');
  await rm(join(repo, 'conf'), { recursive: true });
  await symlink(outside, join(repo, 'conf'));
  await writeFile(join(repo, 'keep.txt'), 'k\n');
  const dir = join(env.home, 'kept');
  await mkdir(dir);
  const lines: string[] = [];
  const logError = console.error;
  console.error = (line: unknown): void => void lines.push(String(line));
  try {
    const kept = await saveKept(repo, base, dir, 'app/S-1');
    assert.deepEqual({ ...kept, paths: [...kept.paths].sort() }, { dir, paths: ['conf', 'keep.txt'], skipped: true });
    assert.ok(lines.some((line) => line.includes('the kept file conf/x.txt was not saved: conf is a link or not a folder')), lines.join('\n'));
    // Every saved file is copied, yet the save's skip keeps the directory, and the last line names it.
    const worktree = join(env.home, 'new-worktree');
    await mkdir(worktree);
    const copied = await copyKept(kept, worktree, 'app/S-1');
    assert.deepEqual({ ...copied, copied: [...copied.copied].sort() }, { copied: ['conf', 'keep.txt'], skipped: true });
    assert.equal(lines.at(-1), `warning: app/S-1: the files kept from the previous job stay in ${dir}.`);
    assert.deepEqual(await readdir(outside), ['x.txt']);
    // Control: a save that skipped nothing, copied whole, does not keep it.
    const again = join(env.home, 'new-worktree-2');
    await mkdir(again);
    assert.equal((await copyKept({ ...kept, skipped: false }, again, 'app/S-1')).skipped, false);
  } finally {
    console.error = logError;
  }
});

test('Restart --keep-files: when the save skipped every file and the start then fails, the error and the log name the kept directory, which stays', async () => {
  const env = await newEnv('restart-skip-fail', { SF_RULES_MAX_BYTES: '100' });
  const repo = await newRepo(env, 'restart-skip-fail-repo', false);
  // conf/x.txt is tracked, conf itself ignored: a link put in its place is no changed path of its own.
  await mkdir(join(repo, 'conf'));
  await writeFile(join(repo, 'conf', 'x.txt'), 'x\n');
  await writeFile(join(repo, '.gitignore'), '/conf\n');
  git(repo, 'add', '-f', '.gitignore', 'conf');
  git(repo, 'commit', '-q', '-m', 'conf');
  await putTask(env, repo, 'K-2', 'Keep none');
  await script(env, [{ write: { 'scratch.txt': 's\n' } }]);
  const outside = join(env.home, 'skip-fail-outside');
  await mkdir(outside);
  await writeFile(join(outside, 'x.txt'), 'outside\n');
  const served = await serve(env);
  let log = '';
  served.child.stderr!.on('data', (chunk: Buffer) => (log += chunk.toString('utf8')));
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'K-2' });
    await waitFor(served, 'K-2', 'awaiting_review', 1);
    assert.equal((await runCli(env, ['abort', 'app', 'K-2'])).code, 0);
    // The old worktree: conf made a link out of it, so the save skips conf/x.txt; nothing else changed.
    const old = worktreeOf(env, 'K-2');
    await rm(join(old, 'scratch.txt'));
    await rm(join(old, 'conf'), { recursive: true });
    await symlink(outside, join(old, 'conf'));
    // The new start commit's rule files do not fit SF_RULES_MAX_BYTES: the start fails once the old worktree is gone.
    await putRules(env, repo);
    const restarted = await runCli(env, ['restart', 'app', 'K-2', '--keep-files']);
    assert.equal(restarted.code, 1, restarted.stdout);
    const left = await readdir(join(env.state, 'tmp'));
    assert.equal(left.length, 1);
    const dir = join(env.state, 'tmp', left[0]!);
    assert.deepEqual(await readdir(dir), []);
    assert.ok(restarted.stderr.includes('SF_RULES_MAX_BYTES') && restarted.stderr.includes(`The files kept from the previous job are in ${dir}.`), restarted.stderr);
    const named = `app/K-2: the files kept from the previous job stay in ${dir}.`;
    for (const deadline = Date.now() + 5_000; !log.includes(named) && Date.now() < deadline;) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.match(log, /the kept file conf\/x\.txt was not saved: conf is a link or not a folder/);
    assert.ok(log.includes(named), log);
    assert.deepEqual(await readdir(outside), ['x.txt']);
  } finally {
    await stop(served);
  }
});

test('Restart --keep-files: a changed file the save cannot look up (its folder not searchable) is skipped, not taken for a deletion: logged, not kept, and the Kept is skipped', async () => {
  const env = await newEnv('restart-save-eacces');
  const repo = await newRepo(env, 'restart-save-eacces-repo', false);
  await mkdir(join(repo, 'locked', 'sub'), { recursive: true });
  await writeFile(join(repo, 'locked', 'x.txt'), 'x\n');
  await writeFile(join(repo, 'locked', 'sub', 'y.txt'), 'y\n');
  git(repo, 'add', 'locked');
  git(repo, 'commit', '-q', '-m', 'locked');
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  await writeFile(join(repo, 'locked', 'x.txt'), 'x2\n');
  await writeFile(join(repo, 'locked', 'sub', 'y.txt'), 'y2\n');
  await writeFile(join(repo, 'keep.txt'), 'k\n');
  const dir = join(env.home, 'kept-eacces');
  await mkdir(dir);
  const lines: string[] = [];
  const logError = console.error;
  console.error = (line: unknown): void => void lines.push(String(line));
  // Readable but not searchable: git still lists both changed files, neither can be looked up.
  await chmod(join(repo, 'locked'), 0o600);
  try {
    const kept = await saveKept(repo, base, dir, 'app/S-2');
    assert.deepEqual(kept, { dir, paths: ['keep.txt'], skipped: true });
    assert.ok(lines.some((line) => line.includes('the kept file locked/x.txt was not saved: it could not be looked up: EACCES')), lines.join('\n'));
    assert.ok(lines.some((line) => line.includes('the kept file locked/sub/y.txt was not saved:') && line.includes('EACCES')), lines.join('\n'));
    // copyEntry itself: a leaf it cannot look up is skipped, a missing one is gone.
    assert.equal((await copyEntry(repo, dir, 'locked/x.txt')).kind, 'skipped');
    assert.deepEqual(await copyEntry(repo, dir, 'missing.txt'), { kind: 'gone' });
  } finally {
    await chmod(join(repo, 'locked'), 0o700);
    console.error = logError;
  }
});

test('Restart --keep-files: a write that takes part of a chunk is repeated until the whole file is copied; a write that fails skips the file, leaves no part of it and keeps the kept directory', async () => {
  const env = await newEnv('kept-short-write');
  const from = join(env.home, 'short-from');
  await mkdir(from, { recursive: true });
  const body = Buffer.alloc(200 * 1024);
  for (let index = 0; index < body.length; index += 1) {
    body[index] = index % 251;
  }
  await writeFile(join(from, 'big.bin'), body);
  const probe = await open(join(from, 'big.bin'));
  const handles = Object.getPrototypeOf(probe) as { write: (...args: unknown[]) => Promise<{ bytesWritten: number }> };
  await probe.close();
  const write = handles.write;
  // Every write takes at most 1000 bytes of what it is given.
  const short = mock.method(handles, 'write', function (this: unknown, buffer: Buffer, offset: number, length: number, position: number | null) {
    return write.call(this, buffer, offset, Math.min(length, 1000), position);
  });
  const into = join(env.home, 'short-to');
  await mkdir(into);
  try {
    assert.deepEqual(await copyEntry(from, into, 'big.bin'), { kind: 'copied' });
  } finally {
    short.mock.restore();
  }
  assert.ok((await readFile(join(into, 'big.bin'))).equals(body));

  // A full disk: the write fails; nothing of the file stays in the worktree, and the kept directory stays, named.
  const worktree = join(env.home, 'full-to');
  await mkdir(worktree);
  const lines: string[] = [];
  const logError = console.error;
  console.error = (line: unknown): void => void lines.push(String(line));
  const full = mock.method(handles, 'write', () => Promise.reject(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })));
  try {
    assert.deepEqual(await copyKept({ dir: from, paths: ['big.bin'], skipped: false }, worktree, 'app/W-1'), { copied: [], skipped: true });
  } finally {
    full.mock.restore();
    console.error = logError;
  }
  assert.deepEqual(await readdir(worktree), []);
  assert.ok(lines.some((line) => line.includes('the kept file big.bin was not copied into the worktree: it could not be copied: ENOSPC')), lines.join('\n'));
  assert.equal(lines.at(-1), `warning: app/W-1: the files kept from the previous job stay in ${from}.`);
});

test('coding rules (SF-059): a Resume that opens a new session gives the <rules> block first (the first prompt without a message), a Restart gives it in its first prompt', async () => {
  const env = await newEnv('pause-rules');
  const repo = await newRepo(env, 'pause-rules-repo', false);
  const block = await putRules(env, repo);
  await putTask(env, repo, 'P-1', 'With a message');
  await putTask(env, repo, 'P-2', 'Without a message');
  await script(env, [{ delayMs: LONG }, { write: { 'a.txt': 'a\n' } }, { delayMs: LONG }, { write: { 'b.txt': 'b\n' } }, { write: { 'c.txt': 'c\n' } }]);
  const served = await serve(env);
  try {
    // The first turns never report a session: each Resume opens a new one.
    await call(served, 'start', { workspace: 'app', ticket: 'P-1' });
    await turnsStarted(env, 1);
    assert.equal((await runCli(env, ['pause', 'app', 'P-1'])).code, 0);
    assert.equal((await runCli(env, ['resume', 'app', 'P-1', 'go', 'on'])).code, 0);
    await waitFor(served, 'P-1', 'awaiting_review', 1);
    assert.equal((await fakeLog(env)).at(-1)!.prompt, await jobPrompt(env, `${block}\n\ngo on`, 'P-1', 1));

    await call(served, 'start', { workspace: 'app', ticket: 'P-2' });
    await turnsStarted(env, 3);
    assert.equal((await runCli(env, ['pause', 'app', 'P-2'])).code, 0);
    assert.equal((await runCli(env, ['resume', 'app', 'P-2'])).code, 0);
    await waitFor(served, 'P-2', 'awaiting_review', 1);
    const log = await fakeLog(env);
    assert.equal(log.at(-1)!.prompt, await jobPrompt(env, firstPrompt('P-2', [], block), 'P-2', 1));
    assert.ok(log.at(-1)!.prompt.startsWith(`/implement .software-factory/P-2.md\n\n${block}\n\nRules from the Software Factory:`));

    // Restart collects the rules again, at the new job's base commit.
    assert.equal((await runCli(env, ['abort', 'app', 'P-2'])).code, 0);
    await writeFile(join(env.config, 'rules', 'global.md'), 'Global rule.\n');
    assert.equal((await runCli(env, ['restart', 'app', 'P-2'])).code, 0);
    await waitFor(served, 'P-2', 'awaiting_review', 1);
    const restarted = (await fakeLog(env)).at(-1)!.prompt;
    assert.ok(restarted.startsWith(`/implement .software-factory/P-2.md\n\n${block.replace('</rules>', '\n### global: rules/global.md\n\nGlobal rule.\n</rules>')}\n\nRules from the Software Factory:`), restarted);
  } finally {
    await stop(served);
  }
});

test('Restart never deletes a branch with commits or a pushed branch: refused with the reason, nothing changed', async () => {
  const env = await newEnv('restart-refused');
  const repo = await newRepo(env, 'restart-refused-repo', true);
  await putTask(env, repo, 'R-1', 'Committed');
  await putTask(env, repo, 'R-2', 'Pushed');
  await script(env, [{ write: { 'a.txt': 'a\n' } }, { write: { 'b.txt': 'b\n' } }]);
  const served = await serve(env);
  try {
    for (const ticket of ['R-1', 'R-2']) {
      await call(served, 'start', { workspace: 'app', ticket });
      await waitFor(served, ticket, 'awaiting_review', 1);
      assert.equal((await runCli(env, ['abort', 'app', ticket])).code, 0);
    }
    // R-1: a commit on the branch.
    git(worktreeOf(env, 'R-1'), 'add', 'a.txt');
    git(worktreeOf(env, 'R-1'), 'commit', '-q', '-m', 'by hand');
    const committed = await runCli(env, ['restart', 'app', 'R-1']);
    assert.equal(committed.code, 1);
    assert.match(committed.stderr, /^sf: The restart was refused: the branch R-1-committed has 1 commit\(s\) beyond the base; push or delete it by hand first\. Nothing was changed\./);
    // R-2: pushed without a commit; then with its remote-tracking branch gone, origin still has it.
    git(repo, 'push', '-q', 'origin', 'R-2-pushed');
    const pushed = await runCli(env, ['restart', 'app', 'R-2']);
    assert.equal(pushed.code, 1);
    assert.match(pushed.stderr, /^sf: .*the branch R-2-pushed was pushed \(origin\/R-2-pushed\)/);
    git(repo, 'update-ref', '-d', 'refs/remotes/origin/R-2-pushed');
    const onOrigin = await runCli(env, ['restart', 'app', 'R-2']);
    assert.equal(onOrigin.code, 1);
    assert.match(onOrigin.stderr, /^sf: .*the branch R-2-pushed is on the remote origin: it was pushed/);
    // Gone from origin, pushed to another remote without an upstream and without its tracking branch.
    git(repo, 'push', '-q', 'origin', '--delete', 'R-2-pushed');
    const backup = join(env.home, 'backup.git');
    git(env.home, 'init', '-q', '--bare', backup);
    git(repo, 'remote', 'add', 'backup', backup);
    git(repo, 'push', '-q', 'backup', 'R-2-pushed');
    git(repo, 'update-ref', '-d', 'refs/remotes/backup/R-2-pushed');
    const onBackup = await runCli(env, ['restart', 'app', 'R-2']);
    assert.equal(onBackup.code, 1);
    assert.match(onBackup.stderr, /^sf: .*the branch R-2-pushed is on the remote backup: it was pushed/);
    // R-3's branch also checked out in a worktree of its own: refused before anything is set aside;
    // the job, its worktree and its branch stay, and no kept files are left behind.
    await putTask(env, repo, 'R-3', 'Held');
    await script(env, [{ write: { 'c.txt': 'c\n' } }]);
    await call(served, 'start', { workspace: 'app', ticket: 'R-3' });
    await waitFor(served, 'R-3', 'awaiting_review', 1);
    assert.equal((await runCli(env, ['abort', 'app', 'R-3'])).code, 0);
    const holder = join(env.home, 'holder');
    git(repo, 'worktree', 'add', '-q', '--force', holder, 'R-3-held');
    const tip = git(repo, 'rev-parse', '--verify', 'refs/heads/R-3-held').trim();
    const staging = async (): Promise<string[]> => (await readdir(join(env.state, 'tmp')).catch(() => [] as string[])).filter((name) => name.startsWith('restart-R-3-'));
    const held = await callSocket(env.state, { command: 'restart', args: ['app', 'R-3', '--keep-files'] });
    assert.equal(held.ok, false);
    const refusal = (held as { error: { code: string; message: string } }).error;
    assert.equal(refusal.code, 'restart_failed');
    assert.match(refusal.message, /the branch R-3-held is checked out in another checkout/);
    assert.doesNotMatch(refusal.message, /files kept/);
    assert.deepEqual(await staging(), []);
    assert.equal((await new JobStore(env.state).read('app', 'R-3'))!.state, 'aborted');
    assert.equal(await readFile(join(worktreeOf(env, 'R-3'), 'c.txt'), 'utf8'), 'c\n');
    assert.equal(git(worktreeOf(env, 'R-3'), 'symbolic-ref', 'HEAD').trim(), 'refs/heads/R-3-held');
    assert.equal(git(repo, 'rev-parse', '--verify', 'refs/heads/R-3-held').trim(), tip);
    assert.equal((await readdir(join(env.state, 'jobs', 'app'))).filter((name) => name.startsWith('R-3.')).length, 0);
    for (const [ticket, branch] of [['R-1', 'R-1-committed'], ['R-2', 'R-2-pushed']]) {
      const job = (await new JobStore(env.state).read('app', ticket!))!;
      assert.equal(job.state, 'aborted');
      assert.notEqual(git(repo, 'branch', '--list', branch!).trim(), '');
      assert.equal(await exists(worktreeOf(env, ticket!)), true);
      assert.equal((await readdir(join(env.state, 'jobs', 'app'))).filter((name) => name.startsWith(`${ticket}.`)).length, 0);
    }
  } finally {
    await stop(served);
  }
});

test('Restart and points: a job without points (a legacy job) restarts with the Task\'s points now, a value not allowed refuses before anything is archived, a later Restart takes a fresh snapshot', async () => {
  const env = await newEnv('restart-points');
  const repo = await newRepo(env, 'restart-points-repo', false);
  const jobs = new JobStore(env.state);
  const put = (line: string): Promise<unknown> => writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, 'R-5', task('R-5', 'Points').replace('---\n', `---\n${line}`), jobs);
  const archived = async (): Promise<string[]> => (await readdir(join(env.state, 'jobs', 'app'))).filter((name) => name.startsWith('R-5.'));
  await put('');
  await script(env, [{ write: { 'a.txt': 'a\n' } }, { write: { 'b.txt': 'b\n' } }, { write: { 'c.txt': 'c\n' } }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'R-5' });
    await waitFor(served, 'R-5', 'awaiting_review', 1);
    const legacy = (await jobs.read('app', 'R-5'))!;
    assert.equal(legacy.points, undefined);
    assert.equal((await runCli(env, ['abort', 'app', 'R-5'])).code, 0);

    await put('points: 3\n');
    assert.equal((await runCli(env, ['restart', 'app', 'R-5'])).code, 0);
    await waitFor(served, 'R-5', 'awaiting_review', 1);
    assert.equal((await jobs.read('app', 'R-5'))!.points, 3);
    assert.equal((await archived()).length, 1);
    // The archived job keeps what it had: no points.
    assert.doesNotMatch(await readFile(join(env.state, 'jobs', 'app', (await archived())[0]!, 'job.json'), 'utf8'), /"points"/);
    assert.equal((await runCli(env, ['abort', 'app', 'R-5'])).code, 0);

    // Refused before anything changes: the job stays aborted with its 3 points, nothing more archived.
    await put('points: 7\n');
    const refusedRestart = await runCli(env, ['restart', 'app', 'R-5']);
    assert.equal(refusedRestart.code, 1);
    assert.match(refusedRestart.stderr, /points must be one of 1, 2, 3, 5, 8, 13, or the key left out\./);
    const kept = (await jobs.read('app', 'R-5'))!;
    assert.deepEqual([kept.state, kept.points, (await archived()).length], ['aborted', 3, 1]);

    await put('points: 13\n');
    assert.equal((await runCli(env, ['restart', 'app', 'R-5'])).code, 0);
    await waitFor(served, 'R-5', 'awaiting_review', 1);
    assert.deepEqual([(await jobs.read('app', 'R-5'))!.points, (await archived()).length], [13, 2]);
  } finally {
    await stop(served);
  }
});

const SNAPSHOT = 'workflow.snapshot.json';
// The dashboard editor's settings for Save (src/workflow-overlay.ts) in the test's settings folder.
function editorService(env: { config: string; state: string }): OverlayService {
  const config: Config = {
    stateDir: env.state, checkAfterStartMin: 15, checkAfterFixMin: 5, maxTurns: 10, turnLimitContinues: 1, maxIterations: 5, quickFixMaxLines: 30, quickFixMaxFiles: 2, claudePath: FAKE,
    sandbox: undefined, model: undefined, worktreeRoot: join(env.state, 'worktrees'), maxJobs: 3, sensitivePaths: [],
    review: false, reviewModel: undefined, reviewMaxTurns: 60, simplify: false, taskCheckMaxTurns: 30, taskCheckAuto: false, taskCheckParallel: 1, rulesMaxBytes: 49152,
    gate: { on: false, reason: 'SF_GATE=off' }, codexModel: undefined, gateMaxRounds: 3, gateMaxTokens: 5_000_000, gateTimeoutMs: 900_000, gateLevel: 'auto', gateFullPaths: [],
    forge: { githubToken: undefined, githubApi: 'https://api.github.com', gitlabToken: undefined, gitlabUrl: undefined }, handoff: 'off', smokeProbeAllow: undefined,
  };
  return { config, configRoot: env.config };
}
// The step with an ID in a snapshot's workflow, as parsed JSON.
function snapshotStep(bytes: Buffer, id: string): Record<string, unknown> {
  const find = (node: Record<string, unknown>): Record<string, unknown>[] => (Array.isArray(node.children) ? (node.children as Record<string, unknown>[]).flatMap(find) : node.id === id ? [node] : []);
  return find((JSON.parse(bytes.toString('utf8')) as { payload: { workflow: { flow: Record<string, unknown> } } }).payload.workflow.flow)[0]!;
}

test('Restart and the workflow snapshot: an invalid Task or overlay keeps the job, its bytes, branch and worktree; a valid Restart archives the old bytes and freezes the current Task and overlay', async () => {
  const env = await newEnv('restart-snapshot');
  const repo = await newRepo(env, 'restart-snapshot-repo', false);
  const jobs = new JobStore(env.state);
  const put = (...lines: string[]): Promise<unknown> => writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, 'R-7', task('R-7', 'Snapshot').replace('---\n', `---\n${lines.map((line) => `${line}\n`).join('')}`), jobs);
  const overlay = (text: string): Promise<void> => mkdir(join(env.config, 'workflows'), { recursive: true }).then(() => writeFile(join(env.config, 'workflows', 'app.yaml'), text));
  const live = join(env.state, 'jobs', 'app', 'R-7', SNAPSHOT);
  const archived = async (): Promise<string[]> => (await readdir(join(env.state, 'jobs', 'app'))).filter((name) => name.startsWith('R-7.'));
  await put();
  await script(env, [{ write: { 'a.txt': 'a\n' } }, { write: { 'b.txt': 'b\n' } }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'R-7' });
    await waitFor(served, 'R-7', 'awaiting_review', 1);
    assert.equal((await runCli(env, ['abort', 'app', 'R-7'])).code, 0);
    const first = await readFile(live);
    const before = (await jobs.read('app', 'R-7'))!;
    const unchanged = async (): Promise<void> => {
      assert.deepEqual(await readFile(live), first);
      const job = (await jobs.read('app', 'R-7'))!;
      assert.deepEqual([job.state, job.branch, (await archived()).length], ['aborted', before.branch, 0]);
      assert.notEqual(git(repo, 'branch', '--list', before.branch).trim(), '');
      assert.equal(await exists(worktreeOf(env, 'R-7')), true);
    };

    await put('overrides: nope:model=x');
    const badTask = await runCli(env, ['restart', 'app', 'R-7']);
    assert.equal(badTask.code, 1);
    assert.match(badTask.stderr, /^sf: \.software-factory\/R-7\.md: overrides entry 1: Unknown step\.$/m);
    await unchanged();

    await put('overrides: simplify:enabled=false');
    await overlay('schema_version: 1\nextends: classic\nsteps:\n  tests: {enabled: false}\n');
    const badOverlay = await runCli(env, ['restart', 'app', 'R-7']);
    assert.equal(badOverlay.code, 1);
    assert.match(badOverlay.stderr, /workflows\/app\.yaml:4:\d+: steps\.tests\.enabled: Only an optional step can be disabled\./);
    await unchanged();

    // The edit the Restart freezes is the dashboard editor's Save, over the version it read.
    const read = await readWorkflowOverlay('app', env.config);
    await saveWorkflowOverlay('app', 'schema_version: 1\nextends: classic\nsteps:\n  implement: {model: claude-opus-4-1}\n', read.sha256, editorService(env));
    const restarted = await runCli(env, ['restart', 'app', 'R-7']);
    assert.equal(restarted.code, 0, restarted.stderr);
    await waitFor(served, 'R-7', 'awaiting_review', 1);
    assert.equal((await archived()).length, 1);
    assert.deepEqual(await readFile(join(env.state, 'jobs', 'app', (await archived())[0]!, SNAPSHOT)), first);
    const second = await readFile(live);
    assert.notDeepEqual(second, first);
    assert.deepEqual([snapshotStep(second, 'implement').model, snapshotStep(second, 'simplify').enabled], ['claude-opus-4-1', false]);
    assert.deepEqual([snapshotStep(first, 'implement').model, snapshotStep(first, 'simplify').enabled], [null, undefined]);
  } finally {
    await stop(served);
  }
});

test('Restart whose snapshot cannot be published: start_failed with the old job archived with its bytes, no new job or worktree; with the blocker gone a Start recovers', async () => {
  const env = await newEnv('restart-snapshot-blocked');
  const repo = await newRepo(env, 'restart-snapshot-blocked-repo', false);
  await putTask(env, repo, 'R-8', 'Blocked');
  await script(env, [{ delayMs: LONG }, { delayMs: LONG }]);
  process.env.HOME = env.home;
  process.env.SF_CONFIG_DIR = env.config;
  const config: Config = {
    stateDir: env.state, checkAfterStartMin: 15, checkAfterFixMin: 5, maxTurns: 10, turnLimitContinues: 1, maxIterations: 5, quickFixMaxLines: 30, quickFixMaxFiles: 2, claudePath: FAKE,
    sandbox: undefined, model: undefined, worktreeRoot: join(env.state, 'worktrees'), maxJobs: 3, sensitivePaths: [],
    review: false, reviewModel: undefined, reviewMaxTurns: 60, simplify: false, taskCheckMaxTurns: 30, taskCheckAuto: false, taskCheckParallel: 1, rulesMaxBytes: 49152,
    gate: { on: false, reason: 'SF_GATE=off' }, codexModel: undefined, gateMaxRounds: 3, gateMaxTokens: 5_000_000, gateTimeoutMs: 900_000, gateLevel: 'auto', gateFullPaths: [],
    forge: { githubToken: undefined, githubApi: 'https://api.github.com', gitlabToken: undefined, gitlabUrl: undefined }, handoff: 'off', smokeProbeAllow: undefined,
  };
  const execution = new Execution(config, (workspace) => resolveWorkspace(workspace, env.config), () => {}, '', { launch: runnerLauncher(processEnv(env)) });
  const live = join(execution.jobs.dir('app', 'R-8'), SNAPSHOT);
  try {
    await execution.start('app', 'R-8');
    await execution.abort('app', 'R-8', false);
    const first = await readFile(live);
    const old = (await execution.jobs.read('app', 'R-8'))!;
    // The real archive, then a folder where the new job's snapshot goes.
    const archive = execution.jobs.archive.bind(execution.jobs);
    const blocked = mock.method(execution.jobs, 'archive', async (workspace: string, ticket: string) => {
      const name = await archive(workspace, ticket);
      await mkdir(join(execution.jobs.dir(workspace, ticket), SNAPSHOT), { recursive: true });
      return name;
    });
    // Once the archive began, the old worktree and branch stay held aside, named in the message.
    let recovery: RegExpExecArray | null = null;
    await assert.rejects(execution.restart('app', 'R-8'), (error: { code?: string; message?: string }) => {
      recovery = /^The workflow snapshot could not be written \(EISDIR\)\. Recovery: the old worktree is held at (\S+); the old branch R-8-blocked is kept as (sf-retired\/app\/R-8-[0-9a-f]{8}) \([0-9a-f]{40}\)\.$/.exec(error.message ?? '');
      return error.code === 'start_failed' && recovery !== null;
    });
    const [, heldAt, backup] = recovery!;
    assert.equal(await readFile(join(heldAt!, 'README.md'), 'utf8'), 'hello\n');
    assert.notEqual(git(repo, 'branch', '--list', backup!).trim(), '');
    blocked.mock.restore();
    const names = (await readdir(join(env.state, 'jobs', 'app'))).filter((name) => name.startsWith('R-8.'));
    assert.equal(names.length, 1);
    assert.deepEqual(await readFile(join(env.state, 'jobs', 'app', names[0]!, SNAPSHOT)), first);
    assert.equal(await execution.jobs.read('app', 'R-8'), undefined);
    assert.equal(await exists(worktreeOf(env, 'R-8')), false);
    assert.equal(git(repo, 'branch', '--list', old.branch).trim(), '');

    await rm(live, { recursive: true });
    await execution.start('app', 'R-8');
    assert.equal((await execution.jobs.read('app', 'R-8'))?.state, 'working');
    assert.deepEqual(await readFile(live), first);
    assert.equal(await exists(worktreeOf(env, 'R-8')), true);
  } finally {
    for (const job of await execution.jobs.list()) {
      if (!TERMINAL_STATES.includes(job.state)) {
        await execution.abort(job.workspace, job.ticket, false).catch(() => undefined);
      }
    }
  }
});

test('Restart whose archive fails with a system error: through the socket restart_failed with its code alone, the held worktree, the backup branch and the kept files named', async () => {
  const env = await newEnv('restart-archive-failed');
  const repo = await newRepo(env, 'restart-archive-failed-repo', false);
  await putTask(env, repo, 'R-10', 'Archive');
  await script(env, [{ delayMs: LONG }, { delayMs: LONG }]);
  process.env.HOME = env.home;
  process.env.SF_CONFIG_DIR = env.config;
  const config: Config = {
    stateDir: env.state, checkAfterStartMin: 15, checkAfterFixMin: 5, maxTurns: 10, turnLimitContinues: 1, maxIterations: 5, quickFixMaxLines: 30, quickFixMaxFiles: 2, claudePath: FAKE,
    sandbox: undefined, model: undefined, worktreeRoot: join(env.state, 'worktrees'), maxJobs: 3, sensitivePaths: [],
    review: false, reviewModel: undefined, reviewMaxTurns: 60, simplify: false, taskCheckMaxTurns: 30, taskCheckAuto: false, taskCheckParallel: 1, rulesMaxBytes: 49152,
    gate: { on: false, reason: 'SF_GATE=off' }, codexModel: undefined, gateMaxRounds: 3, gateMaxTokens: 5_000_000, gateTimeoutMs: 900_000, gateLevel: 'auto', gateFullPaths: [],
    forge: { githubToken: undefined, githubApi: 'https://api.github.com', gitlabToken: undefined, gitlabUrl: undefined }, handoff: 'off', smokeProbeAllow: undefined,
  };
  const execution = new Execution(config, (workspace) => resolveWorkspace(workspace, env.config), () => {}, '', { launch: runnerLauncher(processEnv(env)) });
  const socket = await listenSocket(env.state, (request) => execution.restart(request.args[0]!, request.args[1]!, request.args.includes('--keep-files')));
  const logged = mock.method(console, 'error', () => undefined);
  try {
    await execution.start('app', 'R-10');
    await execution.abort('app', 'R-10', false);
    const old = (await execution.jobs.read('app', 'R-10'))!;
    await writeFile(join(old.worktree!, 'x.txt'), 'x\n');
    // The archive's rename fails as the file system would say it, a host path in its text.
    const failing = mock.method(execution.jobs, 'archive', async () => {
      throw Object.assign(new Error(`ENOTEMPTY: directory not empty, rename '${env.state}/jobs/app/R-10' -> '${env.state}/jobs/app/R-10.x'`), { code: 'ENOTEMPTY' });
    });
    const answer = await callSocket(env.state, { command: 'restart', args: ['app', 'R-10', '--keep-files'] });
    failing.mock.restore();
    assert.equal(answer.ok, false);
    const { code, message } = (answer as { error: { code: string; message: string } }).error;
    assert.equal(code, 'restart_failed');
    const found = new RegExp(`^The restart failed \\(ENOTEMPTY\\)\\. Recovery: the old worktree is held at (\\S+); the old branch ${old.branch} is kept as (sf-retired/app/R-10-[0-9a-f]{8}) \\([0-9a-f]{40}\\)\\. The files kept from the old worktree are in (\\S+)\\.$`).exec(message);
    assert.ok(found !== null, message);
    assert.doesNotMatch(message, /directory not empty/);
    const [, heldAt, backup, kept] = found;
    assert.equal(await readFile(join(heldAt!, 'x.txt'), 'utf8'), 'x\n');
    assert.notEqual(git(repo, 'branch', '--list', backup!).trim(), '');
    assert.equal(await readFile(join(kept!, 'x.txt'), 'utf8'), 'x\n');
    assert.equal((await execution.jobs.read('app', 'R-10'))!.state, 'aborted');
  } finally {
    logged.mock.restore();
    await socket.close();
    for (const job of await execution.jobs.list()) {
      if (!TERMINAL_STATES.includes(job.state)) {
        await execution.abort(job.workspace, job.ticket, false).catch(() => undefined);
      }
    }
  }
});

test('Resume keeps the snapshot frozen at the claim through Task and overlay edits; a legacy job without one resumes without one', async () => {
  const env = await newEnv('resume-snapshot');
  const repo = await newRepo(env, 'resume-snapshot-repo', false);
  const jobs = new JobStore(env.state);
  await putTask(env, repo, 'R-9', 'Resume');
  await script(env, [
    { write: { 'a.txt': 'a\n' } },
    { delayMs: LONG, write: { 'never.txt': 'x\n' } },
    { write: { 'b.txt': 'b\n' } },
    { delayMs: LONG, write: { 'never2.txt': 'x\n' } },
    { write: { 'c.txt': 'c\n' } },
  ]);
  const live = join(env.state, 'jobs', 'app', 'R-9', SNAPSHOT);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'R-9' });
    await waitFor(served, 'R-9', 'awaiting_review', 1);
    const first = await readFile(live);
    // Paused in a turn, then the Task and the overlay change: Resume keeps the bytes.
    assert.equal((await runCli(env, ['say', 'app', 'R-9', 'Go', 'on'])).code, 0);
    await turnsStarted(env, 2);
    assert.equal((await runCli(env, ['pause', 'app', 'R-9'])).code, 0);
    await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, 'R-9', task('R-9', 'Resume').replace('---\n', '---\noverrides: simplify:enabled=false\n'), jobs);
    // The overlay changed through the dashboard editor's Save.
    await saveWorkflowOverlay('app', 'schema_version: 1\nextends: classic\nsteps:\n  implement: {model: claude-opus-4-1}\n', null, editorService(env));
    const resumed = await runCli(env, ['resume', 'app', 'R-9']);
    assert.equal(resumed.code, 0, resumed.stderr);
    await waitFor(served, 'R-9', 'awaiting_review', 2);
    assert.deepEqual(await readFile(live), first);

    // A job claimed before snapshots existed: Resume goes on and makes none.
    await rm(live);
    assert.equal((await runCli(env, ['say', 'app', 'R-9', 'Again'])).code, 0);
    await turnsStarted(env, 4);
    assert.equal((await runCli(env, ['pause', 'app', 'R-9'])).code, 0);
    const legacy = await runCli(env, ['resume', 'app', 'R-9']);
    assert.equal(legacy.code, 0, legacy.stderr);
    await waitFor(served, 'R-9', 'awaiting_review', 3);
    assert.equal(await exists(live), false);
  } finally {
    await stop(served);
  }
});
