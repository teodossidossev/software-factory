// A quick fix of a finished job (ready for the user's review, or handed over to the checkout) of the
// workflow engine, through the real sf serve, runner and CLI with the fake Claude and Codex: it takes a
// message's way back to the Fix step on the run's frozen workflow, its change is judged as its iteration
// is published (src/execution/quick-fix-step.ts), and a small one passes its round without a reviewer
// while any other gets the full one. Its refusals, each before the job's first write; a conflict at its
// commit, a Tests Fix, a pause and a limit inside it; and a run pinned earlier, which keeps the classic
// way. An MR preparation that fails inside the factory after its text turn changed the code, and the runner
// killed at each cut of the delivery, are workflow-quick-fix-kill.test.ts's.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { type HeldLock, tryLock } from '../src/pid-lock.js';
import { lockPath } from '../src/runner.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import type { Group, Step } from '../src/workflow-schema.js';
import { SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1 } from '../src/workflow-snapshot.js';
import { eventsOf, until, worktreeOf } from './support/gate.js';
import { codexLog, git, runCli, waitFor } from './support/harness.js';
import { actions, asked, assertAskedOnce, checkpointOf, CLEAN, failing, FINDING, finished, jobOf, killedAfter, LARGE, logsOf, type Options, PARALLEL, PREPARED, quickEvents, quickfix, reach, READY, release, restart, reviewed, runnerGone, sf, small, started, T, TIMEOUT, turn, unpinned, within, type World } from './support/quick-fix-world.js';

const BRANCH = 'E-1-greet-the-reader';
const accepts = (path: string): unknown => ({ output: { ...CLEAN.output, accepted_sensitive: [path] } });
// A turn that tells it started (<name>.started) and waits for the test (<name>.go), then changes the README.
const held = (name: string): Record<string, unknown> => ({ ...turn(name), startFile: `${name}.started`, waitFile: `${name}.go` });

// A change of README.md pushed to the base meanwhile, with this many new files beside it.
async function pushUpstream(w: World, others: number): Promise<void> {
  const upstream = join(await mkdtemp(join(tmpdir(), 'sf-upstream-')), 'app');
  execFileSync('git', ['clone', '-q', git(w.repo, 'remote', 'get-url', 'origin').trim(), upstream]);
  await writeFile(join(upstream, 'README.md'), 'hello upstream\n');
  for (let index = 0; index < others; index += 1) {
    await writeFile(join(upstream, `other-${index}.txt`), 'other\n');
  }
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-q', '-m', 'upstream');
  git(upstream, 'push', '-q', 'origin', 'main');
}
const RESOLVED = { write: { 'README.md': 'hello user and upstream\n' }, text: 'Resolved.' };

// The steps begun since the run was as before says, in order (the checks beside them left out).
const FLOW = ['fix', 'review_round', 'claude_review', 'codex_gate', 'simplify', 'mr_text', 'last_review', 'evidence', 'commit', 'handover'];
const begunSince = (before: WorkflowCheckpointV1, after: WorkflowCheckpointV1): string[] =>
  Object.keys(after.attempts).sort().filter((id) => before.attempts[id] === undefined).map((id) => after.attempts[id]!.stepId).filter((step) => FLOW.includes(step));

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

