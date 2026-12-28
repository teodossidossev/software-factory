// A row of a workspace's own steps after Implement and the one Fix that it sends: the requests that no command
// gives, an answer or a Retry that comes late, a saved end that is damaged, gone or could not be told, and a row
// whose Fix is too long for its room. The other tests of these steps stand in own-step.test.ts. The tests run
// one after the other here: some have a factory in the test's own process, others run up to 125 commands.
import assert from 'node:assert/strict';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { commandStop } from '../src/execution/own-command.js';
import { leftOut, MAX_ROW_FIX_BYTES, rowFixText } from '../src/execution/reader-fix.js';
import { STEP_CONTROLS } from '../src/execution/workflow-step-control.js';
import type { Job } from '../src/jobs.js';
import { MAX_COMMENTS } from '../src/last-review.js';
import { MAX_FIX_BYTES } from '../src/task-file.js';
import { MAX_OVERLAY_BYTES } from '../src/workflow-overlay.js';
import { ROW_BYTES, ROW_LINE_BYTES, rowLengthProblems } from '../src/workflow-readers.js';
import { worktreeOf } from './support/gate.js';
import { temp } from './support/harness.js';
import {
  answer, ASKS_GO, CLEAN, comment, done, endedWith, type Fields, FIRST, FIXED, FIXED_AGAIN, fixText, flow, GO, HANGS, inserted, inState, mixed, nextOf, noted, ownEvents, PREPARED, ranIn, ranOf, ready, saidNo, sentFix, STEP,
  T, TESTS_FAIL, TIMEOUT, turnsOf, unseen, WORDS, type World,
} from './support/own-step.js';
import { answered as answerIn, APP, ask, command, eventually as within, scanTechnicalRetries, TICKET, world, type World as FactoryWorld } from './support/own-workflow.js';

