// A change the user asks for in a finished job (ready for the user's review, or handed over to the
// checkout) of the workflow engine, through the real sf serve, runner, CLI and dashboard with the fake
// Claude: the message enters a new Fix attempt on the run's frozen workflow, and the review, MR
// preparation, commit and hand-over follow again (src/execution/workflow-command.ts). Its refusals, each
// before the job's first write; the review rounds' caps; the last review and its triage; the runner
// killed at each cut of the message's delivery, which sf serve's start picks up alone (the
// further cuts during Ask for changes, a worktree left behind and an Ask for changes that cannot be
// finished are in workflow-change-request-kill.test.ts); a hand-over before it that was refused or cut
// off; and the runs that keep the classic way.
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { SENDING_FILE } from '../src/last-review-choices.js';
import { type HeldLock, tryLock } from '../src/pid-lock.js';
import { noteSha256 } from '../src/planner.js';
import { lockPath } from '../src/runner.js';
import { CHECKPOINT_FILE } from '../src/workflow-checkpoint-schema.js';
import { isCommandEdge } from '../src/workflow-evaluator.js';
import { SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1 } from '../src/workflow-snapshot.js';
import { assertEntry, assertToldOnce, atOf, begunSince, BRANCH, checkpointOf, CLEAN, type Finished, finished, fired, FIRST, held, jobOf, killedAfter, onMain, ownGit, PARALLEL, pickedUp, PREPARED, reach, release, restart, runnerGone, saveOverlay, say, started, T, TIMEOUT, told, turn, workflowOf, type World } from './support/change-request-world.js';
import { act } from './support/dashboard-client.js';
import { eventsOf, exists, until, worktreeOf } from './support/gate.js';
import { fakeLog, git, reviewLog, runCli, serve, stop, waitFor } from './support/harness.js';

const FINDING = { output: { verdict: 'fix', summary: 'Unchecked.', items: [{ path: 'README.md', problem: 'It greets anyone.', expected: 'Check the reader first.', severity: 'major' }], accepted_sensitive: [] } };

// The job's frozen workflow changed as another version could have frozen it, its checkpoint bound to it.
async function refreeze(w: World, change: (workflow: WorkflowSnapshotV1['workflow']) => void): Promise<void> {
  let lock: HeldLock | undefined;
  await until('the runner\'s lock', async () => {
    const taken = await tryLock(lockPath(w.dir));
    lock = 'held' in taken ? taken.held : undefined;
    return lock !== undefined;
  });
  const { payload } = JSON.parse(await readFile(join(w.dir, SNAPSHOT_FILE), 'utf8')) as { payload: WorkflowSnapshotV1 };
  change(payload.workflow);
  const digest = workflowSnapshotDigest(payload);
  await writeFile(join(w.dir, SNAPSHOT_FILE), `${JSON.stringify({ digest, payload }, null, 2)}\n`);
  await writeFile(join(w.dir, CHECKPOINT_FILE), `${JSON.stringify({ ...await checkpointOf(w), snapshot_digest: digest }, null, 2)}\n`);
  await lock!.release();
}

