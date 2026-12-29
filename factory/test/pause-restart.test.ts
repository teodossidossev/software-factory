// End to end, split from test/pause.test.ts so that no file runs near run-tests' per-file limit:
// Restart (the archive, the branch deleted only when safe, the refusals for a branch with commits
// and a pushed one, --keep-files) and the coding rules of a Resume that opens a new session and of
// a Restart (SF-059), and the Task's points a Restart freezes anew, and the workflow snapshot a
// Restart refuses, archives and freezes anew while a Resume keeps it. Pause and Resume themselves are
// test/pause.test.ts's; the shared helpers are test/support/pause.ts's.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fsPromises, { chmod, mkdir, open, readdir, readFile, readlink, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { delimiter, join, relative } from 'node:path';
import { mock, test } from 'node:test';
import { type Config, loadConfig } from '../src/config.js';
import { FactoryError } from '../src/errors.js';
import { JobStore, TERMINAL_STATES } from '../src/jobs.js';
import { Execution, firstPrompt } from '../src/execution.js';
import { carryKept, copyEntry, copyKept, saveKept } from '../src/execution/kept-files.js';
import { callSocket, listenSocket } from '../src/ipc.js';
import { resolveWorkspace } from '../src/registry.js';
import { runnerLauncher } from '../src/runner.js';
import { taskSha256, writeTask } from '../src/task-file.js';
import { type OverlayService, readWorkflowOverlay, saveWorkflowOverlay } from '../src/workflow-overlay.js';
import { assertRules, call, FAKE, fakeBwrapBin, fakeLog, git, type LoggedRun, newEnv, newRepo, processEnv, putRules, putTask, runCli, script, serve, stop, task, turnsStarted, waitFor, jobPrompt } from './support/harness.js';
import { exists, LONG, until, worktreeOf } from './support/pause.js';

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

test('Restart --keep-files: a file whose folder was made a link in the old worktree is gone from it: the link and the other files are kept, nothing is read or written through the link', async () => {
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
    assert.deepEqual({ ...kept, paths: [...kept.paths].sort() }, { dir, paths: ['conf', 'keep.txt'] });
    assert.deepEqual((await readdir(dir)).sort(), ['conf', 'keep.txt']);
    assert.equal(await readlink(join(dir, 'conf')), outside);
    assert.deepEqual(await copyEntry(repo, dir, 'conf/x.txt'), { kind: 'gone' });
    const worktree = join(env.home, 'new-worktree');
    await mkdir(worktree);
    const copied = await copyKept(kept, worktree, 'app/S-1');
    assert.deepEqual({ ...copied, copied: [...copied.copied].sort() }, { copied: ['conf', 'keep.txt'], skipped: false });
    assert.deepEqual(lines, []);
    // A file of the caller's that did not reach the worktree keeps the directory, named, though every file here is copied.
    const again = join(env.home, 'new-worktree-2');
    await mkdir(again);
    assert.equal((await copyKept(kept, again, 'app/S-1', true)).skipped, true);
    assert.deepEqual(lines, [`warning: app/S-1: the files kept from the previous job stay in ${dir}.`]);
    assert.deepEqual(await readdir(outside), ['x.txt']);
    assert.equal(await readFile(join(outside, 'x.txt'), 'utf8'), 'outside\n');
  } finally {
    console.error = logError;
  }
});

test('Restart --keep-files: a folder the job replaced by a file, and a file it replaced by a folder, are kept as they are now; another repository in a file\'s place refuses the save', async () => {
  const env = await newEnv('restart-save-replaced');
  const repo = await newRepo(env, 'restart-save-replaced-repo', false);
  await mkdir(join(repo, 'folder'));
  await writeFile(join(repo, 'folder', 'x.txt'), 'x\n');
  await writeFile(join(repo, 'file'), 'old\n');
  await writeFile(join(repo, 'module'), 'old\n');
  git(repo, 'add', 'folder', 'file', 'module');
  git(repo, 'commit', '-q', '-m', 'files');
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  await rm(join(repo, 'folder'), { recursive: true });
  await writeFile(join(repo, 'folder'), 'a file now\n');
  await rm(join(repo, 'file'));
  await mkdir(join(repo, 'file'));
  await writeFile(join(repo, 'file', 'y.txt'), 'y\n');
  const dir = join(env.home, 'kept');
  await mkdir(dir);
  const logged = mock.method(console, 'error', () => undefined);
  try {
    const kept = await saveKept(repo, base, dir, 'app/S-3');
    assert.deepEqual([...kept.paths].sort(), ['file/y.txt', 'folder']);
    assert.deepEqual([await readFile(join(dir, 'folder'), 'utf8'), await readFile(join(dir, 'file', 'y.txt'), 'utf8')], ['a file now\n', 'y\n']);
    assert.equal(logged.mock.callCount(), 0);
    // Git lists a repository's own files nowhere: what is in it would be lost without a word.
    await rm(join(repo, 'module'));
    git(repo, 'init', '-q', 'module');
    await writeFile(join(repo, 'module', 'z.txt'), 'z\n');
    git(join(repo, 'module'), 'add', 'z.txt');
    git(join(repo, 'module'), '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'z');
    await assert.rejects(saveKept(repo, base, dir, 'app/S-3'), (error: unknown) => error instanceof FactoryError && error.code === 'restart_refused' && error.message.includes(': module (not a regular file or a link). '));
  } finally {
    logged.mock.restore();
  }
});

test('Restart --keep-files: when the start fails after the save, the error names the kept directory, which stays with the file', async () => {
  const env = await newEnv('restart-skip-fail', { SF_RULES_MAX_BYTES: '100' });
  const repo = await newRepo(env, 'restart-skip-fail-repo', false);
  // conf/x.txt is tracked, conf itself ignored: a link put in its place is no changed path of its own.
  await mkdir(join(repo, 'conf'));
  await writeFile(join(repo, 'conf', 'x.txt'), 'x\n');
  await writeFile(join(repo, '.gitignore'), '/conf\n');
  git(repo, 'add', '-f', '.gitignore', 'conf');
  git(repo, 'commit', '-q', '-m', 'conf');
  await putTask(env, repo, 'K-2', 'Keep one');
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
    // The old worktree: conf made a link out of it, so conf/x.txt is gone; scratch.txt is all there is to keep.
    const old = worktreeOf(env, 'K-2');
    await rm(join(old, 'conf'), { recursive: true });
    await symlink(outside, join(old, 'conf'));
    // The new start commit's rule files do not fit SF_RULES_MAX_BYTES: the start fails once the old worktree is gone.
    await putRules(env, repo);
    const restarted = await runCli(env, ['restart', 'app', 'K-2', '--keep-files']);
    assert.equal(restarted.code, 1, restarted.stdout);
    const left = await readdir(join(env.state, 'tmp'));
    assert.equal(left.length, 1);
    const dir = join(env.state, 'tmp', left[0]!);
    assert.deepEqual(await readdir(dir), ['scratch.txt']);
    assert.equal(await readFile(join(dir, 'scratch.txt'), 'utf8'), 's\n');
    assert.ok(restarted.stderr.includes('SF_RULES_MAX_BYTES') && restarted.stderr.includes(`The files kept from the previous job are in ${dir}.`), restarted.stderr);
    assert.ok(!log.includes('was not saved'), log);
    assert.deepEqual(await readdir(outside), ['x.txt']);
  } finally {
    await stop(served);
  }
});

test('Restart --keep-files: when the copy of the Task cannot be saved, the start ends as failed and names the folder that still holds the kept file; the next one has the file', async () => {
  const env = await newEnv('restart-task-copy');
  const repo = await newRepo(env, 'restart-task-copy-repo', false);
  await putTask(env, repo, 'K-12', 'Copy it');
  await script(env, [{ write: { 'scratch.txt': 's\n' } }, { delayMs: LONG }]);
  const before = process.env.SF_CONFIG_DIR;
  process.env.SF_CONFIG_DIR = env.config;
  const settings = processEnv(env);
  const execution = new Execution(loadConfig(settings), (workspace) => resolveWorkspace(workspace, env.config), undefined, '', { launch: runnerLauncher(settings), lockProc: env.proc });
  const { jobs } = execution;
  const logged = mock.method(console, 'error', () => undefined);
  const { rename: move } = fsPromises;
  const full = Object.assign(new Error('ENOSPC: no space left on device, rename to /a/host/path'), { code: 'ENOSPC' });
  try {
    await execution.start('app', 'K-12');
    await until('the first turn ends', async () => (await jobs.read('app', 'K-12'))?.state === 'awaiting_review');
    await execution.abort('app', 'K-12', false);
    const failing = mock.method(fsPromises, 'rename', async (from: string, to: string) => (String(to) === join(jobs.dir('app', 'K-12'), 'task.md') ? Promise.reject(full) : move(from, to)));
    syncBuiltinESMExports();
    let told: { code?: string; message?: string } = {};
    try {
      await assert.rejects(execution.restart('app', 'K-12', true), (error: Error) => { told = error; return true; });
    } finally {
      failing.mock.restore();
      syncBuiltinESMExports();
    }
    const failed = (await jobs.read('app', 'K-12'))!;
    assert.deepEqual([failed.state, failed.error], ['failed', { code: 'start_failed', message: told.message }]);
    assert.equal(told.code, 'start_failed');
    const folder = /^The job could not be prepared \(ENOSPC\)\. Fix it, then sf restart the ticket\. The files kept from the previous job are in (\S+)\.$/.exec(told.message!)?.[1];
    assert.ok(folder !== undefined, told.message);
    assert.equal(await readFile(join(folder, 'scratch.txt'), 'utf8'), 's\n');
    assert.ok(logged.mock.calls.some(({ arguments: [first] }) => (first as unknown) === full), 'the log has the whole error');
    assert.equal(git(worktreeOf(env, 'K-12'), 'rev-parse', '--abbrev-ref', 'HEAD').trim(), failed.branch);
    assert.equal((await fakeLog(env)).length, 1, 'no session started');

    await new Promise((resolve) => setTimeout(resolve, 1_100)); // The name of an archive holds its second.
    assert.deepEqual((await execution.restart('app', 'K-12', true)).kept, ['scratch.txt']);
    assert.equal(await readFile(join(worktreeOf(env, 'K-12'), 'scratch.txt'), 'utf8'), 's\n');
  } finally {
    logged.mock.restore();
    await execution.abort('app', 'K-12', false).catch(() => undefined);
    if (before === undefined) {
      delete process.env.SF_CONFIG_DIR;
    } else {
      process.env.SF_CONFIG_DIR = before;
    }
  }
});

