// The delivery's design proof (src/execution/workflow-design-proof.ts) and the commits: one made or
// amended by hand while the factory commits, rebases, moves, saves or hands over the reviewed change,
// and a runner killed at each of those moments. Only the exact commit of the reviewed tree is delivered.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { ownCommits } from '../src/execution/delivery-effects.js';
import { provedMove } from '../src/execution/workflow-design-proof.js';
import type { Job } from '../src/jobs.js';
import { commitAndRebase, continueRebase, rebaseOnto } from '../src/mr.js';
import { loadRegistry, saveRegistry } from '../src/registry.js';
import { fakeBwrapBin, git, runCli, serve, stop, temp } from './support/harness.js';
import { act } from './support/dashboard-client.js';
import { mrText, mrTurn } from './support/handoff.js';
import { asRunner } from './support/triage-world.js';
import { AGAIN, assertHeld, checkpointIn, type Claim, claim, exists, landBase, PASSED, preload, proofs, restartsOver, sayMerged, treeWith, until, upstream } from './support/design-proof.js';

describe('the delivery\'s design proof: commits made or amended by hand, and cuts around them', { concurrency: 4 }, () => {
// How the factory's commit is amended by hand after a crash: not at all, with a message of its own, or
// with everything a commit says of itself kept but its author.
const AMENDS: [string, string[] | undefined][] = [['', undefined], ['with another message', ['-m', 'by hand']], ['with the same message, tree and parent, by another author', ['--no-edit', '--author=By Hand <hand@example.invalid>']]];
for (const rebased of [false, true]) for (const [index, [how, amend]] of AMENDS.entries()) test(`a runner killed right after its commit${rebased ? ' was rebased onto the target' : ''}, before it was bound: a Retry ${amend === undefined ? `knows it as the factory's and ${rebased ? 'holds its other tree, and a Restart delivers' : 'delivers'}` : `refuses the commit amended by hand ${how}, and leaves it`}`, async () => {
  const mark = join(await mkdtemp(join(temp, 'cut-')), 'fired');
  const at = await claim(`proof-cut-commit-${rebased}-${index}`, 'P-30', [PASSED, PASSED], {
    hold: true, turns: [mrTurn('P-30'), ...AGAIN('P-30')], gates: 2,
    extra: { NODE_OPTIONS: `--import=${new URL('./support/fault.js', import.meta.url).href}`, SF_TEST_FAULT: 'event:base_preparation', SF_TEST_FAULT_MARK: mark, SF_TEST_FAULT_MODE: 'kill' },
  });
  try {
    await until('the first turn', async () => exists(join(at.env.home, 'started-1')));
    if (rebased) await upstream(at, 'other.txt', 'more\n');
    await writeFile(join(at.env.home, 'go-1'), '');
    await until('the runner to die', () => exists(mark));
    await at.restart();
    const cut = await at.settled();
    const worktree = cut.worktree!;
    const { delivered_commit: delivered, branch_tip: tip } = await checkpointIn(at.dir);
    assert.deepEqual([cut.state, cut.error?.code, git(worktree, 'rev-parse', 'HEAD^').trim(), delivered, tip], ['needs_human', 'mr_serve_restarted', rebased ? git(at.origin, 'rev-parse', 'main').trim() : cut.base_commit, undefined, undefined]);
    const shape = (): string => git(worktree, 'show', '-s', '--format=%P %T %B', 'HEAD');
    const [made, before] = [git(worktree, 'rev-parse', 'HEAD').trim(), shape()];
    if (amend !== undefined) git(worktree, 'commit', '-q', '--amend', ...amend);
    const head = git(worktree, 'rev-parse', 'HEAD').trim();
    assert.deepEqual([head === made, shape() === before], [amend === undefined, index !== 1]);
    const retried = await runCli(at.env, ['retry', 'app', 'P-30']);
    assert.equal(retried.code, 0, retried.stderr);
    const job = await at.settled();
    if (amend !== undefined) {
      await assertHeld(at, /^The worktree is not on .* at a commit the factory left there/);
      assert.deepEqual([git(worktree, 'rev-parse', 'HEAD').trim(), git(worktree, 'status', '--porcelain')], [head, '']);
      return;
    }
    if (rebased) {
      await assertHeld(at, /^The worktree is not the tree the design review of iteration 1 passed\. /); // it holds the target's changes too
      assert.equal(git(worktree, 'rev-parse', 'HEAD').trim(), made);
      await restartsOver(at);
      return;
    }
    assert.deepEqual([job.state, job.error, (await checkpointIn(at.dir)).delivered_commit?.oid], ['ready_for_human_review', undefined, job.prepared_commit]);
  } finally {
    await stop(at.served);
  }
});

// A commit of the user's on the job's branch at the hold: left where it is, of no name in the checkpoint
// (which may know one the factory left there before, last), and refused by a Restart.
async function assertUsersKept(at: Claim, held: Job, shape: string, last?: string): Promise<void> {
  const worktree = held.worktree!;
  const head = git(worktree, 'rev-parse', 'HEAD').trim();
  const kept = async (): Promise<unknown[]> => {
    const { delivered_commit: delivered, branch_tip: tip } = await checkpointIn(at.dir);
    return [git(worktree, 'rev-parse', 'HEAD').trim(), git(worktree, 'show', '-s', '--format=%an %s', 'HEAD').trim(), git(worktree, 'symbolic-ref', 'HEAD').trim(), git(worktree, 'status', '--porcelain'), delivered, tip];
  };
  assert.deepEqual(await kept(), [head, shape, `refs/heads/${held.branch}`, '', undefined, last]);
  assert.equal((await readFile(join(at.dir, 'own-commits'), 'utf8')).includes(head), false);
  const refused = await runCli(at.env, ['restart', 'app', at.ticket]);
  assert.equal(refused.code, 1, refused.stdout);
  assert.match(refused.stderr, /has \d+ commit\(s\) beyond the base/);
  assert.deepEqual(await kept(), [head, shape, `refs/heads/${held.branch}`, '', undefined, last]);
}

test('the staged change committed by hand while the factory signs its own commit: the branch is not moved, and the user\'s commit is left there and never known as the factory\'s', async () => {
  const at = await claim('proof-race-sign', 'P-35', [PASSED], { hold: true });
  try {
    await until('the first turn', async () => exists(join(at.env.home, 'started-1')));
    const gpg = join(at.env.home, 'gpg');
    const mark = join(at.env.home, 'signed');
    await writeFile(gpg, `#!/bin/sh\ncat > /dev/null\nif [ ! -e '${mark}' ]; then\n  touch '${mark}'\n  unset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE\n  git -c user.name=Hand -c user.email=hand@example.invalid -c commit.gpgSign=false commit -q -m 'by hand' >&2\nfi\necho "[GNUPG:] SIG_CREATED D" >&2\necho "-----BEGIN PGP SIGNATURE-----"\necho "-----END PGP SIGNATURE-----"\n`, { mode: 0o755 });
    git(at.repo, 'config', 'gpg.program', gpg);
    git(at.repo, 'config', 'commit.gpgSign', 'true');
    await writeFile(join(at.env.home, 'go-1'), '');
    await at.settled();
    const held = await assertHeld(at, /^The branch .* does not hold the commit the factory made of iteration 1, so the commit there was left as it is\. /);
    assert.equal((await readFile(join(at.dir, 'own-commits'), 'utf8')).trim().split('\n').length, 1, 'the factory\'s own was made, and recorded');
    await assertUsersKept(at, held, 'Hand by hand');
  } finally {
    await stop(at.served);
  }
});

// The sf processes' Git with something done by hand in the ticket's worktree, once armed, right before the
// first command whose arguments contain at, one on a temporary index left out: byHand is shell text, $GIT
// the real Git; a failure of it fails that command.
async function byHandAt(name: string, ticket: string, at: string, byHand: string): Promise<{ env: Record<string, string>; arm: () => Promise<void>; done: () => Promise<boolean> }> {
  const bin = await mkdtemp(join(temp, 'by-hand-'));
  const [armed, done] = [join(bin, 'armed'), join(bin, 'done')];
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  await writeFile(join(bin, 'git'), `#!/bin/sh
GIT='${real} -c user.name=Hand -c user.email=hand@example.invalid -c commit.gpgSign=false'
case " $* " in *'${at}'*)
  if [ -z "$GIT_INDEX_FILE" ] && mv '${armed}' '${done}' 2>/dev/null; then
    ( set -e; cd '${join(temp, name, 'state', 'worktrees', 'app', ticket)}'; unset GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_AUTHOR_DATE; ${byHand} ) >&2 || { echo 'failed by hand' >&2; exit 1; }
  fi;;
esac
exec '${real}' "$@"
`, { mode: 0o755 });
  return { env: { PATH: `${bin}:${fakeBwrapBin}:${process.env.PATH ?? ''}` }, arm: () => writeFile(armed, ''), done: () => exists(done) };
}
// The sf processes' Git with something done by hand in the factory's next rebase, once armed: between its pick and the
// rebase's own --exec, before anything reads the commit. By default that commit amended, its tree the same; byHand is
// shell text, $GIT the real Git.
const PICKED_AMENDS = '$GIT commit -q --amend --reset-author -m "by hand"';
// A commit put on the branch being rebased, which the worktree is off by then, over the one it holds.
const PICKED_ADVANCES = 'ref=$(cat "$($GIT rev-parse --git-path rebase-merge/head-name)") && $GIT update-ref "$ref" "$($GIT commit-tree "$ref^{tree}" -p "$ref" -m "by hand")"';
async function handAtPick(byHand = PICKED_AMENDS): Promise<{ env: Record<string, string>; arm: () => Promise<void>; done: () => Promise<boolean> }> {
  const bin = await mkdtemp(join(temp, 'picked-'));
  const [armed, done, hand] = [join(bin, 'armed'), join(bin, 'done'), join(bin, 'hand.sh')];
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  await writeFile(hand, `unset GIT_REFLOG_ACTION\nGIT='${real} -c user.name=Hand -c user.email=hand@example.invalid -c commit.gpgSign=false'\n${byHand} && touch '${done}'\n`);
  await writeFile(join(bin, 'git'), `#!/bin/sh
case " $* " in *' rebase '*' --exec '*)
  if [ -e '${armed}' ]; then
    n=$#; before=
    while [ "$n" -gt 0 ]; do
      arg=$1; shift
      [ "$before" != --exec ] || arg="sh '${hand}'; $arg"
      before=$arg; set -- "$@" "$arg"; n=$((n - 1))
    done
  fi;;
esac
exec '${real}' "$@"
`, { mode: 0o755 });
  return { env: { PATH: `${bin}:${fakeBwrapBin}:${process.env.PATH ?? ''}` }, arm: () => writeFile(armed, ''), done: () => exists(done) };
}
const HAND_AMENDS = '$GIT commit -q --amend --reset-author -m "by hand"';

test('the commit a rebase just picked, amended by hand before the factory recorded it, is never known as the factory\'s: it stays the branch\'s tip, and nothing is delivered', async () => {
  const hand = await handAtPick();
  const at = await claim('proof-race-pick', 'P-44', [PASSED], { hold: true, extra: hand.env });
  try {
    await until('the first turn', async () => exists(join(at.env.home, 'started-1')));
    await upstream(at, 'other.txt', 'more\n');
    await hand.arm();
    await writeFile(join(at.env.home, 'go-1'), '');
    await at.settled(1);
    assert.ok(await hand.done());
    const held = await assertHeld(at, /^The branch .* does not hold the commit the factory made of iteration 1/);
    const worktree = held.worktree!;
    const own = (await readFile(join(at.dir, 'own-commits'), 'utf8')).trim().split('\n');
    // The rebase's own commit is recorded, on the target and of the amended one's tree: made before it, and not at the branch.
    assert.deepEqual([own.length, git(worktree, 'rev-parse', `${own[1]}^{tree}`), git(worktree, 'rev-parse', `${own[1]}^`).trim()], [2, git(worktree, 'rev-parse', 'HEAD^{tree}'), git(at.origin, 'rev-parse', 'main').trim()]);
    await assertUsersKept(at, held, 'Hand by hand');
  } finally {
    await stop(at.served);
  }
});

test('the factory\'s commit amended by hand, its tree the same, as the abort of its rebase after a conflict ends: it is not taken back from the branch, a Retry holds the job over it, and it stays the branch\'s tip', async () => {
  const hand = await byHandAt('proof-race-back', 'P-50', ' rebase --quit ', HAND_AMENDS);
  const at = await claim('proof-race-back', 'P-50', [PASSED], { hold: true, extra: hand.env, first: { 'README.md': 'hello world\n' } });
  try {
    await until('the first turn', async () => exists(join(at.env.home, 'started-1')));
    await upstream(at, 'README.md', 'hello upstream\n');
    await hand.arm();
    await writeFile(join(at.env.home, 'go-1'), '');
    const job = await at.settled(1);
    assert.ok(await hand.done());
    const worktree = job.worktree!;
    const head = git(worktree, 'rev-parse', 'HEAD').trim();
    assert.deepEqual([job.state, job.error], ['needs_human', { code: 'mr_failed', message: `MR preparation failed inside the factory: ${job.branch} holds ${head.slice(0, 12)}, which is not the factory's commit of iteration 1, so it was left there` }]);
    // Of the reviewed tree on the base, as the factory's own: only its OID tells.
    assert.deepEqual([git(worktree, 'rev-parse', 'HEAD^{tree}').trim(), git(worktree, 'rev-parse', 'HEAD^').trim()], [(await at.jobs.readMeta('app', 'P-50', 1)).commit_tree, job.base_commit]);
    const retried = await runCli(at.env, ['retry', 'app', 'P-50']);
    assert.equal(retried.code, 0, retried.stderr);
    await until('the hold', async () => (await at.job()).error?.code === 'design_proof_required');
    await at.settled(1);
    const held = await assertHeld(at, /^The worktree is not on .* at a commit the factory left there/);
    const own = (await readFile(join(at.dir, 'own-commits'), 'utf8')).trim().split('\n');
    assert.deepEqual([git(worktree, 'rev-parse', 'HEAD').trim(), own.length], [head, 1]);
    await assertUsersKept(at, held, 'Hand by hand', own[0]); // the commit the stopped rebase left there
  } finally {
    await stop(at.served);
  }
});

test('a commit put on the branch by hand while the rebase has the worktree off it stays the branch\'s tip once that fails and is aborted, and nothing is delivered', async () => {
  const hand = await handAtPick(PICKED_ADVANCES);
  const at = await claim('proof-race-advanced', 'P-49', [PASSED], { hold: true, extra: hand.env });
  try {
    await until('the first turn', async () => exists(join(at.env.home, 'started-1')));
    await upstream(at, 'other.txt', 'more\n');
    await hand.arm();
    await writeFile(join(at.env.home, 'go-1'), '');
    const job = await at.settled(1);
    assert.ok(await hand.done());
    const worktree = job.worktree!;
    const own = (await readFile(join(at.dir, 'own-commits'), 'utf8')).trim().split('\n');
    const head = git(worktree, 'rev-parse', 'HEAD').trim();
    // The rebase made its commit; the user's sits on the one the rebase began at, and the worktree is back on the branch there.
    const left = (): string[] => [git(worktree, 'symbolic-ref', 'HEAD').trim(), git(worktree, 'rev-parse', 'HEAD').trim(), git(worktree, 'rev-parse', 'HEAD^').trim(), git(worktree, 'status', '--porcelain')];
    assert.deepEqual([own.length, left()], [2, [`refs/heads/${job.branch}`, head, own[0], '']]);
    const held = await assertHeld(at, /^The branch .* does not hold the commit the factory made of iteration 1/);
    assert.deepEqual(left(), [`refs/heads/${job.branch}`, head, own[0], '']);
    await assertUsersKept(at, held, 'Hand by hand');
  } finally {
    await stop(at.served);
  }
});

test('the reviewed change committed by hand before the factory reads its tree is no parent of the factory\'s commit: it stays the branch\'s tip, and nothing is delivered', async () => {
  const hand = await byHandAt('proof-race-parent', 'P-39', ' write-tree ', '$GIT commit -q -m "by hand"');
  const at = await claim('proof-race-parent', 'P-39', [PASSED], { hold: true, extra: hand.env });
  try {
    await until('the first turn', async () => exists(join(at.env.home, 'started-1')));
    await hand.arm();
    await writeFile(join(at.env.home, 'go-1'), '');
    await at.settled();
    assert.ok(await hand.done());
    const held = await assertHeld(at, /^The branch .* does not hold the commit the factory made of iteration 1/);
    assert.equal(git(held.worktree!, 'rev-parse', 'HEAD^').trim(), held.base_commit);
    await assertUsersKept(at, held, 'Hand by hand');
  } finally {
    await stop(at.served);
  }
});

// The worktree switched to a branch of the user's, at the job's base: [when, the Git command, whether the job's branch holds the factory's commit then].
for (const [index, [when, command, kept]] of ([['before the factory makes its commit', ' commit-tree ', false], ['right before its branch moves', ' commit: the reviewed change ', true]] as const).entries()) {
  test(`a branch switch ${when} leaves the user's branch where it was, and nothing is delivered`, async () => {
    const hand = await byHandAt(`proof-race-switch-${index}`, 'P-40', command, '$GIT checkout -q -b mine');
    const at = await claim(`proof-race-switch-${index}`, 'P-40', [PASSED], { hold: true, extra: hand.env });
    try {
      await until('the first turn', async () => exists(join(at.env.home, 'started-1')));
      await hand.arm();
      await writeFile(join(at.env.home, 'go-1'), '');
      await at.settled();
      assert.ok(await hand.done());
      const held = await assertHeld(at, /^The branch .* does not hold the commit the factory made of iteration 1/);
      const worktree = held.worktree!;
      const [made] = (await readFile(join(at.dir, 'own-commits'), 'utf8')).trim().split('\n');
      const checkpoint = await checkpointIn(at.dir);
      assert.deepEqual([git(worktree, 'symbolic-ref', 'HEAD').trim(), git(worktree, 'rev-parse', 'mine').trim(), git(worktree, 'rev-parse', held.branch).trim(), await readFile(join(worktree, 'src', 'a.ts'), 'utf8'), checkpoint.delivered_commit, checkpoint.branch_tip],
        ['refs/heads/mine', held.base_commit, kept ? made : held.base_commit, 'export const a = 1;\n', undefined, kept ? made : undefined]);
    } finally {
      await stop(at.served);
    }
  });
}

// The worktree changed right before the branch of a commit that could not be bound goes back, once it was found as the factory left it: [what, the change, the branch it is on then, its status].
for (const [index, [what, byHand, branch, status]] of ([
  ['a file edited', 'echo "export const a = 77;" > src/a.ts', undefined, 'AM src/a.ts'],
  ['a file staged', 'echo mine > mine.txt; $GIT add mine.txt', undefined, 'A  mine.txt\nA  src/a.ts'],
  ['another branch', '$GIT checkout -q -b mine', 'mine', ''],
] as const).entries()) test(`${what} while a refused commit is taken back stays: only the job's branch moves`, async () => {
  const name = `proof-race-undo-${index}`;
  const hand = await byHandAt(name, 'P-46', ' reset: the refused commit ', byHand);
  const unbindable = await preload(`const { amend } = WorkflowCheckpointStore.prototype;
WorkflowCheckpointStore.prototype.amend = async function (apply) {
  const next = structuredClone(await this.load());
  apply(next);
  if (next.delivered_commit !== undefined) throw new Error('the checkpoint cannot be changed');
  return amend.call(this, apply);
};
`);
  const at = await claim(name, 'P-46', [PASSED], { hold: true, extra: { ...unbindable.env, ...hand.env } });
  try {
    await until('the first turn', async () => exists(join(at.env.home, 'started-1')));
    await hand.arm();
    await writeFile(join(at.env.home, 'go-1'), '');
    await at.settled();
    assert.ok(await hand.done());
    const held = await assertHeld(at, /^The commit of iteration 1 could not be recorded beside its design proof\. /);
    const worktree = held.worktree!;
    const [made] = (await readFile(join(at.dir, 'own-commits'), 'utf8')).trim().split('\n');
    assert.deepEqual([git(worktree, 'symbolic-ref', 'HEAD').trim(), git(worktree, 'rev-parse', held.branch).trim(), git(worktree, 'rev-parse', 'HEAD').trim(), git(worktree, 'status', '--porcelain').trim()],
      [`refs/heads/${branch ?? held.branch}`, held.base_commit, branch === undefined ? held.base_commit : made, status]);
    assert.equal(await readFile(join(worktree, 'src', 'a.ts'), 'utf8'), index === 0 ? 'export const a = 77;\n' : 'export const a = 1;\n');
  } finally {
    await stop(at.served);
  }
});

// ---------- The hand-over: the verified commit by its id, the branch moved only from it ----------

// The proved commit replaced on the job's branch by one made by hand of the same tree, in the hand-over: [when, the Git command it comes right before, whether the branch had moved by then].
const REPLACES = '$GIT update-ref refs/heads/P-45-prove-it "$($GIT commit-tree "HEAD^{tree}" -p "HEAD^" -m "by hand")"';
for (const [index, [when, command, byHand, moved]] of ([
  ['after the proof was checked, before the hand-over changes anything', ' switch -q --detach ', HAND_AMENDS, false],
  ['once the commit is in the checkout, before the branch moves', ' -m hand-over ', REPLACES, false],
  ['once the branch moved to the base', ' -- . ', REPLACES, true],
] as const).entries()) test(`a commit made by hand on the branch ${when}, is left there: the hand-over is ${moved ? 'interrupted, and its repair keeps it' : 'refused and the checkout given back'}`, async () => {
  const name = `proof-race-handover-${index}`;
  const hand = await byHandAt(name, 'P-45', command, byHand);
  const at = await claim(name, 'P-45', [PASSED], { extra: hand.env });
  try {
    const ready = await at.settled();
    assert.deepEqual([ready.state, ready.branch], ['ready_for_human_review', 'P-45-prove-it']);
    const checkout = async (): Promise<unknown[]> => [git(at.repo, 'symbolic-ref', 'HEAD').trim(), git(at.repo, 'rev-parse', 'HEAD').trim(), git(at.repo, 'status', '--porcelain', '--untracked-files=no'), await exists(join(at.repo, 'src', 'a.ts'))];
    const before = await checkout();
    await hand.arm();
    const handed = await runCli(at.env, ['handover', 'app', 'P-45']);
    assert.ok(await hand.done());
    assert.equal(handed.code, 1, handed.stdout);
    const tip = (): string => git(at.repo, 'rev-parse', `refs/heads/${ready.branch}`).trim();
    const left = tip();
    assert.deepEqual([left === ready.prepared_commit, git(at.repo, 'show', '-s', '--format=%an %s', left).trim(), git(at.repo, 'rev-parse', `${left}^{tree}`)], [false, 'Hand by hand', git(at.repo, 'rev-parse', `${ready.prepared_commit}^{tree}`)]);
    if (moved) {
      assert.match(handed.stderr, /the hand-over failed and could not be undone/);
      assert.deepEqual([(await at.job()).state, (await at.job()).error?.code], ['needs_human', 'handover_interrupted']);
      await at.restart();
      await until('the repair', async () => (await at.job()).handover === undefined);
      assert.deepEqual([(await at.job()).state, (await at.job()).error?.code, tip(), git(at.repo, 'rev-parse', 'refs/factory/P-45').trim()], ['needs_human', 'handover_interrupted', left, ready.prepared_commit]);
      return;
    }
    assert.match(handed.stderr, /does not hold [0-9a-f]{12}, the commit to hand over, any more/);
    const job = await at.job();
    assert.deepEqual([job.state, job.handover, job.prepared_commit, await checkout(), git(ready.worktree!, 'symbolic-ref', 'HEAD').trim(), git(ready.worktree!, 'status', '--porcelain')], ['ready_for_human_review', undefined, ready.prepared_commit, before, `refs/heads/${ready.branch}`, '']);
    assert.equal((await runCli(at.env, ['approve', 'app', 'P-45', '--as-is', '--commit', left])).code, 1);
    // The proved commit back on the branch is handed over.
    git(ready.worktree!, 'reset', '-q', '--soft', ready.prepared_commit!);
    const again = await runCli(at.env, ['handover', 'app', 'P-45']);
    assert.equal(again.code, 0, again.stderr);
    assert.deepEqual([(await at.job()).state, tip(), git(at.repo, 'symbolic-ref', 'HEAD').trim(), git(at.repo, 'status', '--porcelain', '--', 'src').trim()], ['handed_over', ready.base_commit, `refs/heads/${ready.branch}`, 'A  src/a.ts']);
  } finally {
    await stop(at.served);
  }
});

// The process killed in the hand-over right before a Git command: [where, that command].
for (const [index, [where, command]] of ([['the commit in the checkout on no branch', ' -m hand-over '], ['the branch at the base, the checkout on none', ' symbolic-ref -m '], ['the checkout on the branch at the base', ' -- . ']] as const).entries()) {
  test(`a hand-over killed with ${where} is undone at the next start, and handed over again`, async () => {
    const name = `proof-cut-handover-${index}`;
    const kill = await byHandAt(name, 'P-48', command, 'kill -9 "$PPID"; exit 1');
    const at = await claim(name, 'P-48', [PASSED], { extra: kill.env });
    try {
      const ready = await at.settled();
      const checkout = (): string[] => [git(at.repo, 'symbolic-ref', 'HEAD').trim(), git(at.repo, 'rev-parse', 'HEAD').trim(), git(at.repo, 'status', '--porcelain', '--untracked-files=no')];
      const before = checkout();
      await kill.arm();
      assert.notEqual((await runCli(at.env, ['handover', 'app', 'P-48'])).code, 0);
      await until('sf serve to die', async () => at.served.child.signalCode === 'SIGKILL');
      at.served = await serve(at.env);
      await until('the repair', async () => (await at.job()).handoff_skipped !== undefined);
      const job = await at.job();
      assert.deepEqual([job.state, job.handoff_skipped?.code, job.handover, git(at.repo, 'rev-parse', ready.branch).trim(), checkout(), git(ready.worktree!, 'symbolic-ref', 'HEAD').trim(), git(ready.worktree!, 'status', '--porcelain')],
        ['ready_for_human_review', 'handover_interrupted', undefined, ready.prepared_commit, before, `refs/heads/${ready.branch}`, '']);
      const again = await runCli(at.env, ['handover', 'app', 'P-48']);
      assert.equal(again.code, 0, again.stderr);
      assert.deepEqual([(await at.job()).state, git(at.repo, 'rev-parse', 'HEAD').trim()], ['handed_over', ready.base_commit]);
    } finally {
      await stop(at.served);
    }
  });
}

// ---------- Save and Reset of the MR text: the prepared commit's message rewritten ----------

for (const action of ['mr-save', 'mr-reset'] as const) test(`${action} takes the proof only to the exact commit it makes: one amended by hand meanwhile, its tree the same, stays and is never bound, also when the rewrite is taken back; one cut off by a crash is taken back at the next Save`, async () => {
  const name = `proof-${action}`;
  const files = await mkdtemp(join(temp, 'arms-'));
  const [unbindable, unwritable] = [join(files, 'unbindable'), join(files, 'unwritable')];
  const worktree = join(temp, name, 'state', 'worktrees', 'app', 'P-41');
  // While unbindable is there, its text (a shell command) is run in the worktree in place of the checkpoint's next change, which fails; while unwritable is, job.json's next write kills the process.
  const faults = await preload(`import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { JobStore } from ${JSON.stringify(new URL('../src/jobs.js', import.meta.url).href)};
const { amend } = WorkflowCheckpointStore.prototype;
WorkflowCheckpointStore.prototype.amend = async function (...args) {
  if (!existsSync(${JSON.stringify(unbindable)})) return amend.apply(this, args);
  const command = readFileSync(${JSON.stringify(unbindable)}, 'utf8');
  rmSync(${JSON.stringify(unbindable)});
  execFileSync('sh', ['-c', command], { cwd: ${JSON.stringify(worktree)} });
  throw new Error('the checkpoint cannot be changed');
};
const { write } = JobStore.prototype;
JobStore.prototype.write = async function (...args) {
  if (existsSync(${JSON.stringify(unwritable)})) die();
  return write.apply(this, args);
};
`);
  const signing = await byHandAt(name, 'P-41', ' commit-tree ', HAND_AMENDS);
  const at = await claim(name, 'P-41', [PASSED], { extra: { ...faults.env, ...signing.env } });
  try {
    const ready = await at.settled();
    assert.deepEqual([ready.state, ready.error], ['ready_for_human_review', undefined]);
    const { branch } = ready;
    const post = async (route: string, body: object): Promise<{ status: number; body: string }> => act(at.served.dashboard!, `api/jobs/app/P-41/${route}`, body);
    const body = mrText('').trim();
    const save = (title: string, more: object = {}): Promise<{ status: number; body: string }> => post('mr-save', { title: `feat(P-41): ${title}`, body, ...more });
    const tip = (): string => git(at.repo, 'rev-parse', `refs/heads/${branch}`).trim();
    const shown = (commit: string): string => git(at.repo, 'show', '-s', '--format=%an %s', commit).trim();
    const boundOid = async (): Promise<string | undefined> => (await checkpointIn(at.dir)).delivered_commit?.oid;
    const recorded = async (): Promise<string | undefined> => (await readFile(join(at.dir, 'own-commits'), 'utf8')).trim().split('\n').at(-1);

    // Saved: a commit of the same tree, parent and author with the new message, which the proof follows to.
    const first = await save('Saved once');
    assert.equal(first.status, 200, first.body);
    const job = await at.job();
    const prepared = job.prepared_commit!;
    const same = (commit: string): string => git(at.repo, 'show', '-s', '--format=%T %P %an %ae %ad', commit);
    assert.deepEqual([prepared === ready.prepared_commit, tip(), await boundOid(), await recorded(), same(prepared), shown(prepared), git(worktree, 'status', '--porcelain')], [false, prepared, prepared, prepared, same(ready.prepared_commit!), 'Test User feat(P-41): Saved once', '']);

    const change = (): Promise<{ status: number; body: string }> => (action === 'mr-save' ? save('Saved again') : post('mr-reset', {}));
    const text = await at.jobs.readMrText('app', 'P-41');
    // Refused with the job, its text and its binding as they were; the user's commit on the branch (users) or the prepared one.
    const unchanged = async (reply: { status: number; body: string }, users: boolean, why: RegExp): Promise<void> => {
      assert.notEqual(reply.status, 200);
      assert.match(reply.body, why);
      assert.deepEqual([await at.job(), await at.jobs.readMrText('app', 'P-41'), await boundOid()], [job, text, prepared]);
      if (!users) {
        assert.equal(tip(), prepared);
        return;
      }
      const head = tip();
      assert.deepEqual([head === prepared, shown(head), git(at.repo, 'rev-parse', `${head}^{tree}`), git(worktree, 'symbolic-ref', 'HEAD').trim(), git(worktree, 'status', '--porcelain')], [false, 'Hand by hand', git(at.repo, 'rev-parse', `${prepared}^{tree}`), `refs/heads/${branch}`, '']);
      for (const commit of [head, prepared]) {
        const approved = await runCli(at.env, ['approve', 'app', 'P-41', '--as-is', '--commit', commit]);
        assert.equal(approved.code, 1, approved.stdout);
      }
      assert.deepEqual([await at.job(), tip(), git(at.origin, 'branch', '--list', branch).trim()], [job, head, '']);
      git(worktree, 'reset', '-q', '--soft', prepared);
    };
    const amends = 'git -c user.name=Hand -c user.email=hand@example.invalid commit -q --amend --reset-author -m "by hand"';

    // Amended while the new commit is made: nothing moves.
    await signing.arm();
    await unchanged(await change(), true, /branch_changed/);
    assert.ok(await signing.done());
    // The binding fails: the rewrite is taken back; not where it was amended meanwhile.
    await writeFile(unbindable, 'true');
    await unchanged(await change(), false, /the checkpoint cannot be changed|internal/);
    await writeFile(unbindable, amends);
    await unchanged(await change(), true, /the checkpoint cannot be changed|internal/);
    // The process killed once the branch and the binding moved, before job.json: nothing is delivered then, and the next change starts from the prepared commit.
    await writeFile(unwritable, '');
    await change().then((reply) => assert.fail(reply.body), () => undefined);
    await until('sf serve to die', async () => at.served.child.signalCode === 'SIGKILL' && (await faults.died()));
    await rm(unwritable);
    const cut = tip();
    assert.deepEqual([cut === prepared, await boundOid(), (await at.job()).prepared_commit], [false, cut, prepared]);
    at.served = await serve(at.env);
    assert.equal((await runCli(at.env, ['approve', 'app', 'P-41', '--as-is', '--commit', cut])).code, 1);
    const again = await save('Saved after the crash');
    assert.equal(again.status, 200, again.body);
    const last = (await at.job()).prepared_commit!;
    assert.deepEqual([[prepared, cut].includes(last), tip(), await boundOid(), same(last)], [false, last, last, same(prepared)]);
    const approved = await runCli(at.env, ['approve', 'app', 'P-41', '--commit', last]);
    assert.equal(approved.code, 0, approved.stderr);
    assert.equal(git(at.origin, 'rev-parse', branch).trim(), last);
  } finally {
    await stop(at.served);
  }
});

// A Save that renames the branch, killed once the branch is renamed and before job.json: [what it changes, whether the commit is amended by hand after].
for (const [index, [what, message, amended]] of ([['the message and the name', true, false], ['the message and the name, then amended by hand', true, true], ['the name alone', false, false], ['the name alone, then amended by hand', false, true]] as const).entries()) {
  test(`a Save cut off by a crash after it changed ${what}: the next Save ${amended ? 'leaves the amended commit, and goes on once the factory\'s is back' : 'takes it back by its record and goes on'}; one on a prepared commit of another's, or whose proof cannot follow, changes nothing`, async () => {
    const name = `proof-save-renamed-${index}`;
    const files = await mkdtemp(join(temp, 'arms-'));
    const [idle, unwritable] = [join(files, 'idle'), join(files, 'unwritable')];
    // While idle is there, the checkpoint's next change is not made and nothing says so; while unwritable is, job.json's next write kills the process.
    const faults = await preload(`import { rmSync } from 'node:fs';
import { JobStore } from ${JSON.stringify(new URL('../src/jobs.js', import.meta.url).href)};
const { amend } = WorkflowCheckpointStore.prototype;
WorkflowCheckpointStore.prototype.amend = async function (...args) {
  if (!existsSync(${JSON.stringify(idle)})) return amend.apply(this, args);
  rmSync(${JSON.stringify(idle)});
  return this.load();
};
const { write } = JobStore.prototype;
JobStore.prototype.write = async function (...args) {
  if (existsSync(${JSON.stringify(unwritable)})) die();
  return write.apply(this, args);
};
`);
    const at = await claim(name, 'P-47', [PASSED], { extra: faults.env });
    try {
      const ready = await at.settled();
      assert.deepEqual([ready.state, ready.error], ['ready_for_human_review', undefined]);
      const [prepared, worktree, renamed] = [ready.prepared_commit!, ready.worktree!, 'P-47-renamed'];
      const text = (await at.jobs.readMrText('app', 'P-47'))!;
      const [title, body] = [text.split('\n')[0]!, text.split('\n').slice(2).join('\n').trim()];
      const save = (more: object = {}): Promise<{ status: number; body: string }> => act(at.served.dashboard!, 'api/jobs/app/P-47/mr-save', { title, body, ...more });
      const tip = (branch: string): string => git(at.repo, 'for-each-ref', '--format=%(objectname)', `refs/heads/${branch}`).trim();
      const boundOid = async (): Promise<string | undefined> => (await checkpointIn(at.dir)).delivered_commit?.oid;
      const state = async (): Promise<unknown[]> => [await at.job(), await at.jobs.readMrText('app', 'P-47'), tip(ready.branch), tip(renamed), await boundOid(), await exists(join(at.dir, 'mr-change.json'))];
      const before = await state();
      assert.deepEqual(before, [ready, text, prepared, '', prepared, false]);

      // job.json alone names a commit made by hand, of the same tree, parent and message: the genuine one stays bound and on the branch, also for the text as it is.
      git(worktree, 'commit', '-q', '--amend', '--no-edit', '--author=By Hand <hand@example.invalid>');
      const foreign = git(worktree, 'rev-parse', 'HEAD').trim();
      git(worktree, 'reset', '-q', '--soft', prepared);
      await at.jobs.write({ ...ready, prepared_commit: foreign });
      for (const more of [{}, { title: 'feat(P-47): Saved on it' }, { branch: renamed }]) {
        const drifted = await save(more);
        assert.notEqual(drifted.status, 200);
        assert.match(drifted.body, /is not the one made from the tree the design review of iteration 1 passed/);
        assert.deepEqual(await state(), [{ ...ready, prepared_commit: foreign }, ...before.slice(1)]);
      }
      await at.jobs.write(ready);
      // The review's publication is gone: refused before anything moves. The binding is not changed though nothing failed: taken back.
      const published = join(at.dir, proofs(await checkpointIn(at.dir))[0]!.result!.path);
      const bytes = await readFile(published);
      await rm(published);
      const unproved = await save({ title: 'feat(P-47): Saved without its proof' });
      assert.notEqual(unproved.status, 200);
      assert.match(unproved.body, /published result cannot be read back/);
      await writeFile(published, bytes, { mode: 0o600 });
      assert.deepEqual(await state(), before);
      await writeFile(idle, '');
      const unmoved = await save({ title: 'feat(P-47): Saved unbound' });
      assert.notEqual(unmoved.status, 200);
      assert.match(unmoved.body, /could not follow to the commit/);
      assert.deepEqual([await state(), await exists(idle)], [before, false]);

      // Killed after the rename.
      const change = { branch: renamed, ...(message ? { title: 'feat(P-47): Saved and renamed' } : {}) };
      await writeFile(unwritable, '');
      await save(change).then((reply) => assert.fail(reply.body), () => undefined);
      await until('sf serve to die', async () => at.served.child.signalCode === 'SIGKILL' && (await faults.died()));
      await rm(unwritable);
      const cut = tip(renamed);
      assert.deepEqual([await at.job(), tip(ready.branch), cut === prepared, await boundOid(), JSON.parse(await readFile(join(at.dir, 'mr-change.json'), 'utf8'))],
        [ready, '', !message, cut, { run: ready.created_at, branch: ready.branch, renamed, from: prepared, to: cut }]);
      at.served = await serve(at.env);
      if (amended) {
        git(worktree, 'commit', '-q', '--amend', '--no-edit', '--author=By Hand <hand@example.invalid>');
        const head = tip(renamed);
        // Refused as often as it is tried, whatever it asks for: the record stays, naming the rename still to be taken back.
        const kept = async (): Promise<unknown[]> => [await at.job(), tip(ready.branch), tip(renamed), git(worktree, 'rev-parse', 'HEAD').trim(), await boundOid(), await readFile(join(at.dir, 'mr-change.json'), 'utf8')];
        const left = await kept();
        assert.deepEqual(left.slice(0, 5), [ready, '', head, head, cut]);
        for (const more of [change, change, {}]) {
          const refused = await save(more);
          assert.notEqual(refused.status, 200);
          assert.match(refused.body, new RegExp(`branch_changed.* was renamed to ${renamed}, which holds ${head.slice(0, 12)} now, not ${cut.slice(0, 12)}; put ${renamed} back at ${cut.slice(0, 12)}`));
          assert.deepEqual(await kept(), left);
        }
        git(worktree, 'reset', '-q', '--soft', cut);
      }
      const again = await save(change);
      assert.equal(again.status, 200, again.body);
      const job = await at.job();
      const last = job.prepared_commit!;
      assert.deepEqual([job.branch, tip(ready.branch), tip(renamed), await boundOid(), last === prepared, await exists(join(at.dir, 'mr-change.json')), git(worktree, 'symbolic-ref', 'HEAD').trim(), git(worktree, 'status', '--porcelain')],
        [renamed, '', last, last, !message, false, `refs/heads/${renamed}`, '']);
      const approved = await runCli(at.env, ['approve', 'app', 'P-47', '--commit', last]);
      assert.equal(approved.code, 0, approved.stderr);
      assert.equal(git(at.origin, 'rev-parse', renamed).trim(), last);
    } finally {
      await stop(at.served);
    }
  });
}

for (const amended of [false, true]) test(`a Save whose rename fails ${amended ? 'leaves the commit amended by hand meanwhile, its tree the same, and binds the prepared one again' : 'takes the rewritten commit and its proof back'}`, async () => {
  const name = `proof-rename-${amended}`;
  const renaming = await byHandAt(name, 'P-42', ' branch -m ', `${amended ? `${HAND_AMENDS}; ` : ''}exit 1`);
  const at = await claim(name, 'P-42', [PASSED], { extra: renaming.env });
  try {
    const ready = await at.settled();
    await renaming.arm();
    const reply = await act(at.served.dashboard!, 'api/jobs/app/P-42/mr-save', { title: 'feat(P-42): Renamed', body: mrText('').trim(), branch: 'P-42-renamed' });
    assert.ok(await renaming.done());
    assert.match(reply.body, /branch_locked/);
    const head = git(ready.worktree!, 'rev-parse', 'HEAD').trim();
    assert.deepEqual([await at.job(), (await checkpointIn(at.dir)).delivered_commit?.oid, git(at.repo, 'rev-parse', ready.branch).trim(), git(ready.worktree!, 'show', '-s', '--format=%an %s').trim(), git(ready.worktree!, 'status', '--porcelain')],
      [ready, ready.prepared_commit, amended ? head : ready.prepared_commit, amended ? 'Hand by hand' : 'Test User feat(P-42): Hand it over', '']);
    const approved = await runCli(at.env, ['approve', 'app', 'P-42', '--as-is', '--commit', head]);
    assert.equal(approved.code, amended ? 1 : 0, approved.stderr);
  } finally {
    await stop(at.served);
  }
});

for (const message of [false, true]) test(`a Save whose rename takes along a commit amended by hand right before it, its tree the same, ${message ? 'the message changed too, ' : ''}is refused: the old name is back with that commit, the prepared one stays bound, and once it is back the Save goes on`, async () => {
  const name = `proof-renamed-amended-${message}`;
  const renaming = await byHandAt(name, 'P-50', ' branch -m ', HAND_AMENDS);
  const at = await claim(name, 'P-50', [PASSED], { extra: renaming.env });
  try {
    const ready = await at.settled();
    const [prepared, worktree, renamed] = [ready.prepared_commit!, ready.worktree!, 'P-50-renamed'];
    const text = (await at.jobs.readMrText('app', 'P-50'))!;
    const save = (): ReturnType<typeof act> => act(at.served.dashboard!, 'api/jobs/app/P-50/mr-save', { title: message ? 'feat(P-50): Renamed' : text.split('\n')[0]!, body: text.split('\n').slice(2).join('\n').trim(), branch: renamed });
    const tip = (branch: string): string => git(at.repo, 'for-each-ref', '--format=%(objectname)', `refs/heads/${branch}`).trim();
    await renaming.arm();
    const refused = await save();
    assert.ok(await renaming.done());
    assert.notEqual(refused.status, 200);
    assert.match(refused.body, new RegExp(`branch_changed.*Put the branch back at ${prepared.slice(0, 12)}, then save again`));
    const head = tip(ready.branch);
    assert.deepEqual([await at.job(), await at.jobs.readMrText('app', 'P-50'), tip(renamed), (await checkpointIn(at.dir)).delivered_commit?.oid, head === prepared, git(worktree, 'show', '-s', '--format=%an %s', head).trim(), git(worktree, 'symbolic-ref', 'HEAD').trim(), git(worktree, 'status', '--porcelain')],
      [ready, text, '', prepared, false, 'Hand by hand', `refs/heads/${ready.branch}`, '']);
    // Not while that commit is there: neither saved again nor pushed.
    assert.notEqual((await save()).status, 200);
    assert.equal((await runCli(at.env, ['approve', 'app', 'P-50', '--as-is', '--commit', head])).code, 1);
    assert.deepEqual([await at.job(), tip(ready.branch), tip(renamed)], [ready, head, '']);
    git(worktree, 'reset', '-q', '--soft', prepared);
    const again = await save();
    assert.equal(again.status, 200, again.body);
    const job = await at.job();
    const last = job.prepared_commit!;
    assert.deepEqual([job.branch, tip(ready.branch), tip(renamed), (await checkpointIn(at.dir)).delivered_commit?.oid, last === prepared, await exists(join(at.dir, 'mr-change.json'))], [renamed, '', last, last, !message, false]);
    const approved = await runCli(at.env, ['approve', 'app', 'P-50', '--commit', last]);
    assert.equal(approved.code, 0, approved.stderr);
  } finally {
    await stop(at.served);
  }
});

for (const rebased of [false, true]) test(`the factory's commit amended by hand, its tree the same, while its ${rebased ? 'rebase' : 'base'} is recorded is never bound, kept or taken back`, async () => {
  const amend = await preload(`import { execFileSync } from 'node:child_process';
import { JobStore } from ${JSON.stringify(new URL('../src/jobs.js', import.meta.url).href)};
const appendEvent = JobStore.prototype.appendEvent;
JobStore.prototype.appendEvent = async function (workspace, ticket, event, ...rest) {
  if (event?.type === 'base_preparation') {
    const { worktree } = await this.read(workspace, ticket);
    execFileSync('git', ['-c', 'user.name=Hand', '-c', 'user.email=hand@example.invalid', 'commit', '-q', '--amend', '--reset-author', '-m', 'by hand'], { cwd: worktree });
  }
  return appendEvent.call(this, workspace, ticket, event, ...rest);
};
`);
  const at = await claim(`proof-race-amend-${rebased}`, 'P-36', [PASSED], { hold: true, extra: amend.env });
  try {
    await until('the first turn', async () => exists(join(at.env.home, 'started-1')));
    if (rebased) await upstream(at, 'other.txt', 'more\n');
    await writeFile(join(at.env.home, 'go-1'), '');
    await at.settled();
    const held = await assertHeld(at, /^The branch .* does not hold the commit the factory made of iteration 1/);
    const recorded = (await readFile(join(at.dir, 'own-commits'), 'utf8')).trim().split('\n').at(-1)!;
    assert.equal(git(held.worktree!, 'rev-parse', `${recorded}^{tree}`), git(held.worktree!, 'rev-parse', 'HEAD^{tree}'), 'amended with its tree');
    await assertUsersKept(at, held, 'Hand by hand');
  } finally {
    await stop(at.served);
  }
});

test('a rebase that drops the change, already on the target beside others, leaves the target\'s own commit: held, and a Restart goes on', async () => {
  const at = await claim('proof-dropped', 'P-37', [PASSED, PASSED], { hold: true, turns: [mrTurn('P-37'), ...AGAIN('P-37')], gates: 2 });
  try {
    await until('the first turn', async () => exists(join(at.env.home, 'started-1')));
    await upstream(at, 'src/a.ts', 'export const a = 1;\n');
    await upstream(at, 'other.txt', 'more\n');
    await writeFile(join(at.env.home, 'go-1'), '');
    await at.settled();
    const held = await assertHeld(at, /^The rebase onto the target changed the tree the design review of iteration 1 passed\. /);
    const landed = git(at.origin, 'rev-parse', 'main').trim();
    assert.deepEqual([git(held.worktree!, 'rev-parse', 'HEAD').trim(), (await checkpointIn(at.dir)).branch_tip], [landed, landed]);
    const restarted = await runCli(at.env, ['restart', 'app', 'P-37']);
    assert.equal(restarted.code, 0, restarted.stderr);
    await until('the new run', async () => (await at.job()).created_at !== held.created_at);
    assert.equal((await at.settled()).state, 'ready_for_human_review');
  } finally {
    await stop(at.served);
  }
});

test('a move binds only the exact commit its rebase made: one amended by hand before the rebase is not moved, one amended after it, or before the rebase recorded it, is not bound, and one put on the branch during the rebase stays there', async () => {
  const at = await claim('proof-race-move', 'P-38', [PASSED], { part: true });
  try {
    const ready = await at.settled();
    const worktree = ready.worktree!;
    const target = git(worktree, 'commit-tree', `${ready.base_commit}^{tree}`, '-p', git(worktree, 'rev-parse', 'main').trim(), '-m', 'landed').trim();
    const byHand = (): void => void git(worktree, 'commit', '-q', '--amend', '--no-edit', '--author=By Hand <hand@example.invalid>');
    for (const when of ['before', 'during', 'under', 'after'] as const) {
      let left = '';
      const moved = await asRunner(at.dir, () => provedMove(at.jobs, ready, worktree, target, async (own) => {
        if (when === 'before') {
          byHand();
          left = git(worktree, 'rev-parse', 'HEAD').trim();
        }
        // During: between the pick and the recording of its commit. Under: a commit put on the branch then, which the rebase has the worktree off; it fails and is aborted.
        const hand = { during: 'git commit -q --amend --no-edit --author="By Hand <hand@example.invalid>"', under: PICKED_ADVANCES.replaceAll('$GIT', 'git') }[when as string];
        const done = await rebaseOnto(worktree, target, ready.base_commit!, hand === undefined ? own : { ...own!, exec: (to) => `${hand}; ${own!.exec(to)}` });
        assert.equal(done.kind, ['before', 'under'].includes(when) ? 'failed' : 'ready', when);
        if (when !== 'before') {
          if (when === 'after') byHand();
          left = git(worktree, 'rev-parse', 'HEAD').trim();
        }
        return done;
      }));
      assert.ok(moved.kind === 'failed' && moved.failure.code === 'design_proof_required', JSON.stringify(moved));
      assert.match(moved.failure.message, /does not hold the commit the factory made of iteration 1/);
      const checkpoint = await checkpointIn(at.dir);
      assert.deepEqual([git(worktree, 'rev-parse', 'HEAD').trim(), git(worktree, 'symbolic-ref', 'HEAD').trim(), git(worktree, 'status', '--porcelain'), checkpoint.delivered_commit?.oid, checkpoint.branch_tip], [left, `refs/heads/${ready.branch}`, '', ready.prepared_commit, undefined], when);
      assert.equal((await readFile(join(at.dir, 'own-commits'), 'utf8')).includes(left), false, when);
      git(worktree, 'reset', '-q', '--hard', ready.prepared_commit!);
    }
    const moved = await asRunner(at.dir, () => provedMove(at.jobs, ready, worktree, target, (own) => rebaseOnto(worktree, target, ready.base_commit!, own)));
    assert.deepEqual([moved, (await checkpointIn(at.dir)).delivered_commit?.oid, git(worktree, 'rev-parse', 'HEAD^').trim()], [{ kind: 'ready' }, git(worktree, 'rev-parse', 'HEAD').trim(), target]);
  } finally {
    await stop(at.served);
  }
});

test('a commit recorded before the branch moves onto it is what git commit makes: the index\'s tree, the identity, the message, and the signature commit.gpgSign asks for; one that cannot be recorded is not made', async () => {
  const root = await realpath(await mkdtemp(join(temp, 'own-\'quoted\'-')));
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  const gpg = join(root, 'gpg');
  await writeFile(gpg, '#!/bin/sh\ncat > /dev/null\necho "[GNUPG:] SIG_CREATED D" >&2\necho "-----BEGIN PGP SIGNATURE-----"\necho "-----END PGP SIGNATURE-----"\n', { mode: 0o755 });
  for (const [key, value] of [['user.name', 't'], ['user.email', 't@example.invalid'], ['commit.gpgSign', 'false'], ['gpg.program', gpg]] as const) git(repo, 'config', key, value);
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  const mrText = 'feat(T-1): Change a\n\n## What\n# kept\n';
  const raw = (): string => git(repo, 'cat-file', 'commit', 'HEAD').replaceAll(/> \d+ /g, '> 0 ');
  await writeFile(join(repo, 'a.txt'), 'a\n');
  for (const sign of ['false', 'true']) {
    git(repo, 'config', 'commit.gpgSign', sign);
    const input = { baseCommit: base, targetCommit: base, mrText };
    assert.deepEqual(await commitAndRebase(repo, input), { kind: 'ready' });
    const plain = raw();
    assert.deepEqual(await commitAndRebase(repo, { ...input, own: ownCommits(root, repo, 'main', git(repo, 'rev-parse', 'HEAD').trim()) }), { kind: 'ready' });
    assert.equal(raw(), plain);
    assert.equal(plain.includes('gpgsig'), sign === 'true');
    assert.deepEqual([git(repo, 'symbolic-ref', 'HEAD').trim(), git(repo, 'status', '--porcelain'), (await readFile(join(root, 'own-commits'), 'utf8')).trim().split('\n').at(-1)], ['refs/heads/main', '', git(repo, 'rev-parse', 'HEAD').trim()]);
  }
  // Rebased, a commit of its own: recorded too.
  git(repo, 'branch', 'other', base);
  const target = git(repo, 'commit-tree', await treeWith(repo, base, 'b.txt', 'b\n'), '-p', base, '-m', 'upstream').trim();
  assert.deepEqual(await commitAndRebase(repo, { baseCommit: base, targetCommit: target, mrText, own: ownCommits(root, repo, 'main', git(repo, 'rev-parse', 'HEAD').trim()) }), { kind: 'ready' });
  const head = git(repo, 'rev-parse', 'HEAD').trim();
  assert.deepEqual([git(repo, 'rev-parse', 'HEAD^').trim(), (await readFile(join(root, 'own-commits'), 'utf8')).trim().split('\n').at(-1)], [target, head]);
  git(repo, 'checkout', '-q', 'other');
  await writeFile(join(repo, 'a.txt'), 'a\n');
  await assert.rejects(commitAndRebase(repo, { baseCommit: base, targetCommit: base, mrText, own: ownCommits(join(root, 'none'), repo, 'other', base) }), { code: 'ENOENT' });
  assert.equal(git(repo, 'rev-parse', 'HEAD').trim(), base);
  // Of a branch the worktree is not on, or that holds another commit than the one verified: nothing is moved, committed or rebased.
  const refs = (): string => git(repo, 'for-each-ref') + git(repo, 'symbolic-ref', 'HEAD');
  const before = refs();
  for (const [branch, from] of [['main', head], ['other', head]] as const) {
    const own = ownCommits(root, repo, branch, from);
    const done = await commitAndRebase(repo, { baseCommit: base, targetCommit: target, mrText, own });
    assert.deepEqual([done.kind, done.kind === 'failed' && done.failure.code, refs()], ['failed', 'mr_commit_failed', before], branch);
    const moved = await rebaseOnto(repo, target, base, own.rebase());
    assert.deepEqual([moved.kind, moved.kind === 'failed' && moved.failure.code, refs()], ['failed', 'mr_rebase_failed', before], branch);
  }
  // A conflict's resolution: the commit the continue makes is recorded, one committed by hand before it is not.
  const clash = git(repo, 'commit-tree', await treeWith(repo, base, 'a.txt', 'theirs\n'), '-p', base, '-m', 'clash').trim();
  git(repo, 'checkout', '-q', '-f', 'main');
  for (const byHand of [true, false]) {
    git(repo, 'reset', '-q', '--hard', head);
    const stopped = await rebaseOnto(repo, clash, target, ownCommits(root, repo, 'main', head).rebase());
    assert.deepEqual(stopped, { kind: 'conflict', files: ['a.txt'] });
    await writeFile(join(repo, 'a.txt'), 'both\n');
    if (byHand) {
      git(repo, 'add', 'a.txt');
      git(repo, 'commit', '-q', '-m', 'by hand');
    }
    assert.equal(await continueRebase(repo, { files: ['a.txt'], targetCommit: clash, save: async () => assert.fail('not saved') }), undefined);
    const tip = git(repo, 'rev-parse', 'main').trim();
    assert.deepEqual([git(repo, 'rev-parse', 'main^').trim(), git(repo, 'show', 'main:a.txt'), (await readFile(join(root, 'own-commits'), 'utf8')).trim().split('\n').includes(tip)], [clash, 'both\n', !byHand]);
  }
});

test('a move whose runner is killed after each write of Clean\'s gate, before the job is preparing_mr: every pickup goes on with it, and it ends once', async () => {
  // The writes of the checkpoint in their order, each cut once: the scan of the change in the move's journal, Clean completed, its
  // decision staged and applied, the preparation's attempt and its join begun, then its launch and its state change in the journal.
  const cuts = ['recordContinuationEffect-branch', 'completeAttempt', 'stageDecision', 'applyDecision', 'beginAttempt', 'beginJoin', 'recordContinuationEffect-launch', 'recordContinuationEffect-job_write', 'recordContinuationEffect-event'];
  const { env } = await preload(`import { existsSync as there } from 'node:fs';
for (const name of ${JSON.stringify([...new Set(cuts.map((cut) => cut.split('-')[0]))])}) {
  const write = WorkflowCheckpointStore.prototype[name];
  WorkflowCheckpointStore.prototype[name] = async function (...args) {
    const next = await write.apply(this, args);
    const mark = process.env.HOME + '/cut-' + name + (name === 'recordContinuationEffect' ? '-' + args[1].kind : '');
    const job = JSON.parse(readFileSync(this.jobDir + '/job.json', 'utf8'));
    if (job.ticket === 'P-31' && job.state === 'ready_for_human_review' && job.prepared_commit === null && !(name === 'beginAttempt' && next.position.stepId === 'clean') && !there(mark)) {
      writeFileSync(mark, '');
      process.kill(process.pid, 'SIGKILL');
    }
    return next;
  };
}
`);
  const at = await claim('proof-cut-move-gate', 'P-31', [PASSED, PASSED], { part: true, turns: [mrTurn('P-31'), mrTurn('P-31')], extra: env });
  try {
    const ready = await at.settled();
    await landBase(at, {});
    for (const cut of cuts) {
      await until(`the cut after ${cut}`, () => exists(join(at.env.home, `cut-${cut}`)));
      await at.restart();
    }
    await until('the move', async () => (await at.job()).state !== 'ready_for_human_review' || (await at.job()).builds_on_commit === null);
    const job = await at.settled();
    assert.deepEqual([job.state, job.error, job.iteration, job.builds_on_commit, job.workflow_superseded], ['ready_for_human_review', undefined, 1, null, undefined]);
    assert.notEqual(job.prepared_commit, ready.prepared_commit);
    const checkpoint = await checkpointIn(at.dir);
    assert.deepEqual([checkpoint.delivered_commit?.oid, Object.entries(checkpoint.continuations ?? {}).filter(([key]) => key.startsWith('command:clean:')).map(([, record]) => record.continued_at !== null)], [job.prepared_commit, [true]]);
    assert.equal(Object.values(checkpoint.attempts).some((record) => record.disposition === 'active'), false);
  } finally {
    await stop(at.served);
  }
});

test('a move whose runner is killed right after its preparation\'s group began, its workspace then without a test command, and again after each write of the stop: the pickup stops the job with needs_human and the reason, and a Retry with the command again ends the move', async () => {
  // Once the group began: its child and its join completed, the decision staged and applied, the state change in the move's journal.
  const cuts = ['beginJoin', 'completeChild', 'completeAttempt', 'stageDecision', 'applyDecision', 'recordContinuationEffect-job_write'];
  const { env } = await preload(`for (const name of ${JSON.stringify(cuts.map((cut) => cut.split('-')[0]))}) {
  const write = WorkflowCheckpointStore.prototype[name];
  WorkflowCheckpointStore.prototype[name] = async function (...args) {
    const next = await write.apply(this, args);
    const cut = name + (name === 'recordContinuationEffect' ? '-' + args[1].kind : '');
    const job = JSON.parse(readFileSync(this.jobDir + '/job.json', 'utf8'));
    const stopping = (['applyDecision', 'recordContinuationEffect'].includes(name) ? next.decisions.last.decision.source : next.position).stepId === 'mr_prep';
    if (job.ticket === 'P-31' && job.state === 'ready_for_human_review' && job.prepared_commit === null && ${JSON.stringify(cuts)}.includes(cut)
      && (cut === 'beginJoin' || (existsSync(process.env.HOME + '/cut-beginJoin') && stopping)) && !existsSync(process.env.HOME + '/cut-' + cut)) {
      writeFileSync(process.env.HOME + '/cut-' + cut, '');
      process.kill(process.pid, 'SIGKILL');
    }
    return next;
  };
}
`);
  const at = await claim('proof-cut-move-untested', 'P-31', [PASSED, PASSED], { part: true, turns: [mrTurn('P-31'), mrTurn('P-31')], extra: env });
  try {
    await at.settled();
    const { workspaces: { app } } = await loadRegistry(at.env.config);
    const { test_command: _command, ...untested } = app!;
    await landBase(at, {});
    for (const cut of cuts) {
      await until(`the cut after ${cut}`, () => exists(join(at.env.home, `cut-${cut}`)));
      await saveRegistry({ workspaces: { app: untested } }, at.env.config);
      await at.restart();
    }
    await until('the stop', async () => (await at.job()).state === 'needs_human');
    const stopped = await at.settled();
    assert.deepEqual([stopped.error?.code, stopped.iteration, stopped.workflow_superseded], ['tests_unavailable', 1, undefined]);
    assert.match(stopped.error!.message, /^The workspace has no test command, /u);
    await saveRegistry({ workspaces: { app: app! } }, at.env.config);
    const retried = await runCli(at.env, ['retry', 'app', 'P-31']);
    assert.equal(retried.code, 0, retried.stdout + retried.stderr);
    const job = await at.settled();
    assert.deepEqual([job.state, job.error, job.iteration, job.builds_on_commit, job.base_commit, job.workflow_superseded], ['ready_for_human_review', undefined, 1, null, git(at.origin, 'rev-parse', 'main').trim(), undefined]);
  } finally {
    await stop(at.served);
  }
});

// Clean's gate has ended and its change to preparing_mr is in the move's journal: alone, with its event, or on job.json too.
for (const [when, name, effect, kind] of [
  ['was saved', 'recordContinuationEffect', 'job_write', 'transition'],
  ['and its event were saved', 'recordContinuationEffect', 'event', 'state'],
  ['was written', 'markContinuationEffect', 'job_write', 'transition'],
] as const) test(`a move whose runner is killed right after its change to preparing_mr ${when}, its workspace then without a test command: the pickup stops the job with needs_human and the reason and closes the move, and a Retry with the command again ends in ready`, async () => {
  const written = name === 'markContinuationEffect';
  const stopping = ['completeChild', 'completeAttempt', 'stageDecision', 'applyDecision'];
  const { env } = await preload(`const cutOnce = (jobDir, cut) => {
  if (JSON.parse(readFileSync(jobDir + '/job.json', 'utf8')).ticket === 'P-31' && !existsSync(process.env.HOME + '/' + cut)) {
    writeFileSync(process.env.HOME + '/' + cut, '');
    process.kill(process.pid, 'SIGKILL');
  }
};
const { ${name}: write, amend } = WorkflowCheckpointStore.prototype;
WorkflowCheckpointStore.prototype.${name} = async function (...args) {
  const next = await write.apply(this, args);
  const [kind, selector] = args.length === 2 ? [args[1].kind, args[1].selector] : args.slice(1);
  if (kind === '${effect}' && selector === '${kind}/preparing_mr/1') cutOnce(this.jobDir, 'cut-saved');
  return next;
};
// The saved change withdrawn: cut there too, before the position is back at Clean.
WorkflowCheckpointStore.prototype.amend = async function (...args) {
  const next = await amend.apply(this, args);
  const effects = Object.values(next.continuations ?? {}).flatMap((record) => record.intent?.effects ?? []);
  if (existsSync(process.env.HOME + '/cut-saved') && effects.length > 0 && !effects.some(({ selector }) => selector.includes('/preparing_mr/'))) cutOnce(this.jobDir, 'cut-withdrawn');
  return next;
};
// The stop from preparing_mr: cut after each write of it, too.
for (const step of ${JSON.stringify(written ? stopping : [])}) {
  const settle = WorkflowCheckpointStore.prototype[step];
  WorkflowCheckpointStore.prototype[step] = async function (...args) {
    const next = await settle.apply(this, args);
    if (existsSync(process.env.HOME + '/cut-saved') && next.position.stepId === 'mr_prep' && JSON.parse(readFileSync(this.jobDir + '/job.json', 'utf8')).state === 'preparing_mr') cutOnce(this.jobDir, 'cut-' + step);
    return next;
  };
}
`);
  // No design review: it would hold the delivery on a base with another change.
  const at = await claim(`proof-cut-move-${effect}-${written}`, 'P-31', [], { part: true, lines: [], overlay: null, turns: [mrTurn('P-31'), mrTurn('P-31')], extra: env });
  const preparations = async (): Promise<number> => (await readFile(at.jobs.eventsPath('app', 'P-31'), 'utf8')).split('\n').filter((line) => line.includes('"to":"preparing_mr"')).length;
  try {
    await at.settled();
    assert.equal(await preparations(), 1);
    const tests = async (): Promise<{ outcome: string; merged_into?: { commit: string } }> => (await at.jobs.readTests('app', 'P-31', 1))!;
    assert.deepEqual([(await tests()).outcome, (await tests()).merged_into], ['passed', undefined]);
    // The tests run on the merge from here on, whose files are not those that passed: the base has one more change.
    const { workspaces } = await loadRegistry(at.env.config);
    const app = { ...workspaces.app!, test_merged: true };
    const { test_command: _command, ...untested } = app;
    await saveRegistry({ workspaces: { app } }, at.env.config);
    await landBase(at, { 'other.txt': 'another change\n' });
    for (const cut of ['cut-saved', ...(written ? stopping.map((step) => `cut-${step}`) : ['cut-withdrawn'])]) {
      await until(cut, () => exists(join(at.env.home, cut)));
      assert.equal((await at.job()).state, written ? 'preparing_mr' : 'ready_for_human_review');
      await saveRegistry({ workspaces: { app: untested } }, at.env.config);
      await at.restart();
    }
    await until('the stop', async () => (await at.job()).state === 'needs_human');
    const stopped = await at.settled();
    assert.deepEqual([stopped.error?.code, stopped.iteration, stopped.workflow_superseded, await preparations()], ['tests_unavailable', 1, undefined, written ? 2 : 1]);
    assert.match(stopped.error!.message, /^The workspace has no test command, /u);
    // Nothing of the preparation stays open, and the move is over.
    const moves = async (): Promise<boolean[]> => Object.entries((await checkpointIn(at.dir)).continuations ?? {}).filter(([key]) => key.startsWith('command:clean:')).map(([, record]) => record.continued_at !== null);
    await until('the end of the move', async () => (await moves()).every(Boolean));
    assert.deepEqual([await moves(), Object.values((await checkpointIn(at.dir)).attempts).filter((record) => record.disposition === 'active')], [[true], []]);
    await saveRegistry({ workspaces: { app: app! } }, at.env.config);
    const retried = await runCli(at.env, ['retry', 'app', 'P-31']);
    assert.equal(retried.code, 0, retried.stdout + retried.stderr);
    const job = await at.settled();
    assert.deepEqual([job.state, job.error, job.iteration, job.builds_on_commit, job.base_commit, job.workflow_superseded], ['ready_for_human_review', undefined, 1, null, git(at.origin, 'rev-parse', 'main').trim(), undefined]);
    // The pass from the old base counted for nothing: the tests ran again, on the merge into the new one.
    assert.deepEqual([(await tests()).outcome, (await tests()).merged_into?.commit], ['passed', job.base_commit]);
  } finally {
    await stop(at.served);
  }
});

test('a move whose after hook of Clean fails stops the job with needs_human, never ready without its commit and without a word', async () => {
  // It reads the worktree, where a file put there after the first preparation makes it fail.
  const text = '#!/bin/sh\ncat > /dev/null\n[ ! -e hook-fails ] || exit 1\necho \'{"schema_version":1}\'\n';
  const digest = createHash('sha256').update(text).digest('hex');
  const at = await claim('proof-move-hook', 'P-31', [PASSED], { part: true, hooks: { checked: text }, overlay: `schema_version: 1\nextends: classic\nbindings:\n  hooks:\n    checked: {script: checked, sha256: ${digest}, timeout_ms: 5000}\nsteps:\n  clean:\n    hooks: {after: [checked]}\n  design_review:\n    enabled: true\n` });
  try {
    const ready = await at.settled();
    assert.equal(ready.state, 'ready_for_human_review', JSON.stringify(ready.error));
    await writeFile(join(ready.worktree!, 'hook-fails'), '');
    await landBase(at, {});
    await until('the stop', async () => (await at.job()).state === 'needs_human');
    const stopped = await at.settled();
    assert.deepEqual([stopped.error?.code, stopped.iteration, stopped.workflow_superseded], ['hook_failed', 1, undefined]);
  } finally {
    await stop(at.served);
  }
});

// The move of a part: its first change is the job without its prepared commit, which applies the staged decision and
// begins Clean's attempt right before job.json is written (JobStore's beforeChange). The cut is made at that write, in the
// runner, once: between the two (applied), or once it is written (written).
const jobStore = JSON.stringify(new URL('../src/jobs.js', import.meta.url).href);
const CUTS = {
  before: ['killed after the decision was applied and before the job was written', 'die();', ''],
  after: ['killed right after the job was written, before the preparation', '', 'die();'],
  refused: ['whose write of the job fails after the decision was applied', 'await writeFile(once, "cut"); throw new Error("no space left");', ''],
} as const;
for (const [cut, [how, applied, written]] of Object.entries(CUTS)) test(`the move of a part by a runner ${how}: the move stays open, goes on in the same attempt of Clean, and is closed at its end`, async () => {
  const { env, died } = await preload(`import { writeFile } from 'node:fs/promises';
import { JobStore } from ${jobStore};
const once = process.env.HOME + '/move-cut';
const { write, setBeforeChange } = JobStore.prototype;
let armed = false;
JobStore.prototype.setBeforeChange = function (apply) {
  setBeforeChange.call(this, async (...at) => {
    await apply(...at);
    if (armed) { ${applied} }
  });
};
JobStore.prototype.write = async function (job) {
  armed = job.ticket === 'P-31' && job.state === 'ready_for_human_review' && job.prepared_commit === null && !dead() && !existsSync(once);
  await write.call(this, job);
  if (armed) { ${written} }
  armed = false;
};
`);
  const at = await claim(`proof-cut-move-${cut}`, 'P-31', [PASSED, PASSED], { part: true, turns: [mrTurn('P-31'), mrTurn('P-31')], extra: env });
  const moves = async (): Promise<Array<[string, boolean]>> => Object.entries((await checkpointIn(at.dir)).continuations ?? {}).filter(([key]) => key.startsWith('command:clean:')).map(([key, record]) => [key, record.continued_at !== null]);
  const cleans = async (): Promise<string[]> => Object.entries((await checkpointIn(at.dir)).attempts).filter(([, record]) => record.stepId === 'clean').map(([attempt]) => attempt);
  try {
    const ready = await at.settled();
    assert.deepEqual([ready.state, await moves(), (await cleans()).length], ['ready_for_human_review', [], 1], JSON.stringify(ready.error));
    await landBase(at, {});
    await until('the cut', () => (cut === 'refused' ? exists(join(at.env.home, 'move-cut')) : died()));
    if (cut === 'refused') {
      // Nothing of the job changed; the move is applied and open, and the next pass finishes it.
      await at.settled();
      assert.deepEqual(await at.job(), ready);
      assert.deepEqual((await moves()).map(([, over]) => over), [false]);
    }
    const [[key]] = await moves() as [[string, boolean]];
    const begun = await cleans();
    assert.equal(begun.length, 2);
    if (cut === 'refused') {
      // The job still names its commit, so the branch is still held to it: one amended by hand is refused, and nothing changes.
      const another = await at.jobs.read('app', 'Q-9');
      git(ready.worktree!, 'commit', '-q', '--amend', '--no-edit', '--date=2026-11-01T10:00:00Z');
      const amended = git(at.repo, 'rev-parse', ready.branch).trim();
      assert.notEqual(amended, ready.prepared_commit);
      await sayMerged(at, 'Q-9');
      await at.settled();
      assert.deepEqual([await at.job(), git(at.repo, 'rev-parse', ready.branch).trim(), await moves(), await cleans()], [ready, amended, [[key, false]], begun]);
      // The proved commit back on it: the next pass goes on with the same move.
      git(ready.worktree!, 'reset', '-q', '--hard', ready.prepared_commit!);
      await at.jobs.write(another!);
    }
    await (cut === 'refused' ? sayMerged(at, 'Q-9') : at.restart());
    await until('the move', async () => (await at.job()).builds_on_commit === null);
    const job = await at.settled();
    assert.deepEqual([job.state, job.error, job.iteration, job.base_commit, job.workflow_superseded], ['ready_for_human_review', undefined, 1, git(at.origin, 'rev-parse', 'main').trim(), undefined]);
    assert.notEqual(job.prepared_commit, ready.prepared_commit);
    // It ends in the state and the iteration it began in: closed all the same, once.
    assert.deepEqual([await moves(), await cleans(), (await checkpointIn(at.dir)).delivered_commit?.oid], [[[key, true]], begun, job.prepared_commit]);
  } finally {
    await stop(at.served);
  }
});
});