describe('a change asked for in a finished job', PARALLEL, () => {
  test('ready for human review: a message starts one Fix attempt with the frozen model on the frozen workflow, a fresh review of its iteration, MR preparation and the commit; a second message does it again under its own key', TIMEOUT, async () => {
    const overlay = (model: string): string => `schema_version: 1\nextends: classic\nsteps:\n  fix:\n    model: ${model}\n`;
    const w = await finished('change-ready', 'ready_for_human_review', { overlay: overlay('own-fix'), turns: [held('fix'), PREPARED, held('again'), PREPARED], reviews: [CLEAN, CLEAN] });
    try {
      await saveOverlay(w.env, overlay('other-fix'));
      for (const [index, name] of ['fix', 'again'].entries()) {
        const at = await atOf(w);
        await told(w, `Change ${name}.`);
        await started(w, name);
        await assertEntry(w, at, true);
        assert.deepEqual([(await jobOf(w)).state, (await jobOf(w)).prepared_commit], ['working', null]);
        await release(w, name);
        await reach(w, 'ready_for_human_review', index + 2);
        await assertEntry(w, at, false);
        assert.deepEqual(begunSince(at.checkpoint, await checkpointOf(w)), ['fix', 'review_round', 'mr_prep', 'mr_text', 'commit']);
        assert.equal((await reviewLog(w.env)).length, index + 2);
        const argv = (await fakeLog(w.env))[2 + 2 * index]!.argv.join(' ');
        assert.deepEqual([argv.includes('own-fix'), argv.includes('other-fix')], [true, false]);
        const { prepared_commit: commit } = await jobOf(w);
        assert.equal(git(w.repo, 'show', `${commit}:README.md`), `hello ${name}\n`);
        await assertToldOnce(w, index + 1);
      }
      assert.equal(new Set(Object.keys((await checkpointOf(w)).continuations!)).size, 2);
    } finally {
      await stop(w.served);
    }
  });

  test('handed over: the user\'s edits are in the worktree before the turn, and the job is handed over again', TIMEOUT, async () => {
    const w = await finished('change-handed', 'handed_over');
    try {
      const at = await atOf(w);
      assert.equal(git(w.repo, 'symbolic-ref', '--short', 'HEAD').trim(), BRANCH);
      await writeFile(join(w.repo, 'notes.txt'), 'mine\n');
      await told(w, 'Keep my notes.');
      await started(w, 'fix');
      assert.equal(await readFile(join(worktreeOf(w.env, T), 'notes.txt'), 'utf8'), 'mine\n');
      assert.deepEqual([git(w.repo, 'symbolic-ref', '--short', 'HEAD').trim(), await exists(join(w.repo, 'notes.txt')), (await jobOf(w)).handover], ['main', false, undefined]);
      await assertEntry(w, at, true);
      await release(w, 'fix');
      await reach(w, 'handed_over', 2);
      await assertEntry(w, at, false);
      assert.deepEqual(begunSince(at.checkpoint, await checkpointOf(w)), ['fix', 'review_round', 'mr_prep', 'mr_text', 'commit', 'handover']);
      assert.deepEqual([git(w.repo, 'symbolic-ref', '--short', 'HEAD').trim(), await readFile(join(w.repo, 'notes.txt'), 'utf8'), await readFile(join(w.repo, 'README.md'), 'utf8')], [BRANCH, 'mine\n', 'hello fix\n']);
      await assertToldOnce(w, 1);
    } finally {
      await stop(w.served);
    }
  });

  test('a first delivery that used up the review rounds\' cap and one Tests Fix: a finding of the new review takes review_fix again, its counter from 0, and tests_fix keeps its use', TIMEOUT, async () => {
    const first = { turns: [turn('one'), turn('two'), turn('three'), FIRST, PREPARED], reviews: [FINDING, FINDING, CLEAN, CLEAN], iteration: 4 };
    const w = await finished('change-caps', 'ready_for_human_review', { first, command: 'grep -q reader README.md', extra: { SF_MAX_ITERATIONS: '2' }, turns: [held('reader first'), turn('reader last'), PREPARED], reviews: [FINDING, CLEAN] });
    try {
      const at = await atOf(w);
      const ids = (await workflowOf(w)).transitions!.map((transition) => transition.id);
      const uses = async (): Promise<Array<number | undefined>> => {
        const { edgeUses } = (await checkpointOf(w)).counters;
        return ['review_fix', 'tests_fix'].map((id) => edgeUses[ids.indexOf(id)]);
      };
      assert.deepEqual([await uses(), at.checkpoint.context.edgeCapSettings.SF_MAX_ITERATIONS], [[2, 1], 2]);
      await told(w, 'Greet the reader first.');
      await started(w, 'reader first');
      await assertEntry(w, at, true);
      assert.deepEqual(await uses(), [0, 1]);
      await release(w, 'reader first');
      await reach(w, 'ready_for_human_review', 6);
      // The new review leaves as many findings open as before: one round without progress, and its way back.
      assert.deepEqual(await uses(), [2, 1]);
      assert.deepEqual(begunSince(at.checkpoint, await checkpointOf(w)), ['fix', 'review_round', 'fix', 'review_round', 'mr_prep', 'mr_text', 'commit']);
      await assertToldOnce(w, 1);
    } finally {
      await stop(w.served);
    }
  });

  const LAST = { output: { summary: 'One question.', comments: [{ path: './README.md', line: 1, text: 'Say which reader the greeting is for.', kind: 'question' }] } };
  const NOTHING = { output: { summary: 'Nothing to say.', comments: [] } };
  const TRIAGED = ['schema_version: 1', 'extends: classic', 'bindings:', '  decisions:',
    '    comments: {category_handler: last_review_comments, mode: human, rule_version: v1, actions: {select_comments: select_comments, dismiss_comments: dismiss_comments}}', ''].join('\n');

  test('a frozen workflow that binds the last review\'s comments: the first delivery\'s last review makes no triage due, and the new delivery runs its own', TIMEOUT, async () => {
    const first = { turns: [FIRST, PREPARED], reviews: [CLEAN, NOTHING], iteration: 1 };
    const w = await finished('change-triage', 'ready_for_human_review', { first, overlay: TRIAGED, lastReview: true, reviews: [CLEAN, NOTHING] });
    try {
      const at = await atOf(w);
      assert.deepEqual([at.checkpoint.results.last_review?.status, at.checkpoint.results.last_review_triage?.status], ['pass', 'pass']);
      await told(w, 'Name the reader.');
      await started(w, 'fix');
      await assertEntry(w, at, true);
      await release(w, 'fix');
      await reach(w, 'ready_for_human_review', 2);
      const checkpoint = await checkpointOf(w);
      assert.deepEqual(begunSince(at.checkpoint, checkpoint), ['fix', 'review_round', 'mr_prep', 'mr_text', 'last_review', 'last_review_triage', 'commit']);
      assert.equal(checkpoint.attempts[checkpoint.results.last_review!.attempt]!.resultRef!.iteration, 2);
      await assertToldOnce(w, 1);
    } finally {
      await stop(w.served);
    }
  });

  test('a Send of the last review\'s comments takes the same way; cut off with sf serve once the job works, its replay sends them once', TIMEOUT, async () => {
    const first = { turns: [FIRST, PREPARED], reviews: [CLEAN, LAST], iteration: 1 };
    const w = await finished('change-send', 'ready_for_human_review', { first, lastReview: true, turns: [turn('fix'), PREPARED], reviews: [CLEAN, NOTHING] });
    try {
      const at = await atOf(w);
      const { mark, extra } = await killedAfter('state:ready_for_human_review>working');
      await restart(w, extra);
      await act(w.served.dashboard!, `api/jobs/app/${T}/last-review-send`, { iteration: 1, ids: ['C1'], shown_ids: ['C1'] });
      assert.ok(await fired(mark), 'the runner was killed');
      await stop(w.served);
      const [request] = (await readdir(join(w.dir, 'queue'))).filter((name) => name.startsWith('.say-'));
      const { message } = JSON.parse(await readFile(join(w.dir, 'queue', request!), 'utf8')) as { message: string };
      assert.match(message, /Say which reader the greeting is for\./);
      // As an sf serve killed with its runner leaves it: the marker of the Send under way.
      await writeFile(join(w.dir, SENDING_FILE), JSON.stringify({ sha256: noteSha256(message), iteration: 1 }));
      w.served = await serve(w.env);
      await reach(w, 'ready_for_human_review', 2);
      await assertEntry(w, at, false);
      await assertToldOnce(w, 1);
    } finally {
      await stop(w.served);
    }
  });

  test('a frozen workflow without Say transitions takes the same way', TIMEOUT, async () => {
    const w = await finished('change-no-say', 'ready_for_human_review');
    try {
      await stop(w.served);
      await refreeze(w, (workflow) => void (workflow.transitions = (workflow.transitions ?? []).filter((transition) => !isCommandEdge(transition, 'say'))));
      w.served = await serve(w.env);
      const at = await atOf(w);
      await told(w, 'Name the reader.');
      await started(w, 'fix');
      await assertEntry(w, at, true);
      await release(w, 'fix');
      await reach(w, 'ready_for_human_review', 2);
      await assertToldOnce(w, 1);
    } finally {
      await stop(w.served);
    }
  });
});