test('Restart --keep-files of a job with a file that cannot be read: restart_refused with the file and its reason, nothing changed and nothing staged; readable again, the same command keeps every file; without --keep-files it restarts at once', async () => {
  const env = await newEnv('restart-unsaved');
  const repo = await newRepo(env, 'restart-unsaved-repo', false);
  await putTask(env, repo, 'K-3', 'Unsaved');
  await script(env, [{ write: { 'README.md': 'changed\n', 'a.txt': 'a\n', 'dir/locked.txt': 'l\n', 'z.txt': 'z\n' } }, { write: {} }, { write: {} }]);
  const served = await serve(env);
  const old = worktreeOf(env, 'K-3');
  const locked = join(old, 'dir', 'locked.txt');
  const jobs = join(env.state, 'jobs', 'app');
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'K-3' });
    await waitFor(served, 'K-3', 'awaiting_review', 1);
    assert.equal((await runCli(env, ['abort', 'app', 'K-3'])).code, 0);
    await chmod(locked, 0o000);
    // Where the sandbox's placeholders are looked for too: listed by Git, but not to be looked up.
    const claude = join(old, '.claude');
    await mkdir(claude, { recursive: true });
    await writeFile(join(claude, 'note.txt'), 'n\n');
    await chmod(claude, 0o600);
    // An edit that Git is told not to look at.
    git(old, 'update-index', '--assume-unchanged', 'README.md');
    // The job's record and log, the archive, the worktree with every file, and the branch.
    const now = async (): Promise<unknown> => ({
      job: await readFile(join(jobs, 'K-3', 'job.json'), 'utf8'), events: await readFile(join(jobs, 'K-3', 'events.jsonl'), 'utf8'), dirs: (await readdir(jobs)).sort(),
      files: (await readdir(old, { recursive: true })).sort(), texts: await Promise.all(['README.md', 'a.txt', 'z.txt'].map((path) => readFile(join(old, path), 'utf8'))),
      status: git(old, 'status', '--porcelain', '-uall'), head: git(old, 'symbolic-ref', 'HEAD'), worktrees: git(repo, 'worktree', 'list', '--porcelain'), branches: git(repo, 'branch', '--list', '-v'),
    });
    const before = await now();
    const answer = await callSocket(env.state, { command: 'restart', args: ['app', 'K-3', '--keep-files'] });
    assert.deepEqual((answer as { error?: unknown }).error, {
      code: 'restart_refused',
      message: 'The old worktree\'s files could not all be kept, so nothing was restarted: .claude/note.txt (it could not be looked up: EACCES: permission denied), dir/locked.txt (EACCES: permission denied). Repair that and restart again, or restart without keeping the files.',
    });
    const refused = await runCli(env, ['restart', 'app', 'K-3', '--keep-files']);
    assert.equal(refused.code, 1, refused.stdout);
    assert.match(refused.stderr, /^sf: The old worktree's files could not all be kept, so nothing was restarted: \.claude\/note\.txt .*, dir\/locked\.txt /);
    assert.deepEqual(await now(), before);
    assert.deepEqual(await readdir(join(env.state, 'tmp')), []);

    // Repaired: the same command restarts the job with all files.
    await chmod(locked, 0o600);
    await chmod(claude, 0o700);
    const restarted = await runCli(env, ['restart', 'app', 'K-3', '--keep-files']);
    assert.equal(restarted.code, 0, restarted.stderr);
    assert.match(restarted.stdout, /^kept: \["\.claude\/note\.txt","a\.txt","dir\/locked\.txt","z\.txt","README\.md"\]$/m);
    await waitFor(served, 'K-3', 'awaiting_review', 1);
    assert.equal(await readFile(locked, 'utf8'), 'l\n');
    assert.equal(await readFile(join(old, 'README.md'), 'utf8'), 'changed\n');
    assert.equal(await readFile(join(claude, 'note.txt'), 'utf8'), 'n\n');
    assert.deepEqual(await readdir(join(env.state, 'tmp')), []);

    // Without --keep-files the file is no hindrance.
    assert.equal((await runCli(env, ['abort', 'app', 'K-3'])).code, 0);
    await chmod(locked, 0o000);
    const plain = await runCli(env, ['restart', 'app', 'K-3']);
    assert.equal(plain.code, 0, plain.stderr);
    assert.match(plain.stdout, /^kept: \[\]$/m);
    await waitFor(served, 'K-3', 'awaiting_review', 1);
    assert.equal(await exists(locked), false);
  } finally {
    await stop(served);
  }
});

test('Restart --keep-files: a refused save names at most 20 files and counts the others; a deleted file is none of them', async () => {
  const env = await newEnv('restart-save-many');
  const repo = await newRepo(env, 'restart-save-many-repo', false);
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  await rm(join(repo, 'README.md'));
  const names = Array.from({ length: 27 }, (_, index) => `f${String(index + 1).padStart(2, '0')}.txt`);
  for (const name of names) {
    await writeFile(join(repo, name), 'x\n', { mode: 0o000 });
  }
  const dir = join(env.home, 'kept');
  await mkdir(dir);
  const logged = mock.method(console, 'error', () => undefined);
  const refusal = async (): Promise<string> => {
    const error: unknown = await saveKept(repo, base, dir, 'app/S-4').then(() => undefined, (failure: unknown) => failure);
    assert.ok(error instanceof FactoryError && error.code === 'restart_refused', String(error));
    return error.message;
  };
  const twenty = names.slice(0, 20).map((name) => `${name} (EACCES: permission denied)`).join(', ');
  const around = (files: string): string => `The old worktree's files could not all be kept, so nothing was restarted: ${files}. Repair that and restart again, or restart without keeping the files.`;
  try {
    assert.equal(await refusal(), around(`${twenty}, and 7 other files`));
    assert.equal(logged.mock.callCount(), 27);
    for (const name of names.slice(21)) {
      await chmod(join(repo, name), 0o600);
    }
    assert.equal(await refusal(), around(`${twenty}, and 1 other file`));
    await chmod(join(repo, names[20]!), 0o600);
    assert.equal(await refusal(), around(twenty));
  } finally {
    logged.mock.restore();
  }
});

test('Restart --keep-files: what Git does not list refuses the save too: an untracked repository and a folder that cannot be listed, not one that is ignored; a link keeps the bytes of its target', async () => {
  const env = await newEnv('restart-save-unlisted');
  const repo = await newRepo(env, 'restart-save-unlisted-repo', false);
  await writeFile(join(repo, '.gitignore'), 'ignored/\n');
  git(repo, 'add', '.gitignore');
  git(repo, 'commit', '-q', '-m', 'ignore');
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  const target = Buffer.from([0x63, 0xe9]);
  await symlink(target, join(repo, 'link'));
  for (const folder of ['ignored', 'closed']) {
    await mkdir(join(repo, folder));
    await writeFile(join(repo, folder, 'x.txt'), 'x\n');
    await chmod(join(repo, folder), 0o000);
  }
  git(repo, 'init', '-q', 'tool');
  await writeFile(join(repo, 'tool', 'y.txt'), 'y\n');
  const dir = join(env.home, 'kept');
  await mkdir(dir);
  const logged = mock.method(console, 'error', () => undefined);
  try {
    await assert.rejects(saveKept(repo, base, dir, 'app/S-6'), (error: unknown) => error instanceof FactoryError && error.code === 'restart_refused'
      && error.message.includes(': tool/ (a Git repository of its own), closed/ (it could not be listed: Permission denied). '));
    // Both repaired: everything else is kept.
    await chmod(join(repo, 'closed'), 0o700);
    await rm(join(repo, 'tool', '.git'), { recursive: true });
    assert.deepEqual((await saveKept(repo, base, dir, 'app/S-6')).paths.sort(), ['closed/x.txt', 'link', 'tool/y.txt']);
    assert.deepEqual(await readlink(join(dir, 'link'), { encoding: 'buffer' }), target);
  } finally {
    logged.mock.restore();
    await chmod(join(repo, 'closed'), 0o700);
    await chmod(join(repo, 'ignored'), 0o700);
  }
});

test('Restart --keep-files: a list of files longer than is read refuses the save', async () => {
  const env = await newEnv('restart-save-long');
  const repo = await newRepo(env, 'restart-save-long-repo', false);
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  // 1000 names of 2450 bytes: more than the 2 MiB of a list.
  const folder = join(...Array.from({ length: 10 }, () => 'd'.repeat(240)));
  await mkdir(join(repo, folder), { recursive: true });
  await Promise.all(Array.from({ length: 1000 }, (_, index) => writeFile(join(repo, folder, `${index}`.padStart(40, 'f')), '')));
  const dir = join(env.home, 'kept');
  await mkdir(dir);
  const logged = mock.method(console, 'error', () => undefined);
  try {
    await assert.rejects(saveKept(repo, base, dir, 'app/S-7'), (error: unknown) => error instanceof FactoryError && error.code === 'restart_refused' && error.message.includes('the list of the changed files (it is too long to be read whole). '));
  } finally {
    logged.mock.restore();
  }
});