describe('a small quick fix of a finished workflow job', PARALLEL, () => {
  test('in a ready job, the gate and a last review configured: a turn, a new MR text and commit, no reviewer; the same again', TIMEOUT, async () => {
    const said = { output: { summary: 'Nothing to say.', comments: [] } };
    const w = await finished('qf-ready', READY, { gates: [CLEAN], lastReview: true, first: [CLEAN, said], turns: [held('fix'), PREPARED, turn('again'), PREPARED] });
    await within(w, async () => {
      const before = await checkpointOf(w);
      const reviewers = async (): Promise<number[]> => [await reviewed(w), (await codexLog(w.env)).length];
      const read = await reviewers();
      await asked(w);
      await started(w, 'fix');
      const at = await jobOf(w);
      assert.deepEqual([at.state, at.prepared_commit, at.quick_fix?.from], ['working', null, READY]);
      const entered = await checkpointOf(w);
      const record = entered.continuations![`command:say:${before.position.attempt}`]!;
      assert.ok(record.route === 'workflow' && record.decision.kind === 'back');
      assert.deepEqual([record.decision.to, entered.position], ['fix', { stepId: 'fix', attempt: record.destination_attempt }]);
      await release(w, 'fix');
      await reach(w, READY, 2);
      await unpinned(w);
      assert.deepEqual(begunSince(before, await checkpointOf(w)), ['fix', 'review_round', 'mr_text', 'evidence', 'commit']);
      assert.deepEqual([await reviewers(), await quickEvents(w)], [read, small(1)]);
      const job = await jobOf(w);
      assert.deepEqual([job.quick_fix, git(w.repo, 'show', `${job.prepared_commit}:README.md`)], [undefined, 'hello fix\n']);
      await assertAskedOnce(w);
      await asked(w, 'And again.');
      await reach(w, READY, 3);
      await unpinned(w);
      assert.deepEqual([await reviewers(), await quickEvents(w)], [read, [...small(1), ...small(2)]]);
      await assertAskedOnce(w, 2);
    });
  });

  test('in a handed-over job, the hand-over switched off since: the user\'s edit comes back and counts, and it is handed over again', TIMEOUT, async () => {
    const w = await finished('qf-handed', 'handed_over', { turns: [held('fix'), PREPARED], scope: 'README.md, notes.txt' });
    await within(w, async () => {
      await restart(w, { SF_HANDOFF: 'off' });
      const before = await checkpointOf(w);
      await writeFile(join(w.repo, 'notes.txt'), 'mine\n');
      await asked(w);
      await started(w, 'fix');
      assert.equal(await readFile(join(worktreeOf(w.env, T), 'notes.txt'), 'utf8'), 'mine\n');
      await release(w, 'fix');
      await reach(w, 'handed_over', 2);
      await unpinned(w);
      assert.deepEqual(begunSince(before, await checkpointOf(w)), ['fix', 'review_round', 'mr_text', 'evidence', 'commit', 'handover']);
      assert.deepEqual([await quickEvents(w), await reviewed(w)], [small(1, 'handed_over', 2, 3), 1]);
      await assertAskedOnce(w);
    });
  });

  test('two one after the other, each measured from the job as the user had it; a message after them is reviewed', TIMEOUT, async () => {
    // The first adds a line the second keeps: three lines from the first delivery to either, two from the one to the other.
    const greeting = (name: string): Record<string, unknown> => ({ write: { 'README.md': `hello ${name}\nand welcome\n` }, text: `Report of ${name}` });
    const w = await finished('qf-twice', READY, { turns: [greeting('one'), PREPARED, greeting('two'), PREPARED, turn('three'), PREPARED], reviews: [CLEAN] });
    await within(w, async () => {
      await asked(w, 'One.');
      await reach(w, READY, 2);
      await asked(w, 'Two.');
      await reach(w, READY, 3);
      assert.equal(await reviewed(w), 1);
      await sf(w, 'say', 'app', T, 'Three.');
      await reach(w, READY, 4);
      await unpinned(w);
      assert.deepEqual([await quickEvents(w), await reviewed(w)], [[...small(1, READY, 1, 3), ...small(2)], 2]);
    });
  });

  for (const [name, title, options, reviews, judged] of [
    ['tests-small', 'a Tests Fix inside it is judged again: still small, no review', { command: 'grep -q reader README.md', turns: [turn('user'), turn('user, dear reader'), PREPARED] }, [], ['asked', 'quick', 'quick']],
    ['tests-large', 'a Tests Fix inside it is judged again: too large now, the full round', { command: 'grep -q reader README.md', turns: [turn('user'), LARGE, PREPARED] }, [CLEAN], ['asked', 'quick', 'full']],
    ['text-small', 'a change made by its MR text turn is judged too: still small, no review', { turns: [turn('fix'), { ...PREPARED, write: { ...PREPARED.write, ...(turn('text').write as object) } }, PREPARED] }, [], ['asked', 'quick', 'quick']],
    ['text-large', 'a change made by its MR text turn is judged too: too large now, the full round', { turns: [turn('fix'), { ...PREPARED, write: { ...PREPARED.write, ...LARGE.write } }, PREPARED] }, [CLEAN], ['asked', 'quick', 'full']],
  ] as Array<[string, string, Options, unknown[], string[]]>) {
    test(title, TIMEOUT, async () => {
      const w = await finished(`qf-${name}`, READY, { ...options, reviews });
      await within(w, async () => {
        await asked(w);
        await reach(w, READY, 3);
        await unpinned(w);
        assert.deepEqual([await actions(w), await reviewed(w)], [judged, 1 + reviews.length]);
        await assertAskedOnce(w);
      });
    });
  }

  test('the reviews switched off since the claim: a small one goes on, a full one waits for the user', TIMEOUT, async () => {
    const w = await finished('qf-review-off', READY, { turns: [turn('fix'), PREPARED, LARGE] });
    await within(w, async () => {
      await restart(w, { SF_REVIEW: 'off' });
      await asked(w);
      await reach(w, READY, 2);
      await assertAskedOnce(w);
      await asked(w, 'More.');
      await waitFor(w.served, T, 'awaiting_review', 3);
      await unpinned(w);
      assert.deepEqual([(await checkpointOf(w)).position.stepId, (await jobOf(w)).quick_fix, await actions(w)], ['review_round', undefined, ['asked', 'quick', 'asked', 'full']]);
    });
  });

  for (const [name, title, others, reviews] of [
    ['small', 'still small, no review', 0, []],
    ['full', 'too large with the base\'s change, both reviewers', 3, [CLEAN]],
  ] as const) {
    test(`a conflict at its commit is judged again after the conflict turn: ${title}`, TIMEOUT, async () => {
      const w = await finished(`qf-conflict-${name}`, READY, { gates: [CLEAN, CLEAN], turns: [held('fix'), PREPARED, RESOLVED, PREPARED], reviews: [...reviews], origin: true });
      await within(w, async () => {
        await asked(w);
        await started(w, 'fix');
        await pushUpstream(w, others);
        await release(w, 'fix');
        await reach(w, READY, 3);
        await unpinned(w);
        assert.deepEqual([await actions(w), await reviewed(w), (await codexLog(w.env)).length], [['asked', 'quick', others === 0 ? 'quick' : 'full'], 1 + reviews.length, 1 + reviews.length]);
        await assertAskedOnce(w);
      });
    });
  }
});