describe('a change that is refused leaves the job and its run as they were', PARALLEL, () => {
  const refusals: Array<{ code: string; what: string; state: Finished; answer: RegExp; set: (w: World) => Promise<void> }> = [
    { code: 'checkout_moved', what: 'the checkout off the branch', state: 'handed_over', answer: /Your checkout is not on E-1-greet-the-reader/, set: async (w) => void git(w.repo, 'switch', '-q', 'main') },
    { code: 'checkout_busy', what: 'a merge in progress in the checkout', state: 'handed_over', answer: /a merge is in progress in your checkout/, set: (w) => writeFile(join(w.repo, '.git', 'MERGE_HEAD'), git(w.repo, 'rev-parse', 'HEAD')) },
    {
      code: 'checkout_changing', what: 'a file changed as the snapshot is saved', state: 'handed_over', answer: /A file in your checkout changed during Ask for changes/,
      set: async (w) => restart(w, await ownGit(w, `case "$*" in *"update-ref refs/factory/${T}-ask"*) echo changed > '${join(w.repo, 'notes.txt')}';; esac`)),
    },
    { code: 'branch_in_checkout', what: 'the job\'s branch checked out in the checkout', state: 'ready_for_human_review', answer: /the branch E-1-greet-the-reader is checked out in your checkout/, set: async (w) => void git(w.repo, 'checkout', '-q', '--ignore-other-worktrees', BRANCH) },
    { code: 'budget', what: 'the frozen budget below what the run cost', state: 'ready_for_human_review', answer: /Workflow cost limit reached for claude_usd/, set: (w) => refreeze(w, (workflow) => void (workflow.limits.cost_usd = 0.001)) },
  ];
  for (const { code, what, state, answer, set } of refusals) {
    test(`${code}: ${what}`, TIMEOUT, async () => {
      const w = await finished(`refused-${code.replaceAll('_', '-')}`, state);
      try {
        await set(w);
        const job = await readFile(join(w.dir, 'job.json'), 'utf8');
        const { position, counters, context, results } = await checkpointOf(w);
        const said = await say(w, 'Name the reader.');
        assert.equal(said.code, 1, said.stdout + said.stderr);
        assert.match(said.stderr, answer);
        await runnerGone(w);
        assert.equal(await readFile(join(w.dir, 'job.json'), 'utf8'), job);
        const after = await checkpointOf(w);
        assert.deepEqual({ position: after.position, counters: after.counters, context: after.context, results: after.results }, { position, counters, context, results });
        assert.deepEqual([after.continuations ?? {}, after.decisions.pending, after.superseded], [{}, null, undefined]);
        assert.equal((await fakeLog(w.env)).length, 2, 'no turn');
      } finally {
        await stop(w.served);
      }
    });
  }

  const inTheWay: Array<{ what: string; own: string[]; takeback: boolean; set: (w: World) => Promise<void> }> = [
    {
      what: 'a folder where the switch back would write a file main added', own: ['notes/todo.txt', 'notes/deep/my.log'], takeback: true,
      set: async (w) => {
        await onMain(w, async (main) => {
          await writeFile(join(main, 'notes'), 'of main\n');
          git(main, 'add', 'notes');
        });
        await mkdir(join(w.repo, 'notes', 'deep'), { recursive: true });
      },
    },
    {
      what: 'the place of a folder that the branch and main have', own: ['pages.log'], takeback: false,
      set: async (w) => {
        const page = async (root: string): Promise<void> => {
          await mkdir(join(root, 'pages.log'));
          await writeFile(join(root, 'pages.log', 'one.txt'), 'page one\n');
          git(root, 'add', '-f', 'pages.log/one.txt');
        };
        await onMain(w, page);
        await page(w.repo);
        git(w.repo, 'commit', '-q', '-m', 'page one', '--', 'pages.log/one.txt');
        await rm(join(w.repo, 'pages.log'), { recursive: true });
      },
    },
    {
      what: 'the place of a submodule main added', own: ['vendor.log'], takeback: true,
      set: (w) => onMain(w, async (main) => void git(main, 'update-index', '--add', '--cacheinfo', `160000,${git(main, 'rev-parse', 'HEAD').trim()},vendor.log`)),
    },
  ];
  inTheWay.forEach(({ what, own, takeback, set }, index) => {
    test(`handover_refused: ${what} holds ${own.join(' and ')}, which the snapshot leaves out: named, and left there; moved, the message is sent`, TIMEOUT, async () => {
      const w = await finished(`refused-in-the-way-${index}`, 'handed_over');
      try {
        await stop(w.served);
        await set(w);
        for (const file of own) {
          await writeFile(join(w.repo, file), 'mine alone\n');
        }
        // As the hand-over records the one that is not ignored: untracked in the checkout before it.
        const before = await jobOf(w);
        await w.jobs.write({ ...before, handover: { ...before.handover!, untracked: own.filter((file) => file.endsWith('.txt')) } });
        w.served = await serve(w.env);
        const job = await readFile(join(w.dir, 'job.json'), 'utf8');
        for (const refused of [await say(w, 'Name the reader.'), ...(takeback ? [await runCli(w.env, ['takeback', 'app', T])] : [])]) {
          assert.equal(refused.code, 1, refused.stdout + refused.stderr);
          assert.match(refused.stderr, /are in the way: .* The switch back would overwrite them; move them first\./);
          assert.ok(own.every((file) => refused.stderr.includes(file)), refused.stderr);
          await runnerGone(w);
          assert.equal(await readFile(join(w.dir, 'job.json'), 'utf8'), job);
          assert.equal(git(w.repo, 'symbolic-ref', '--short', 'HEAD').trim(), BRANCH);
          assert.deepEqual(await Promise.all(own.map((file) => readFile(join(w.repo, file), 'utf8'))), own.map(() => 'mine alone\n'));
        }
        for (const file of own) {
          await rm(join(w.repo, file));
        }
        await told(w, 'Name the reader.');
        await started(w, 'fix');
        assert.equal(git(w.repo, 'symbolic-ref', '--short', 'HEAD').trim(), 'main');
        await release(w, 'fix');
        await reach(w, 'handed_over', 2);
        assert.equal((await eventsOf(w.env, T)).filter((event) => event.say !== undefined).length, 1, 'one prompt');
      } finally {
        await stop(w.served);
      }
    });
  });

  test('not refused: a submodule that main has at another commit is no file in the way; the switch back leaves its folder alone, and the message is sent', TIMEOUT, async () => {
    const w = await finished('change-submodule', 'handed_over');
    try {
      const lib = join(w.repo, 'lib');
      await mkdir(lib);
      git(lib, 'init', '-q', '-b', 'main');
      for (const name of ['one', 'two']) {
        git(lib, 'commit', '-q', '--allow-empty', '-m', name);
      }
      git(w.repo, 'add', 'lib');
      git(w.repo, 'commit', '-q', '-m', 'lib', '--', 'lib');
      const older = git(lib, 'rev-parse', 'HEAD^').trim();
      await onMain(w, async (main) => void git(main, 'update-index', '--add', '--cacheinfo', `160000,${older},lib`));
      await writeFile(join(lib, 'work.txt'), 'work in lib\n');
      await told(w, 'Name the reader.');
      await started(w, 'fix');
      assert.deepEqual([git(w.repo, 'symbolic-ref', '--short', 'HEAD').trim(), await readFile(join(lib, 'work.txt'), 'utf8')], ['main', 'work in lib\n']);
      await release(w, 'fix');
      // Its folder, at the newer commit, is a change of main's checkout: no hand-over.
      await reach(w, 'ready_for_human_review', 2);
      await assertToldOnce(w, 1);
    } finally {
      await stop(w.served);
    }
  });
});

