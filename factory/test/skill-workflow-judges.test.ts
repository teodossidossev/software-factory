// The steps of a workspace's own workflow that judge: a comment that asks for a change sends the work
// back or stops the job.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { failedAttempts } from '../src/execution/workflow-agent-session.js';
import { jobNotification } from '../src/notify.js';
import { canonicalResultPath } from '../src/review-result-store.js';
import { parseResult } from '../src/review-results.js';
import { retryCommand } from '../src/technical-retry.js';
import { reviewLog, runCli } from './support/harness.js';
import {
  ANSWER, answered, APP, capped, capRoutes, charged, completed, eventually, FAIL, GOOD, heldCap, JUDGED, judgementsOf, lateFactoryRetry, leftToAPerson, marksOf, NO_SPACE, NOT_FAILED, readers, REVISE,
  savedEnds, scanTechnicalRetries, TICKET, toldOf, waiting,
} from './support/own-workflow.js';

const ASKS = 'The step first asks for 1 change. The comments are in Review results. Run sf retry to let it judge again.';

for (const cut of [undefined, 'judged'] as const) {
  readers(cut === undefined ? 'a judge sends the writer back with its comments' : 'a pickup follows and charges a saved judgement once',
    [ANSWER, JUDGED, waiting(ANSWER), GOOD], { ...REVISE, ...(cut === undefined ? {} : { cut }) }, async (run) => {
      if (cut !== undefined) {
        await run.cut();
        assert.equal((await run.prompts()).length, 2);
        await run.kill();
        await run.pickUp();
      }
      await run.whileReading(async () => {
        const checkpoint = await run.checkpoint();
        assert.equal(checkpoint.results.second?.status, 'fail');
        assert.equal(failedAttempts(checkpoint, 'second'), 0);
        const judged = checkpoint.attempts[checkpoint.results.second!.attempt]!;
        assert.equal(judged.judged, true);
        assert.deepEqual(judged.settled_sessions, [judged.own_launch?.session]);
        assert.deepEqual(checkpoint.usage.claude_usd, { total: 0.04, complete: true });
        const saved = parseResult(JSON.parse(await readFile(join(run.dir, judged.resultRef!.path), 'utf8')));
        assert.deepEqual([saved?.status, saved?.own?.error, saved?.own?.changes_requested, saved?.own?.routable], ['fail', 'It asks for 1 change.', 1, true]);
        assert.deepEqual(await toldOf(run), ['first', 'second']);
      });
      await completed(run, ['first', 'second', 'first', 'second']);
      const [write, judge, rewrite] = await run.prompts();
      assert.doesNotMatch(write!, /fails this step/);
      assert.match(judge!, /A comment of the kind change fails this step/);
      const earlier = JSON.parse(/<earlier_steps>\n(.*)\n<\/earlier_steps>/.exec(rewrite!)![1]!);
      assert.deepEqual(earlier.at(-1), {
        step: 'second', status: 'fail', error: 'It asks for 1 change.', summary: JUDGED.output.summary,
        comments: JUDGED.output.comments.map(({ path, line, text }) => ({ path, line, text: `[change] ${text}` })),
      });
      const checkpoint = await run.checkpoint();
      assert.equal(checkpoint.results.second?.status, 'pass');
      assert.equal(checkpoint.counters.edgeUses[0], 1);
      assert.deepEqual(checkpoint.usage.claude_usd, { total: 0.08, complete: true });
      assert.deepEqual((await judgementsOf(run)).map(({ step, summary, comments, to_fix, changes_requested }) =>
        [step, summary, comments, to_fix, changes_requested]), [['second', JUDGED.output.summary, 1, 0, 1]]);
    });
}

readers('a judgement that no edge leads on waits for a person, whose Retry lets the step judge again', [JUDGED, GOOD, ANSWER], { judge: 'first' }, async (run) => {
  const job = await run.state('needs_human');
  assert.deepEqual(job.error, { code: 'own_step_failed', message: ASKS });
  assert.equal(failedAttempts(await run.checkpoint(), 'first'), 0);
  await leftToAPerson(run, job, 1);
  await run.retry();
  await completed(run, ['first', 'first', 'second']);
  const reviews = await reviewLog(run.env);
  const effort = (index: number) => reviews[index]!.argv.filter((arg, position, argv) => arg.startsWith('--effort=') || arg === '--effort' || argv[position - 1] === '--effort');
  assert.ok(effort(0).length > 0);
  assert.deepEqual(effort(0), effort(1));
});