// The same row in a job whose factory runs in the test, which can give the requests that no command gives.
describe('what the factory asks for by itself, and an answer or a Retry that comes late', () => {
  const inFactory = (name: string, steps: string[], work: (run: FactoryWorld) => Promise<void>, { turns = [], refusing }: { turns?: Fields[]; refusing?: true } = {}): void => {
    test(name, TIMEOUT, async () => {
      const run = await world([CLEAN], { reviewed: true, code: { settings: inserted(...steps), turns: [FIRST, ...turns] }, ...(refusing === true ? { refusing: '' } : {}) });
      try {
        await (refusing === true ? unlink(join(run.env.home, 'refuse')) : undefined);
        await run.start();
        await work(run);
      } finally {
        await run.cleanup();
      }
    });
  };
  const stoppedAt = (run: FactoryWorld, code: string, not?: string): Promise<Job> => within(run.job, ({ state, error, updated_at: at }) => state === 'needs_human' && error?.code === code && at !== not);
  const fixIn = (run: FactoryWorld): Promise<string | undefined> => run.jobs.readFix(APP, TICKET, { kind: 'iteration', n: 1 });
  const reviewed = (run: FactoryWorld, iteration: number): Promise<unknown> => within(run.prompts, (prompts) => prompts.some((prompt) => prompt.startsWith(`Code review of iteration ${iteration} `)));

  inFactory('the factory\'s own Retry review starts a command that the sandbox refused, once', [noted('before', `: > "$HOME/refuse"; ${TESTS_FAIL}`), noted('setup')], async (run) => {
    const stopped = await stoppedAt(run, 'review_failed');
    assert.deepEqual(await ranOf(run.env.home), ['before']);
    await unlink(join(run.env.home, 'refuse'));
    await scanTechnicalRetries(run, stopped);
    await reviewed(run, 2);
    assert.deepEqual([await ranOf(run.env.home), (await run.events('technical_retry')).map(({ outcome }) => outcome)], [['before', 'setup'], ['planned', 'started']]);
    assert.equal((await fixIn(run))!.replace(/<!-- continuation: \S+ -->\n\n/, ''), fixText(endedWith('before', 3, '2 tests failed')));
  }, { turns: [FIXED], refusing: true });

  inFactory('a command whose end nobody saw runs again only for a person\'s Retry at this stop: not for the factory\'s and not for one from an older stop', [noted('setup', '[ -e "$HOME/release" ] || exit 143')], async (run) => {
    const first = await stoppedAt(run, 'own_command_unknown');
    const old = commandStop(first, await run.checkpoint());
    await run.retry();
    const second = await stoppedAt(run, 'own_command_unknown', first.updated_at);
    const ran = await ranOf(run.env.home);
    assert.equal(ran.length, 2);
    const byFactory = /The factory does not run a command again by itself\./;
    await assert.rejects(run.execution.retryMr(APP, TICKET, true), { code: 'invalid_state', message: byFactory });
    // One that waited in line while the job came to this stop.
    for (const queued of [{ asked_at: old }, { by_factory: true }]) {
      await assert.rejects(run.send({ kind: 'retry', ...queued } as Parameters<typeof run.send>[0]), { code: 'invalid_state', message: /^The job has stopped anew since this Retry was asked for/ });
    }
    assert.deepEqual([(await run.job()).updated_at, (await run.job()).error, await ranOf(run.env.home)], [second.updated_at, second.error, ran]);
    await run.send({ kind: 'move' }).then(() => assert.fail('the job was moved'), ({ message }: Error) => assert.equal(message, STEP_CONTROLS));
    await writeFile(join(run.env.home, 'release'), '');
    await run.retry();
    await reviewed(run, 1);
    assert.deepEqual([(await ranOf(run.env.home)).length, await fixIn(run)], [3, undefined]);
  });

  inFactory('a command whose unknown end cannot be told in the Stream waits at its own stop all the same', [noted('setup', 'until [ -e "$HOME/release" ]; do sleep 0.05; done; exit 143')], async (run) => {
    await within(() => ranOf(run.env.home), (ran) => ran.length === 1);
    await run.points.arm('saved', 'fail');
    await writeFile(join(run.env.home, 'release'), '');
    const { error } = await within(run.job, ({ state }) => state === 'needs_human');
    assert.deepEqual([error?.code, await run.events('own_step')], ['own_command_unknown', []]);
    await answerIn(run, 'yes');
    await reviewed(run, 1);
    assert.equal((await ranOf(run.env.home)).length, 1);
  });

  inFactory('an answer to an older stop is refused, and one that could not be saved is asked for again', [ask('go', GO), noted('setup', 'exit 143')], async (run) => {
    const { updated_at: old } = await stoppedAt(run, 'workflow_question');
    await assert.rejects(run.send({ kind: 'move' }), { code: 'invalid_state', message: STEP_CONTROLS });
    await run.points.arm('writing', 'fail');
    await assert.rejects(answerIn(run, 'no', 'Too windy.'), { code: 'answer_unsaved', message: 'The last answer could not be saved. Answer again.' });
    const again = await stoppedAt(run, 'workflow_question', old);
    assert.deepEqual([again.error!.message, await run.events('own_step')], [`${ASKS_GO}\nThe last answer could not be saved.`, []]);
    const late = { code: 'invalid_state', message: 'The job has moved on since the page showed this stop. Look at it again.' };
    await assert.rejects(run.execution.answerStep(APP, TICKET, 'yes', '', old), late);
    await answerIn(run, 'no', 'Too windy.');
    const { updated_at: at } = await stoppedAt(run, 'own_command_unknown');
    await assert.rejects(run.send({ kind: 'answer', answer: 'yes', text: '', at: again.updated_at }), late);
    assert.equal((await run.job()).updated_at, at);
    await run.points.arm('writing', 'fail');
    await assert.rejects(answerIn(run, 'no', 'It fell.'), { code: 'answer_unsaved' });
    assert.match((await stoppedAt(run, 'own_command_unknown', at)).error!.message, /^The step setup has no result\. The last answer could not be saved\./);
    await answerIn(run, 'no', 'It fell.');
    await reviewed(run, 2);
    assert.deepEqual([await fixIn(run), await ranOf(run.env.home)], [fixText(saidNo('Too windy.'), unseen('setup', 'It fell.')), ['setup']]);
  }, { turns: [FIXED] });

  // A step of the row: at waits until it is under way, and end ends it. Its command fails, or a person says No.
  const ENDS = {
    'a failed command': { id: 'setup', step: noted('setup', `${HANGS}; ${TESTS_FAIL}`), block: endedWith('setup', 3, '2 tests failed'), ran: ['setup'], async at(run: FactoryWorld) { await within(() => ranOf(run.env.home), (ran) => ran.includes('setup')); }, end: (run: FactoryWorld) => writeFile(join(run.env.home, 'release'), '') },
    'a No': { id: 'go', step: ask('go', GO), block: saidNo('Too windy.'), ran: [], async at(run: FactoryWorld) { await stoppedAt(run, 'workflow_question'); }, end: (run: FactoryWorld) => answerIn(run, 'no', 'Too windy.') },
  };
  const lastLine = ({ error }: Job): string => error!.message.split('\n').at(-1)!;
  const sentIn = async (run: FactoryWorld): Promise<string | undefined> => (await fixIn(run))?.replace(/<!-- continuation: \S+ -->\n\n/, '');

  // The result of the visit in place, published under its mark, written anew. What comes back restores it.
  // Without a change the file goes.
  async function spoil(run: FactoryWorld, change?: (text: string) => string): Promise<() => Promise<void>> {
    const { position, attempts } = await run.checkpoint();
    const { own_launch: launch } = attempts[position.attempt!]!;
    const path = join(run.jobs.iterationDir(APP, TICKET, launch!.iteration), `skill.result-${launch!.session}.json`);
    const text = await readFile(path, 'utf8');
    await (change === undefined ? unlink(path) : writeFile(path, change(text)));
    return () => writeFile(path, text);
  }
  const changedOwn = (change: Fields) => (text: string): string => {
    const result = JSON.parse(text) as { own: Fields };
    return JSON.stringify({ ...result, own: { ...result.own, ...change } });
  };
  const SPOILT: ReadonlyArray<readonly [how: string, change: (text: string) => string]> = [
    ['cut in the middle', (text) => text.slice(0, text.length / 2)], ['of another visit', changedOwn({ workflow_attempt: 'another' })], ['without its answer', changedOwn({ exit_code: undefined, answer: undefined })],
    ['that nothing may follow', changedOwn({ routable: false })],
  ];
  for (const [what, { id, step, block, ran, at, end }] of Object.entries(ENDS)) {
    for (const [how, change] of SPOILT) {
      inFactory(`the saved end of ${what} ${how} before it was bound, the runner killed: pickup stops the job, nothing runs or asks again, and no message passes it by until it is back`, [step, noted('last')], async (run) => {
        await at(run);
        await run.points.arm('saved', 'hold');
        const ending = Promise.resolve(end(run)).catch(() => undefined); // The reply ends with its runner.
        await run.cut();
        await run.kill();
        const restore = await spoil(run, change);
        await run.pickUp();
        const { error } = await stoppedAt(run, 'workflow_recovery_invalid');
        await ending;
        await assert.rejects(run.say(WORDS), { code: 'workflow_recovery_invalid' });
        assert.deepEqual([(await run.job()).error, await ranOf(run.env.home), await run.events('own_step'), await fixIn(run), (await run.turns()).length], [error, ran, [], undefined, 1]);
        await restore();
        await run.say(WORDS);
        await reviewed(run, 2);
        const [, turn] = await run.turns();
        assert.deepEqual([await sentIn(run), await ranOf(run.env.home), (await run.events('own_step')).length, turn!.includes('Fix 1') && turn!.includes(WORDS)], [fixText(block), ran, 1, true]);
      }, { turns: [FIXED] });
    }

    // The event proves the end that its file no longer holds.
    inFactory(`the event of ${what} is written, then the runner killed before the binding and the result gone: pickup stops the job, nothing runs or asks again, and no message passes it by until it is back`, [step, noted('last')], async (run) => {
      await at(run);
      await run.points.arm('told', 'hold');
      const ending = Promise.resolve(end(run)).catch(() => undefined);
      await run.cut();
      await run.kill();
      const restore = await spoil(run);
      const mark = async (): Promise<unknown> => {
        const { position, attempts } = await run.checkpoint();
        return attempts[position.attempt!]!.own_launch;
      };
      const marked = await mark();
      await run.pickUp();
      const { error } = await stoppedAt(run, 'workflow_recovery_invalid');
      await ending;
      await assert.rejects(run.say(WORDS), { code: 'workflow_recovery_invalid' });
      await assert.rejects(run.retry(), { code: 'invalid_state' });
      await assert.rejects(answerIn(run, 'yes'), { code: 'invalid_state' });
      assert.deepEqual([(await run.job()).error, await ranOf(run.env.home), (await run.events('own_step')).length, await fixIn(run), (await run.turns()).length, await mark()], [error, ran, 1, undefined, 1, marked]);
      await restore();
      await run.say(WORDS);
      await reviewed(run, 2);
      assert.deepEqual([await sentIn(run), await ranOf(run.env.home), (await run.events('own_step')).length], [fixText(block), ran, 1]);
    }, { turns: [FIXED] });

    inFactory(`the event of ${what} is written, its binding fails and the result goes: Retry review and a message are refused, and nothing runs or asks again`, [step, noted('last')], async (run) => {
      await at(run);
      await run.points.arm('binding', 'fail');
      await end(run);
      const { error } = await stoppedAt(run, 'review_failed');
      await spoil(run);
      for (const command of [() => run.execution.retryReview(APP, TICKET), () => run.say(WORDS)]) {
        await assert.rejects(command, { code: 'workflow_recovery_invalid' });
        assert.deepEqual([(await run.job()).error, await ranOf(run.env.home), (await run.events('own_step')).length, await fixIn(run)], [error, ran, 1, undefined]);
      }
    });

    const FIRST_FAILS = noted('before', TESTS_FAIL);
    const LEFT_NEXT = `The answer of the step ${id} is saved. Retry review goes on with the next step. A message goes to the Implementer, with what the steps asked for, and the reviews follow without the steps that are left.`;
    const UNSENT = 'The changes the steps asked for (2) were not sent to the Implementer. Retry review sends them, and so does a message, before your text.';
    for (const [place, steps, next, before, after] of [['with a step left', [step, noted('last')], LEFT_NEXT, [], ['last']], ['at the end of the row', [FIRST_FAILS, step], UNSENT, ['before'], []]] as const) {
      const fix = fixText(...before.map((id) => endedWith(id, 3, '2 tests failed')), block);
      for (const words of [undefined, WORDS]) {
        inFactory(`the event of ${what} cannot be written ${place}: the stop says what follows, and ${words === undefined ? 'Retry review' : 'a message'} sends one Fix with every block`, [...steps], async (run) => {
          await at(run);
          await run.points.arm('saved', 'fail');
          await end(run);
          const stopped = await stoppedAt(run, 'review_failed');
          const told = async (): Promise<unknown[]> => (await run.events('own_step')).map((event) => event.step);
          assert.deepEqual([lastLine(stopped), await told(), await fixIn(run)], [next, before, undefined]);
          await (words === undefined ? run.execution.retryReview(APP, TICKET) : run.say(words));
          await reviewed(run, 2);
          const followed = words === undefined ? after : [];
          assert.deepEqual([await sentIn(run), await ranOf(run.env.home), await told()], [fix, [...before, ...ran, ...followed], [...before, id, ...followed]]);
          // A message ends an unfinished row in the turn of the Fix. At the end of the row it follows in its own.
          const turns = (await run.turns()).map((prompt) => [prompt.includes('Fix 1'), prompt.includes(WORDS)]).slice(1, 3).filter((each) => each.includes(true));
          assert.deepEqual(turns, words === undefined ? [[true, false]] : after.length > 0 ? [[true, true]] : [[true, false], [false, true]]);
        }, { turns: [FIXED, FIXED_AGAIN] });
      }
    }

    inFactory(`a runner killed before the event of ${what}, which pickup cannot write either: the same stop, and Retry review goes on`, [step, noted('last')], async (run) => {
      await at(run);
      await run.points.arm('saved', 'hold');
      const ending = Promise.resolve(end(run)).catch(() => undefined);
      await run.cut();
      await run.kill();
      await run.points.arm('saved', 'fail');
      await run.pickUp();
      assert.equal(lastLine(await stoppedAt(run, 'review_failed')), LEFT_NEXT);
      await ending;
      await run.execution.retryReview(APP, TICKET);
      await reviewed(run, 2);
      assert.deepEqual([await sentIn(run), await ranOf(run.env.home), (await run.events('own_step')).length], [fixText(block), [...ran, 'last'], 2]);
    }, { turns: [FIXED] });

    // There is no event then. The binding proves that there was an end.
    for (const [how, change] of [['damaged', () => '{}'], ['gone', undefined]] as const) {
      inFactory(`the saved end of ${what} ${how} at the stop of an event that could not be written: Retry review and a message are refused, and nothing runs or asks again`, [step, noted('last')], async (run) => {
        await at(run);
        await run.points.arm('saved', 'fail');
        await end(run);
        const { error } = await stoppedAt(run, 'review_failed');
        await spoil(run, change);
        for (const command of [() => run.execution.retryReview(APP, TICKET), () => run.say(WORDS)]) {
          await assert.rejects(command, { code: 'workflow_recovery_invalid' });
          assert.deepEqual([(await run.job()).error, await ranOf(run.env.home), await run.events('own_step'), await fixIn(run)], [error, ran, [], undefined]);
        }
      });
    }
  }

  inFactory('a runner killed at the event of an unknown end, which pickup cannot write either: the command waits at its own stop', [noted('setup', `${HANGS}; exit 143`)], async (run) => {
    await within(() => ranOf(run.env.home), (ran) => ran.length === 1);
    await run.points.arm('saved', 'hold');
    await writeFile(join(run.env.home, 'release'), '');
    await run.cut();
    await run.kill();
    await run.points.arm('saved', 'fail');
    await run.pickUp();
    await stoppedAt(run, 'own_command_unknown');
    assert.deepEqual([(await ranOf(run.env.home)).length, await run.events('own_step')], [1, []]);
  });

  inFactory('a runner killed after the event of an unknown end, and the result gone: the event proves no exit code, so the command waits at its own stop', [noted('setup', `${HANGS}; exit 143`)], async (run) => {
    await within(() => ranOf(run.env.home), (ran) => ran.length === 1);
    await run.points.arm('told', 'hold');
    await writeFile(join(run.env.home, 'release'), '');
    await run.cut();
    await run.kill();
    await spoil(run);
    await run.pickUp();
    await stoppedAt(run, 'own_command_unknown');
    assert.deepEqual([(await ranOf(run.env.home)).length, (await run.events('own_step')).map(({ exit_code: code }) => code)], [1, [null]]);
  });
});