// A preload that kills the runner once, at the last moment before the checkpoint write that applies the
// entry's decision, whichever of the store's changes makes it: what any write before it left stays.
async function killedBeforeApply(w: World): Promise<{ extra: Record<string, string>; mark: string }> {
  const mark = join(w.env.home, 'unapplied');
  const file = join(w.env.home, 'unapplied.mjs');
  await writeFile(file, `import { appendFileSync, existsSync } from 'node:fs';
import { WorkflowCheckpointStore } from ${JSON.stringify(new URL('../src/workflow-checkpoint.js', import.meta.url).href)};
const { amend, applyDecision } = WorkflowCheckpointStore.prototype;
const staged = (checkpoint) => checkpoint?.decisions.pending?.id.startsWith('command:say:') === true;
const cut = () => {
  if (!existsSync(${JSON.stringify(mark)})) {
    appendFileSync(${JSON.stringify(mark)}, process.pid + '\\n');
    process.kill(process.pid, 'SIGKILL');
  }
};
WorkflowCheckpointStore.prototype.amend = async function (apply) {
  const next = structuredClone(await this.load());
  if (staged(next) && apply(next) && !staged(next)) cut();
  return amend.call(this, apply);
};
WorkflowCheckpointStore.prototype.applyDecision = async function (id) {
  if (staged(await this.load())) cut();
  return applyDecision.call(this, id);
};
`);
  return { mark, extra: { NODE_OPTIONS: `--import=${pathToFileURL(file).href}` } };
}