// The checkpoint alone still tells a judgement from a failed session.
for (const [lost, says] of [
  [['event'], '1 change. The comments are in Review results'], [['result'], '1 change, but the comments cannot be read'], [['result', 'event'], 'changes, but the comments cannot be read'],
] as const) {
  readers(['a runner killed before the stop of a judgement was saved', ...lost.map((record) => `its ${record} gone`)].join(', '), [JUDGED], { judge: 'first', cut: 'stopping' }, async (run) => {
    await run.cut();
    await run.kill();
    const { attempts, results } = await run.checkpoint();
    const [result, events] = [join(run.dir, attempts[results.first!.attempt]!.resultRef!.path), join(run.dir, 'events.jsonl')];
    if (lost.some((record) => record === 'result')) {
      await rm(result);
    }
    if (lost.some((record) => record === 'event')) {
      await writeFile(events, (await readFile(events, 'utf8')).split('\n').filter((line) => !line.includes('"own_step"')).join('\n'));
    }
    await run.pickUp();
    const job = await run.state('needs_human');
    assert.deepEqual(job.error, { code: 'own_step_failed', message: `The step first asks for ${says}. Run sf retry to let it judge again.` });
    await leftToAPerson(run, job, 1);
  });
}

for (const cut of ['told', 'judgeStaged'] as const) {
  readers(`a pickup at ${cut} cannot follow a pending judgement whose result is gone`, [JUDGED], { judge: 'first', cut }, async (run) => {
    await run.cut();
    await run.kill();
    const { attempts, position } = await run.checkpoint();
    const { iteration, session } = attempts[position.attempt!]!.own_launch!;
    await rm(join(run.dir, canonicalResultPath('skill', iteration, session)!));
    await run.pickUp();
    assert.deepEqual(await run.stop(), { code: 'workflow_recovery_invalid', message: 'Workflow recovery data is missing or invalid.' });
    assert.equal((await run.prompts()).length, 1);
  });
}

readers('a judgement that cannot be saved is a failure without a judgement, and Retry lets the step judge again', [JUDGED, GOOD, ANSWER], { judge: 'first', fails: 'writing' }, async (run) => {
  assert.deepEqual(await run.stop(), { code: 'own_step_failed', message: 'The step first failed. Its result could not be recorded. Run sf retry to run it again.' });
  assert.deepEqual([await marksOf(run), await judgementsOf(run), (await run.events('own_step')).map(({ attempt }) => attempt)], [[false], [], [null]]);
  await run.retry();
  await completed(run, ['first', 'first', 'second']);
});

readers('a judgement that cannot be saved follows the failure edge as every result that cannot', [ANSWER, waiting(JUDGED), { ...ANSWER, startFile: 'again', waitFile: 'go' }, GOOD], REVISE, async (run) => {
  // No result is written through a folder that is a link.
  const folder = join(run.dir, 'iterations', '000');
  await run.whileReading(async () => {
    await rename(folder, `${folder}.real`);
    await symlink(`${folder}.real`, folder);
  });
  await eventually(() => existsSync(join(run.env.home, 'again')), Boolean);
  await unlink(folder);
  await rename(`${folder}.real`, folder);
  await writeFile(join(run.env.home, 'go'), '');
  await completed(run, ['first', 'second', 'first', 'second']);
  const { attempts, counters } = await run.checkpoint();
  assert.deepEqual([Object.values(attempts).map(({ resultRef }) => resultRef !== undefined), counters.edgeUses[0]], [[true, false, true, true], 1]);
  assert.deepEqual([await marksOf(run), await judgementsOf(run)], [[false, false, false, false], []]);
  assert.deepEqual((await run.events('own_step')).map(({ attempt }) => attempt === null), [false, true, false, false]);
  // The writer is not told of comments that nobody can read.
  assert.doesNotMatch((await run.prompts())[2]!, /asks for 1 change/);
});