test('Restart --keep-files: a folder Git cannot open refuses the save whatever its name, and so do more warnings than are read; the Task\'s own folder and other warnings do not', async () => {
  const env = await newEnv('restart-save-unopened');
  const repo = await newRepo(env, 'restart-save-unopened-repo', false);
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  const dir = join(env.home, 'kept');
  await mkdir(dir);
  const logged = mock.method(console, 'error', () => undefined);
  const refusal = async (): Promise<string> => {
    const error: unknown = await saveKept(repo, base, dir, 'app/S-8').then(() => undefined, (failure: unknown) => failure);
    assert.ok(error instanceof FactoryError && error.code === 'restart_refused', String(error));
    return error.message;
  };
  const closed: string[] = [];
  const close = async (name: string): Promise<void> => {
    closed.push(name);
    await mkdir(join(repo, name));
    await writeFile(join(repo, name, 'x.txt'), 'x\n');
    await chmod(join(repo, name), 0o000);
  };
  const reopen = async (): Promise<void> => {
    for (const name of closed.splice(0)) {
      await chmod(join(repo, name), 0o700);
      await rm(join(repo, name), { recursive: true });
    }
  };
  try {
    // A line break, the text of a warning, and the name of a credential file (its folder may hold any file).
    for (const name of ['odd\nname', '.env\': x', 'a\nwarning: could not open directory \'.software-factory', 'b\': x\nwarning: c', 'store.key']) {
      await close(name);
      assert.match(await refusal(), /could not be listed/, name);
      await reopen();
    }
    await close('odd\nname');
    assert.ok((await refusal()).includes(': odd\nname/ (it could not be listed: Permission denied). '));
    await reopen();
    // One warning after another, until Git's text is longer than what is read of it.
    for (let index = 0; index < 30; index += 1) {
      await close(`${index}`.padStart(200, 'f'));
    }
    await refusal();
    assert.ok(logged.mock.calls.some((call) => String(call.arguments[0]).includes('the list of the new files was not saved: Git gave more warnings than are read')));
    await reopen();
    // The Task's own folder is not kept, and a warning about anything else hides no file.
    await close('.software-factory');
    await mkdir(join(repo, 'sub'));
    await writeFile(join(repo, 'sub', '.gitignore'), 'x\n', { mode: 0o000 });
    await writeFile(join(repo, 'sub', 'y.txt'), 'y\n');
    assert.match(await refusal(), /nothing was restarted: sub\/\.gitignore \(EACCES: permission denied\)\. /);
    await rm(join(repo, 'sub', '.gitignore'));
    assert.deepEqual((await saveKept(repo, base, dir, 'app/S-8')).paths, ['sub/y.txt']);
  } finally {
    logged.mock.restore();
    await reopen();
  }
});

test('Restart --keep-files: a tracked file that cannot be read, and a submodule with a new file in it, refuse the save', async () => {
  const env = await newEnv('restart-save-tracked');
  const repo = await newRepo(env, 'restart-save-tracked-repo', false);
  const module = join(repo, 'module');
  git(repo, 'init', '-q', 'module');
  await writeFile(join(module, 'm.txt'), 'm\n');
  git(module, 'add', 'm.txt');
  git(module, 'commit', '-q', '-m', 'm');
  await writeFile(join(repo, 'same.txt'), 'one\n');
  git(repo, 'add', 'module', 'same.txt');
  git(repo, 'commit', '-q', '-m', 'module');
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  const dir = join(env.home, 'kept');
  await mkdir(dir);
  const logged = mock.method(console, 'error', () => undefined);
  const refusedWith = (files: string) => (error: unknown): boolean => {
    assert.ok(error instanceof FactoryError && error.code === 'restart_refused', String(error));
    assert.ok(error.message.includes(`nothing was restarted: ${files}. Repair`), error.message);
    return true;
  };
  try {
    // Nothing changed in the submodule: no hindrance.
    assert.deepEqual((await saveKept(repo, base, dir, 'app/S-9')).paths, []);
    // Of the same size, so that Git would compare the content.
    await writeFile(join(repo, 'same.txt'), 'two\n');
    await chmod(join(repo, 'same.txt'), 0o000);
    await assert.rejects(saveKept(repo, base, dir, 'app/S-9'), refusedWith('same.txt (EACCES: permission denied)'));
    await chmod(join(repo, 'same.txt'), 0o600);
    // Whatever the Git settings say of new files.
    git(module, 'config', 'status.showUntrackedFiles', 'no');
    git(repo, 'config', 'diff.ignoreSubmodules', 'all');
    await writeFile(join(module, 'new.txt'), 'n\n');
    await assert.rejects(saveKept(repo, base, dir, 'app/S-9'), refusedWith('module (not a regular file or a link)'));
    await rm(join(module, 'new.txt'));
    // A folder in the submodule that Git cannot open.
    await mkdir(join(module, 'shut'), { mode: 0o000 });
    await assert.rejects(saveKept(repo, base, dir, 'app/S-9'), refusedWith('module/shut/ (it could not be listed: Permission denied)'));
    await rm(join(module, 'shut'), { recursive: true });
    // Not set up, as in a new worktree: an empty folder is no hindrance, a file in it is.
    await rm(module, { recursive: true });
    await mkdir(module);
    assert.deepEqual((await saveKept(repo, base, dir, 'app/S-9')).paths, ['same.txt']);
    await writeFile(join(module, 'work.txt'), 'w\n');
    await assert.rejects(saveKept(repo, base, dir, 'app/S-9'), refusedWith('module/ (files in the folder of a submodule that is not set up)'));
  } finally {
    logged.mock.restore();
  }
});

test('Restart --keep-files: an edit in a file that Git is told not to look at (--assume-unchanged, --skip-worktree) is kept; such a file without a change, or gone, is not; the old index stays as it is', async () => {
  const env = await newEnv('restart-save-hidden');
  const repo = await newRepo(env, 'restart-save-hidden-repo', false);
  const inRepo = (name: Buffer | string): Buffer => Buffer.concat([Buffer.from(`${repo}/`), Buffer.from(name)]);
  const odd = Buffer.from([0x63, 0xe9]);
  const names = ['assumed.txt', 'skipped.txt', 'both "of"\nthem.txt', 'same.txt', 'gone.txt', 'folder', 'dir/shut.txt', odd];
  await mkdir(join(repo, 'dir'));
  for (const name of names) {
    await writeFile(inRepo(name), 'one\n');
  }
  await symlink('one', join(repo, 'link'));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'files');
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  const mark = (flag: string, ...paths: string[]): string => git(repo, 'update-index', flag, '--', ...paths);
  mark('--assume-unchanged', ...names.slice(0, 1).map(String), ...names.slice(2, 7).map(String), 'link');
  mark('--skip-worktree', ...names.slice(1, 3).map(String));
  const flagged = spawnSync('git', ['-C', repo, 'update-index', '--assume-unchanged', '-z', '--stdin'], { input: Buffer.concat([odd, Buffer.from([0])]), encoding: 'utf8' });
  assert.equal(flagged.status, 0, flagged.stderr);
  // The entries with their marks (Git's diff may note a file's new times in it).
  const index = (): string => git(repo, 'ls-files', '-v', '--stage');
  const before = index();
  assert.match(before, /^h .*\tassumed\.txt$/m);
  assert.match(before, /^S .*\tskipped\.txt$/m);
  const dir = join(env.home, 'kept');
  await mkdir(dir);
  const logged = mock.method(console, 'error', () => undefined);
  const kept = async (): Promise<string[]> => (await saveKept(repo, base, dir, 'app/S-13')).paths.sort();
  const refusedWith = (files: string) => (error: unknown): boolean => {
    assert.ok(error instanceof FactoryError && error.code === 'restart_refused', String(error));
    assert.ok(error.message.includes(`nothing was restarted: ${files}. Repair`), error.message);
    return true;
  };
  try {
    // Marked, and nothing changed: nothing to keep. Nor when only the times of a file did, marked or not.
    assert.deepEqual(await kept(), []);
    for (const name of ['same.txt', 'README.md']) {
      await utimes(join(repo, name), 1, 1);
    }
    assert.deepEqual(await kept(), []);
    // The comparison leaves no part of an index in the repository's own folder.
    git(repo, 'config', 'core.splitIndex', 'true');
    git(repo, 'update-index', '--split-index');
    const parts = async (): Promise<string[]> => (await readdir(join(repo, '.git'))).filter((name) => name.startsWith('sharedindex.')).sort();
    const shared = await parts();
    assert.equal(shared.length, 1);
    assert.deepEqual(await kept(), []);
    assert.deepEqual(await parts(), shared);
    // Of the same size: only the content tells. The job's own index setting changes nothing.
    git(repo, 'config', 'core.ignoreStat', 'true');
    for (const name of names.slice(0, 3)) {
      await writeFile(inRepo(name), 'two\n');
    }
    await rm(join(repo, 'link'));
    await symlink('two', join(repo, 'link'));
    await rm(join(repo, 'gone.txt'));
    await rm(join(repo, 'folder'));
    await mkdir(join(repo, 'folder'));
    await writeFile(join(repo, 'folder', 'new.txt'), 'new\n');
    assert.deepEqual(await kept(), ['assumed.txt', 'both "of"\nthem.txt', 'folder/new.txt', 'link', 'skipped.txt']);
    assert.equal(await readFile(join(dir, 'skipped.txt'), 'utf8'), 'two\n');
    assert.equal(await readlink(join(dir, 'link')), 'two');
    // Nothing of the comparison stays beside the kept files.
    assert.deepEqual((await readdir(dir)).sort(), ['assumed.txt', 'both "of"\nthem.txt', 'folder', 'link', 'skipped.txt']);
    // One that cannot be looked up, one that is a repository now, and one whose name cannot be kept.
    await chmod(join(repo, 'dir'), 0o600);
    await assert.rejects(kept(), refusedWith('dir/shut.txt (it could not be looked up: EACCES: permission denied)'));
    await chmod(join(repo, 'dir'), 0o700);
    git(repo, 'init', '-q', 'folder');
    await assert.rejects(kept(), refusedWith('folder (not a regular file or a link)'));
    await rm(join(repo, 'folder', '.git'), { recursive: true });
    // One that cannot be read may hold an edit.
    await chmod(join(repo, 'same.txt'), 0o000);
    await assert.rejects(kept(), refusedWith('same.txt (EACCES: permission denied)'));
    await chmod(join(repo, 'same.txt'), 0o600);
    await writeFile(inRepo(odd), 'two\n');
    await assert.rejects(kept(), refusedWith('c� (its name is not valid UTF-8)'));
    // Nowhere to compare them (a folder that takes no file): each is tried, and named.
    const closed = join(env.home, 'closed');
    await mkdir(closed, { mode: 0o500 });
    await assert.rejects(saveKept(repo, base, closed, 'app/S-13'), (error: unknown) => error instanceof FactoryError && error.code === 'restart_refused'
      && ['assumed.txt', 'skipped.txt', 'same.txt'].every((name) => error.message.includes(`${name} (EACCES: permission denied)`)));
    assert.equal(index(), before);
  } finally {
    await chmod(join(repo, 'dir'), 0o700);
    logged.mock.restore();
  }
});