describe('a change whose runner is killed', PARALLEL, () => {
  interface Cut { what: string; state: Finished; writer: string; left: string; applied: boolean; step?: 'asking' }
  const cuts: Cut[] = [
    { what: 'after it was staged', state: 'ready_for_human_review', writer: 'intent:say', left: 'ready_for_human_review', applied: false },
    { what: 'right before the write that applies its decision', state: 'ready_for_human_review', writer: 'unapplied', left: 'ready_for_human_review', applied: false },
    { what: 'after its decision was applied', state: 'ready_for_human_review', writer: 'apply:say', left: 'ready_for_human_review', applied: true },
    { what: 'after the job\'s first write', state: 'ready_for_human_review', writer: 'write:ready_for_human_review', left: 'ready_for_human_review', applied: true },
    { what: 'after the change to working, before the prompt', state: 'ready_for_human_review', writer: 'state:ready_for_human_review>working', left: 'working', applied: true },
    { what: 'after it was staged', state: 'handed_over', writer: 'intent:say', left: 'handed_over', applied: false },
    { what: 'right after Ask for changes wrote its record', state: 'handed_over', writer: 'write:handed_over', left: 'handed_over', applied: true, step: 'asking' },
    { what: 'after the change to working, before the prompt', state: 'handed_over', writer: 'state:handed_over>working', left: 'working', applied: true },
  ];
  cuts.forEach(({ what, state, writer, left, applied, step }, index) => {
    test(`${state === 'handed_over' ? 'handed over' : 'ready'}, ${what}: sf serve's start delivers it once, unpinned; a second start adds nothing`, TIMEOUT, async () => {
      const w = await finished(`change-kill-${index}`, state, { turns: [turn('fix'), PREPARED] });
      try {
        const at = await atOf(w);
        const { mark, extra } = writer === 'unapplied' ? await killedBeforeApply(w) : await killedAfter(writer);
        await restart(w, extra);
        await say(w, 'Name the reader.');
        assert.ok(await fired(mark), 'the runner was killed');
        await stop(w.served);
        const cut = await checkpointOf(w);
        const job = await jobOf(w);
        const key = `command:say:${at.checkpoint.position.attempt}`;
        assert.deepEqual([job.state, job.handover?.step ?? undefined, cut.decisions.applied.includes(key), cut.decisions.pending?.id], [left, step, applied, applied ? undefined : key]);
        assert.ok(!(await eventsOf(w.env, T)).some((event) => event.say !== undefined), 'no prompt yet');
        if (step === 'asking') {
          // A file changed in the checkout since the snapshot goes to the worktree too.
          await writeFile(join(w.repo, 'late.txt'), 'late\n');
        }
        await pickedUp(w, at);
        assert.equal((await fakeLog(w.env)).length, 4, 'the message\'s turn and the MR text\'s after the first delivery\'s two');
        if (step === 'asking') {
          assert.equal(git(w.repo, 'show', `${(await jobOf(w)).prepared_commit}:late.txt`), 'late\n');
        }
      } finally {
        await stop(w.served);
      }
    });
  });

  const refusedReplays: Array<{ code: string; state: Finished; set: (w: World) => unknown; back: (w: World) => unknown }> = [
    { code: 'checkout_moved', state: 'handed_over', set: (w) => git(w.repo, 'switch', '-q', 'main'), back: (w) => git(w.repo, 'switch', '-q', BRANCH) },
    { code: 'branch_in_checkout', state: 'ready_for_human_review', set: (w) => git(w.repo, 'checkout', '-q', '--ignore-other-worktrees', BRANCH), back: (w) => git(w.repo, 'switch', '-q', 'main') },
  ];
  for (const { code, state, set, back } of refusedReplays) {
    test(`right before its decision is applied, and its replay refused (${code}): the job and the finished delivery's checkpoint are as they were, no entry is left, and a later message takes the way`, TIMEOUT, async () => {
      const w = await finished(`change-kill-refused-${state === 'handed_over' ? 'handed' : 'ready'}`, state);
      try {
        const at = await atOf(w);
        const job = await readFile(join(w.dir, 'job.json'), 'utf8');
        const kept = async (): Promise<unknown> => {
          const { position, counters, context, results, attempts, usage } = await checkpointOf(w);
          return { position, counters, context, results, attempts, usage };
        };
        const was = await kept();
        const { mark, extra } = await killedBeforeApply(w);
        await restart(w, extra);
        await say(w, 'Name the reader.');
        assert.ok(await fired(mark), 'the runner was killed');
        await stop(w.served);
        assert.equal((await checkpointOf(w)).decisions.pending?.id, `command:say:${at.checkpoint.position.attempt}`);
        await set(w);
        w.served = await serve(w.env);
        await until('the refused message to be retired', async () => (await readdir(join(w.dir, 'queue'))).every((name) => name.startsWith('.said-')));
        await runnerGone(w);
        assert.equal(await readFile(join(w.dir, 'job.json'), 'utf8'), job);
        assert.deepEqual(await kept(), was);
        const { continuations, decisions, superseded } = await checkpointOf(w);
        assert.deepEqual([continuations ?? {}, decisions, superseded], [{}, at.checkpoint.decisions, undefined]);
        assert.equal((await fakeLog(w.env)).length, 2, 'no turn');
        await back(w);
        await told(w, 'Name the reader again.');
        await started(w, 'fix');
        await assertEntry(w, at, true);
        await release(w, 'fix');
        await reach(w, state, 2);
      } finally {
        await stop(w.served);
      }
    });
  }
});