describe('the Fix of a long row', () => {
  const bytesOf = (text: string): number => Buffer.byteLength(text, 'utf8');
  test('the longest texts are cut to one length, the short ones stay whole, and every block, comment and answer is there; a short row is not touched', () => {
    const short = { stepId: 'short', exitCode: 1, output: 'One line.' };
    const asks = { stepId: 'first', left: '', findings: Array.from({ length: 30 }, (_each, n) => ({ path: 'README.md', line: n + 1, text: `[change] ${n + 1}: ${'€'.repeat(990)}` })) };
    const output = Array.from({ length: 39 }, (_each, n) => `line ${n + 1} ${'x'.repeat(40)}`).join('\n');
    const long = Array.from({ length: 30 }, (_each, n) => ({ stepId: `long${n}`, exitCode: 3, output }));
    const no = { stepId: 'go', question: GO, words: `Too windy. ${'é'.repeat(1900)}` };
    const text = rowFixText(1, [short, asks, ...long, no, { stepId: 'hung', words: 'It hung.' }]);
    assert.ok(bytesOf(text) <= MAX_ROW_FIX_BYTES && bytesOf(text) > MAX_ROW_FIX_BYTES - 200, String(bytesOf(text)));
    assert.ok(text.startsWith(`${endedWith('short', 1, 'One line.')}\n\nThe step first read iteration 1 and asks for these changes:\n- \`README.md:1\`: 1: €`));
    assert.ok(text.endsWith(`\n\n${unseen('hung', 'It hung.')}`));
    assert.equal(text.match(/^- `README\.md:\d+`: \d+: €+…$/gmu)?.length, 30);
    assert.match(text, /The step go asked: Is it good enough\? The answer is No\.\nIt says: Too windy\. é+…\n/);
    // The end of the output, in a block that is closed.
    assert.equal(text.match(/^The step long\d+ ran its command on iteration 1, and it ended with exit code 3\. The end of its output:\n\n```text\n….*\n(?:line \d+ x{40}\n)*line 39 x{40}\n```$/gmu)?.length, 30);
    assert.doesNotMatch(text, /�/);
    // One long line before a short last one uses the room too.
    const wide = rowFixText(1, long.map((step) => ({ ...step, output: `${'€'.repeat(1900)}\nend` })));
    assert.ok(bytesOf(wide) <= MAX_ROW_FIX_BYTES && bytesOf(wide) > MAX_ROW_FIX_BYTES - 200, String(bytesOf(wide)));
    assert.equal(wide.match(/^…€{300,}\nend\n```$/gmu)?.length, 30);
    assert.equal(rowFixText(1, [short, no]), `${endedWith('short', 1, 'One line.')}\n\n${saidNo(no.words)}`);
  });

  test('half a character and a NUL in a person\'s words, which no Fix takes, do not reach it', () => {
    assert.equal(rowFixText(1, [{ stepId: 'go', question: GO, words: 'Too\0 windy \ud83c' }]), saidNo('Too windy �'));
  });

  const SHORT = (n: number): string => `Steps that failed or ask for a change on iteration 1: ${n}. A Fix has no room for a block of each, so they stand here in one line each, in the order of the row.`;
  test('a row whose blocks alone pass the limit gets one line for each step, with as much of its text as there is room for', () => {
    const failing = (output: string) => Array.from({ length: 600 }, (_each, n) => ({ stepId: `c${n + 100}`, exitCode: 1, output }));
    assert.equal(rowFixText(1, failing('')), [SHORT(600), ...failing('').map(({ stepId }) => `- ${stepId} exit 1`)].join('\n'));
    const kinds = [
      { stepId: 'first', left: '', findings: [{ path: 'README.md', line: 1, text: '[change] Greet all.' }, { path: null, line: null, text: '[change] Be\nbrief.' }] },
      { stepId: 'go', question: GO, words: 'Too windy.' }, { stepId: 'hung', words: 'It hung.' }, { stepId: 'still', words: '' }, { stepId: 'last', exitCode: 3, output: 'One line.\n2 tests failed' },
    ];
    const lines = ['- first asks for 2 changes: `README.md:1`: Greet all. Be brief.', `- go answered No: Too windy. The question: ${GO}`, '- hung said to have failed: It hung.', '- still said to have failed', '- last exit 3: One line. 2 tests failed'];
    assert.equal(rowFixText(1, [...failing(''), ...kinds]), [SHORT(605), ...failing('').map(({ stepId }) => `- ${stepId} exit 1`), ...lines].join('\n'));
    // An output keeps its end here too.
    const long = rowFixText(1, failing(`${'€'.repeat(1900)}\nend`));
    assert.ok(bytesOf(long) <= MAX_ROW_FIX_BYTES && bytesOf(long) > MAX_ROW_FIX_BYTES - 2000, String(bytesOf(long)));
    assert.equal(long.match(/^- c\d+ exit 1: …€{10,} end$/gmu)?.length, 600);
  });

  // The bound of a row in workflow-readers.ts and the lines of the Fix hold together here.
  test('the longest row that the settings accept: one Fix names each step and says how it ended, also where every line is the longest one', () => {
    const problemsOf = (steps: readonly string[]): string[] => rowLengthProblems({
      bindings: { actions: Object.fromEntries(['implement', 'fix', 'skill', 'run', 'question'].map((handler) => [handler, { executor: 'claude', handler }])) },
      flow: { id: 'root', kind: 'sequential', children: [{ id: 'implement', action: 'implement' }, ...steps.map((id, n) => ({ id, action: ['skill', 'run', 'question', 'run'][n % 4]!, findings: 'comments' })), { id: 'fix', action: 'fix' }] },
    } as unknown as Parameters<typeof rowLengthProblems>[0]).map(({ path, message }) => `${path.join('.')}: ${message}`);
    // As many steps as there can be. The last one takes what is left of the room.
    const count = Math.floor(ROW_BYTES / (ROW_LINE_BYTES + 2));
    const letters = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const names = Array.from({ length: count }, (_each, n) => `${letters[Math.floor(n / 36)]}${letters[n % 36]}`);
    names.push(names.pop()!.padEnd(2 + (ROW_BYTES % (ROW_LINE_BYTES + 2)), 'z'));
    assert.deepEqual([new Set(names).size, problemsOf(names)], [count, []]);
    assert.deepEqual(problemsOf([...names.slice(0, -1), `${names.at(-1)}z`]), [`flow.children.${count}.action: Too many steps stand after implement: one Fix has to name them all. Take some out.`]);

    const text = 'x'.repeat(2000);
    const dropped = leftOut(Number.MAX_SAFE_INTEGER);
    const findings = Array.from({ length: MAX_COMMENTS }, () => ({ path: 'README.md', line: 1, text }));
    const kinds = [
      [(stepId: string) => ({ stepId, left: dropped, findings }), `asks for ${MAX_COMMENTS} changes${dropped}`], [(stepId: string) => ({ stepId, exitCode: 4_294_967_295, output: text }), 'exit 4294967295'],
      [(stepId: string) => ({ stepId, question: text, words: text }), 'answered No'], [(stepId: string) => ({ stepId, words: text }), 'said to have failed'],
    ] as const;
    // The kinds in turn, and then each one alone.
    for (const row of [kinds, [kinds[0]], [kinds[1]], [kinds[3]]]) {
      const fix = rowFixText(1_000_000, names.map((id, n) => row[n % row.length]![0](id)));
      assert.ok(bytesOf(fix) <= MAX_ROW_FIX_BYTES, String(bytesOf(fix)));
      const lines = fix.split('\n').slice(1);
      const starts = names.map((id, n) => `- ${id} ${row[n % row.length]![1]}: `);
      assert.deepEqual(lines.map((line, n) => line.slice(0, starts[n]?.length)), starts);
      // With its line break and the sign of a cut text alone, each fits in the room that the settings count for it.
      assert.ok(names.every((id, n) => bytesOf(`- ${id} ${row[n % row.length]![1]}: …\n`) <= id.length + ROW_LINE_BYTES));
    }
    // Questions alone have shorter blocks, which fit.
    const asks = rowFixText(1_000_000, names.map(kinds[2][0]));
    assert.ok(bytesOf(asks) <= MAX_ROW_FIX_BYTES, String(bytesOf(asks)));
    assert.deepEqual(asks.split('\n\n').map((each) => /^The step (\S+) asked: x*… The answer is No\.\nIt says: x*…$/u.exec(each)?.[1]), names);
  });

  const COUNT = 40;
  const ids = Array.from({ length: COUNT }, (_each, n) => `check${n + 1}`);
  const LONG = mixed(...ids.map((id) => noted(id, `for n in $(seq 39); do echo "${id} $n ${'x'.repeat(36)}"; done; exit 3`)));
  // Every block in its order, each with the end of its output, in a Fix that the Implementer gets.
  async function wholeRow(w: World, turns: number): Promise<void> {
    await ready(w);
    const fix = (await sentFix(w))!;
    assert.ok(bytesOf(fix) > 60_000 && bytesOf(fix) <= MAX_FIX_BYTES, String(bytesOf(fix)));
    const blocks = [...fix.matchAll(/^The step (check\d+) ran its command on iteration 1, and it ended with exit code 3\. The end of its output:\n\n```text\n….*\n(?:\1 \d+ x+\n)+?```$/gmu)];
    assert.deepEqual([blocks.map(([, id]) => id), blocks.filter(([block, id]) => block.endsWith(`\n${id} 39 ${'x'.repeat(36)}\n\`\`\``)).length, await ranIn(w)], [ids, COUNT, ids]);
    const prompts = await turnsOf(w);
    assert.deepEqual([prompts.length, prompts.filter((prompt) => prompt.includes('Fix 1')).length, prompts[1]!.includes('Fix 1')], [turns, 1, true]);
    // The Implementer reads it in the Task, which has room for it.
    assert.ok((await readFile(join(worktreeOf(w.env, T), '.software-factory', `${T}.md`), 'utf8')).includes(fix.trimEnd().split('\n\n').slice(1).join('\n\n')));
  }
  test('forty commands fail with a long output each: one Fix within the limit has a block for each of them', TIMEOUT, () => flow('long', { turns: [FIRST, FIXED, PREPARED], reviews: [CLEAN], own: LONG }, (w) => wholeRow(w, 3)));

  // The attempt of the Fix fails to begin once.
  async function unsentOnce(name: string): Promise<string> {
    const path = join(temp, `own-${name}-fails.mjs`);
    await writeFile(path, `import { existsSync, writeFileSync } from 'node:fs';
import { WorkflowCheckpointStore } from ${JSON.stringify(new URL('../src/workflow-checkpoint.js', import.meta.url).href)};
const mark = ${JSON.stringify(join(temp, `own-${name}-fired`))};
const { beginAttempt } = WorkflowCheckpointStore.prototype;
WorkflowCheckpointStore.prototype.beginAttempt = async function (...args) {
  if (args[0].stepId === 'fix' && !existsSync(mark)) {
    writeFileSync(mark, '');
    throw new Error('injected fault');
  }
  return beginAttempt.apply(this, args);
};
`);
    return `--import=${pathToFileURL(path).href}`;
  }
  for (const args of [['review'], ['say', WORDS]]) {
    test(`the Fix of forty failed commands could not begin: ${args[0] === 'review' ? 'Retry review sends it' : 'a message sends it before its own turn'}`, TIMEOUT, async () => {
      const name = `long-${args[0]}`;
      await flow(name, { turns: [FIRST, FIXED, ...(args[0] === 'say' ? [FIXED_AGAIN] : []), PREPARED], reviews: [CLEAN], own: LONG, extra: { NODE_OPTIONS: await unsentOnce(name) } }, async (w) => {
        await inState(w, 'needs_human', 'review_failed');
        assert.equal(await nextOf(w), `The changes the steps asked for (${COUNT}) were not sent to the Implementer. Retry review sends them, and so does a message, before your text.`);
        await done(w, ...args);
        await wholeRow(w, args[0] === 'say' ? 4 : 3);
      });
    });

  }

  test('a reader that stands alone is no row: its Fix over the limit of a row and within that of a Fix arrives whole, at once, by Retry review and before a message', TIMEOUT, async () => {
    const texts = Array.from({ length: MAX_COMMENTS }, (_each, n) => `${n + 1}: ${'€'.repeat(715)}`);
    const block = [`The step ${STEP} read iteration 1 and asks for these changes:`, ...texts.map((text, n) => `- \`README.md:${n + 1}\`: ${text}`)].join('\n');
    assert.ok(bytesOf(block) > MAX_ROW_FIX_BYTES && bytesOf(block) < MAX_FIX_BYTES, String(bytesOf(block)));
    const reviews = [answer(...texts.map((text, n) => comment('change', text, n + 1))), CLEAN];
    for (const args of [undefined, ['review'], ['say', WORDS]]) {
      const name = `alone-${args?.[0]}`;
      const turns = [FIRST, FIXED, ...(args?.[0] === 'say' ? [FIXED_AGAIN] : []), PREPARED];
      await flow(name, { turns, reviews, ...(args === undefined ? {} : { extra: { NODE_OPTIONS: await unsentOnce(name) } }) }, async (w) => {
        if (args !== undefined) {
          await inState(w, 'needs_human', 'review_failed');
          await done(w, ...args);
        }
        await ready(w);
        assert.deepEqual([await sentFix(w) === fixText(block), (await turnsOf(w)).length], [true, turns.length], name);
      });
    }
  });

  // Long names bring the blocks over the limit with fewer commands, in a row and a file that are accepted.
  for (const [how, args] of [['the Fix has a line for each', undefined], ['the Fix could not begin, and Retry review sends it with a line for each', ['review']], ['the Fix could not begin, and a message sends it with a line for each before its own turn', ['say', WORDS]]] as const) {
    test(`commands without output whose blocks alone pass the limit: ${how}`, TIMEOUT, async () => {
      const name = `names-${args?.[0]}`;
      const named = Array.from({ length: 125 }, (_each, n) => `${'c'.repeat(409)}${n}`);
      const own = mixed(...named.map((id) => command(id, 'exit 1')));
      assert.ok(bytesOf(named.map((id) => endedWith(id, 1, '')).join('\n\n')) > MAX_ROW_FIX_BYTES && bytesOf(own) <= MAX_OVERLAY_BYTES);
      const says = args?.[0] === 'say';
      await flow(name, { turns: [FIRST, FIXED, ...(says ? [FIXED_AGAIN] : []), PREPARED], reviews: [CLEAN], own, ...(args === undefined ? {} : { extra: { NODE_OPTIONS: await unsentOnce(name) } }) }, async (w) => {
        if (args !== undefined) {
          await inState(w, 'needs_human', 'review_failed');
          assert.equal(await nextOf(w), 'The changes the steps asked for (125) were not sent to the Implementer. Retry review sends them, and so does a message, before your text.');
          await done(w, ...args);
        }
        await ready(w);
        assert.equal(await sentFix(w), fixText([SHORT(125), ...named.map((id) => `- ${id} exit 1`)].join('\n')));
        const prompts = await turnsOf(w);
        assert.deepEqual([prompts.length, prompts.filter((prompt) => prompt.includes('Fix 1')).length, (await ownEvents(w)).length], [says ? 4 : 3, 1, 125]);
      });
    });
  }
});