test('Restart --keep-files: a submodule whose files Git does not account for refuses the save: an unusable .git, a marked file with an edit, and a submodule in it', async () => {
  const env = await newEnv('restart-save-submodule');
  const repo = await newRepo(env, 'restart-save-submodule-repo', false);
  const module = join(repo, 'module');
  const inner = join(module, 'inner');
  await writeFile(join(repo, 'shut.txt'), 'one\n');
  for (const [root, name] of [[inner, 'i.txt'], [module, 'm.txt'], [join(repo, 'id_tools'), 't.txt'], [repo, 'r.txt']] as const) {
    git(repo, 'init', '-q', root);
    await writeFile(join(root, name), 'one\n');
    // The inner repositories are there already: added as submodules.
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', name);
  }
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  assert.match(git(repo, 'ls-files', '--stage', 'module'), /^160000 /);
  assert.match(git(module, 'ls-files', '--stage', 'inner'), /^160000 /);
  const dir = join(env.home, 'kept');
  await mkdir(dir);
  const logged = mock.method(console, 'error', () => undefined);
  const kept = async (): Promise<string[]> => (await saveKept(repo, base, dir, 'app/S-14')).paths.sort();
  const refusedWith = (files: string) => (error: unknown): boolean => {
    assert.ok(error instanceof FactoryError && error.code === 'restart_refused', String(error));
    assert.ok(error.message.includes(`nothing was restarted: ${files}. Repair`), error.message);
    return true;
  };
  const unusable = 'files in the folder of a submodule that Git cannot read';
  try {
    assert.deepEqual(await kept(), []);
    // Every other file is tried too; one with only its times changed is none.
    await writeFile(join(repo, 'shut.txt'), 'two\n');
    await chmod(join(repo, 'shut.txt'), 0o000);
    await utimes(join(repo, 'r.txt'), 1, 1);
    for (const [root, name] of [[module, 'module/'], [inner, 'module/inner/']] as const) {
      const away = join(env.home, 'git-away');
      await rename(join(root, '.git'), away);
      await writeFile(join(root, 'new.txt'), 'n\n');
      const refused = refusedWith(`shut.txt (EACCES: permission denied), ${name} (${unusable})`);
      // A link to nothing, a file that names no repository, and an empty folder.
      await symlink(join(env.home, 'nowhere'), join(root, '.git'));
      await assert.rejects(kept(), refused);
      await rm(join(root, '.git'));
      await writeFile(join(root, '.git'), `gitdir: ${join(env.home, 'nowhere')}\n`);
      await assert.rejects(kept(), refused);
      await rm(join(root, '.git'));
      await mkdir(join(root, '.git'));
      await assert.rejects(kept(), refused);
      await rm(join(root, '.git'), { recursive: true });
      await rm(join(root, 'new.txt'));
      await rename(away, join(root, '.git'));
    }
    await rm(join(repo, 'shut.txt'));
    assert.deepEqual(await kept(), []);
    // The name of a credential file leaves no submodule out.
    await writeFile(join(repo, 'id_tools', 'new.txt'), 'n\n');
    await assert.rejects(kept(), refusedWith('id_tools (not a regular file or a link)'));
    await rm(join(repo, 'id_tools', 'new.txt'));
    // A repository that looks for its files in another folder.
    await writeFile(join(module, 'new.txt'), 'n\n');
    git(module, 'config', 'core.worktree', env.home);
    await assert.rejects(kept(), refusedWith(`module/ (${unusable})`));
    git(repo, 'config', '--file', join(module, '.git', 'config'), '--unset', 'core.worktree');
    await rm(join(module, 'new.txt'));
    // An edit that the submodule's own index hides, in it and one deeper; put back, it is no hindrance.
    for (const [root, path] of [[module, 'm.txt'], [inner, 'i.txt']] as const) {
      git(root, 'update-index', '--assume-unchanged', path);
      assert.deepEqual(await kept(), []);
      await writeFile(join(root, path), 'two\n');
      await assert.rejects(kept(), refusedWith(`${relative(repo, join(root, path))} (a changed file in a submodule)`));
      await writeFile(join(root, path), 'one\n');
    }
    assert.deepEqual(await kept(), []);
    // Marked itself: another commit in it is a change all the same.
    git(repo, 'update-index', '--assume-unchanged', 'module');
    assert.deepEqual(await kept(), []);
    git(module, 'commit', '-q', '--allow-empty', '-m', 'moved');
    await assert.rejects(kept(), refusedWith('module (not a regular file or a link)'));
  } finally {
    logged.mock.restore();
  }
});

test('Restart --keep-files: a new file whose name differs from a tracked one only in case is kept, and refuses the save in a submodule, also with core.ignoreCase on in the repository', async () => {
  const env = await newEnv('restart-save-case');
  const repo = await newRepo(env, 'restart-save-case-repo', false);
  const module = join(repo, 'module');
  git(repo, 'init', '-q', module);
  for (const root of [module, repo]) {
    await writeFile(join(root, 's.txt'), 'small\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 's');
    git(root, 'config', 'core.ignoreCase', 'true');
  }
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  const dir = join(env.home, 'kept');
  await mkdir(dir);
  const logged = mock.method(console, 'error', () => undefined);
  try {
    await writeFile(join(repo, 'S.TXT'), 'large\n');
    assert.deepEqual((await saveKept(repo, base, dir, 'app/S-15')).paths, ['S.TXT']);
    assert.equal(await readFile(join(dir, 'S.TXT'), 'utf8'), 'large\n');
    await writeFile(join(module, 'S.TXT'), 'large\n');
    await assert.rejects(saveKept(repo, base, dir, 'app/S-15'), (error: unknown) => error instanceof FactoryError && error.code === 'restart_refused'
      && error.message.includes('nothing was restarted: module (not a regular file or a link). '));
  } finally {
    logged.mock.restore();
  }
});

test('Restart --keep-files: a refused submodule hides no other file from the save: one whose name differs in a single character is tried and named too', async () => {
  const env = await newEnv('restart-save-sibling');
  const repo = await newRepo(env, 'restart-save-sibling-repo', false);
  const module = join(repo, 'lib.x');
  git(repo, 'init', '-q', module);
  await writeFile(join(module, 'm.txt'), 'm\n');
  await writeFile(join(repo, 'lib-x'), 'one\n');
  for (const root of [module, repo]) {
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'files');
  }
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  await rm(join(module, '.git'), { recursive: true });
  await symlink(join(env.home, 'nowhere'), join(module, '.git'));
  await writeFile(join(repo, 'lib-x'), 'two\n');
  await chmod(join(repo, 'lib-x'), 0o000);
  const dir = join(env.home, 'kept');
  await mkdir(dir);
  const logged = mock.method(console, 'error', () => undefined);
  try {
    await assert.rejects(saveKept(repo, base, dir, 'app/S-16'), (error: unknown) => error instanceof FactoryError && error.code === 'restart_refused'
      && error.message.includes('nothing was restarted: lib-x (EACCES: permission denied), lib.x/ (files in the folder of a submodule that Git cannot read). '));
  } finally {
    logged.mock.restore();
  }
});

