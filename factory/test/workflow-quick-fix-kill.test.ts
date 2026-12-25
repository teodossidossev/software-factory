// A quick fix of a finished job (ready for the user's review, or handed over to the checkout) of the
// workflow engine, through the real sf serve, runner and CLI with the fake Claude and Codex, when its
// delivery is cut: MR preparation failing inside the factory once the change of its MR text turn is judged,
// and the runner killed at each cut of its delivery, which sf serve's start picks up alone. Its way without
// a cut is workflow-quick-fix.test.ts's.
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { eventsOf, until } from './support/gate.js';
import { fakeLog, git, runCli, serve, stop, waitFor } from './support/harness.js';
import { actions, asked, assertAskedOnce, checkpointOf, CLEAN, failing, FINDING, type Finished, finished, jobOf, killedAfter, LARGE, logsOf, PARALLEL, PREPARED, quickEvents, quickfix, reach, READY, release, restart, reviewed, runnerGone, sf, small, started, T, TIMEOUT, turn, unpinned, within, type World } from './support/quick-fix-world.js';

describe('a quick fix whose MR text turn changes the code too, MR preparation failing inside the factory once that change is judged', PARALLEL, () => {
  const written = (change: Record<string, unknown>): Record<string, unknown> => ({ ...PREPARED, write: { ...PREPARED.write, ...(change.write as object) } });
  const UNSTARTED = 'its review not started';
  // The change, what fails, the writer that does (undefined: none), its calls passed before, and the last state change's from.
  const failures: Array<[judged: 'full' | 'quick', what: string, writer: string | undefined, skip: number, from: string]> = [
    ['full', 'its state change not written', 'write:awaiting_review', 1, 'preparing_mr'],
    ['full', 'its state change written without its event', 'state:preparing_mr>awaiting_review', 0, 'awaiting_review'],
    ['full', UNSTARTED, undefined, 0, 'awaiting_review'],
    ['full', `${UNSTARTED}, the stop written without its event`, 'state:awaiting_review>needs_human', 0, 'preparing_mr'],
    ['quick', 'its state change not written', 'write:awaiting_review', 1, 'preparing_mr'],
    ['quick', 'its state change written without its event', 'state:preparing_mr>awaiting_review', 0, 'awaiting_review'],
  ];
  failures.forEach(([judged, what, writer, skip, from], index) => {
    test(`judged ${judged}, ${what}: the job stops at the judged iteration, a Retry is refused, and a message gets its review`, TIMEOUT, async () => {
      const w = await finished(`qf-text-failed-${index}`, READY, { turns: [turn('fix'), written(judged === 'full' ? LARGE : turn('text')), turn('after'), PREPARED], reviews: [CLEAN] });
      await within(w, async () => {
        // The review's start reads the new iteration's gate.json: a folder there makes that read fail.
        const gate = join(w.jobs.iterationDir('app', T, 3), 'gate.json');
        await (what.startsWith(UNSTARTED) ? mkdir(gate, { recursive: true }) : undefined);
        await (writer === undefined ? undefined : restart(w, await failing(writer, skip)));
        await asked(w);
        await waitFor(w.served, T, 'needs_human', 3);
        await runnerGone(w);
        const job = await jobOf(w);
        assert.deepEqual([job.error?.code, job.iteration, job.quick_fix?.from, await actions(w), await reviewed(w)], ['mr_failed', 3, judged === 'full' ? undefined : READY, ['asked', 'quick', judged], 1]);
        assert.equal((await eventsOf(w.env, T)).flatMap((event) => (event.state === undefined ? [] : [event.state as { from: string }])).at(-1)?.from, from);
        await rm(gate, { recursive: true, force: true });
        const retried = await runCli(w.env, ['retry', 'app', T]);
        assert.deepEqual([retried.code, (await jobOf(w)).state], [1, 'needs_human'], retried.stdout);
        await sf(w, 'say', 'app', T, 'Go on.');
        await reach(w, READY, 4);
        await unpinned(w);
        assert.deepEqual([await actions(w), await reviewed(w), (await jobOf(w)).quick_fix], [['asked', 'quick', judged], 2, undefined]);
      });
    });
  });

  test('judged full, the event that says so not written: the record is gone all the same, and the change gets its review', TIMEOUT, async () => {
    const w = await finished('qf-text-event', READY, { turns: [turn('fix'), written(LARGE), PREPARED], reviews: [CLEAN] });
    await within(w, async () => {
      await restart(w, await failing('event:quick_fix', 2));
      await asked(w);
      await reach(w, READY, 3);
      await unpinned(w);
      assert.deepEqual([await actions(w), await reviewed(w), (await jobOf(w)).quick_fix], [['asked', 'quick'], 2, undefined]);
    });
  });

  test('judged small, the event that says so not written: the record stays, and the job goes on from that iteration, published once, to MR preparation without a reviewer', TIMEOUT, async () => {
    const texted = { ...written(turn('text')), text: 'Report of text' };
    const w = await finished('qf-text-event-small', READY, { turns: [turn('fix'), texted, { ...PREPARED, startFile: 'again.started', waitFile: 'again.go' }] });
    await within(w, async () => {
      await restart(w, await failing('event:quick_fix', 2));
      await asked(w);
      await started(w, 'again');
      const at = await jobOf(w);
      assert.deepEqual([at.state, at.iteration, at.quick_fix?.from, await reviewed(w)], ['preparing_mr', 3, READY, 1]);
      const published = (): Promise<string[]> => Promise.all(['report.md', 'patch.diff'].map((name) => readFile(join(w.jobs.iterationDir('app', T, 3), name), 'utf8')));
      const [report, patch] = await published();
      assert.match(report!, /^Report of text\n/);
      assert.match(patch!, /^\+hello text$/m);
      await release(w, 'again');
      await reach(w, READY, 3);
      await unpinned(w);
      assert.deepEqual([await published(), (await readdir(join(w.dir, 'iterations'))).sort()], [[report, patch], ['001', '002', '003']]);
      const job = await jobOf(w);
      assert.deepEqual([await actions(w), await reviewed(w), git(w.repo, 'show', `${job.prepared_commit}:README.md`)], [['asked', 'quick'], 1, 'hello text\n']);
      // One turn each: the first delivery's two, the quick fix's, the MR text that changed the code and the MR text after it.
      assert.equal((await fakeLog(w.env)).length, 5);
      const moves = (await eventsOf(w.env, T)).flatMap((event) => (event.state === undefined ? [] : [event.state as { from: string; to: string }]));
      assert.equal(moves.filter(({ from, to }) => from === 'preparing_mr' && to === 'awaiting_review').length, 1);
      await assertAskedOnce(w);
    });
  });
});

