// A change the user asks for in a finished job, beside workflow-change-request.test.ts: the runner killed
// during Ask for changes, once the checkout's snapshot is saved, which sf serve's start picks up alone;
// what the user changes in the checkout or the worktree meanwhile; a worktree the hand-over left behind, for
// Take it back too; and an Ask for changes that cannot be finished. Kept apart so each file stays within the
// test runner's time per file.
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { tryLock } from '../src/pid-lock.js';
import { lockPath } from '../src/runner.js';
import type { ContinuationRecord } from '../src/workflow-checkpoint-schema.js';
import { assertEntry, assertToldOnce, type At, atOf, BRANCH, checkpointOf, finished, fired, held, jobOf, killedAfter, onMain, type Options, ownGit, PARALLEL, pickedUp, PREPARED, reach, release, restart, runnerGone, say, started, T, TIMEOUT, told, turn, type World } from './support/change-request-world.js';
import { eventsOf, exists, until, worktreeOf } from './support/gate.js';
import { fakeLog, git, runCli, serve, stop, waitFor } from './support/harness.js';

describe('a change whose runner is killed', PARALLEL, () => {
  // The user's work in a handed-over checkout: an edit of the job's file, a new file and, with commit, a
  // commit of their own; each file with its content.
  const userEdits = async (w: World, commit: boolean): Promise<Record<string, string>> => {
    if (commit) {
      await writeFile(join(w.repo, 'mine.txt'), 'committed\n');
      git(w.repo, 'add', 'mine.txt');
      git(w.repo, 'commit', '-q', '-m', 'mine', '--', 'mine.txt');
    }
    await writeFile(join(w.repo, 'README.md'), 'hello edited\n');
    await writeFile(join(w.repo, 'notes.txt'), 'edited\n');
    return { 'README.md': 'hello edited\n', 'notes.txt': 'edited\n', ...(commit ? { 'mine.txt': 'committed\n' } : {}) };
  };
  // A message whose Ask for changes loses its runner once, right after the Git command that the shell
  // pattern matches, or right before it; sf serve stopped then. more: further lines of that git.
  const askCut = async (w: World, pattern: string, when: 'after' | 'before' = 'after', more = ''): Promise<void> => {
    const cut = join(w.env.home, 'cut');
    await restart(w, await ownGit(w, `${more}case "$*" in ${pattern}) if [ ! -e '${cut}' ]; then ${when === 'after' ? '"$real" "$@"; ' : ''}touch '${cut}'; kill -9 $PPID; exit 0; fi;; esac`));
    await say(w, 'Name the reader.');
    assert.ok(await exists(cut), 'the runner was killed');
    await stop(w.served);
    assert.equal((await jobOf(w)).handover?.step, 'asking');
  };
  // sf serve started, then the message sent (sentOnce).
  const carriedOut = async (w: World, at: At, edits: Record<string, string>): Promise<void> => {
    w.served = await serve(w.env);
    await sentOnce(w, at, edits);
  };
  // The message sent once, on the saved edits in the worktree at the base, and the job handed over again
  // with them (the turn itself changes the README).
  const sentOnce = async (w: World, at: At, edits: Record<string, string>): Promise<void> => {
    const worktree = worktreeOf(w.env, T);
    await started(w, 'fix');
    assert.deepEqual(await Promise.all(Object.keys(edits).map((file) => readFile(join(worktree, file), 'utf8'))), Object.values(edits));
    assert.deepEqual([git(worktree, 'rev-parse', 'HEAD').trim(), git(worktree, 'symbolic-ref', '--short', 'HEAD').trim()], [at.job.handover!.base, BRANCH]);
    await release(w, 'fix');
    await reach(w, 'handed_over', 2);
    await assertEntry(w, at, false);
    await assertToldOnce(w, 1);
    assert.equal((await fakeLog(w.env)).length, 4, 'the message\'s turn and the MR text\'s after the first delivery\'s two');
    const { prepared_commit: commit } = await jobOf(w);
    for (const [file, content] of Object.entries(edits).filter(([name]) => name !== 'README.md')) {
      assert.equal(git(w.repo, 'show', `${commit}:${file}`), content);
    }
  };
  const RESET = '*"reset -q --mixed"*';
  // Lines of the test's own git: once armed, the first Git command the shell pattern matches fails, once.
  const failsOnce = (w: World, pattern: string): string => `case "$*" in ${pattern}) if rm '${join(w.env.home, 'armed')}' 2>/dev/null; then echo 'fatal: failed by the test' >&2; exit 128; fi;; esac\n`;
  // A start of sf serve in which that command fails: the job stops, or stays, at ask_interrupted and sends
  // nothing, and the checkout's branch, its files and the saved ref are as they were.
  const stopsForFailedRead = async (w: World, at: At, command: string): Promise<void> => {
    const seen = (): string[] => [git(w.repo, 'symbolic-ref', '--short', 'HEAD'), git(w.repo, 'rev-parse', 'HEAD', `refs/factory/${T}-ask`), git(w.repo, 'status', '--porcelain'), git(w.repo, 'diff')];
    const was = seen();
    await writeFile(join(w.env.home, 'armed'), '');
    const log = await startedOnce(w);
    assert.equal(await exists(join(w.env.home, 'armed')), false, 'the read failed');
    assert.ok(log.includes(`git ${command} failed: fatal: failed by the test`), log);
    await assertInterrupted(w, at);
    assert.deepEqual(seen(), was);
  };
  // One start of sf serve until its pickup's runner ended, and stopped again; what the runner logged.
  const startedOnce = async (w: World): Promise<string> => {
    const log = (): Promise<string> => readFile(join(w.dir, 'runner.log'), 'utf8');
    const [before, { length }] = [await runnersEnded(w), await log()];
    w.served = await serve(w.env);
    await until('the pickup\'s runner to end', async () => (await runnersEnded(w)) > before);
    await stop(w.served);
    return (await log()).slice(length);
  };

  for (const [index, left] of ['as it was left', 'removed since'].entries()) {
    test(`during Ask for changes, right after the worktree was reset to the base below the user's own commit, the worktree ${left}: the commit and the edits reach the one turn`, TIMEOUT, async () => {
      const w = await finished(`change-kill-reset-${index}`, 'handed_over');
      try {
        const at = await atOf(w);
        const edits = await userEdits(w, true);
        await askCut(w, RESET);
        const { base } = at.job.handover!;
        const worktree = worktreeOf(w.env, T);
        assert.deepEqual([git(w.repo, 'rev-parse', BRANCH).trim(), await exists(worktree)], [base, true]);
        assert.notEqual(git(w.repo, 'rev-parse', `refs/factory/${T}-ask^`).trim(), base, 'the user\'s commit under the snapshot');
        if (index > 0) {
          git(w.repo, 'worktree', 'remove', '--force', worktree);
        }
        await carriedOut(w, at, edits);
      } finally {
        await stop(w.served);
      }
    });
  }

  for (const fails of [false, true]) {
    test(`during Ask for changes twice, the second time right after the checkout switched back with a newer snapshot${fails ? ', and the read of the ref that names it fails once: the job stops, and at the next start' : ':'} the file changed between them is in the worktree before the one turn`, TIMEOUT, async () => {
      const w = await finished(`change-kill-twice${fails ? '-unread' : ''}`, 'handed_over');
      try {
        const at = await atOf(w);
        const { mark, extra } = await killedAfter('write:handed_over');
        await restart(w, extra);
        await say(w, 'Name the reader.');
        assert.ok(await fired(mark), 'the runner was killed');
        await stop(w.served);
        const { snapshot } = (await jobOf(w)).handover!;
        await writeFile(join(w.repo, 'late.txt'), 'late\n');
        // The switch back made, the process that asked for it (the runner) is killed.
        const cut = join(w.env.home, 'switched');
        w.env.extra = { ...w.env.extra, ...await ownGit(w, `${failsOnce(w, `*"rev-parse --verify --quiet refs/factory/${T}-ask"`)}case "$*" in *switch*main*) if [ ! -e '${cut}' ]; then "$real" "$@"; touch '${cut}'; kill -9 $PPID; exit 0; fi;; esac`) };
        w.served = await serve(w.env);
        await until('the second cut', () => exists(cut));
        await until('the killed runner to be gone', async () => {
          const taken = await tryLock(lockPath(w.dir));
          if (!('held' in taken)) return false;
          await taken.held.release();
          return true;
        });
        assert.deepEqual([git(w.repo, 'symbolic-ref', '--short', 'HEAD').trim(), (await jobOf(w)).handover?.step, (await jobOf(w)).handover?.snapshot], ['main', 'asking', snapshot]);
        await stop(w.served);
        if (fails) {
          assert.notEqual(git(w.repo, 'rev-parse', `refs/factory/${T}-ask^{tree}`), git(w.repo, 'rev-parse', `${snapshot}^{tree}`), 'the record names an older snapshot');
          await stopsForFailedRead(w, at, 'rev-parse');
        }
        w.served = await serve(w.env);
        await started(w, 'fix');
        assert.equal(await readFile(join(worktreeOf(w.env, T), 'late.txt'), 'utf8'), 'late\n');
        await release(w, 'fix');
        await reach(w, 'handed_over', 2);
        await assertEntry(w, at, false);
        await assertToldOnce(w, 1);
      } finally {
        await stop(w.served);
      }
    });
  }

  // An Ask for changes that Git cannot finish: another process's lock on the checkout's index.
  const locked = async (name: string, turns: unknown[]): Promise<{ w: World; at: At; lock: string }> => {
    const w = await finished(name, 'handed_over', { turns });
    try {
      const at = await atOf(w);
      await writeFile(join(w.repo, 'notes.txt'), 'mine\n');
      const lock = join(w.repo, '.git', 'index.lock');
      await writeFile(lock, '');
      const said = await say(w, 'Keep my notes.');
      assert.equal(said.code, 1, said.stdout + said.stderr);
      assert.match(said.stderr, /Ask for changes failed after your checkout was saved as refs\/factory\/E-1-ask/);
      await runnerGone(w);
      return { w, at, lock };
    } catch (error) {
      await stop(w.served);
      throw error;
    }
  };
  // The job at that stop with its record, its message still owed; nothing sent, no pin.
  const assertInterrupted = async (w: World, at: At): Promise<string> => {
    const job = await jobOf(w);
    assert.deepEqual([job.state, job.error?.code, job.handover?.step, job.workflow_superseded], ['needs_human', 'ask_interrupted', 'asking', undefined]);
    const record: ContinuationRecord = (await checkpointOf(w)).continuations![`command:say:${at.checkpoint.position.attempt}`]!;
    assert.equal(record.continued_at, null);
    assert.ok((await readdir(join(w.dir, 'queue'))).includes(`.say-${record.input!.request_id}.json`));
    assert.equal((await fakeLog(w.env)).length, 2, 'no turn');
    return readFile(join(w.dir, 'job.json'), 'utf8');
  };
  const runnersEnded = async (w: World): Promise<number> => (await readFile(join(w.dir, 'runner.log'), 'utf8')).split(' ended\n').length;

  // Two starts of sf serve that cannot finish the Ask for changes: the job at that stop, whose message has
  // every one of the texts; the checkout's branch and the saved ref as they were.
  const stopsTwice = async (w: World, at: At, texts: string[]): Promise<void> => {
    const refs = (): string[] => [git(w.repo, 'symbolic-ref', '--short', 'HEAD'), git(w.repo, 'rev-parse', 'HEAD', `refs/factory/${T}-ask`)];
    const was = refs();
    for (const start of ['the first start', 'the second start']) {
      await startedOnce(w);
      await assertInterrupted(w, at);
      const { error } = await jobOf(w);
      assert.ok(texts.every((text) => error!.message.includes(text)), error!.message);
      assert.deepEqual(refs(), was, start);
    }
  };
  // A file made in the checkout since: named at the stop and left there; stashed, the message goes on
  // without it, and the stash still holds it.
  const stopsForNewFile = async (w: World, at: At, edits: Record<string, string>): Promise<void> => {
    await writeFile(join(w.repo, 'later.txt'), 'later\n');
    await stopsTwice(w, at, ['later.txt', 'git stash']);
    assert.equal(await readFile(join(w.repo, 'later.txt'), 'utf8'), 'later\n');
    git(w.repo, 'stash', 'push', '-q', '-u');
    await carriedOut(w, at, edits);
    assert.equal(git(w.repo, 'show', 'stash@{0}^3:later.txt'), 'later\n');
  };

  const SWITCH_BACK = '*"switch -q --discard-changes"*';
  const backOnBranch = [
    { at: 'the checkout switched back', pattern: SWITCH_BACK },
    { at: 'the branch moved to the snapshot', pattern: `*"update-ref refs/heads/${BRANCH} "*` },
    { at: 'the worktree was reset (and then removed)', pattern: RESET },
  ];
  for (const [index, { at: when, pattern }] of backOnBranch.entries()) {
    for (const commit of [false, true]) {
      for (const change of [false, true]) {
        test(`during Ask for changes, right after ${when}, ${commit ? 'with' : 'without'} a commit of the user's, and the checkout on the branch again ${change ? 'with a new file: the job stops and names it; stashed, the saved edits reach the one turn' : 'without a further change: the saved edits reach the one turn'}`, TIMEOUT, async () => {
          const w = await finished(`change-back-${index}-${commit ? 'commit' : 'plain'}-${change ? 'file' : 'same'}`, 'handed_over');
          try {
            const at = await atOf(w);
            const edits = await userEdits(w, commit);
            await askCut(w, pattern);
            const worktree = worktreeOf(w.env, T);
            assert.deepEqual([git(w.repo, 'symbolic-ref', '--short', 'HEAD').trim(), await exists(worktree)], ['main', pattern === RESET]);
            if (pattern === RESET) {
              git(w.repo, 'worktree', 'remove', '--force', worktree);
            }
            git(w.repo, 'switch', '-q', BRANCH);
            await (change ? stopsForNewFile(w, at, edits) : carriedOut(w, at, edits));
          } finally {
            await stop(w.served);
          }
        });
      }
    }
  }

  for (const later of ['no further change', 'a new file', 'a new commit'] as const) {
    test(`during Ask for changes, after the saved commit was marked and before the switch back, then ${later}: ${later === 'no further change' ? 'the next start goes on' : 'the job stops and names it; once it is kept elsewhere, the saved edits reach the one turn'}`, TIMEOUT, async () => {
      const w = await finished(`change-marked-${later.split(' ').at(-1)}`, 'handed_over');
      try {
        const at = await atOf(w);
        const edits = await userEdits(w, false);
        await askCut(w, SWITCH_BACK, 'before');
        assert.deepEqual([git(w.repo, 'symbolic-ref', '--short', 'HEAD').trim(), git(w.repo, 'log', '-1', '--format=%s', `refs/factory/${T}-ask`).trim()], [BRANCH, `${T}: your checkout at Ask for changes, given back`]);
        if (later === 'a new file') {
          await stopsForNewFile(w, at, edits);
        } else if (later === 'a new commit') {
          const tip = git(w.repo, 'rev-parse', 'HEAD').trim();
          await writeFile(join(w.repo, 'later.txt'), 'later\n');
          git(w.repo, 'add', 'later.txt');
          git(w.repo, 'commit', '-q', '-m', 'later', '--', 'later.txt');
          const way = `git reset --keep ${tip.slice(0, 12)}`;
          await stopsTwice(w, at, [git(w.repo, 'rev-parse', 'HEAD').slice(0, 12), way]);
          // The way on that the message names.
          git(w.repo, 'branch', 'own');
          git(w.repo, ...way.split(' ').slice(1));
          await carriedOut(w, at, edits);
          assert.equal(git(w.repo, 'show', 'own:later.txt'), 'later\n');
        } else {
          await carriedOut(w, at, edits);
        }
      } finally {
        await stop(w.served);
      }
    });
  }

  // Changes the user makes while the saved commit is marked, after its files were read: no runner is killed.
  const whileMarked: Array<{ what: string; lines: (w: World) => string; named: (w: World) => string[]; keep: (w: World) => void; kept: (w: World) => string }> = [
    {
      what: 'a tracked file is edited', lines: (w) => `echo 'hello later' > '${join(w.repo, 'README.md')}'`, named: () => ['README.md', 'git stash'],
      keep: (w) => void git(w.repo, 'stash', 'push', '-q'), kept: (w) => git(w.repo, 'show', 'stash@{0}:README.md'),
    },
    {
      what: 'a commit is made', lines: (w) => `echo 'hello later' > '${join(w.repo, 'later.txt')}'; "$real" add later.txt; "$real" -c user.name=t -c user.email=t@example.invalid commit -q -m later -- later.txt`,
      named: (w) => [git(w.repo, 'rev-parse', 'HEAD').slice(0, 12), 'git reset --keep'],
      keep: (w) => {
        git(w.repo, 'branch', 'own');
        git(w.repo, 'reset', '-q', '--keep', 'HEAD^');
      },
      kept: (w) => git(w.repo, 'show', 'own:later.txt'),
    },
  ];
  for (const { what, lines, named, keep, kept } of whileMarked) {
    test(`during Ask for changes, ${what} as the saved commit is marked: nothing is switched, the job stops and names it; once it is kept elsewhere, the saved edits reach the one turn`, TIMEOUT, async () => {
      const w = await finished(`change-while-marked-${what.split(' ')[1]}`, 'handed_over');
      try {
        const at = await atOf(w);
        const edits = await userEdits(w, false);
        const once = join(w.env.home, 'once');
        await restart(w, await ownGit(w, `case "$*" in *"update-ref refs/factory/${T}-ask "*) case "$("$real" log -1 --format=%s "\${*##* }")" in *', given back') if [ ! -e '${once}' ]; then touch '${once}'; ${lines(w)}; fi;; esac;; esac`));
        const said = await say(w, 'Name the reader.');
        assert.equal(said.code, 1, said.stdout + said.stderr);
        await runnerGone(w);
        await stop(w.served);
        assert.ok(await exists(once), 'the change was made');
        assert.equal(git(w.repo, 'symbolic-ref', '--short', 'HEAD').trim(), BRANCH);
        await assertInterrupted(w, at);
        await stopsTwice(w, at, named(w));
        keep(w);
        await carriedOut(w, at, edits);
        assert.equal(kept(w), 'hello later\n');
      } finally {
        await stop(w.served);
      }
    });
  }

  test('during Ask for changes, new files edited after the switch back, while the factory removes an earlier one from the checkout, the folder of one replaced by a link to the same file elsewhere: each edited one and the file elsewhere stay and are reported, the others go, and the saved edits reach the one turn', TIMEOUT, async () => {
    const w = await finished('change-while-removed', 'handed_over');
    try {
      const at = await atOf(w);
      const edits = { 'README.md': 'hello edited\n', 'a.txt': 'a\n', 'empty.txt': '', 'locked.txt': 'locked\n', 'notes*.txt': 'notes\n', 'notes-later.txt': 'edited\n', 'pages/one.txt': 'page one\n' };
      const pages = join(w.repo, 'pages');
      const elsewhere = join(w.env.home, 'pages');
      await mkdir(pages);
      for (const [file, content] of Object.entries(edits)) {
        await writeFile(join(w.repo, file), content);
      }
      await symlink('a.txt', join(w.repo, 'link'));
      await symlink('a.txt', join(w.repo, 'link-later'));
      // The user's edits at the moment the first of the files is removed.
      const file = join(w.env.home, 'while-removed.mjs');
      await writeFile(file, `import { chmodSync, promises, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const { rm } = promises;
promises.rm = async (path, options) => {
  if (path === ${JSON.stringify(join(w.repo, 'a.txt'))}) {
    writeFileSync(${JSON.stringify(join(w.repo, 'notes-later.txt'))}, 'later\\n');
    unlinkSync(${JSON.stringify(join(w.repo, 'link-later'))});
    symlinkSync('README.md', ${JSON.stringify(join(w.repo, 'link-later'))});
    chmodSync(${JSON.stringify(join(w.repo, 'locked.txt'))}, 0);
    renameSync(${JSON.stringify(pages)}, ${JSON.stringify(elsewhere)});
    symlinkSync(${JSON.stringify(elsewhere)}, ${JSON.stringify(pages)});
  }
  return rm(path, options);
};
syncBuiltinESMExports();
`);
      await restart(w, { NODE_OPTIONS: `--import=${pathToFileURL(file).href}` });
      await told(w, 'Name the reader.');
      await started(w, 'fix');
      assert.equal(git(w.repo, 'symbolic-ref', '--short', 'HEAD').trim(), 'main');
      assert.deepEqual(git(w.repo, 'ls-files', '-z', '--others', '--exclude-standard').split('\0').filter((path) => path !== ''), ['link-later', 'locked.txt', 'notes-later.txt', 'pages']);
      assert.deepEqual([await readFile(join(w.repo, 'notes-later.txt'), 'utf8'), await readlink(join(w.repo, 'link-later'))], ['later\n', 'README.md']);
      assert.deepEqual([await readlink(pages), await readFile(join(elsewhere, 'one.txt'), 'utf8')], [elsewhere, 'page one\n']);
      assert.ok(JSON.stringify(await eventsOf(w.env, T)).includes('left these files in your checkout, changed after the snapshot: link-later, locked.txt, notes-later.txt, pages/one.txt.'), 'reported');
      const worktree = worktreeOf(w.env, T);
      assert.deepEqual([await readlink(join(worktree, 'link')), await readlink(join(worktree, 'link-later'))], ['a.txt', 'a.txt']);
      // Moved and removed by the user: they would be in the way of the next hand-over.
      await rename(join(w.repo, 'notes-later.txt'), join(w.env.home, 'notes-later.txt'));
      for (const left of ['link-later', 'locked.txt', 'pages']) {
        await rm(join(w.repo, left));
      }
      await sentOnce(w, at, edits);
    } finally {
      await stop(w.served);
    }
  });

  test('during Ask for changes, right after the checkout switched back, then a new folder of the user\'s moved away with a link to it in its place: the link stays and is reported, and the saved edits reach the one turn', TIMEOUT, async () => {
    const w = await finished('change-folder-linked', 'handed_over');
    try {
      const at = await atOf(w);
      const folder = join(w.repo, 'pages');
      await mkdir(folder);
      await writeFile(join(folder, 'one.txt'), 'page one\n');
      await askCut(w, SWITCH_BACK);
      const elsewhere = join(w.env.home, 'pages');
      await rename(folder, elsewhere);
      await symlink(elsewhere, folder);
      w.served = await serve(w.env);
      await started(w, 'fix');
      assert.deepEqual([await readlink(folder), await readFile(join(elsewhere, 'one.txt'), 'utf8')], [elsewhere, 'page one\n']);
      assert.ok(JSON.stringify(await eventsOf(w.env, T)).includes('left these files in your checkout, changed after the snapshot: pages.'), 'reported');
      // Removed by the user: it would be in the way of the next hand-over.
      await rm(folder);
      await sentOnce(w, at, { 'pages/one.txt': 'page one\n' });
    } finally {
      await stop(w.served);
    }
  });

  // A message whose runner is killed right after Ask for changes wrote its record: the switch back is still to come.
  const recordCut = async (w: World): Promise<void> => {
    const { mark, extra } = await killedAfter('write:handed_over');
    await restart(w, extra);
    await say(w, 'Name the reader.');
    assert.ok(await fired(mark), 'the runner was killed');
    await stop(w.served);
    assert.deepEqual([(await jobOf(w)).handover?.step, git(w.repo, 'log', '-1', '--format=%s', `refs/factory/${T}-ask`).trim()], ['asking', `${T}: your checkout at Ask for changes`]);
  };

  test('during Ask for changes, right after its record was written, then a commit of the user\'s on the branch and the checkout on another one: the job stops and names the commit; the checkout on the branch again, the commit and the edits reach the one turn', TIMEOUT, async () => {
    const w = await finished('change-commit-off-branch', 'handed_over');
    try {
      const at = await atOf(w);
      await recordCut(w);
      const edits = await userEdits(w, false);
      git(w.repo, 'add', '-A');
      git(w.repo, 'commit', '-q', '-m', 'mine');
      git(w.repo, 'switch', '-q', 'main');
      await stopsTwice(w, at, [git(w.repo, 'rev-parse', BRANCH).slice(0, 12), `Switch your checkout to ${BRANCH}`]);
      git(w.repo, 'switch', '-q', BRANCH);
      await carriedOut(w, at, edits);
    } finally {
      await stop(w.served);
    }
  });

  test('during Ask for changes, right after its record was written, then a merge that conflicts in the checkout: the job stops and names the merge; aborted, the edits reach the one turn without its conflict markers', TIMEOUT, async () => {
    const w = await finished('change-merge-begun', 'handed_over');
    try {
      const at = await atOf(w);
      await recordCut(w);
      await writeFile(join(w.repo, 'README.md'), 'hello edited\n');
      git(w.repo, 'commit', '-q', '-m', 'mine', '--', 'README.md');
      const side = join(w.env.home, 'side');
      git(w.repo, 'worktree', 'add', '-q', '-b', 'side', side, at.job.handover!.base);
      await writeFile(join(side, 'README.md'), 'hello side\n');
      git(side, 'commit', '-q', '-am', 'side');
      assert.throws(() => git(w.repo, 'merge', '-q', 'side'));
      await stopsTwice(w, at, ['a merge is in progress in your checkout']);
      git(w.repo, 'merge', '--abort');
      await carriedOut(w, at, { 'README.md': 'hello edited\n' });
    } finally {
      await stop(w.served);
    }
  });

  test('an untracked file of the user\'s from before the hand-over, staged since and edited again, is in the worktree before the turn: the switch back removes it from the checkout only once it is saved', TIMEOUT, async () => {
    const w = await finished('change-own-staged', 'handed_over');
    try {
      const at = await atOf(w);
      await stop(w.served);
      // As the hand-over records one: untracked in the checkout before it.
      await writeFile(join(w.repo, 'todo.txt'), 'todo\n');
      await w.jobs.write({ ...at.job, handover: { ...at.job.handover!, untracked: ['todo.txt'] } });
      git(w.repo, 'add', 'todo.txt');
      await writeFile(join(w.repo, 'todo.txt'), 'todo edited\n');
      w.served = await serve(w.env);
      await told(w, 'Keep my list.');
      await sentOnce(w, at, { 'todo.txt': 'todo edited\n' });
    } finally {
      await stop(w.served);
    }
  });

  for (const linked of [false, true]) {
    test(`during Ask for changes, right after the worktree was made${linked ? ' in a folder reached by a symbolic link' : ''}: a file edited in it stops the job, which names both, and the edit stays; the file missing, it is made again and the saved edits reach the one turn`, TIMEOUT, async () => {
      const w = await finished(`change-worktree-edited${linked ? '-linked' : ''}`, 'handed_over');
      try {
        const at = await atOf(w);
        const edits = await userEdits(w, false);
        if (linked) {
          // The folder of the worktrees moved since the hand-over, with a link in its place: Git lists the real path.
          await rename(join(w.env.state, 'worktrees'), join(w.env.home, 'elsewhere'));
          await symlink(join(w.env.home, 'elsewhere'), join(w.env.state, 'worktrees'));
        }
        await askCut(w, '*"worktree add"*');
        const worktree = worktreeOf(w.env, T);
        const file = join(worktree, 'notes.txt');
        await writeFile(file, 'edited in the worktree\n');
        await stopsTwice(w, at, [worktree, 'notes.txt']);
        assert.equal(await readFile(file, 'utf8'), 'edited in the worktree\n');
        await rm(file);
        if (linked) {
          // The next hand-over does not find a worktree behind a link: the job stays ready.
          w.served = await serve(w.env);
          await started(w, 'fix');
          assert.deepEqual(await Promise.all(Object.keys(edits).map((name) => readFile(join(worktree, name), 'utf8'))), Object.values(edits));
          await release(w, 'fix');
          await reach(w, 'ready_for_human_review', 2);
          await assertToldOnce(w, 1);
        } else {
          await carriedOut(w, at, edits);
        }
      } finally {
        await stop(w.served);
      }
    });
  }

  // The one folder that the job's worktree was moved aside to, which runner.log names.
  const movedAside = async (w: World, worktree: string): Promise<string> => {
    const [name, ...more] = (await readdir(dirname(worktree))).filter((each) => each.startsWith(`${T}.left-`));
    assert.ok(name !== undefined && more.length === 0, 'one folder moved aside');
    const aside = join(dirname(worktree), name);
    assert.ok((await readFile(join(w.dir, 'runner.log'), 'utf8')).includes(aside), 'runner.log names it');
    return aside;
  };

  // What the comparison of the worktree's files with the snapshot cannot see, and the file that has it;
  // ready: made so, or checked to be so, after the cut.
  const unseen: Array<{ what: string; file: string; prepare?: Options['prepare']; ready: (w: World) => Promise<void> }> = [
    {
      what: 'a new file in its Task directory that Git does not ignore', file: '.software-factory/mine.txt',
      ready: async (w) => {
        await writeFile(join(w.repo, '.git', 'info', 'exclude'), '');
        assert.throws(() => git(worktreeOf(w.env, T), 'check-ignore', '-q', '.software-factory/mine.txt'), 'not ignored');
      },
    },
    {
      what: 'an edit inside a submodule of main', file: 'lib/lib.txt',
      prepare: async (env, repo) => {
        const config = join(env.home, '.gitconfig');
        await writeFile(config, `${await readFile(config, 'utf8')}[protocol "file"]\n\tallow = always\n`);
        const lib = join(env.home, 'lib');
        git(env.home, 'init', '-q', '-b', 'main', lib);
        await writeFile(join(lib, 'lib.txt'), 'of lib\n');
        git(lib, 'add', '.');
        git(lib, 'commit', '-q', '-m', 'lib');
        git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'lib');
        git(repo, 'commit', '-q', '-m', 'lib');
      },
      ready: async (w) => assert.equal(await readFile(join(worktreeOf(w.env, T), 'lib', 'lib.txt'), 'utf8'), 'of lib\n', 'the submodule is initialized'),
    },
  ];
  unseen.forEach(({ what, file, prepare, ready }, index) => {
    test(`during Ask for changes, right after the worktree was reset, then a file of the snapshot missing from it and ${what}: it is moved aside whole and made again, the saved edits reach the one turn, and the folder moved aside, which runner.log names, still has it`, TIMEOUT, async () => {
      const w = await finished(`change-aside-${index}`, 'handed_over', { prepare });
      try {
        const at = await atOf(w);
        const edits = await userEdits(w, false);
        await askCut(w, RESET);
        const worktree = worktreeOf(w.env, T);
        await ready(w);
        await rm(join(worktree, 'notes.txt'));
        await mkdir(dirname(join(worktree, file)), { recursive: true });
        await writeFile(join(worktree, file), 'mine alone\n');
        await carriedOut(w, at, edits);
        assert.equal(await readFile(join(await movedAside(w, worktree), file), 'utf8'), 'mine alone\n');
        assert.ok(!git(w.repo, 'worktree', 'list', '--porcelain').includes('.left-'), 'no worktree of Git');
      } finally {
        await stop(w.served);
      }
    });
  });

  test('a file edited in the worktree right after it was made, and the next start\'s list of the worktrees fails once: the job stops and the edit stays; the start after it refuses for the edit; the file missing, the saved edits reach the one turn', TIMEOUT, async () => {
    const w = await finished('change-unread-worktrees', 'handed_over');
    try {
      const at = await atOf(w);
      const edits = await userEdits(w, false);
      await askCut(w, '*"worktree add"*', 'after', failsOnce(w, '*"worktree list --porcelain -z"'));
      const file = join(worktreeOf(w.env, T), 'notes.txt');
      await writeFile(file, 'edited in the worktree\n');
      await stopsForFailedRead(w, at, 'worktree');
      assert.equal(await readFile(file, 'utf8'), 'edited in the worktree\n');
      assert.match(await startedOnce(w), /has changes that are saved nowhere\. Move these files out of it: notes\.txt/);
      await assertInterrupted(w, at);
      assert.equal(await readFile(file, 'utf8'), 'edited in the worktree\n');
      await rm(file);
      await carriedOut(w, at, edits);
    } finally {
      await stop(w.served);
    }
  });

  test('the worktree\'s folder gone right after it was reset, and the next start\'s list of the worktrees fails once: the job stops, nothing is made or moved and no message is sent; the start after it makes the worktree again, and the edits reach the one turn', TIMEOUT, async () => {
    const w = await finished('change-unread-folder-gone', 'handed_over');
    try {
      const at = await atOf(w);
      const edits = await userEdits(w, false);
      await askCut(w, RESET, 'after', failsOnce(w, '*"worktree list --porcelain"*'));
      const worktree = worktreeOf(w.env, T);
      await rm(worktree, { recursive: true });
      const made = (): string[] => [git(w.repo, 'rev-parse', BRANCH), git(w.repo, 'worktree', 'list', '--porcelain')];
      const was = made();
      await stopsForFailedRead(w, at, 'worktree');
      assert.deepEqual([await exists(worktree), made()], [false, was]);
      await carriedOut(w, at, edits);
    } finally {
      await stop(w.served);
    }
  });

  test('the checkout back on the branch with a new edit of a tracked file, and the next start\'s first read of its branch fails once: the job stops and the edit stays; the start after it refuses for the edit; stashed, the saved edits reach the one turn', TIMEOUT, async () => {
    const w = await finished('change-unread-branch', 'handed_over');
    try {
      const at = await atOf(w);
      const edits = await userEdits(w, false);
      await askCut(w, SWITCH_BACK, 'after', failsOnce(w, '*"symbolic-ref -q HEAD"'));
      git(w.repo, 'switch', '-q', BRANCH);
      const file = join(w.repo, 'README.md');
      await writeFile(file, 'hello later\n');
      await stopsForFailedRead(w, at, 'symbolic-ref');
      assert.equal(await readFile(file, 'utf8'), 'hello later\n');
      assert.match(await startedOnce(w), /has changes made after it was saved\. .*: README\.md/);
      await assertInterrupted(w, at);
      assert.equal(await readFile(file, 'utf8'), 'hello later\n');
      git(w.repo, 'stash', 'push', '-q');
      await carriedOut(w, at, edits);
      assert.equal(git(w.repo, 'show', 'stash@{0}:README.md'), 'hello later\n');
    } finally {
      await stop(w.served);
    }
  });

  // The job's worktree as a removal that failed at the hand-over leaves it: detached at the job's commit,
  // its path still the job's. sf serve started again with these variables.
  const leftBehind = async (w: World, at: At, extra: Record<string, string> = {}): Promise<string> => {
    await stop(w.served);
    const worktree = worktreeOf(w.env, T);
    git(w.repo, 'worktree', 'add', '-q', '--detach', worktree, at.job.handover!.saved);
    await w.jobs.write({ ...at.job, worktree });
    await restart(w, extra);
    return worktree;
  };

  for (const fails of [false, true]) {
    test(`a worktree with the job's commit that the hand-over left behind: the first Ask for changes moves it aside and makes it again${fails ? ', also when the prune after the move fails once' : ''}, runner.log names the folder, and the edits reach the one turn`, TIMEOUT, async () => {
      const w = await finished(`change-worktree-left${fails ? '-unpruned' : ''}`, 'handed_over');
      try {
        const at = await atOf(w);
        const edits = await userEdits(w, false);
        const worktree = await leftBehind(w, at, fails ? await ownGit(w, failsOnce(w, '*"worktree prune"*')) : {});
        const armed = join(w.env.home, 'armed');
        if (fails) {
          await writeFile(armed, '');
        }
        await told(w, 'Name the reader.');
        await sentOnce(w, at, edits);
        assert.equal(await exists(armed), false, 'the prune failed');
        assert.equal(await readFile(join(await movedAside(w, worktree), 'README.md'), 'utf8'), 'hello reader\n');
      } finally {
        await stop(w.served);
      }
    });
  }

  test('Take it back with a worktree that the hand-over left behind, and the list of the worktrees fails once: the worktree is made again, and the job is ready with the checkout off the branch', TIMEOUT, async () => {
    const w = await finished('takeback-unread-worktrees', 'handed_over');
    try {
      const at = await atOf(w);
      const worktree = await leftBehind(w, at, await ownGit(w, failsOnce(w, '*"worktree list --porcelain"*')));
      // Gone afterwards: the failed list was the one Take it back reads the worktree by.
      await writeFile(join(worktree, 'left.txt'), 'left\n');
      await writeFile(join(w.env.home, 'armed'), '');
      const taken = await runCli(w.env, ['takeback', 'app', T]);
      assert.equal(taken.code, 0, taken.stdout + taken.stderr);
      assert.deepEqual([await exists(join(w.env.home, 'armed')), await exists(join(worktree, 'left.txt'))], [false, false]);
      const { state, handover, worktree: path, prepared_commit: commit } = await jobOf(w);
      assert.deepEqual([state, handover, path, commit], ['ready_for_human_review', undefined, worktree, at.job.handover!.saved]);
      assert.deepEqual([git(w.repo, 'symbolic-ref', '--short', 'HEAD').trim(), git(worktree, 'symbolic-ref', '--short', 'HEAD').trim(), git(worktree, 'rev-parse', 'HEAD').trim()], ['main', BRANCH, commit]);
    } finally {
      await stop(w.served);
    }
  });

  test('an Ask for changes that cannot be finished stops the job at ask_interrupted and sends nothing, after a restart of sf serve too; once it can be, the next start sends the message', TIMEOUT, async () => {
    const { w, at, lock } = await locked('change-locked', [turn('fix'), PREPARED]);
    try {
      const stopped = await assertInterrupted(w, at);
      const before = await runnersEnded(w);
      await restart(w);
      await until('the pickup\'s runner to end', async () => (await runnersEnded(w)) > before);
      assert.equal(await assertInterrupted(w, at), stopped);
      await rm(lock);
      await stop(w.served);
      await pickedUp(w, at);
      assert.equal(git(w.repo, 'show', `${(await jobOf(w)).prepared_commit}:notes.txt`), 'mine\n');
      assert.deepEqual([(await jobOf(w)).error, (await jobOf(w)).stalled_fixes], [undefined, 0]);
    } finally {
      await stop(w.served);
    }
  });

  test('files the snapshot leaves out, created after the record at paths the switch back would write (one ignored, one of the Task directory): the job stops at ask_interrupted, naming them, and nothing overwrites them; once they are moved the next start sends the message', TIMEOUT, async () => {
    const w = await finished('change-in-the-way', 'handed_over', { turns: [turn('fix'), PREPARED] });
    try {
      const at = await atOf(w);
      // main goes on meanwhile with two files the branch does not have.
      const files = ['secret.env', '.software-factory/E-9.md'];
      await onMain(w, async (main) => {
        await mkdir(join(main, '.software-factory'), { recursive: true });
        for (const file of files) {
          await writeFile(join(main, file), 'of main\n');
        }
        git(main, 'add', '-f', ...files);
      });
      const exclude = join(w.repo, '.git', 'info', 'exclude');
      await mkdir(join(w.repo, '.git', 'info'), { recursive: true });
      await writeFile(exclude, `${await readFile(exclude, 'utf8').catch(() => '')}\nsecret.env\n`);
      await writeFile(join(w.repo, 'notes.txt'), 'mine\n');
      const { mark, extra } = await killedAfter('write:handed_over');
      await restart(w, extra);
      await say(w, 'Keep my notes.');
      assert.ok(await fired(mark), 'the runner was killed');
      await stop(w.served);
      for (const file of files) {
        await writeFile(join(w.repo, file), 'mine alone\n');
      }
      for (const again of [false, true]) {
        await startedOnce(w);
        await assertInterrupted(w, at);
        const { error } = await jobOf(w);
        assert.ok(files.every((file) => error!.message.includes(file)), error!.message);
        assert.equal(git(w.repo, 'symbolic-ref', '--short', 'HEAD').trim(), BRANCH);
        assert.deepEqual(await Promise.all([...files, 'notes.txt'].map((file) => readFile(join(w.repo, file), 'utf8'))), ['mine alone\n', 'mine alone\n', 'mine\n'], again ? 'the second start' : 'the first start');
      }
      // Nor when the read of the branch the switch goes back to fails.
      w.env.extra = { ...w.env.extra, ...await ownGit(w, failsOnce(w, '*"rev-parse --verify --quiet refs/heads/main^{commit}"')) };
      await stopsForFailedRead(w, at, 'rev-parse');
      assert.deepEqual(await Promise.all(files.map((file) => readFile(join(w.repo, file), 'utf8'))), ['mine alone\n', 'mine alone\n']);
      for (const file of files) {
        await rm(join(w.repo, file));
      }
      await pickedUp(w, at);
      assert.equal(git(w.repo, 'show', `${(await jobOf(w)).prepared_commit}:notes.txt`), 'mine\n');
    } finally {
      await stop(w.served);
    }
  });

  test('another message at that stop is refused, the job as it was; once the change can be finished, the first message is sent, and one more goes into its turn while it works', TIMEOUT, async () => {
    const { w, at, lock } = await locked('change-locked-again', [{ ...held('fix'), messagesBeforeResult: 1 }, PREPARED]);
    try {
      const stopped = await assertInterrupted(w, at);
      const refused = await say(w, 'Name the reader.');
      assert.equal(refused.code, 1, refused.stdout + refused.stderr);
      assert.match(refused.stderr, /A command of this job is not carried out yet/);
      await runnerGone(w);
      assert.equal(await assertInterrupted(w, at), stopped);
      await rm(lock);
      const second = await say(w, 'Name the reader too.');
      assert.equal(second.code, 0, second.stdout + second.stderr);
      assert.match(second.stdout, /state: working[\s\S]*queued: false/);
      await started(w, 'fix');
      await release(w, 'fix');
      await waitFor(w.served, T, 'handed_over');
      await runnerGone(w);
      const [first, told, ...others] = (await eventsOf(w.env, T)).filter((event) => event.say !== undefined);
      assert.match(String(first!.prompt), /Keep my notes\./);
      assert.deepEqual([told!.prompt, told!.by, told!.attempt, others], ['Name the reader too.', 'user', first!.attempt, []]);
      assert.equal((await jobOf(w)).workflow_superseded, undefined);
      assert.equal(git(w.repo, 'show', `${(await jobOf(w)).prepared_commit}:notes.txt`), 'mine\n');
    } finally {
      await stop(w.served);
    }
  });
});