test('Restart --keep-files: a staged new file that cannot be looked up refuses the save, and so does one that is a repository now; one deleted since, and one that is a folder now, do not', async () => {
  const env = await newEnv('restart-save-staged');
  const repo = await newRepo(env, 'restart-save-staged-repo', false);
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  await mkdir(join(repo, 'dir'));
  for (const path of ['dir/new.txt', 'deleted.txt', 'folder']) {
    await writeFile(join(repo, path), 'x\n');
  }
  git(repo, 'add', 'dir', 'deleted.txt', 'folder');
  await rm(join(repo, 'deleted.txt'));
  await rm(join(repo, 'folder'));
  await mkdir(join(repo, 'folder'));
  await writeFile(join(repo, 'folder', 'y.txt'), 'y\n');
  const dir = join(env.home, 'kept');
  await mkdir(dir);
  const logged = mock.method(console, 'error', () => undefined);
  await chmod(join(repo, 'dir'), 0o600);
  try {
    await assert.rejects(saveKept(repo, base, dir, 'app/S-10'), (error: unknown) => error instanceof FactoryError && error.code === 'restart_refused'
      && error.message.includes('nothing was restarted: dir/new.txt (it could not be looked up: EACCES: permission denied). '));
    await chmod(join(repo, 'dir'), 0o700);
    assert.deepEqual((await saveKept(repo, base, dir, 'app/S-10')).paths.sort(), ['dir/new.txt', 'folder/y.txt']);
    // Only announced to Git (git add -N), and in a merge conflict that added it on both sides.
    const blob = git(repo, 'rev-parse', ':dir/new.txt').trim();
    git(repo, 'rm', '-q', '--cached', 'dir/new.txt');
    git(repo, 'add', '-N', 'dir/new.txt');
    await chmod(join(repo, 'dir'), 0o600);
    await assert.rejects(saveKept(repo, base, dir, 'app/S-10'), /: dir\/new\.txt \(it could not be looked up: EACCES: permission denied\)\. /);
    await chmod(join(repo, 'dir'), 0o700);
    git(repo, 'rm', '-q', '--cached', 'dir/new.txt');
    const conflict = spawnSync('git', ['-C', repo, 'update-index', '--index-info'], { input: `100644 ${blob} 2\tdir/new.txt\n100644 ${blob} 3\tdir/new.txt\n`, encoding: 'utf8' });
    assert.equal(conflict.status, 0, conflict.stderr);
    await chmod(join(repo, 'dir'), 0o600);
    await assert.rejects(saveKept(repo, base, dir, 'app/S-10'), /: dir\/new\.txt \(it could not be looked up: EACCES: permission denied\)\. /);
    await chmod(join(repo, 'dir'), 0o700);
    assert.deepEqual((await saveKept(repo, base, dir, 'app/S-10')).paths.sort(), ['dir/new.txt', 'folder/y.txt']);
    // A repository without a commit in its place: Git reports neither the file nor the folder.
    git(repo, 'init', '-q', 'folder');
    await assert.rejects(saveKept(repo, base, dir, 'app/S-10'), (error: unknown) => error instanceof FactoryError && error.code === 'restart_refused'
      && error.message.includes('nothing was restarted: folder (not a regular file or a link). '));
  } finally {
    await chmod(join(repo, 'dir'), 0o700);
    logged.mock.restore();
  }
});

test('Restart --keep-files: staged new files whose folder is a link or a file now are gone: the link is kept, and nothing is looked up through it, whatever their names', async () => {
  const env = await newEnv('restart-save-staged-link');
  const repo = await newRepo(env, 'restart-save-staged-link-repo', false);
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  const outside = join(env.home, 'staged-outside');
  await mkdir(outside);
  await mkdir(join(repo, 'dir', 'sub'), { recursive: true });
  await mkdir(join(repo, 'flat'));
  // The same names beneath the link's target; one is not UTF-8.
  const names = ['new.txt', 'sub/new.txt', Buffer.from([0x63, 0xe9])];
  await mkdir(join(outside, 'sub'));
  for (const root of [join(repo, 'dir'), outside]) {
    for (const name of names) {
      await writeFile(Buffer.concat([Buffer.from(`${root}/`), Buffer.from(name)]), 'x\n');
    }
  }
  await writeFile(join(repo, 'flat', 'new.txt'), 'x\n');
  git(repo, 'add', 'dir', 'flat');
  await rm(join(repo, 'dir'), { recursive: true });
  await symlink(outside, join(repo, 'dir'));
  await rm(join(repo, 'flat'), { recursive: true });
  await writeFile(join(repo, 'flat'), 'a file now\n');
  const dir = join(env.home, 'kept');
  await mkdir(dir);
  const logged = mock.method(console, 'error', () => undefined);
  const looked = mock.method(fsPromises, 'lstat');
  syncBuiltinESMExports();
  try {
    assert.deepEqual((await saveKept(repo, base, dir, 'app/S-11')).paths.sort(), ['dir', 'flat']);
    const paths = looked.mock.calls.map((call) => String(call.arguments[0]));
    assert.ok(paths.includes(join(repo, 'dir')), paths.join('\n'));
    assert.deepEqual(paths.filter((path) => path.startsWith(`${join(repo, 'dir')}/`) || path.startsWith(outside)), []);
    assert.equal(await readlink(join(dir, 'dir')), outside);
    assert.equal(logged.mock.callCount(), 0);
  } finally {
    looked.mock.restore();
    syncBuiltinESMExports();
    logged.mock.restore();
  }
});

test('Restart --keep-files: a file whose name is not UTF-8 refuses the save beside a placeholder of the sandbox with the name it would be read as; the placeholder alone does not', async () => {
  const env = await newEnv('restart-save-name-placeholder');
  const repo = await newRepo(env, 'restart-save-name-placeholder-repo', false);
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  await mkdir(join(repo, '.claude'));
  const dir = join(env.home, 'kept');
  await mkdir(dir);
  const logged = mock.method(console, 'error', () => undefined);
  try {
    for (const start of ['.caf', '.claude/caf']) {
      const name = Buffer.concat([Buffer.from(join(repo, start)), Buffer.from([0xe9])]);
      await writeFile(join(repo, `${start}�`), '', { mode: 0o444 });
      assert.deepEqual((await saveKept(repo, base, dir, 'app/S-12')).paths, []);
      await writeFile(name, 'x\n');
      await assert.rejects(saveKept(repo, base, dir, 'app/S-12'), (error: unknown) => error instanceof FactoryError && error.code === 'restart_refused'
        && error.message.includes(`nothing was restarted: ${start}� (its name is not valid UTF-8). `));
      await rm(name);
    }
  } finally {
    logged.mock.restore();
  }
});

test('Restart --keep-files: a file whose name is not UTF-8 refuses the save, also beside a file with the name it would be read as; a deleted one does not, nor does a deleted file with a replacement character in its name', async () => {
  const env = await newEnv('restart-save-name');
  const repo = await newRepo(env, 'restart-save-name-repo', false);
  const inRepo = (...name: Array<string | number>): Buffer => Buffer.concat([Buffer.from(`${repo}/`), ...name.map((part) => (typeof part === 'string' ? Buffer.from(part) : Buffer.from([part])))]);
  // Two tracked files the job deletes, one a valid name, one not; and one not in a folder that becomes a file.
  await writeFile(inRepo('gone�'), 'x\n');
  await writeFile(inRepo('gone', 0xe8), 'x\n');
  await mkdir(join(repo, 'folder'));
  await writeFile(inRepo('folder/', 0xe8), 'x\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'names');
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  await rm(inRepo('gone�'));
  await rm(inRepo('gone', 0xe8));
  await rm(join(repo, 'folder'), { recursive: true });
  await writeFile(join(repo, 'folder'), 'a file now\n');
  await writeFile(inRepo('caf�'), 'valid\n');
  const dir = join(env.home, 'kept');
  await mkdir(dir);
  const logged = mock.method(console, 'error', () => undefined);
  try {
    assert.deepEqual((await saveKept(repo, base, dir, 'app/S-5')).paths.sort(), ['caf�', 'folder']);
    assert.equal(await readFile(join(dir, 'caf�'), 'utf8'), 'valid\n');
    const refused = (error: unknown): boolean => error instanceof FactoryError && error.code === 'restart_refused' && error.message.includes(': caf� (its name is not valid UTF-8). ');
    await writeFile(inRepo('caf', 0xe9), 'x\n');
    await assert.rejects(saveKept(repo, base, dir, 'app/S-5'), refused);
    await rm(inRepo('caf�'));
    await assert.rejects(saveKept(repo, base, dir, 'app/S-5'), refused);
  } finally {
    logged.mock.restore();
  }
});

test('Restart --keep-files: a changed file the save cannot look up (its folder not searchable) refuses the restart, not taken for a deletion: both files named with their reasons once every other file was tried', async () => {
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
    // Codes and descriptions, no path of the host.
    await assert.rejects(saveKept(repo, base, dir, 'app/S-2'), (error: unknown) => error instanceof FactoryError && error.code === 'restart_refused' && error.message
      === 'The old worktree\'s files could not all be kept, so nothing was restarted: locked/sub/y.txt (EACCES: permission denied), locked/x.txt (it could not be looked up: EACCES: permission denied). Repair that and restart again, or restart without keeping the files.');
    assert.deepEqual((await readdir(dir)).filter((name) => name !== 'locked'), ['keep.txt']);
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
    assert.deepEqual(await copyKept({ dir: from, paths: ['big.bin'] }, worktree, 'app/W-1'), { copied: [], skipped: true });
  } finally {
    full.mock.restore();
    console.error = logError;
  }
  assert.deepEqual(await readdir(worktree), []);
  assert.ok(lines.some((line) => line.includes('the kept file big.bin was not copied into the worktree: it could not be copied: ENOSPC')), lines.join('\n'));
  assert.equal(lines.at(-1), `warning: app/W-1: the files kept from the previous job stay in ${from}.`);
});

// The tests of a merge need a Git with --attr-source (2.41); what an older one does has its own test.
const mergeTest = { skip: spawnSync('git', ['--attr-source=HEAD', 'version']).status === 0 ? false : 'this Git has no --attr-source' };

// The ten lines of a text file, those of changes replaced; end: its line end.
function tenLines(changes: Record<number, string> = {}, end = '\n'): string {
  return Array.from({ length: 10 }, (_, index) => `${changes[index + 1] ?? `line ${index + 1}`}${end}`).join('');
}