describe('a quick fix whose runner is killed', PARALLEL, () => {
  // The quick fix asked for, its runner killed once at the writer (its first skip calls passed), sf serve stopped.
  async function cutAt(w: World, writer: string, skip = 0): Promise<void> {
    const { extra, fired } = await killedAfter(writer, skip);
    await restart(w, extra);
    await quickfix(w);
    await until('the cut', fired);
    await stop(w.served);
  }

  // Each cut: the state the job was finished in, the writer, the state it leaves, whether the entry's
  // decision is applied by then, and how often the message is told in all.
  const cuts: Array<[from: Finished, writer: string, left: string, applied: boolean, prompts?: number]> = [
    [READY, 'intent:say', READY, false],
    [READY, 'apply:say', READY, true],
    [READY, `write:${READY}`, READY, true],
    [READY, 'record:event', READY, true],
    [READY, 'event:quick_fix', READY, true],
    [READY, `state:${READY}>working`, 'working', true],
    [READY, 'prompt', 'working', true, 2], // before the turn's first answer: told again, as a message is
    [READY, 'begun:review_round', 'working', true], // the turn's gate decided, its state change not written
    [READY, 'state:working>awaiting_review', 'awaiting_review', true],
    [READY, 'begun:clean', 'awaiting_review', true],
    [READY, 'state:awaiting_review>preparing_mr', 'preparing_mr', true],
    ['handed_over', 'intent:say', 'handed_over', false],
    ['handed_over', 'write:handed_over', 'handed_over', true],
    ['handed_over', 'event:quick_fix', 'handed_over', true],
    ['handed_over', 'state:handed_over>working', 'working', true],
  ];
  cuts.forEach(([from, writer, left, applied, prompts = 1], index) => {
    test(`${from} at ${writer}: the next start goes on once, a further one changes nothing`, TIMEOUT, async () => {
      const w = await finished(`qf-kill-${index}`, from, { turns: [turn('fix'), PREPARED, PREPARED] });
      await within(w, async () => {
        const key = `command:say:${(await checkpointOf(w)).position.attempt}`;
        await cutAt(w, writer);
        assert.deepEqual([(await jobOf(w)).state, (await checkpointOf(w)).decisions.applied.includes(key)], [left, applied]);
        w.served = await serve(w.env);
        await reach(w, from, 2);
        await unpinned(w);
        assert.deepEqual([await quickEvents(w), await reviewed(w), (await jobOf(w)).quick_fix], [small(1, from), 1, undefined]);
        await assertAskedOnce(w, 1, prompts);
        // The turns: the first delivery's two, the quick fix's and one MR text. A cut comes before the turn it stands at was sent.
        assert.equal((await fakeLog(w.env)).length, 4);
        const before = await logsOf(w);
        await restart(w);
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        assert.deepEqual(await logsOf(w), before);
      });
    });
  });

  test('judged full, cut at the gate of its turn: the next start gives that iteration its review', TIMEOUT, async () => {
    const w = await finished('qf-kill-full', READY, { turns: [LARGE, PREPARED], reviews: [CLEAN] });
    await within(w, async () => {
      await cutAt(w, 'begun:review_round');
      w.served = await serve(w.env);
      await reach(w, READY, 2);
      await unpinned(w);
      assert.deepEqual([await actions(w), await reviewed(w), (await fakeLog(w.env)).length], [['asked', 'full'], 2, 4]);
      await assertAskedOnce(w);
    });
  });

  for (const [name, change, reviews, judged] of [['small', turn('fix'), [], ['asked', 'quick', 'quick']], ['full', LARGE, [CLEAN], ['asked', 'full']]] as const) {
    test(`judged ${name}, cut before the gate of its turn: the turn goes on, and its next iteration is ${name === 'small' ? 'judged as well' : 'reviewed'}`, TIMEOUT, async () => {
      const w = await finished(`qf-kill-judged-${name}`, READY, { turns: [change, change, PREPARED], reviews: [...reviews] });
      await within(w, async () => {
        await cutAt(w, 'event:quick_fix', 1);
        const cut = await jobOf(w);
        assert.deepEqual([cut.state, cut.iteration, cut.quick_fix?.from], ['working', 2, name === 'small' ? READY : undefined]);
        w.served = await serve(w.env);
        await reach(w, READY, 3);
        await unpinned(w);
        assert.deepEqual([await actions(w), await reviewed(w), (await fakeLog(w.env)).length], [judged, 1 + reviews.length, 5]);
        await assertAskedOnce(w);
      });
    });
  }

  for (const judged of ['full', 'quick'] as const) {
    test(`its MR text turn's own change judged ${judged}, cut before the state change to the review: the next start stops the job at the judged iteration, a Retry is refused, and a message gets its review`, TIMEOUT, async () => {
      const change = { ...PREPARED, write: { ...PREPARED.write, ...((judged === 'full' ? LARGE : turn('text')).write as object) } };
      const w = await finished(`qf-kill-text-${judged}`, READY, { turns: [turn('fix'), change, turn('after'), PREPARED], reviews: [CLEAN] });
      await within(w, async () => {
        await cutAt(w, 'event:quick_fix', 2);
        w.served = await serve(w.env);
        await waitFor(w.served, T, 'needs_human', 3);
        const job = await jobOf(w);
        assert.deepEqual([job.error?.code, job.quick_fix?.from, await actions(w), await reviewed(w)], ['mr_serve_restarted', judged === 'full' ? undefined : READY, ['asked', 'quick', judged], 1]);
        const retried = await runCli(w.env, ['retry', 'app', T]);
        assert.deepEqual([retried.code, (await jobOf(w)).state], [1, 'needs_human'], retried.stdout);
        await sf(w, 'say', 'app', T, 'Go on.');
        await reach(w, READY, 4);
        await unpinned(w);
        assert.deepEqual([await actions(w), await reviewed(w), (await jobOf(w)).quick_fix], [['asked', 'quick', judged], 2, undefined]);
      });
    });
  }

  test('once judged small, a size limit lowered before the next start changes nothing', TIMEOUT, async () => {
    const w = await finished('qf-limit-later', READY, {});
    await within(w, async () => {
      await cutAt(w, 'state:working>awaiting_review');
      w.env.extra = { ...w.env.extra, SF_QUICK_FIX_MAX_LINES: '1' };
      w.served = await serve(w.env);
      await reach(w, READY, 2);
      await unpinned(w);
      assert.deepEqual([await quickEvents(w), await reviewed(w)], [small(1), 1]);
      await assertAskedOnce(w);
    });
  });

  // The quick fix of a handed-over job whose Ask for changes failed past its first write, sf serve stopped.
  async function askFailed(w: World): Promise<void> {
    await writeFile(join(w.repo, 'notes.txt'), 'mine\n');
    const lock = join(w.repo, '.git', 'index.lock');
    await writeFile(lock, '');
    const said = await quickfix(w);
    assert.equal(said.code, 1, said.stdout);
    assert.match(said.stderr, /Ask for changes failed after your checkout was saved/);
    await runnerGone(w);
    const { state, handover, quick_fix: record } = await jobOf(w);
    assert.deepEqual([state, handover?.step, record?.from], ['needs_human', 'asking', 'handed_over']);
    await rm(lock);
    await stop(w.served);
  }
  // The request told as an ordinary message (prompts times), its continuation carried out once and its request retired.
  async function assertToldAsMessage(w: World, prompts: number): Promise<void> {
    const [record, ...others] = Object.values((await checkpointOf(w)).continuations ?? {}).filter((each) => each.action === 'say');
    assert.deepEqual([others, typeof record?.continued_at, record?.intent?.effects.filter((effect) => !effect.done)], [[], 'string', []], JSON.stringify(record));
    const events = await eventsOf(w.env, T);
    assert.deepEqual([
      events.filter((event) => typeof event.prompt === 'string' && String(event.say).startsWith(`say: ${record!.input!.request_id} `)).length,
      events.filter((event) => event.type === 'user_action' && event.action === 'say').length, await readdir(join(w.dir, 'queue')),
    ], [prompts, 1, [`.said-${record!.input!.request_id}.json`]]);
  }

  for (const [index, [what, writer, prompts]] of ([
    ['', undefined, 1],
    [', cut again as the job goes to working', 'write:working', 1],
    [', cut again after that state change', 'state:needs_human>working', 1],
    [', cut again at its prompt', 'prompt', 2], // before the turn's first answer: told again, as a message is
  ] as const).entries()) {
    test(`an Ask for changes that cannot be finished: the next start goes on as an ordinary message, reviewed${what}`, TIMEOUT, async () => {
      const w = await finished(`qf-ask-failed-${index}`, 'handed_over', { reviews: [CLEAN], scope: 'README.md, notes.txt' });
      await within(w, async () => {
        await askFailed(w);
        if (writer !== undefined) {
          const { extra, fired } = await killedAfter(writer, 0);
          w.env.extra = { ...w.env.extra, ...extra };
          w.served = await serve(w.env);
          await until('the cut', fired);
          await stop(w.served);
          assert.deepEqual([(await jobOf(w)).state, (await jobOf(w)).quick_fix], ['working', undefined]);
        }
        w.served = await serve(w.env);
        await reach(w, 'handed_over', 2);
        await unpinned(w);
        assert.deepEqual([await actions(w), await reviewed(w), (await fakeLog(w.env)).length, (await jobOf(w)).quick_fix], [[], 2, 4, undefined]);
        await assertToldAsMessage(w, prompts);
        const before = await logsOf(w);
        await restart(w);
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        assert.deepEqual(await logsOf(w), before);
      });
    });
  }

  test('an Ask for changes that cannot be finished, a saved Fix before the message, cut again as that Fix starts: the record is gone with it, and the next start tells an ordinary message', TIMEOUT, async () => {
    const w = await finished('qf-ask-fix', 'handed_over', { delivery: [turn('reader'), turn('fixed'), PREPARED], first: [FINDING, CLEAN], turns: [turn('user')], scope: 'README.md, notes.txt' });
    await within(w, async () => {
      await askFailed(w);
      await w.jobs.writeFixLedger('app', T, 2, { ledger: null, action: 'fix', by: 'factory', counts: {} });
      await w.jobs.writeFix('app', T, { kind: 'iteration', n: 2 }, '## Fix 2\n\nGreet by name.\n');
      const { extra, fired } = await killedAfter('write:working', 0);
      w.env.extra = { ...w.env.extra, ...extra };
      w.served = await serve(w.env);
      await until('the cut', fired);
      await stop(w.served);
      const cut = await jobOf(w);
      assert.deepEqual([cut.state, cut.last_applied_fix?.n, cut.quick_fix], ['working', 2, undefined]);
      w.served = await serve(w.env);
      const told = async (): Promise<unknown[]> => (await eventsOf(w.env, T)).filter((event) => typeof event.prompt === 'string' && event.say !== undefined);
      await until('the message to be told', async () => (await told()).length > 0);
      const said = (await eventsOf(w.env, T)).filter((event) => event.type === 'user_action' && event.action === 'say').length;
      assert.deepEqual([said, (await told()).length, await actions(w), (await jobOf(w)).quick_fix], [1, 1, [], undefined]);
    });
  });
});