describe('a change asked for after a hand-over that did not succeed', PARALLEL, () => {
  test('refused, since the checkout has changes: the message takes the same way from the ready job, and the new iteration is handed over', TIMEOUT, async () => {
    const w = await finished('change-after-refused', 'ready_for_human_review', { extra: { SF_HANDOFF: 'checkout' }, prepare: (_env, repo) => writeFile(join(repo, 'README.md'), 'hello mine\n') });
    try {
      const at = await atOf(w);
      assert.equal(at.job.handoff_skipped?.code, 'checkout_dirty');
      git(w.repo, 'checkout', '--', 'README.md');
      await told(w, 'Name the reader.');
      await started(w, 'fix');
      await assertEntry(w, at, true);
      await release(w, 'fix');
      await reach(w, 'handed_over', 2);
      await assertEntry(w, at, false);
      await assertToldOnce(w, 1);
    } finally {
      await stop(w.served);
    }
  });

  // A job handed over once, its runner killed in the hand-over of its second iteration, right before the
  // checkout moves onto the branch; sf serve stopped then.
  async function handoverCut(name: string): Promise<World> {
    const w = await finished(name, 'handed_over', { turns: [turn('fix'), PREPARED, held('again'), PREPARED], reviews: [CLEAN, CLEAN] });
    try {
      const cut = join(w.env.home, 'cut');
      await restart(w, await ownGit(w, `case "$*" in *"symbolic-ref -m checkout: moving"*) if [ ! -e '${cut}' ]; then touch '${cut}'; kill -9 $PPID; exit 1; fi;; esac`));
      await told(w, 'Name the reader.');
      await until('the hand-over to be cut off', () => exists(cut));
      await stop(w.served);
      assert.deepEqual([(await jobOf(w)).iteration, (await jobOf(w)).handover?.step], [2, 'handing_over']);
      return w;
    } catch (error) {
      await stop(w.served);
      throw error;
    }
  }

  test('cut off, and undone at sf serve\'s start: the job is ready, the message takes the same way, and the new iteration is handed over', TIMEOUT, async () => {
    const w = await handoverCut('change-after-undone');
    try {
      w.served = await serve(w.env);
      await reach(w, 'ready_for_human_review', 2);
      const at = await atOf(w);
      assert.deepEqual([at.job.handoff_skipped?.code, at.checkpoint.attempts[at.checkpoint.position.attempt!]!.disposition], ['handover_interrupted', 'interrupted']);
      await told(w, 'Name the reader again.');
      await started(w, 'again');
      await assertEntry(w, at, true);
      await release(w, 'again');
      await reach(w, 'handed_over', 3);
      await assertEntry(w, at, false);
      await assertToldOnce(w, 2);
    } finally {
      await stop(w.served);
    }
  });

  test('cut off, and not undone, since the user edited the checkout meanwhile: the job stops, a message there goes on, and the edit stays', TIMEOUT, async () => {
    const w = await handoverCut('change-after-edited');
    try {
      await writeFile(join(w.repo, 'notes.txt'), 'mine\n');
      w.served = await serve(w.env);
      await waitFor(w.served, T, 'needs_human', 2);
      await runnerGone(w);
      const { job, checkpoint } = await atOf(w);
      assert.deepEqual([job.error?.code, job.workflow_superseded, checkpoint.superseded, checkpoint.position.stepId, checkpoint.attempts[checkpoint.position.attempt!]!.disposition], ['handover_interrupted', undefined, undefined, 'handover', 'interrupted']);
      await told(w, 'Name the reader again.');
      await release(w, 'again');
      await reach(w, 'handed_over', 3);
      assert.deepEqual([(await jobOf(w)).workflow_superseded, (await checkpointOf(w)).superseded, await readFile(join(w.repo, 'notes.txt'), 'utf8')], [undefined, undefined, 'mine\n']);
      await assertToldOnce(w, 2);
    } finally {
      await stop(w.served);
    }
  });
});