test('Restart --keep-files after the base moved: each kept file is copied, merged, left with conflict markers, left alone or not carried over, and the first prompt, the result and the log name them', mergeTest, async () => {
  const env = await newEnv('restart-moved');
  const repo = await newRepo(env, 'restart-moved-repo', false);
  const put = async (files: Record<string, string>): Promise<void> => {
    for (const [path, content] of Object.entries(files)) {
      await writeFile(join(repo, path), content);
    }
  };
  await mkdir(join(repo, 'src'));
  await put({
    '.gitattributes': 'crlf.txt text eol=crlf\n', 'crlf.txt': tenLines(), 'src/merge.sh': tenLines(), 'src/chmod.sh': tenLines(), 'conflict.txt': tenLines(), 'same.txt': 'old\n', 'gone.txt': 'old\n',
    'image.bin': 'a\0old\n', 'mine.txt': 'old\n', 'theirs.txt': 'old\n',
  });
  await symlink('mine.txt', join(repo, 'link'));
  await symlink('mine.txt', join(repo, 'same-link'));
  git(repo, 'add', '.gitattributes', 'crlf.txt', 'src', 'conflict.txt', 'same.txt', 'gone.txt', 'image.bin', 'mine.txt', 'theirs.txt', 'link', 'same-link');
  git(repo, 'commit', '-q', '-m', 'files');
  await putTask(env, repo, 'M-1', 'Moved');
  await script(env, [
    {
      write: {
        'crlf.txt': tenLines({ 2: 'job' }, '\r\n'), 'src/merge.sh': tenLines({ 2: 'job' }), 'src/chmod.sh': tenLines({ 2: 'job' }), 'conflict.txt': tenLines({ 5: 'job' }), 'same.txt': 'both\n', 'gone.txt': 'job\n',
        'image.bin': 'a\0job\n', 'mine.txt': 'job\n', 'added.txt': 'job\n', 'new.txt': 'job\n',
      },
      run: [['chmod', '755', 'src/chmod.sh'], ['ln', '-sfn', 'new.txt', 'link'], ['ln', '-sfn', 'same.txt', 'same-link']],
    },
    { write: {} },
  ]);
  const served = await serve(env);
  let log = '';
  served.child.stderr!.on('data', (chunk: Buffer) => (log += chunk.toString('utf8')));
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'M-1' });
    await waitFor(served, 'M-1', 'awaiting_review', 1);
    assert.equal((await runCli(env, ['abort', 'app', 'M-1'])).code, 0);

    // Another ticket lands on the base.
    await put({
      'crlf.txt': tenLines({ 9: 'base' }), 'src/merge.sh': tenLines({ 9: 'base' }), 'src/chmod.sh': tenLines({ 9: 'base' }), 'conflict.txt': tenLines({ 5: 'base' }), 'same.txt': 'both\n',
      'image.bin': 'a\0base\n', 'theirs.txt': 'base\n', 'added.txt': 'base\n',
    });
    await chmod(join(repo, 'src', 'merge.sh'), 0o755);
    for (const [link, target] of [['link', 'theirs.txt'], ['same-link', 'same.txt']] as const) {
      await rm(join(repo, link));
      await symlink(target, join(repo, link));
    }
    git(repo, 'rm', '-q', '-f', 'gone.txt');
    git(repo, 'add', '-u');
    git(repo, 'add', 'added.txt');
    git(repo, 'commit', '-q', '-m', 'landed');

    const restarted = await runCli(env, ['restart', 'app', 'M-1', '--keep-files']);
    assert.equal(restarted.code, 0, restarted.stderr);
    const written = ['conflict.txt', 'crlf.txt', 'mine.txt', 'src/chmod.sh', 'src/merge.sh', 'new.txt'];
    assert.deepEqual(JSON.parse(/^kept: (.*)$/m.exec(restarted.stdout)![1]!), written);
    await waitFor(served, 'M-1', 'awaiting_review', 1);

    const worktree = worktreeOf(env, 'M-1');
    const read = (path: string): Promise<string> => readFile(join(worktree, path), 'utf8');
    // Copied: only the job changed them.
    assert.deepEqual([await read('mine.txt'), await read('new.txt')], ['job\n', 'job\n']);
    // Merged: both changes, and the mode of the side that changed it.
    assert.equal(await read('src/merge.sh'), tenLines({ 2: 'job', 9: 'base' }));
    assert.equal(await read('src/chmod.sh'), tenLines({ 2: 'job', 9: 'base' }));
    assert.equal(await read('crlf.txt'), tenLines({ 2: 'job', 9: 'base' }, '\r\n'));
    assert.match(git(worktree, 'diff', 'HEAD', '--', 'src/merge.sh'), /^index [0-9a-f]+\.\.[0-9a-f]+ 100755$/m);
    assert.match(git(worktree, 'diff', 'HEAD', '--', 'src/chmod.sh'), /^old mode 100644\nnew mode 100755$/m);
    // The same lines changed: the base's first between the markers.
    assert.equal(await read('conflict.txt'), tenLines({ 5: '<<<<<<< base\nbase\n=======\njob\n>>>>>>> earlier job' }));
    // Every other path is as the new base has it, and nothing of a merge is left beside a file.
    const changed = (await git(worktree, 'status', '--porcelain', '-uall')).split('\n').filter((line) => line !== '' && !line.includes('.software-factory/')).map((line) => line.slice(3));
    assert.deepEqual(changed.sort(), [...written].sort());
    assert.deepEqual([await read('image.bin'), await read('added.txt'), await readlink(join(worktree, 'link')), await exists(join(worktree, 'gone.txt'))], ['a\0base\n', 'base\n', 'theirs.txt', false]);

    const first = (await fakeLog(env)).at(-1)!;
    const notCarried = ['gone.txt', 'image.bin', 'link', 'added.txt'];
    assert.equal(first.prompt, await jobPrompt(env, firstPrompt('M-1', written, ['implement'], '', { merged: ['crlf.txt', 'src/chmod.sh', 'src/merge.sh'], conflicted: ['conflict.txt'], notCarried }), 'M-1', 1));
    assert.ok(!first.prompt.includes('same.txt') && !first.prompt.includes('same-link'), first.prompt);

    // The saved files stay, named once; the merges' own folders are gone.
    const left = await readdir(join(env.state, 'tmp'));
    assert.equal(left.length, 1);
    const dir = join(env.state, 'tmp', left[0]!);
    assert.equal(await readFile(join(dir, 'conflict.txt'), 'utf8'), tenLines({ 5: 'job' }));
    assert.deepEqual([...log.matchAll(/^warning: app\/M-1: the kept file (\S+) was not carried over: [^\n]+\.$/gm)].map((match) => match[1]), notCarried);
    assert.equal(log.split(`warning: app/M-1: the files kept from the previous job stay in ${dir}.`).length, 2, log);
  } finally {
    await stop(served);
  }
});

test('Restart --keep-files: a version Git cannot read from the repository is not carried over; the first turn still starts, its prompt with the opening alone before the sentence', mergeTest, async () => {
  const env = await newEnv('restart-unreadable');
  const repo = await newRepo(env, 'restart-unreadable-repo', false);
  const lost = git(repo, 'rev-parse', 'HEAD:README.md').trim();
  // A git first on the PATH that fails on the earlier base's version of README.md, as on a lost object.
  const bin = join(env.home, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'git'), `#!/bin/sh\nPATH='${process.env.PATH}'\nfor arg in "$@"; do\n  if [ "$arg" = ${lost} ]; then echo 'fatal: bad object' >&2; exit 128; fi\ndone\nexec git "$@"\n`);
  await chmod(join(bin, 'git'), 0o755);
  env.extra = { PATH: `${bin}${delimiter}${fakeBwrapBin}${delimiter}${process.env.PATH ?? ''}` };
  await putTask(env, repo, 'U-1', 'Unreadable');
  await script(env, [{ write: { 'README.md': 'hello\njob\n' } }, { write: {} }]);
  const served = await serve(env);
  let log = '';
  served.child.stderr!.on('data', (chunk: Buffer) => (log += chunk.toString('utf8')));
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'U-1' });
    await waitFor(served, 'U-1', 'awaiting_review', 1);
    assert.equal((await runCli(env, ['abort', 'app', 'U-1'])).code, 0);
    await writeFile(join(repo, 'README.md'), 'base\nhello\n');
    git(repo, 'commit', '-q', '-m', 'landed', 'README.md');
    const restarted = await runCli(env, ['restart', 'app', 'U-1', '--keep-files']);
    assert.equal(restarted.code, 0, restarted.stderr);
    assert.match(restarted.stdout, /^kept: \[\]$/m);
    await waitFor(served, 'U-1', 'awaiting_review', 1);
    assert.equal(await readFile(join(worktreeOf(env, 'U-1'), 'README.md'), 'utf8'), 'base\nhello\n');
    assert.ok((await fakeLog(env)).at(-1)!.prompt.startsWith('/implement .software-factory/U-1.md\n\nThis job restarts an earlier job of U-1. These files of the earlier job were not carried over, because the base changed or removed them: README.md. '));
    assert.match(log, /^warning: app\/U-1: the kept file README\.md was not carried over: Git could not read its version at the commit [0-9a-f]{40}\.$/m);
    const left = await readdir(join(env.state, 'tmp'));
    assert.equal(left.length, 1);
    assert.equal(await readFile(join(env.state, 'tmp', left[0]!, 'README.md'), 'utf8'), 'hello\njob\n');
  } finally {
    await stop(served);
  }
});