readers('a judge at its used-up edge asks a person in the same words in sf status, sf watch and the notice; Yes goes on and leaves the judgement, its file, its comments and its entry as they were', [ANSWER, JUDGED, ANSWER, JUDGED], REVISE, async (run) => {
  const asks = capped('second', 'first');
  const job = await heldCap(run, asks);
  const before = await run.checkpoint();
  assert.deepEqual([await charged(run), failedAttempts(before, 'second'), before.results.second?.status], [[1, 1], 0, 'fail']);
  assert.deepEqual(await toldOf(run), ['first', 'second', 'first', 'second']);
  const said = `workflow_edge_question: ${asks}`;
  const [status, watched] = [await runCli(run.env, ['status', APP, TICKET]), await runCli(run.env, ['watch', APP, TICKET, '--once'])];
  assert.ok(status.stdout.split('\n').includes(said), status.stdout);
  assert.ok(watched.stdout.includes(`state running_step -> needs_human (${said})`), watched.stdout);
  const notice = jobNotification(job);
  assert.deepEqual([notice.title, notice.body.split('\n')[1]], ['S-1: needs_human', said]);
  // Nobody but the person who answers takes it on, and nothing of it is a failure to try again.
  await leftToAPerson(run, job, 4);
  await assert.rejects(run.retry(), NOT_FAILED);
  await assert.rejects(run.pause(), { code: 'invalid_state' });
  await assert.rejects(run.execution.say(APP, TICKET, 'Go on.'), { code: 'invalid_state' });
  const [events, files] = [await run.events('own_step'), await savedEnds(run)];
  await answered(run, 'yes', 'Good', 'enough.');
  await completed(run, ['first', 'second', 'first', 'second']);
  const after = await run.checkpoint();
  const { cap_answer: answer, ...visit } = after.attempts[after.results.second!.attempt]!;
  assert.deepEqual([after.results, visit, answer], [before.results, before.attempts[before.results.second!.attempt], { answer: 'yes', text: 'Good enough.' }]);
  assert.deepEqual([await run.events('own_step'), await savedEnds(run), (await run.prompts()).length], [events, files, 4]);
  assert.deepEqual([await charged(run), await capRoutes(run)], [[1, 1], [`cap:${after.results.second!.attempt}`]]);
  const decided = (await readFile(join(run.dir, 'decisions.jsonl'), 'utf8')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(decided.filter(({ action }) => action === 'answer_step').map(({ from, to }) => [from, to]), [['needs_human', 'running_step']]);
});

readers('a judgement whose event cannot be written right after its session is followed all the same', [ANSWER, JUDGED, ANSWER, GOOD], { ...REVISE, fails: 'judged' }, async (run) => {
  await completed(run, ['first', 'second', 'first', 'second']);
  assert.deepEqual([(await run.checkpoint()).counters.edgeUses[0], await toldOf(run)], [1, ['first', 'first', 'second']]);
});

readers('without an edge, a judgement whose event cannot be written right after its session stops with its own words', [JUDGED, GOOD, ANSWER], { judge: 'first', fails: 'judged' }, async (run) => {
  const job = await run.state('needs_human');
  assert.deepEqual([job.error, await toldOf(run), await marksOf(run)], [{ code: 'own_step_failed', message: ASKS }, [], [true]]);
  await leftToAPerson(run, job, 1);
  await run.retry();
  await completed(run, ['first', 'first', 'second']);
});

// Only the checkpoint knows this stop: its words are those of a technical failure.
readers('a judgement whose stop cannot be saved gets no automatic Retry', [JUDGED, GOOD, ANSWER], { judge: 'first', fails: 'unstopped' }, async (run) => {
  const job = await run.state('needs_human');
  assert.deepEqual([job.error, retryCommand(job, new Date()), await marksOf(run)], [{ code: 'own_step_failed', message: NO_SPACE }, 'retry', [true]]);
  await leftToAPerson(run, job, 1);
  await run.retry();
  await completed(run, ['first', 'first', 'second']);
});

// With other words only the checkpoint says that the stop is a judgement.
for (const [words, message] of [['its own words', ASKS], ['other words', NO_SPACE]] as const) {
  readers(`the factory's own Retry that comes in after a person's brought a judgement with ${words} is refused`, [FAIL, JUDGED, GOOD, ANSWER], { judge: 'first' }, async (run) => {
    await run.stop();
    await (message === NO_SPACE ? run.points.arm('unstopped', 'fail') : undefined);
    const refused = await lateFactoryRetry(run, ({ state, error }) => state === 'needs_human' && error?.message === message);
    assert.deepEqual(refused.map((error) => (error as { code?: string }).code), ['invalid_state']);
    assert.match(String(refused[0]), /The factory does not let a step judge again by itself/);
    // One that was let in at the technical stop and waited until now.
    const waited = { kind: 'retry', by_factory: true } as const;
    await assert.rejects(run.send(waited), { code: 'invalid_state', message: /The factory does not let a step judge again by itself/ });
    assert.deepEqual([(await run.job()).error?.message, (await run.prompts()).length, await marksOf(run)], [message, 2, [false, true]]);
    await run.retry();
    await completed(run, ['first', 'first', 'first', 'second']);
  });
}

readers('a technical failure after a person let the step judge again gets the automatic Retry', [JUDGED, GOOD, ANSWER], { judge: 'first' }, async (run) => {
  assert.equal((await run.stop()).message, ASKS);
  await run.points.arm('binding', 'fail');
  await run.retry();
  const job = await eventually(run.job, ({ state, error }) => state === 'needs_human' && error?.message === NO_SPACE);
  assert.deepEqual(await marksOf(run), [true, false]);
  await scanTechnicalRetries(run, job);
  // The saved answer of the second visit is followed, and the step does not judge a third time.
  await completed(run, ['first', 'first', 'second']);
  assert.equal((await run.prompts()).length, 3);
});

readers('a pickup of a judgement whose event cannot be written stops, and Retry follows the judgement once', [ANSWER, JUDGED, ANSWER, GOOD], { ...REVISE, cut: 'judged' }, async (run) => {
  await run.cut();
  await run.kill();
  await run.points.arm('saved', 'fail');
  await run.pickUp();
  assert.deepEqual(await run.stop(), { code: 'own_step_failed', message: NO_SPACE });
  await run.retry();
  await completed(run, ['first', 'second', 'first', 'second']);
  assert.deepEqual([(await run.checkpoint()).counters.edgeUses[0], await toldOf(run)], [1, ['first', 'second', 'first', 'second']]);
});

for (const end of ['Pause', 'Abort'] as const) {
  readers(`${end} cuts a judge without a judgement`, [ANSWER, waiting(JUDGED), GOOD], REVISE, async (run) => {
    await eventually(() => existsSync(join(run.env.home, 'reading')), Boolean);
    await (end === 'Pause' ? run.pause() : run.execution.abort(APP, TICKET, true));
    const { counters, results } = await run.checkpoint();
    assert.deepEqual([results.second, counters.edgeUses[0] ?? 0, (await marksOf(run)).includes(true), await judgementsOf(run)], [undefined, 0, false, []]);
    if (end === 'Pause') {
      await run.resume();
      const job = await run.state('completed');
      assert.deepEqual([job.error, (await run.checkpoint()).results.second?.status], [undefined, 'pass']);
    }
  });
}

readers('a failed session of a judge is retried automatically', [FAIL, GOOD, ANSWER], { judge: 'first' }, async (run) => {
  const job = await run.state('needs_human');
  assert.match(job.error?.message ?? '', /^The step first failed\./);
  assert.equal(failedAttempts(await run.checkpoint(), 'first'), 1);
  await scanTechnicalRetries(run, job);
  await completed(run, ['first', 'first', 'second']);
  // The runner plans the retry too, and the two plans can meet.
  assert.deepEqual([...new Set((await run.events('technical_retry')).map(({ outcome }) => outcome))], ['planned', 'started']);
});