describe('the runs that keep the classic way', PARALLEL, () => {
  test('a classic claim, handed over: Ask for changes, the turn and the next hand-over, no checkpoint', TIMEOUT, async () => {
    const w = await finished('change-classic', 'handed_over', { engine: 'classic' });
    try {
      await writeFile(join(w.repo, 'notes.txt'), 'mine\n');
      await told(w, 'Keep my notes.');
      await started(w, 'fix');
      assert.equal(await readFile(join(worktreeOf(w.env, T), 'notes.txt'), 'utf8'), 'mine\n');
      await release(w, 'fix');
      await reach(w, 'handed_over', 2);
      assert.equal(await exists(join(w.dir, CHECKPOINT_FILE)), false);
    } finally {
      await stop(w.served);
    }
  });

  test('a run an earlier version pinned at a quick fix: a later message leaves the pin and the checkpoint\'s position, and no continuation', TIMEOUT, async () => {
    const w = await finished('change-pinned', 'ready_for_human_review', { turns: [turn('fix'), PREPARED] });
    try {
      const before = await checkpointOf(w);
      const { position } = before;
      await writeFile(join(w.dir, CHECKPOINT_FILE), `${JSON.stringify({ ...before, superseded: 'quick_fix' }, null, 2)}\n`);
      await w.jobs.write({ ...(await jobOf(w)), workflow_superseded: 'quick_fix' });
      await told(w, 'Name the reader.');
      await reach(w, 'ready_for_human_review', 2);
      const after = await checkpointOf(w);
      assert.deepEqual([(await jobOf(w)).workflow_superseded, after.superseded, after.position, after.continuations ?? {}], ['quick_fix', 'quick_fix', position, {}]);
    } finally {
      await stop(w.served);
    }
  });
});