test('Restart --keep-files: a merged file that cannot be written leaves the base\'s version whole; a commit Git cannot look up carries nothing over', mergeTest, async () => {
  const env = await newEnv('kept-merge-fails');
  const repo = await newRepo(env, 'kept-merge-fails-repo', false);
  const from = git(repo, 'rev-parse', 'HEAD').trim();
  await writeFile(join(repo, 'README.md'), 'base\nhello\n');
  git(repo, 'commit', '-q', '-m', 'landed', 'README.md');
  const to = git(repo, 'rev-parse', 'HEAD').trim();
  const dir = join(env.home, 'kept');
  await mkdir(dir);
  await writeFile(join(dir, 'README.md'), 'hello\njob\n');
  const tmpRoot = join(env.home, 'tmp');
  const kept = { dir, paths: ['README.md'] };
  const none = { merged: [], conflicted: [], notCarried: ['README.md'], copied: [], written: [], skipped: true };
  const logged = mock.method(console, 'error', () => undefined);
  const probe = await open(join(dir, 'README.md'));
  const full = mock.method(Object.getPrototypeOf(probe) as { write: () => Promise<unknown> }, 'write', () => Promise.reject(new Error('ENOSPC: no space left on device, write')));
  await probe.close();
  try {
    assert.deepEqual(await carryKept(kept, repo, { from, to, tmpRoot }, 'app/F-1'), none);
    full.mock.restore();
    assert.match(String(logged.mock.calls[0]!.arguments[0]), /^warning: app\/F-1: the kept file README\.md was not carried over: it could not be copied: ENOSPC/);
    assert.deepEqual(await carryKept(kept, repo, { from: '1'.repeat(40), to, tmpRoot }, 'app/F-1'), none);
    assert.equal(git(repo, 'status', '--porcelain').trim(), '');
    assert.equal(await readFile(join(repo, 'README.md'), 'utf8'), 'base\nhello\n');
    assert.deepEqual(await readdir(tmpRoot), []);
  } finally {
    full.mock.restore();
    logged.mock.restore();
  }
});

test('Restart --keep-files: a file is merged when the state directory, and so the merge\'s folder, is a relative path', mergeTest, async () => {
  const env = await newEnv('kept-merge-relative');
  const repo = await newRepo(env, 'kept-merge-relative-repo', false);
  const readme = join(repo, 'README.md');
  await writeFile(readme, tenLines());
  git(repo, 'commit', '-q', '-m', 'lines', 'README.md');
  const from = git(repo, 'rev-parse', 'HEAD').trim();
  await writeFile(readme, tenLines({ 9: 'base' }));
  git(repo, 'commit', '-q', '-m', 'landed', 'README.md');
  const to = git(repo, 'rev-parse', 'HEAD').trim();
  const state = relative(process.cwd(), join(env.home, 'state'));
  const dir = join(state, 'tmp', 'kept');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'README.md'), tenLines({ 2: 'job' }));
  assert.deepEqual(await carryKept({ dir, paths: ['README.md'] }, repo, { from, to, tmpRoot: join(state, 'tmp') }, 'app/S-1'), {
    merged: ['README.md'], conflicted: [], notCarried: [], copied: [], written: ['README.md'], skipped: false,
  });
  assert.equal(await readFile(readme, 'utf8'), tenLines({ 2: 'job', 9: 'base' }));
  assert.deepEqual(await readdir(join(state, 'tmp')), ['kept']);
});

test('Restart --keep-files: a merged file is never written, nor cleaned up, through a folder that is a link; one that cannot take its place is removed again', mergeTest, async () => {
  const env = await newEnv('kept-merge-link');
  const repo = await newRepo(env, 'kept-merge-link-repo', false);
  await mkdir(join(repo, 'src'));
  await writeFile(join(repo, 'src', 'a.txt'), tenLines());
  git(repo, 'add', 'src');
  git(repo, 'commit', '-q', '-m', 'files');
  const from = git(repo, 'rev-parse', 'HEAD').trim();
  await writeFile(join(repo, 'src', 'a.txt'), tenLines({ 9: 'base' }));
  git(repo, 'commit', '-q', '-m', 'landed', 'src');
  const to = git(repo, 'rev-parse', 'HEAD').trim();
  const dir = join(env.home, 'kept');
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src', 'a.txt'), tenLines({ 2: 'job' }));
  const tmpRoot = join(env.home, 'tmp');
  const kept = { dir, paths: ['src/a.txt'] };
  const none = { merged: [], conflicted: [], notCarried: ['src/a.txt'], copied: [], written: [], skipped: true };
  // The folder outside holds files at both names the merge uses.
  const uuid = '00000000-0000-4000-8000-000000000000';
  const outside = join(env.home, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, `.merged-${uuid}`), 'outside\n');
  await writeFile(join(outside, 'a.txt'), 'outside\n');
  await rm(join(repo, 'src'), { recursive: true });
  await symlink(outside, join(repo, 'src'));
  const logged = mock.method(console, 'error', () => undefined);
  const named = mock.method(crypto, 'randomUUID', () => uuid);
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await carryKept(kept, repo, { from, to, tmpRoot }, 'app/L-1'), none);
    assert.equal(named.mock.callCount(), 1);
    assert.equal(logged.mock.calls[0]!.arguments.join(' '), 'warning: app/L-1: the kept file src/a.txt was not carried over: src is a link or not a folder.');
    assert.deepEqual((await readdir(outside)).sort(), [`.merged-${uuid}`, 'a.txt']);
    for (const name of await readdir(outside)) {
      assert.equal(await readFile(join(outside, name), 'utf8'), 'outside\n');
    }

    // A folder at the file's own path: the rename fails, and nothing stays beside it.
    await rm(join(repo, 'src'));
    await mkdir(join(repo, 'src', 'a.txt'), { recursive: true });
    assert.deepEqual(await carryKept(kept, repo, { from, to, tmpRoot }, 'app/L-1'), none);
    assert.deepEqual(await readdir(join(repo, 'src')), ['a.txt']);
    assert.deepEqual(await readdir(tmpRoot), []);
  } finally {
    named.mock.restore();
    syncBuiltinESMExports();
    logged.mock.restore();
  }
});

test('Restart --keep-files: a filter that hangs on the earlier base\'s versions is stopped with its processes; those files are not carried over, the others are', mergeTest, async () => {
  const env = await newEnv('kept-filter-hangs');
  const repo = await newRepo(env, 'kept-filter-hangs-repo', false);
  // Only the earlier base's attributes choose the filter, so the new worktree's checkout never runs it.
  const slow = ['a.slow', 'b.slow', 'c.slow'];
  const seconds = `60.${String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0')}`;
  const ran = join(env.home, 'filter-ran');
  git(repo, 'config', 'filter.slow.smudge', `echo x >> '${ran}'; sleep ${seconds}; cat`);
  git(repo, 'config', 'filter.slow.clean', 'cat');
  await writeFile(join(repo, '.gitattributes'), '*.slow filter=slow\n');
  for (const path of [...slow, 'mine.txt']) {
    await writeFile(join(repo, path), tenLines());
  }
  git(repo, 'add', '.gitattributes', ...slow, 'mine.txt');
  git(repo, 'commit', '-q', '-m', 'files');
  const from = git(repo, 'rev-parse', 'HEAD').trim();
  git(repo, 'rm', '-q', '.gitattributes');
  for (const path of slow) {
    await writeFile(join(repo, path), tenLines({ 9: 'base' }));
  }
  git(repo, 'commit', '-q', '-a', '-m', 'landed');
  const to = git(repo, 'rev-parse', 'HEAD').trim();
  const dir = join(env.home, 'kept');
  await mkdir(dir);
  for (const path of [...slow, 'mine.txt']) {
    await writeFile(join(dir, path), tenLines({ 2: 'job' }));
  }
  const tmpRoot = join(env.home, 'tmp');
  const logged = mock.method(console, 'error', () => undefined);
  try {
    const startedAt = Date.now();
    const carried = await carryKept({ dir, paths: [...slow, 'mine.txt'] }, repo, { from, to, tmpRoot, gitTimeoutMs: 1000 }, 'app/H-1');
    assert.ok(Date.now() - startedAt < 20_000, 'the filter was waited for');
    assert.deepEqual(carried, { merged: [], conflicted: [], notCarried: slow, copied: ['mine.txt'], written: ['mine.txt'], skipped: true });
    // Any commit: once the time for reads is spent, the last file's first read is refused already.
    const lines = logged.mock.calls.map((call) => String(call.arguments[0]).replace(/[0-9a-f]{40}/, '<commit>'));
    assert.deepEqual(lines, [
      ...slow.map((path) => `warning: app/H-1: the kept file ${path} was not carried over: Git did not read its version at the commit <commit> in time.`),
      `warning: app/H-1: the files kept from the previous job stay in ${dir}.`,
    ]);
    // All files share the time for reads: the filter hung twice, never once per file.
    assert.equal(await readFile(ran, 'utf8'), 'x\nx\n');
    for (const name of (await readdir('/proc')).filter((entry) => /^\d+$/.test(entry))) {
      assert.ok(!(await readFile(`/proc/${name}/cmdline`, 'utf8').catch(() => '')).includes(seconds), 'a process of the filter still runs');
    }
    assert.equal(await readFile(join(repo, 'a.slow'), 'utf8'), tenLines({ 9: 'base' }));
    assert.equal(await readFile(join(dir, 'a.slow'), 'utf8'), tenLines({ 2: 'job' }));
  } finally {
    logged.mock.restore();
  }
});

