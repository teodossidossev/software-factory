// End to end, split from test/pause.test.ts so that no file runs near run-tests' per-file limit:
// Restart (the archive, the branch deleted only when safe, the refusals for a branch with commits
// and a pushed one, --keep-files) and the coding rules of a Resume that opens a new session and of
// a Restart (SF-059), and the Task's points a Restart freezes anew. Pause and Resume themselves are
// test/pause.test.ts's; the shared helpers are test/support/pause.ts's.
import assert from 'node:assert/strict';
import { chmod, mkdir, open, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { JobStore } from '../src/jobs.js';
import { firstPrompt } from '../src/execution.js';
import { copyEntry, copyKept, saveKept } from '../src/execution/kept-files.js';
import { taskSha256, writeTask } from '../src/task-file.js';
import { call, fakeLog, git, newEnv, newRepo, putRules, putTask, runCli, script, serve, stop, task, turnsStarted, waitFor, jobPrompt } from './support/harness.js';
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
    // R-2's branch also checked out in a worktree of its own: the job's worktree goes, then the
    // branch delete fails; the job stays, and the files kept from the gone worktree stay too.
    await putTask(env, repo, 'R-3', 'Held');
    await script(env, [{ write: { 'c.txt': 'c\n' } }]);
    await call(served, 'start', { workspace: 'app', ticket: 'R-3' });
    await waitFor(served, 'R-3', 'awaiting_review', 1);
    assert.equal((await runCli(env, ['abort', 'app', 'R-3'])).code, 0);
    const holder = join(env.home, 'holder');
    git(repo, 'worktree', 'add', '-q', '--force', holder, 'R-3-held');
    const held = await runCli(env, ['restart', 'app', 'R-3', '--keep-files']);
    assert.equal(held.code, 1);
    const kept = /The files kept from the old worktree are in (\S+)\.\n/.exec(held.stderr);
    assert.match(held.stderr, /^sf: git branch -D R-3-held failed: .* The old worktree was removed; the branch and the job \(aborted\) are as they were\. The files kept/);
    assert.ok(kept !== null, held.stderr);
    assert.equal(await readFile(join(kept[1]!, 'c.txt'), 'utf8'), 'c\n');
    assert.equal((await new JobStore(env.state).read('app', 'R-3'))!.state, 'aborted');
    assert.equal(await exists(worktreeOf(env, 'R-3')), false);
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