describe('a quick fix whose change is not small', PARALLEL, () => {
  const cases: Array<{ what: string; options: Options; reason: RegExp }> = [
    { what: 'over the size limit', options: { extra: { SF_QUICK_FIX_MAX_LINES: '1' } }, reason: /size: 2 lines/ },
    { what: 'outside the Task\'s scope', options: { scope: 'notes.txt', first: [accepts('README.md')], reviews: [FINDING, accepts('README.md')] }, reason: /README\.md/ },
    { what: 'on a sensitive path', options: { scope: 'README.md, package.json', reviews: [FINDING, accepts('package.json')], turns: [{ write: { 'package.json': '{}\n' }, text: 'fix' }, turn('reviewed'), PREPARED] }, reason: /package\.json/ },
  ];
  cases.forEach(({ what, options, reason }, index) => {
    test(`${what}: the round with its reviewers, its finding fixed`, TIMEOUT, async () => {
      const w = await finished(`qf-full-${index}`, READY, { turns: [turn('fix'), turn('reviewed'), PREPARED], reviews: [FINDING, CLEAN], ...options });
      await within(w, async () => {
        const before = await checkpointOf(w);
        await asked(w);
        await reach(w, READY, 3);
        await unpinned(w);
        const [first, second, ...others] = await quickEvents(w);
        assert.deepEqual([first, second?.action, others], [small(1)[0], 'full', []]);
        assert.match(JSON.stringify(second!.reasons), reason);
        assert.deepEqual(begunSince(before, await checkpointOf(w)).filter((step) => step !== 'claude_review'), ['fix', 'review_round', 'fix', 'review_round', 'mr_text', 'evidence', 'commit']);
        assert.equal(await reviewed(w), 3);
        await assertAskedOnce(w);
      });
    });
  });

  test('on a frozen workflow without the stock review routes: full whatever its size, with that reason', TIMEOUT, async () => {
    const w = await finished('qf-own-round', READY, { reviews: [CLEAN] });
    await within(w, async () => {
      await refreeze(w, (workflow) => {
        const round = workflow.flow.children.find((child) => child.id === 'review_round') as Group;
        delete (round.children.find((child) => child.id === 'claude_review') as Step).when;
      });
      await asked(w);
      await reach(w, READY, 2);
      await unpinned(w);
      const [, judged] = await quickEvents(w);
      assert.deepEqual([judged!.action, judged!.reasons, await reviewed(w)], ['full', ['review: the workflow has review steps of its own'], 2]);
      await assertAskedOnce(w);
    });
  });

  test('one that cannot be read, its baseline gone from the repository: full, with that reason', TIMEOUT, async () => {
    const w = await finished('qf-unread', READY, { turns: [held('fix'), PREPARED], reviews: [CLEAN] });
    await within(w, async () => {
      await asked(w);
      await started(w, 'fix');
      const job = await jobOf(w);
      await w.jobs.write({ ...job, quick_fix: { ...job.quick_fix!, tree: '1'.repeat(40) } });
      await release(w, 'fix');
      await reach(w, READY, 2);
      const [, judged] = await quickEvents(w);
      assert.deepEqual([judged!.action, await reviewed(w)], ['full', 2]);
      assert.match(JSON.stringify(judged!.reasons), /^\["unknown: /);
    });
  });

  test('a stop at the gate of its turn: the job stops at the judged iteration, no longer a quick fix', TIMEOUT, async () => {
    const w = await finished('qf-gate-stop', READY, { turns: [LARGE] });
    await within(w, async () => {
      // A review that resumes a session is a setting its launch cannot apply: the gate that plans it stops the job.
      await refreeze(w, (workflow) => {
        const round = workflow.flow.children.find((child) => child.id === 'review_round') as Group;
        (round.children.find((child) => child.id === 'claude_review') as Step).session = { resume: 'implement' };
      });
      await asked(w);
      await waitFor(w.served, T, 'needs_human', 2);
      await runnerGone(w);
      const job = await jobOf(w);
      assert.deepEqual([job.error?.code, job.quick_fix, await actions(w), await reviewed(w)], ['workflow_setting_unsupported', undefined, ['asked', 'full'], 1]);
    });
  });
});

describe('a quick fix whose turn\'s end fails inside the factory once its change is judged', PARALLEL, () => {
  for (const [name, change, judged, from] of [['full', LARGE, 'full', undefined], ['small', turn('fix'), 'quick', READY]] as const) {
    test(`judged ${name}, the ledger unreadable: the job stops at the judged iteration, and a message gets its review`, TIMEOUT, async () => {
      const w = await finished(`qf-ledger-${name}`, READY, { turns: [{ ...change, startFile: 'fix.started', waitFile: 'fix.go' }, turn('after'), PREPARED], reviews: [CLEAN] });
      await within(w, async () => {
        await asked(w);
        await started(w, 'fix');
        await writeFile(join(w.dir, 'ledger.json'), 'not a ledger');
        await release(w, 'fix');
        await waitFor(w.served, T, 'needs_human', 2);
        await runnerGone(w);
        const job = await jobOf(w);
        assert.deepEqual([job.error?.code, job.iteration, job.quick_fix?.from, await actions(w), await reviewed(w)], ['publish_failed', 2, from, ['asked', judged], 1]);
        await rm(join(w.dir, 'ledger.json'));
        await sf(w, 'say', 'app', T, 'Go on.');
        await reach(w, READY, 3);
        await unpinned(w);
        assert.deepEqual([await actions(w), await reviewed(w), (await jobOf(w)).quick_fix], [['asked', judged], 2, undefined]);
      });
    });
  }

  test('judged full, its state change to the review failing: the job stops from there, no longer a quick fix, and a message gets its review', TIMEOUT, async () => {
    const w = await finished('qf-review-failed', READY, { turns: [LARGE, turn('after'), PREPARED], reviews: [CLEAN] });
    await within(w, async () => {
      await restart(w, await failing('state:working>awaiting_review'));
      await asked(w);
      await waitFor(w.served, T, 'needs_human', 2);
      await runnerGone(w);
      const job = await jobOf(w);
      assert.deepEqual([job.error?.code, job.quick_fix, await actions(w), await reviewed(w)], ['publish_failed', undefined, ['asked', 'full'], 1]);
      assert.deepEqual((await eventsOf(w.env, T)).flatMap((event) => (event.state === undefined ? [] : [event.state as { from: string; to: string }])).at(-1)?.from, 'awaiting_review');
      await sf(w, 'say', 'app', T, 'Go on.');
      await reach(w, READY, 3);
      await unpinned(w);
      assert.deepEqual([await actions(w), await reviewed(w)], [['asked', 'full'], 2]);
    });
  });
});

describe('a quick fix with a conflict at its commit, stopped once the resolution is judged and before the checkpoint settles the commit', PARALLEL, () => {
  const cases = (['full', 'quick'] as const).flatMap((judged) => (['the settlement failing', 'the runner killed after the event'] as const).map((what) => [judged, what] as const));
  cases.forEach(([judged, what], index) => {
    test(`judged ${judged}, ${what}: the recovery stop at the judged iteration, ${judged === 'full' ? 'no longer a quick fix' : 'still a quick fix'}, the conflict's record kept and nothing going on from there`, TIMEOUT, async () => {
      const w = await finished(`qf-conflict-cut-${index}`, READY, { turns: [turn('fix'), PREPARED, RESOLVED], origin: true });
      await within(w, async () => {
        const killed = what === 'the settlement failing' ? undefined : await killedAfter('event:quick_fix', 2); // asked, quick, then the resolution's
        await restart(w, killed?.extra ?? await failing('complete:commit'));
        await pushUpstream(w, judged === 'full' ? 3 : 0);
        await quickfix(w);
        if (killed !== undefined) {
          await until('the cut', killed.fired);
          await restart(w);
        }
        await waitFor(w.served, T, 'needs_human', 3);
        await runnerGone(w);
        const job = await jobOf(w);
        const record = JSON.parse(await readFile(join(w.dir, 'commit-conflict.json'), 'utf8')) as { pre_rebase_oid: string; commit_attempt: string };
        assert.deepEqual([job.error?.code, job.quick_fix?.from, await actions(w), await reviewed(w)], ['workflow_recovery_invalid', judged === 'full' ? undefined : READY, ['asked', 'quick', judged], 1]);
        assert.ok(job.error!.message.includes(record.pre_rebase_oid), job.error!.message);
        const { attempts, position } = await checkpointOf(w);
        assert.deepEqual([position.attempt, attempts[record.commit_attempt]?.disposition, attempts[record.commit_attempt]?.settled_sessions?.length], [record.commit_attempt, 'active', 1]);
        for (const words of [['retry', 'app', T], ['say', 'app', T, 'Go on.']]) {
          const said = await runCli(w.env, words);
          assert.deepEqual([said.code, (await jobOf(w)).state], [1, 'needs_human'], said.stdout);
          assert.match(said.stderr, /Restart or Abort the job\./);
        }
        await runnerGone(w);
        const before = [await jobOf(w), ...await logsOf(w)];
        await restart(w);
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        assert.deepEqual([await jobOf(w), ...await logsOf(w)], before);
      });
    });
  });
});

describe('a quick fix whose turn does not end', PARALLEL, () => {
  test('a turn that fails stops the job; a message then ends the quick fix, and its iteration is reviewed', TIMEOUT, async () => {
    const w = await finished('qf-failed', READY, { turns: [{ subtype: 'error_during_execution', errors: ['It broke.'] }, turn('after'), PREPARED], reviews: [CLEAN] });
    await within(w, async () => {
      await asked(w);
      await waitFor(w.served, T, 'needs_human', 1);
      await runnerGone(w);
      const stopped = await jobOf(w);
      assert.deepEqual([stopped.error?.code, stopped.quick_fix?.from], ['turn_failed', READY]);
      await sf(w, 'say', 'app', T, 'Go on.');
      await reach(w, READY, 2);
      await unpinned(w);
      assert.deepEqual([await actions(w), await reviewed(w)], [['asked'], 2]);
    });
  });

  test('a turn that stops the job before its first answer: the next message\'s runner tells the quick fix again first, and the change of both is reviewed', TIMEOUT, async () => {
    const w = await finished('qf-unanswered', READY, { turns: [{ startupFailure: 'The sandbox could not start.' }, turn('fix'), turn('both'), PREPARED], reviews: [CLEAN] });
    await within(w, async () => {
      await asked(w);
      await waitFor(w.served, T, 'needs_human', 1);
      await runnerGone(w);
      await sf(w, 'say', 'app', T, 'Go on.');
      await reach(w, READY, 2);
      await unpinned(w);
      const told = (await eventsOf(w.env, T)).filter((event) => event.by === 'user' && typeof event.prompt === 'string').map((event) => String(event.prompt).split('\n')[0]);
      assert.deepEqual([told, await actions(w), await reviewed(w)], [['Greet the user.', 'Greet the user.', 'Go on.'], ['asked'], 2]);
      assert.equal((await jobOf(w)).quick_fix, undefined);
    });
  });

  for (const [name, title, cut, message] of [
    ['limit', 'the usage limit, then a Resume', { subtype: 'error_during_execution', errors: ["You've hit your limit · try again in 2 hours"] }, []],
    ['pause', 'a Pause, then a Resume', { ...turn('fix'), startFile: 'fix.started', hangTool: {} }, []],
    ['message', 'a Pause, then a Resume with a message', { ...turn('fix'), startFile: 'fix.started', hangTool: {} }, ['Greet the guest instead.']],
  ] as const) {
    test(`${title}: still a quick fix, judged by its size`, TIMEOUT, async () => {
      const w = await finished(`qf-${name}`, READY, { turns: [cut, turn('guest'), PREPARED] });
      await within(w, async () => {
        await asked(w);
        if (name !== 'limit') {
          await started(w, 'fix');
          await sf(w, 'pause', 'app', T);
        }
        await waitFor(w.served, T, name === 'limit' ? 'waiting_limit' : 'paused', 1);
        await runnerGone(w);
        assert.equal((await jobOf(w)).quick_fix?.from, READY);
        await sf(w, 'resume', 'app', T, ...message);
        await reach(w, READY, 2);
        await unpinned(w);
        assert.deepEqual([await quickEvents(w), await reviewed(w)], [small(1), 1]);
      });
    });
  }
});

describe('a quick fix that is refused', PARALLEL, () => {
  // Refused with these words: the job, its logs and its checkpoint as they were (a withdrawn continuation left out).
  async function refused(w: World, message: string, words: RegExp): Promise<void> {
    const records = async (): Promise<unknown[]> => {
      const [events, decisions, checkpoint] = await logsOf(w);
      const { continuations: _continuations, ...run } = JSON.parse(checkpoint!) as WorkflowCheckpointV1;
      return [events, decisions, run, await jobOf(w)];
    };
    const before = await records();
    const said = await quickfix(w, message);
    assert.equal(said.code, 1, said.stdout);
    assert.match(said.stderr, words);
    await runnerGone(w);
    assert.deepEqual(await records(), before);
  }

  test('an empty message, a job without a prepared commit, and a second one while the job works', TIMEOUT, async () => {
    const w = await finished('qf-refused', READY, { turns: [held('fix'), PREPARED] });
    await within(w, async () => {
      await refused(w, ' ', /message/i);
      const job = await jobOf(w);
      await w.jobs.write({ ...job, prepared_commit: null });
      await refused(w, 'Greet the user.', /no prepared commit to measure a quick fix against/);
      await w.jobs.write(job);
      await asked(w);
      await started(w, 'fix');
      const before = [await checkpointOf(w), await quickEvents(w)];
      assert.equal((await quickfix(w, 'And the guest.')).code, 1);
      assert.deepEqual([await checkpointOf(w), await quickEvents(w)], before);
      await release(w, 'fix');
      await reach(w, READY, 2);
      await unpinned(w);
      assert.deepEqual(await quickEvents(w), small(1));
    });
  });

  test('the job\'s branch in the user\'s checkout; free again, the same quick fix works', TIMEOUT, async () => {
    const w = await finished('qf-branch', READY, {});
    await within(w, async () => {
      git(w.repo, 'checkout', '-q', '--ignore-other-worktrees', BRANCH);
      await refused(w, 'Greet the user.', /checkout/);
      git(w.repo, 'checkout', '-q', 'main');
      await asked(w);
      await reach(w, READY, 2);
      await unpinned(w);
      assert.deepEqual(await quickEvents(w), small(1));
    });
  });

  test('a run over its frozen budget', TIMEOUT, async () => {
    const w = await finished('qf-budget', READY, {});
    await within(w, async () => {
      await refreeze(w, (workflow) => { workflow.limits.cost_usd = 0.0001; });
      await refused(w, 'Greet the user.', /cost limit reached/i);
    });
  });
});

test('a run pinned to the classic engine earlier takes its quick fix there', TIMEOUT, async () => {
  const w = await finished('qf-pinned', READY, {});
  await within(w, async () => {
    await w.jobs.write({ ...(await jobOf(w)), workflow_superseded: 'command' });
    const { position } = await checkpointOf(w);
    await asked(w);
    await reach(w, READY, 2);
    const after = await checkpointOf(w);
    assert.deepEqual([(await jobOf(w)).workflow_superseded, after.position, after.continuations ?? {}], ['command', position, {}]);
    assert.deepEqual([await quickEvents(w), await reviewed(w)], [small(1), 1]);
  });
});