test('Restart --keep-files with a Git before 2.41, which cannot read a version with its own commit\'s attributes: a file the base changed too is not merged with the wrong ones but not carried over; one it did not change is copied', async () => {
  const env = await newEnv('kept-old-git');
  const repo = await newRepo(env, 'kept-old-git-repo', false);
  // The base drops the line endings the earlier commit's attributes gave the file.
  await writeFile(join(repo, '.gitattributes'), 'a.txt text eol=crlf\n');
  await writeFile(join(repo, 'a.txt'), tenLines());
  await writeFile(join(repo, 'mine.txt'), 'old\n');
  await symlink('mine.txt', join(repo, 'link'));
  git(repo, 'add', '.gitattributes', 'a.txt', 'mine.txt', 'link');
  git(repo, 'commit', '-q', '-m', 'files');
  const from = git(repo, 'rev-parse', 'HEAD').trim();
  git(repo, 'rm', '-q', '.gitattributes');
  await writeFile(join(repo, 'a.txt'), tenLines({ 9: 'base' }));
  await rm(join(repo, 'link'));
  await symlink('a.txt', join(repo, 'link'));
  git(repo, 'commit', '-q', '-a', '-m', 'landed');
  const to = git(repo, 'rev-parse', 'HEAD').trim();
  const dir = join(env.home, 'kept');
  await mkdir(dir);
  await writeFile(join(dir, 'a.txt'), tenLines({ 2: 'job' }, '\r\n'));
  await writeFile(join(dir, 'mine.txt'), 'job\n');
  await symlink('a.txt', join(dir, 'link'));
  // A git first on the PATH that refuses the option and ignores the variable, as an older Git does.
  const bin = join(env.home, 'bin');
  await mkdir(bin);
  const path = process.env.PATH ?? '';
  await writeFile(join(bin, 'git'), `#!/bin/sh\nPATH='${path}'\nunset GIT_ATTR_SOURCE\nfor arg in "$@"; do\n  case "$arg" in --attr-source*) echo "unknown option: $arg" >&2; exit 129;; esac\ndone\nexec git "$@"\n`);
  await chmod(join(bin, 'git'), 0o755);
  const tmpRoot = join(env.home, 'tmp');
  const logged = mock.method(console, 'error', () => undefined);
  process.env.PATH = `${bin}${delimiter}${path}`;
  try {
    assert.deepEqual(await carryKept({ dir, paths: ['a.txt', 'link', 'mine.txt'] }, repo, { from, to, tmpRoot }, 'app/O-1'), {
      merged: [], conflicted: [], notCarried: ['a.txt'], copied: ['mine.txt'], written: ['mine.txt'], skipped: true,
    });
    assert.deepEqual(logged.mock.calls.map((call) => call.arguments.join(' ')), [
      'warning: app/O-1: the kept file a.txt was not carried over: the base changed it too, and comparing or merging it needs Git 2.41 or later.',
      `warning: app/O-1: the files kept from the previous job stay in ${dir}.`,
    ]);
    assert.equal(await readFile(join(repo, 'a.txt'), 'utf8'), tenLines({ 9: 'base' }));
    assert.equal(await readFile(join(dir, 'a.txt'), 'utf8'), tenLines({ 2: 'job' }, '\r\n'));
  } finally {
    process.env.PATH = path;
    logged.mock.restore();
  }
});

test('Restart --keep-files: a base that moves between its lookup and the creation of the worktree changes nothing: the worktree starts at the recorded base commit', async () => {
  const env = await newEnv('restart-race');
  const repo = await newRepo(env, 'restart-race-repo', false);
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  const branch = git(repo, 'symbolic-ref', 'HEAD').trim();
  await writeFile(join(repo, 'README.md'), 'base\nhello\n');
  git(repo, 'commit', '-q', '-m', 'landed', 'README.md');
  const landed = git(repo, 'rev-parse', 'HEAD').trim();
  git(repo, 'reset', '-q', '--hard', base);
  // A git first on the PATH that, once armed, moves the base right before `git worktree add`.
  const bin = join(env.home, 'bin');
  const armed = join(env.home, 'armed');
  await mkdir(bin);
  await writeFile(join(bin, 'git'), `#!/bin/sh\nPATH='${process.env.PATH}'\ncase " $* " in\n  *' worktree add '*) if rm '${armed}' 2>/dev/null; then git -C '${repo}' update-ref '${branch}' ${landed}; fi;;\nesac\nexec git "$@"\n`);
  await chmod(join(bin, 'git'), 0o755);
  env.extra = { PATH: `${bin}${delimiter}${fakeBwrapBin}${delimiter}${process.env.PATH ?? ''}` };
  await putTask(env, repo, 'V-1', 'Race');
  await script(env, [{ write: { 'README.md': 'hello\njob\n' } }, { write: {} }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'V-1' });
    await waitFor(served, 'V-1', 'awaiting_review', 1);
    assert.equal((await runCli(env, ['abort', 'app', 'V-1'])).code, 0);
    await writeFile(armed, '');
    const restarted = await runCli(env, ['restart', 'app', 'V-1', '--keep-files']);
    assert.equal(restarted.code, 0, restarted.stderr);
    await waitFor(served, 'V-1', 'awaiting_review', 1);
    assert.equal(git(repo, 'rev-parse', branch).trim(), landed);
    const worktree = worktreeOf(env, 'V-1');
    assert.equal((await new JobStore(env.state).read('app', 'V-1'))!.base_commit, base);
    assert.equal(git(worktree, 'rev-parse', 'HEAD').trim(), base);
    assert.equal(await readFile(join(worktree, 'README.md'), 'utf8'), 'hello\njob\n');
  } finally {
    await stop(served);
  }
});

test('coding rules (SF-059): a Resume that opens a new session, with or without a message, and a Restart get the stored <rules> block as the system prompt, and the message alone or the first prompt without it', async () => {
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
    const opened = async (): Promise<LoggedRun> => {
      const run = (await fakeLog(env)).at(-1)!;
      assert.ok(!run.argv.some((arg) => arg.startsWith('--resume')), run.argv.join(' '));
      return run;
    };
    const told = await opened();
    assert.equal(told.prompt, await jobPrompt(env, 'go on', 'P-1', 1));
    assertRules(told, block);

    await call(served, 'start', { workspace: 'app', ticket: 'P-2' });
    await turnsStarted(env, 3);
    assert.equal((await runCli(env, ['pause', 'app', 'P-2'])).code, 0);
    assert.equal((await runCli(env, ['resume', 'app', 'P-2'])).code, 0);
    await waitFor(served, 'P-2', 'awaiting_review', 1);
    const again = await opened();
    assert.equal(again.prompt, await jobPrompt(env, firstPrompt('P-2', []), 'P-2', 1));
    assert.ok(again.prompt.startsWith('/implement .software-factory/P-2.md\n\nRules from the Software Factory:'), again.prompt);
    assertRules(again, block);

    // Restart collects the rules again, at the new job's base commit.
    assert.equal((await runCli(env, ['abort', 'app', 'P-2'])).code, 0);
    await writeFile(join(env.config, 'rules', 'global.md'), 'Global rule.\n');
    assert.equal((await runCli(env, ['restart', 'app', 'P-2'])).code, 0);
    await waitFor(served, 'P-2', 'awaiting_review', 1);
    const restarted = await opened();
    assert.ok(restarted.prompt.startsWith('/implement .software-factory/P-2.md\n\nRules from the Software Factory:'), restarted.prompt);
    assertRules(restarted, block.replace('</rules>', '\n### global: rules/global.md\n\nGlobal rule.\n</rules>'));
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

    // The Task may not change the routing of a workflow claim.
    await put('overrides: simplify:enabled=false');
    const badRouting = await runCli(env, ['restart', 'app', 'R-7']);
    assert.equal(badRouting.code, 1);
    assert.match(badRouting.stderr, /^sf: A workflow claim runs the workspace's routing; the Task changes simplify:enabled \(only model, effort and skills overrides are allowed\)\.$/m);
    await unchanged();

    await put('overrides: fix:effort=high');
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
    assert.deepEqual([snapshotStep(second, 'implement').model, snapshotStep(second, 'fix').effort], ['claude-opus-4-1', 'high']);
    assert.deepEqual([snapshotStep(first, 'implement').model, snapshotStep(first, 'fix').effort], [null, undefined]);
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

test('Resume keeps the snapshot frozen at the claim through Task and overlay edits; without the snapshot it stops the job (workflow_recovery_invalid) and makes none', async () => {
  const env = await newEnv('resume-snapshot');
  const repo = await newRepo(env, 'resume-snapshot-repo', false);
  const jobs = new JobStore(env.state);
  await putTask(env, repo, 'R-9', 'Resume');
  await script(env, [
    { delayMs: LONG, write: { 'never.txt': 'x\n' } },
    { write: { 'b.txt': 'b\n' } },
  ]);
  const live = join(env.state, 'jobs', 'app', 'R-9', SNAPSHOT);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'R-9' });
    await turnsStarted(env, 1);
    const first = await readFile(live);
    // Paused in a turn, then the Task and the overlay change: Resume keeps the bytes.
    assert.equal((await runCli(env, ['pause', 'app', 'R-9'])).code, 0);
    await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, 'R-9', task('R-9', 'Resume').replace('---\n', '---\noverrides: simplify:enabled=false\n'), jobs);
    // The overlay changed through the dashboard editor's Save.
    await saveWorkflowOverlay('app', 'schema_version: 1\nextends: classic\nsteps:\n  implement: {model: claude-opus-4-1}\n', null, editorService(env));
    const resumed = await runCli(env, ['resume', 'app', 'R-9']);
    assert.equal(resumed.code, 0, resumed.stderr);
    await waitFor(served, 'R-9', 'awaiting_review', 1);
    assert.deepEqual(await readFile(live), first);

    // Paused again and the snapshot gone: nothing proves what the claim runs, so nothing goes on.
    assert.equal((await runCli(env, ['pause', 'app', 'R-9'])).code, 0);
    await rm(live);
    const without = await runCli(env, ['resume', 'app', 'R-9']);
    assert.equal(without.code, 1, without.stdout);
    assert.match(without.stderr, /Workflow recovery data is missing or invalid\./);
    const held = (await jobs.read('app', 'R-9'))!;
    assert.deepEqual([held.state, held.error?.code, held.iteration], ['needs_human', 'workflow_recovery_invalid', 1]);
    assert.equal((await fakeLog(env)).length, 1);
    assert.equal(await exists(live), false);
  } finally {
    await stop(served);
  }
});
