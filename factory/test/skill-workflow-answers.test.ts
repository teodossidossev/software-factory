// A person's answers in a workspace's own workflow: how a command without a result ended, the
// questions that a step asks, and the one at a used-up edge.
import assert from 'node:assert/strict';
import { readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { earlierSteps, MAX_STEP_RESULTS_BYTES, stepResultsText } from '../src/execution/earlier-results.js';
import type { Job } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { parseResult } from '../src/review-results.js';
import { jobActions, NO_FACTS } from '../src/stops.js';
import { CHECKPOINT_FILE, parseCheckpoint, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { readVerifiedSnapshot } from '../src/workflow-snapshot.js';
import { script } from './support/harness.js';
import {
  ANSWER, answered, APP, ask, ASKED, backEdge, capAnswers, capped, capRoutes, charged, command, completed, COUNTED, type Cut, CUT_OFF, eventually, FAIL, failEdge, heldCap, heldCommand, heldQuestion,
  JUDGED, LEFT, leftOf, markOf, NO_SPACE, NOT_FAILED, readers, release, REVISE, runsOf, saidOf, savedEnds, TELL, TICKET, TIMEOUT, type World, world,
} from './support/own-workflow.js';

// A person says how a command without a result ended

// Leaves no exit code at once, so nobody knows what it did.
const LOST = `${COUNTED}; exit 143`;
const NO_CODE = /^The step launch has no result\. It ended with exit code 143, as a killed command does\./;
const UNSAVED = /^The step launch has no result\. The last answer could not be saved\. What its command did is not known\. Check that first, because sf retry runs it again\.$/;
const SAID_FAILED = 'A person said that its command failed.';
const MOVED_ON = { code: 'invalid_state', message: 'The job has moved on since the page showed this stop. Look at it again.' };
const NO_RUN = { code: 'invalid_state', message: 'The run that this answer is for is no longer saved. Retry the step, or abort the job.' };
const NOT_SAVED = { code: 'answer_unsaved', message: 'The last answer could not be saved. Answer again.' };
const LOST_SAID = ['launch', null, undefined, '', 'It ended with exit code 143, as a killed command does.'];
const PASSED_SAID = (step: string): unknown[] => [step, 0, undefined, '', undefined];
// What a refused answer leaves as it was. The runner that takes the request writes its own files.
const untouched = async (run: World): Promise<unknown[]> => [await readFile(join(run.dir, 'job.json'), 'utf8'), await readFile(join(run.dir, CHECKPOINT_FILE), 'utf8').catch(() => 'gone'), await savedEnds(run), await saidOf(run), await runsOf(run)];

readers('It passed: the workflow goes on with the words as the result of the step, and the command does not run again', [], { steps: [command('launch', LOST), TELL] }, async (run) => {
  await heldCommand(run, NO_CODE);
  // The words come from the terminal one by one and stay as they were typed.
  await answered(run, 'yes', 'It', 'landed,', 'I  saw it.');
  await completed(run, ['launch', 'tell']);
  assert.deepEqual([await saidOf(run), await runsOf(run)], [[LOST_SAID, ['launch', undefined, 'yes', 'It landed, I  saw it.', undefined], PASSED_SAID('tell')], 1]);
  const { resultRef, usageKeys } = Object.values((await run.checkpoint()).attempts)[0]!;
  const result = parseResult(JSON.parse(await readFile(join(run.dir, resultRef!.path), 'utf8')));
  assert.deepEqual([result?.status, result?.own?.answer, result?.own?.summary, result?.own?.exit_code, result?.metrics.model, result?.metrics.cost_usd, usageKeys], ['pass', 'yes', 'It landed, I  saw it.', undefined, null, 0, []]);
  const decided = (await readFile(join(run.dir, 'decisions.jsonl'), 'utf8')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(decided.filter(({ action }) => action === 'answer_step').map(({ from, to }) => [from, to]), [['needs_human', 'running_step']]);
});

readers('It failed without an edge stops the job as failed and quotes no words, and Retry runs the command again in a new visit', [], { steps: [command('launch', LOST), TELL] }, async (run) => {
  await heldCommand(run, NO_CODE);
  await answered(run, 'no', 'It fell into the sea.');
  await heldCommand(run, /^The step launch failed\. A person said that its command failed\. Run sf retry to run its command again\.$/);
  assert.deepEqual([(await saidOf(run)).at(-1), await runsOf(run)], [['launch', undefined, 'no', 'It fell into the sea.', SAID_FAILED], 1]);
  // That stop takes no answer.
  await assert.rejects(answered(run, 'yes'), { code: 'invalid_state', message: 'An answer needs a workflow step that asks a question, or whose command has no result. The job is needs_human.' });
  await run.retry();
  await eventually(() => runsOf(run), (found) => found === 2);
  await eventually(run.job, ({ error }) => error?.code === 'own_command_unknown');
  await answered(run, 'yes');
  await completed(run, ['launch', 'launch', 'tell']);
  assert.deepEqual([(await saidOf(run)).at(-2), await runsOf(run)], [['launch', undefined, 'yes', '', undefined], 2]);
});

readers('It failed follows the edge of a failure; before that every wrong answer is refused and changes nothing', [], {
  steps: [command('launch', LOST), command('land', COUNTED), command('mourn', 'true')], edge: failEdge('lost', 'launch', 'mourn'),
}, async (run) => {
  await heldCommand(run, NO_CODE);
  const before = await untouched(run);
  const { updated_at: at } = await run.job();
  assert.throws(() => answered(run, 'maybe'), { code: 'bad_request', message: 'answer needs <workspace> <ticket> yes|no [text...].' });
  await assert.rejects(run.execution.answerStep(APP, TICKET, 'maybe', ''), { code: 'bad_request' });
  await assert.rejects(run.execution.answerStep(APP, TICKET, 'no', 'x'.repeat(2_001)), { code: 'bad_request', message: 'Write at most 2000 characters with the answer.' });
  await assert.rejects(run.execution.answerStep(APP, TICKET, 'yes', '', '2026-01-01T00:00:00.000Z'), MOVED_ON);
  assert.deepEqual(await untouched(run), before);
  // The spaces around the words do not count.
  await run.execution.answerStep(APP, TICKET, 'no', `  ${'x'.repeat(2_000)}\n`, at);
  await completed(run, ['launch', 'mourn']);
  assert.deepEqual([await saidOf(run), await runsOf(run)], [[LOST_SAID, ['launch', undefined, 'no', 'x'.repeat(2_000), SAID_FAILED], PASSED_SAID('mourn')], 1]);
  // Another person's answer took the job on: the old page hears that first, whatever state the job has.
  await assert.rejects(run.execution.answerStep(APP, TICKET, 'yes', '', at), MOVED_ON);
  await assert.rejects(answered(run, 'yes'), { code: 'invalid_state', message: 'An answer needs a workflow step that asks a question, or whose command has no result. The job is completed.' });
});

readers('It failed with an edge that leads back runs the command once more, in a visit of its own', [], {
  steps: [command('launch', `${COUNTED}; [ "$(wc -l < "$HOME/runs")" -gt 1 ] || exit 143`), TELL], edge: failEdge('again', 'launch', 'launch', ', cap: 1'),
}, async (run) => {
  await heldCommand(run, NO_CODE);
  await answered(run, 'no');
  await completed(run, ['launch', 'launch', 'tell']);
  assert.deepEqual([await saidOf(run), await runsOf(run)], [[LOST_SAID, ['launch', undefined, 'no', '', SAID_FAILED], PASSED_SAID('launch'), PASSED_SAID('tell')], 2]);
});

readers('of two answers for one stop the first counts, and the other one never reaches the next stop', [], { steps: [command('launch', LOST), command('land', LOST)] }, async (run) => {
  await heldCommand(run, NO_CODE);
  const { updated_at: first } = await run.job();
  const sent = await Promise.allSettled([answered(run, 'yes'), answered(run, 'yes')]);
  assert.deepEqual(sent.flatMap((one) => (one.status === 'rejected' ? [(one.reason as { code?: string }).code] : [])), ['invalid_state']);
  await eventually(run.job, ({ error }) => error?.message.startsWith('The step land has no result.') === true);
  // One that nobody checked when it came in, as it waits in line behind the first.
  const before = await untouched(run);
  await assert.rejects(run.send({ kind: 'answer', answer: 'yes', text: '', at: first }), MOVED_ON);
  assert.deepEqual(await untouched(run), before);
  assert.deepEqual([(await saidOf(run)).map((said) => (said as unknown[]).slice(0, 3)), await runsOf(run)], [[['launch', null, undefined], ['launch', undefined, 'yes'], ['land', null, undefined]], 2]);
});

for (const [what, point] of [['mark', 'marked'], ['result', 'writing']] as const) {
  readers(`an answer whose ${what} cannot be written follows no edge, and the next one counts`, [], { steps: [command('launch', LOST), TELL, command('mourn', 'true')], edge: failEdge('lost', 'launch', 'mourn') }, async (run) => {
    await heldCommand(run, NO_CODE);
    for (const answer of ['yes', 'no']) {
      const { updated_at: before } = await run.job();
      await run.points.arm(point, 'fail');
      await assert.rejects(answered(run, answer, 'I looked.'), NOT_SAVED);
      await heldCommand(run, UNSAVED);
      assert.notEqual((await run.job()).updated_at, before);
      assert.deepEqual([await saidOf(run), Object.values((await run.checkpoint()).attempts).length, await runsOf(run)], [[LOST_SAID], 1, 1]);
    }
    await answered(run, 'no', 'I looked again.');
    await completed(run, ['launch', 'mourn']);
    assert.deepEqual([await saidOf(run), await runsOf(run)], [[LOST_SAID, ['launch', undefined, 'no', 'I looked again.', SAID_FAILED], PASSED_SAID('mourn')], 1]);
  });
}

readers('an answer that is saved but whose event cannot be written waits: Retry writes the event once and follows the answer', [], { steps: [command('launch', LOST), TELL] }, async (run) => {
  await heldCommand(run, NO_CODE);
  await run.points.arm('saved', 'fail');
  assert.equal((await answered(run, 'yes', 'It landed.') as Job).state, 'needs_human');
  assert.deepEqual([await run.stop(), await saidOf(run)], [{ code: 'own_step_failed', message: NO_SPACE }, [LOST_SAID]]);
  await run.retry();
  await completed(run, ['launch', 'tell']);
  assert.deepEqual([await saidOf(run), await runsOf(run)], [[LOST_SAID, ['launch', undefined, 'yes', 'It landed.', undefined], PASSED_SAID('tell')], 1]);
});

for (const answer of ['yes', 'no'] as const) {
  readers(`an answer ${answer} that is saved but cannot be read at once stays: no other answer takes its place, and Retry follows it once`, [], { steps: [command('launch', LOST), TELL, command('mourn', 'true')], edge: failEdge('lost', 'launch', 'mourn') }, async (run) => {
    await heldCommand(run, NO_CODE);
    await run.points.arm('reading', 'fail');
    // It counts, so its sender does not hear that it was not saved.
    assert.equal((await answered(run, answer, 'I looked.') as Job).state, 'needs_human');
    const unread = { code: 'own_step_failed', message: 'The workflow step could not finish: its saved result could not be read.' };
    assert.deepEqual([await run.stop(), await saidOf(run)], [unread, [LOST_SAID]]);
    const saved = async (): Promise<unknown[]> => (await savedEnds(run)).filter(({ result: { own } }) => own.answer !== undefined).map(({ result }) => [result.attempt, result.own.answer]);
    const kept = [[(await markOf(run) as { session: string }).session, answer]];
    assert.deepEqual(await saved(), kept);
    await assert.rejects(answered(run, answer === 'yes' ? 'no' : 'yes', 'It was the other way.'), { code: 'invalid_state', message: 'An answer needs a workflow step that asks a question, or whose command has no result. The job is needs_human.' });
    // The next read fails too, and still nothing takes its place.
    await run.points.arm('reading', 'fail');
    await run.retry();
    assert.deepEqual([await run.stop(), await saved(), (await markOf(run) as { session: string }).session], [unread, kept, kept[0]![0]]);
    await run.retry();
    await completed(run, answer === 'yes' ? ['launch', 'tell', 'mourn'] : ['launch', 'mourn']);
    const said = ['launch', undefined, answer, 'I looked.', answer === 'yes' ? undefined : SAID_FAILED];
    assert.deepEqual([(await saidOf(run)).slice(0, 2), (await saidOf(run)).length, await saved(), await runsOf(run)], [[LOST_SAID, said], answer === 'yes' ? 4 : 3, kept, 1]);
  });
}

readers('at a pending decision and at a failed hook an answer hears its own refusal: first that the job has moved on, then that no command waits', [], { steps: [command('launch', LOST), TELL] }, async (run) => {
  await heldCommand(run, NO_CODE);
  const { updated_at: old, ...held } = await run.job();
  for (const code of ['decision_requested', 'hook_failed']) {
    // The next stop, as the job's record has it.
    const at = new Date(Date.parse(old) + 1_000).toISOString();
    await writeFile(join(run.dir, 'job.json'), JSON.stringify({ ...held, updated_at: at, error: { code, message: 'Stopped.' } }));
    const before = await untouched(run);
    const elsewhere = { code: 'invalid_state', message: 'An answer needs a workflow step that asks a question, or whose command has no result. The job is needs_human.' };
    await assert.rejects(run.execution.answerStep(APP, TICKET, 'yes', '', old), MOVED_ON, code);
    await assert.rejects(run.execution.answerStep(APP, TICKET, 'yes', '', at), elsewhere, code);
    await assert.rejects(answered(run, 'no'), elsewhere, code);
    // One that waited in line, which only the runner checks.
    await assert.rejects(run.send({ kind: 'answer', answer: 'yes', text: '', at: old }), MOVED_ON, code);
    await assert.rejects(run.send({ kind: 'answer', answer: 'yes', text: '', at }), elsewhere, code);
    assert.deepEqual(await untouched(run), before, code);
  }
});

// The runner ends with the answer in its hand. The reply never comes.
async function cutAnswer(run: World, at: Cut, ...words: string[]): Promise<void> {
  await run.points.arm(at, 'hold');
  const sent = answered(run, ...words).catch(() => undefined);
  await run.cut();
  await run.kill();
  await run.pickUp();
  await sent;
}

for (const [at, stop] of [['retried', NO_CODE], ['marked', CUT_OFF], ['writing', CUT_OFF]] as const) {
  readers(`a runner killed at the point ${at}, before an answer was saved, stops there again, and the next answer counts`, [], { steps: [command('launch', LOST), TELL] }, async (run) => {
    await heldCommand(run, NO_CODE);
    await cutAnswer(run, at, 'yes', 'It landed.');
    await heldCommand(run, stop);
    assert.deepEqual([await saidOf(run), await runsOf(run)], [[LOST_SAID], 1]);
    await answered(run, 'yes', 'It did land.');
    await completed(run, ['launch', 'tell']);
    assert.deepEqual([await saidOf(run), await runsOf(run)], [[LOST_SAID, ['launch', undefined, 'yes', 'It did land.', undefined], PASSED_SAID('tell')], 1]);
  });
}

for (const at of ['linked', 'saved', 'told', 'bound', 'settled'] as const) {
  readers(`a runner killed at the point ${at}, after an answer was saved, goes on from it: its event stands once, and nobody is asked again`, [], { steps: [command('launch', LOST), TELL] }, async (run) => {
    await heldCommand(run, NO_CODE);
    await cutAnswer(run, at, 'yes', 'I saw it land.');
    await completed(run, ['launch', 'tell']);
    assert.deepEqual([await saidOf(run), await runsOf(run)], [[LOST_SAID, ['launch', undefined, 'yes', 'I saw it land.', undefined], PASSED_SAID('tell')], 1]);
  });
}

for (const at of ['saved', 'stopping'] as const) {
  readers(`a runner killed at the point ${at} after It failed brings the stop of the failure, without the words`, [], { steps: [command('launch', LOST), TELL] }, async (run) => {
    await heldCommand(run, NO_CODE);
    await cutAnswer(run, at, 'no', 'It fell into the sea.');
    await heldCommand(run, /^The step launch failed\. A person said that its command failed\. Run sf retry to run its command again\.$/);
    assert.deepEqual([await saidOf(run), await runsOf(run)], [[LOST_SAID, ['launch', undefined, 'no', 'It fell into the sea.', SAID_FAILED]], 1]);
  });
}

readers('an answer never starts a command: not where a runner ended inside a Retry, and not without the saved place', [], { steps: [command('launch', `${COUNTED}; [ -e "$HOME/release" ] || exit 143`), TELL] }, async (run) => {
  await heldCommand(run, NO_CODE);
  // The mark of the launch goes before the job leaves its stop.
  await run.points.arm('unmarked', 'hold');
  const retried = run.retry().catch(() => undefined);
  await run.cut();
  await run.kill();
  await run.pickUp();
  await retried;
  await heldCommand(run, NO_CODE);
  const unmarked = await untouched(run);
  await assert.rejects(answered(run, 'yes'), NO_RUN);
  assert.deepEqual(await untouched(run), unmarked);
  const path = join(run.dir, CHECKPOINT_FILE);
  const kept = await readFile(path, 'utf8');
  await rm(path);
  const lost = await untouched(run);
  await assert.rejects(answered(run, 'yes'), { code: 'workflow_recovery_invalid' });
  assert.deepEqual([await untouched(run), await runsOf(run)], [lost, 1]);
  await writeFile(path, kept);
  await release(run);
  await run.retry();
  await completed(run, ['launch', 'tell']);
  assert.equal(await runsOf(run), 2);
});

// The first answer's entry is written at once, and that of the second one by a pickup.
for (const answer of ['yes', 'no'] as const) {
  readers(`a credential in the words of an answer ${answer} is redacted in the saved summary, the entry and the entry that a pickup restores`, [], {
    steps: [command('launch', LOST), command('land', LOST), TELL], ...(answer === 'yes' ? {} : { edge: `${failEdge('one', 'launch', 'land')}, ${failEdge('two', 'land', 'tell')}` }),
  }, async (run) => {
    const token = `ghp_${'a'.repeat(36)}`;
    const words = `It used ${token} to land.`;
    await heldCommand(run, NO_CODE);
    await answered(run, answer, words);
    await eventually(run.job, ({ error }) => error?.message.startsWith('The step land has no result.') === true);
    await cutAnswer(run, 'saved', answer, words);
    await completed(run, ['launch', 'land', 'tell']);
    const kept = 'It used [redacted] to land.';
    assert.deepEqual((await run.events('own_step')).filter((event) => event.answer !== undefined).map(({ step, summary }) => [step, summary]), [['launch', kept], ['land', kept]]);
    const saved = (await savedEnds(run)).filter(({ result: { own } }) => own.answer !== undefined);
    assert.deepEqual(saved.map(({ result: { own } }) => [own.answer, own.summary]), [[answer, kept], [answer, kept]]);
    for (const path of [run.jobs.eventsPath(APP, TICKET), join(run.dir, 'job.json'), join(run.dir, CHECKPOINT_FILE), ...saved.map((each) => each.path)]) {
      assert.equal((await readFile(path, 'utf8')).includes(token), false, path);
    }
  });
}
const ASK_AGAIN = 'The last answer was No, and this workflow has no transition for it.';
const QUESTION_UNSAVED = `${ASKED}\nThe last answer could not be saved.`;

readers('a question runs nothing while it waits, and Yes with its words leads on', [], { steps: [ask('go'), TELL] }, async (run) => {
  const { updated_at: at } = await heldQuestion(run);
  const before = await untouched(run);
  assert.deepEqual([await run.prompts(), await saidOf(run), await runsOf(run)], [[], [], 0]);
  await assert.rejects(run.execution.answerStep(APP, TICKET, 'maybe', ''), { code: 'bad_request' });
  await assert.rejects(run.execution.answerStep(APP, TICKET, 'no', 'x'.repeat(2001)), { code: 'bad_request', message: 'Write at most 2000 characters with the answer.' });
  await assert.rejects(run.retry(), { code: 'invalid_state' });
  await assert.rejects(run.pause(), { code: 'invalid_state' });
  await assert.rejects(run.execution.say(APP, TICKET, 'Fly.'), { code: 'invalid_state' });
  assert.deepEqual(await untouched(run), before);
  await run.execution.answerStep(APP, TICKET, 'yes', '  Clear skies.\n', at);
  await completed(run, ['go', 'tell']);
  assert.deepEqual((await saidOf(run))[0], ['go', undefined, 'yes', 'Clear skies.', undefined]);
  const saved = (await savedEnds(run)).find(({ result }) => result.own.answer === 'yes')!;
  const result = parseResult(saved.result);
  assert.deepEqual([result?.status, result?.own?.answer, result?.own?.summary, result?.own?.routable, result?.metrics.cost_usd], ['pass', 'yes', 'Clear skies.', true, 0]);
});

readers('No follows a backward edge and counts for its cap and the limit of rounds', [], {
  steps: [command('route', 'true'), ask('go')], edge: failEdge('again', 'go', 'route', ', cap: 1'),
}, async (run) => {
  await heldQuestion(run);
  await answered(run, 'no', 'The wind is too strong.');
  await heldQuestion(run);
  assert.deepEqual(await saidOf(run), [PASSED_SAID('route'), ['go', undefined, 'no', 'The wind is too strong.', 'The answer is No.'], PASSED_SAID('route')]);
  const no = (await savedEnds(run)).find(({ result }) => result.own.answer === 'no')!.result;
  assert.deepEqual([no.status, no.own.error], ['fail', 'The answer is No.']);
  assert.deepEqual((await run.checkpoint()).counters, { iterations: 1, edgeUses: { 0: 1 } });
  await answered(run, 'yes');
  await completed(run, ['route', 'go', 'route', 'go']);
});

for (const [name, steps, edge, visits] of [
  ['without an edge', [ask('go')], undefined, ['go', 'go', 'go']],
  ['with a condition that does not hold', [command('route', 'true'), ask('go')], failEdge('back', 'go', 'route', ', when: {result: route, status: fail}, cap: 1'), ['route', 'go', 'go', 'go']],
] as const) {
  readers(`No ${name} asks again without counting an edge or a round`, [], { steps: [...steps], ...(edge === undefined ? {} : { edge }) }, async (run) => {
    const { updated_at: at } = await heldQuestion(run);
    const { counters } = await run.checkpoint();
    await answered(run, 'no');
    await heldQuestion(run, `${ASKED}\n${ASK_AGAIN}`);
    await assert.rejects(run.execution.answerStep(APP, TICKET, 'yes', '', at), MOVED_ON);
    await answered(run, 'no');
    await heldQuestion(run, `${ASKED}\n${ASK_AGAIN}`);
    assert.deepEqual((await run.checkpoint()).counters, counters);
    await answered(run, 'yes');
    await completed(run, [...visits]);
    // Each saved answer has an attempt of its own, with one result and one entry in the Stream.
    const no = ['go', undefined, 'no', '', 'The answer is No.'];
    assert.deepEqual((await saidOf(run)).slice(visits.length - 3), [no, no, ['go', undefined, 'yes', '', undefined]]);
    assert.deepEqual((await savedEnds(run)).flatMap(({ result }) => (result.own.answer == null ? [] : [result.own.answer])).sort(), ['no', 'no', 'yes']);
  });
}

readers('the words of an unsaved answer in the question itself do not change what an answer means', [], {
  steps: [ask('go', 'Go on?\n  The last answer could not be saved.')],
}, async (run) => {
  const quoted = 'The step go asks: Go on? The last answer could not be saved.';
  await heldQuestion(run, quoted);
  await answered(run, 'no');
  await heldQuestion(run, `${quoted}\n${ASK_AGAIN}`);
  await answered(run, 'yes');
  await completed(run, ['go', 'go']);
});

readers('a waiting question survives pickup, and its answer needs the saved place', [], { steps: [ask('go')] }, async (run) => {
  const { updated_at: at } = await heldQuestion(run);
  await run.kill();
  await run.pickUp();
  assert.equal((await heldQuestion(run)).updated_at, at);
  const path = join(run.dir, CHECKPOINT_FILE);
  const checkpoint = await readFile(path, 'utf8');
  await unlink(path);
  const lost = await untouched(run);
  await assert.rejects(answered(run, 'yes'), { code: 'workflow_recovery_invalid' });
  assert.deepEqual(await untouched(run), lost);
  await writeFile(path, checkpoint);
  await answered(run, 'yes');
  await completed(run, ['go']);
});

for (const [cut, message] of [['retried', ASKED], ['questionMarked', QUESTION_UNSAVED]] as const) {
  readers(`a runner killed at ${cut} leaves the question in its visit`, [], { steps: [ask('go'), TELL] }, async (run) => {
    await heldQuestion(run);
    const { position } = await run.checkpoint();
    await cutAnswer(run, cut, 'no', 'Not yet.');
    await heldQuestion(run, message);
    assert.deepEqual([(await run.checkpoint()).position, await saidOf(run), await runsOf(run)], [position, [], 0]);
    await answered(run, 'yes');
    await completed(run, ['go', 'tell']);
  });
}

readers('an answer that waited in line cannot answer the next question, whose text is redacted', [], {
  steps: [ask('go'), ask('land', 'Is API_TOKEN=abc123 right?')],
}, async (run) => {
  const { updated_at: at } = await heldQuestion(run);
  const both = await Promise.allSettled([answered(run, 'yes'), answered(run, 'yes')]);
  assert.deepEqual(both.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
  await heldQuestion(run, 'The step land asks: Is API_TOKEN=[redacted] right?');
  await assert.rejects(run.send({ kind: 'answer', answer: 'yes', text: '', at }), MOVED_ON);
  await answered(run, 'yes');
  await completed(run, ['go', 'land']);
});

readers('a credential that a line break of the question splits is redacted at each of its stops', [], {
  steps: [ask('go', 'Is API_TOKEN="abc123\n  def456" right?')],
}, async (run) => {
  const asked = 'The step go asks: Is API_TOKEN=[redacted] right?';
  await heldQuestion(run, asked);
  await answered(run, 'no');
  await heldQuestion(run, `${asked}\n${ASK_AGAIN}`);
  await cutAnswer(run, 'saved', 'no');
  await heldQuestion(run, `${asked}\n${ASK_AGAIN}`);
  await answered(run, 'yes');
  await completed(run, ['go', 'go', 'go']);
  for (const path of [run.jobs.eventsPath(APP, TICKET), join(run.dir, 'job.json'), join(run.dir, CHECKPOINT_FILE)]) {
    assert.doesNotMatch(await readFile(path, 'utf8'), /abc123|def456/, path);
  }
});

readers('a question stays in its visit when either answer cannot be saved', [], {
  steps: [ask('go')], edge: failEdge('again', 'go', 'go', ', cap: 1'),
}, async (run) => {
  await heldQuestion(run);
  const { position, counters } = await run.checkpoint();
  for (const [point, answer] of [['write', 'yes'], ['writing', 'yes'], ['writing', 'no']] as const) {
    await run.points.arm(point, 'fail');
    await assert.rejects(answered(run, answer, 'I looked.'), NOT_SAVED);
    await heldQuestion(run, QUESTION_UNSAVED);
    const saved = await run.checkpoint();
    assert.deepEqual([saved.position, saved.counters, await saidOf(run)], [position, counters, []]);
  }
  await answered(run, 'yes');
  await completed(run, ['go']);
});

readers('an answer that cannot open the next visit after an unhandled No leaves the question waiting', [], { steps: [ask('go')] }, async (run) => {
  await heldQuestion(run);
  await answered(run, 'no');
  await heldQuestion(run, `${ASKED}\n${ASK_AGAIN}`);
  const before = await run.checkpoint();
  await run.points.arm('write', 'fail');
  await assert.rejects(answered(run, 'yes'), NOT_SAVED);
  await heldQuestion(run, `${ASKED}\n${ASK_AGAIN}`);
  assert.deepEqual(await run.checkpoint(), before);
  await answered(run, 'yes');
  await completed(run, ['go', 'go']);
});

readers('a runner killed after the next answer opened its visit and before anything of that answer was saved leaves the question waiting', [], { steps: [ask('go')] }, async (run) => {
  await heldQuestion(run);
  await answered(run, 'no');
  await heldQuestion(run, `${ASKED}\n${ASK_AGAIN}`);
  await cutAnswer(run, 'cleared', 'yes');
  await heldQuestion(run, `${ASKED}\n${ASK_AGAIN}`);
  assert.equal((await saidOf(run)).length, 1);
  await answered(run, 'yes');
  await completed(run, ['go', 'go']);
});

readers('a pickup follows a saved answer to a question once', [], { steps: [ask('go'), TELL] }, async (run) => {
  await heldQuestion(run);
  await cutAnswer(run, 'saved', 'yes', 'Clear skies.');
  await completed(run, ['go', 'tell']);
  assert.deepEqual(await saidOf(run), [['go', undefined, 'yes', 'Clear skies.', undefined], PASSED_SAID('tell')]);
});

for (const at of ['saved', 'stopping'] as const) {
  readers(`a runner killed at ${at} after a No without an edge asks again, with what became of the No`, [], { steps: [ask('go'), TELL] }, async (run) => {
    await heldQuestion(run);
    await cutAnswer(run, at, 'no', 'Not yet.');
    await heldQuestion(run, `${ASKED}\n${ASK_AGAIN}`);
    const no = ['go', undefined, 'no', 'Not yet.', 'The answer is No.'];
    assert.deepEqual(await saidOf(run), [no]);
    await answered(run, 'yes');
    await completed(run, ['go', 'go', 'tell']);
    assert.deepEqual((await saidOf(run)).slice(0, 2), [no, ['go', undefined, 'yes', '', undefined]]);
  });
}

// A person says at a used-up failure edge whether the result is good enough

const INVALID = { code: 'workflow_recovery_invalid', message: 'Workflow recovery data is missing or invalid.' };
const NO_ANSWER_HERE = { code: 'invalid_state', message: 'An answer needs a workflow step that asks a question, or whose command has no result. The job is needs_human.' };
const FAILS = `${COUNTED}; exit 3`;
const BACK = failEdge('back', 'check', 'draft', ', cap: 1');
const TWICE = ['draft', 'check', 'draft', 'check'];

readers('a No to a question follows its edge until the cap, and then the workflow asks whether that No is good enough', [], {
  steps: [command('route', 'true'), ask('go'), command('land', LEFT)], edge: failEdge('again', 'go', 'route', ', cap: 1'),
}, async (run) => {
  await heldQuestion(run);
  await answered(run, 'no', 'The wind is too strong.');
  await heldQuestion(run);
  await answered(run, 'no', 'It still blows.');
  await heldCap(run, capped('go', 'route'));
  assert.deepEqual(await charged(run), [1, 1]);
  await answered(run, 'yes', 'We fly all the same.');
  await completed(run, ['route', 'go', 'route', 'go', 'land']);
  // The answer to the question stays the step's result. The answer at the cap is beside it.
  assert.deepEqual((await leftOf(run, 'land'))[0]!.at(-1), {
    step: 'go', status: 'fail', question: 'The route is ready. Do we fly?', answer: 'no', error: 'The answer is No.', summary: 'It still blows.', cap_answer: { answer: 'yes', text: 'We fly all the same.' }, comments: [],
  });
  assert.equal((await saidOf(run)).length, 5);
});

readers('Yes takes the pass edge of its step, later conditions read that pass, and the later steps read the failure with the answer beside it', [ANSWER], {
  steps: [
    command('draft', 'echo loud'), command('check', 'echo too loud; exit 3'), command('mend', 'true'), command('land', LEFT, ', when: {result: check, status: pass}'),
    '{id: tell, action: skill, skills: [tdd], when: {not: {result: check, status: fail}}}', command('mourn', 'true', ', when: {result: check, status: fail}'),
  ],
  edge: `${BACK}, {id: on, from: {node: check, status: pass}, to: land}`,
}, async (run) => {
  await heldCap(run, capped('check', 'draft'));
  await answered(run, 'yes', 'I like it.');
  await completed(run, [...TWICE, 'land', 'tell']);
  const [left] = await leftOf(run, 'land');
  assert.deepEqual(left, [
    { step: 'draft', status: 'pass', exit_code: 0, summary: 'loud', comments: [] },
    { step: 'check', status: 'fail', exit_code: 3, error: 'It ended with exit code 3.', summary: 'too loud', cap_answer: { answer: 'yes', text: 'I like it.' }, comments: [] },
  ]);
  assert.deepEqual(Object.keys(left![1]!).slice(-3), ['summary', 'cap_answer', 'comments']);
  const told = JSON.parse(/<earlier_steps>\n(.*)\n<\/earlier_steps>/.exec((await run.prompts())[0]!)![1]!) as unknown[];
  assert.deepEqual(told.slice(0, 2), left);
  assert.equal((await run.checkpoint()).results.check?.status, 'fail');
});

readers('No sends the work back once more with its words, and the next failure asks again; a stale or overlong answer is refused and changes nothing', [], {
  steps: [command('draft', LEFT), command('check', 'exit 3'), TELL], edge: BACK,
}, async (run) => {
  const asks = capped('check', 'draft');
  const { updated_at: first } = await heldCap(run, asks);
  const before = await untouched(run);
  assert.throws(() => answered(run, 'maybe'), { code: 'bad_request' });
  await assert.rejects(run.execution.answerStep(APP, TICKET, 'no', 'x'.repeat(2_001), first), { code: 'bad_request', message: 'Write at most 2000 characters with the answer.' });
  await assert.rejects(run.execution.answerStep(APP, TICKET, 'yes', '', '2026-01-01T00:00:00.000Z'), MOVED_ON);
  assert.deepEqual(await untouched(run), before);
  await run.execution.answerStep(APP, TICKET, 'no', '  Softer, please.\n', first);
  await heldCap(run, asks);
  assert.deepEqual([await charged(run), await capAnswers(run)], [[2, 2], [['check', 'no', 'Softer, please.']]]);
  // The writer reads the words on the way that they chose, and nothing of an answer before that.
  assert.deepEqual((await leftOf(run, 'draft')).map((left) => left.filter(({ step }) => step === 'check').map(({ status, cap_answer: said }) => [status, said])), [
    [], [['fail', undefined]], [['fail', { answer: 'no', text: 'Softer, please.' }]],
  ]);
  // The page of the first stop, and an answer that waited in line since then.
  const held = await untouched(run);
  await assert.rejects(run.execution.answerStep(APP, TICKET, 'yes', '', first), MOVED_ON);
  await assert.rejects(run.send({ kind: 'answer', answer: 'yes', text: '', at: first }), MOVED_ON);
  assert.deepEqual(await untouched(run), held);
  await answered(run, 'yes', 'x'.repeat(2_000));
  await completed(run, [...TWICE, 'draft', 'check', 'tell']);
  assert.deepEqual([await charged(run), await capAnswers(run)], [[2, 2], [['check', 'no', 'Softer, please.'], ['check', 'yes', 'x'.repeat(2_000)]]]);
});

readers('the question names the first step of a group that can run and counts the cap, also when a pickup asks it', [], {
  steps: [command('look', 'true'), `{id: again, kind: sequential, children: [${command('mend', 'true', ', when: {result: look, status: fail}')}, ${command('draft', 'true')}]}`, command('check', FAILS)],
  edge: failEdge('back', 'check', 'again', ', cap: 2'), cut: 'stopping',
}, async (run) => {
  // The decision of the stop is saved, and the job does not say so yet.
  await run.cut();
  assert.equal((await run.job()).state, 'running_step');
  await run.kill();
  await run.pickUp();
  await heldCap(run, capped('check', 'draft', 2));
  assert.deepEqual([await charged(run), await runsOf(run)], [[2, 2], 3]);
  await answered(run, 'yes');
  await completed(run, ['look', 'draft', 'check', 'draft', 'check', 'draft', 'check']);
});

for (const answer of ['yes', 'no'] as const) {
  readers(`the limit of rounds is a limit of its own after ${answer} at a used-up edge`, [ANSWER, FAIL, ANSWER, FAIL], { edge: backEdge('back', 'fail', 1), loops: 1 }, async (run) => {
    await heldCap(run, capped('second', 'first'));
    await answered(run, answer);
    if (answer === 'yes') {
      await completed(run, ['first', 'second', 'first', 'second']);
    } else {
      const job = await eventually(run.job, ({ state, error }) => state === 'needs_human' && error?.code !== 'workflow_edge_question');
      assert.deepEqual(job.error, { code: 'iteration_limit', message: 'This job reached its limit of 1 round.' });
      await assert.rejects(answered(run, 'yes'), NO_ANSWER_HERE);
    }
    assert.deepEqual([await charged(run), await capAnswers(run), (await run.prompts()).length], [[1, 1], [['second', answer, '']], 4]);
  });

  // Each of the four sessions costs 0.02.
  readers(`a used-up cost limit starts no step after ${answer} at a used-up edge, and what is held back is not counted`, [ANSWER, JUDGED, ANSWER, JUDGED], {
    cost: 0.08, steps: ['{id: first, action: skill, skills: [code-review]}', '{id: second, action: skill, skills: [tdd], findings: fail}', command('land', COUNTED)], edge: backEdge('back', 'fail', 1),
  }, async (run) => {
    await heldCap(run, capped('second', 'first'));
    await answered(run, answer);
    const job = await eventually(run.job, ({ state, error }) => state === 'needs_human' && error?.code !== 'workflow_edge_question');
    assert.equal(job.error?.code, 'workflow_cost_cap');
    assert.deepEqual([await charged(run), await capAnswers(run), (await run.prompts()).length, await runsOf(run)], [[1, 1], [['second', answer, '']], 4, 0]);
    assert.equal(Object.keys((await run.checkpoint()).attempts).length, 4);
    await assert.rejects(answered(run, 'yes'), NO_ANSWER_HERE);
  });
}

// What the saved place may not have lost or changed since the job asked.
readers('an answer at a used-up edge needs the visit, the failure, the edge and the decision that the job asked about: without one of them it is refused, and nothing of it is saved', [], {
  steps: [command('draft', 'true'), command('check', 'exit 3'), TELL], edge: `${BACK}, ${failEdge('other', 'check', 'draft', ', cap: 1')}`,
}, async (run) => {
  await heldCap(run, capped('check', 'draft'));
  const path = join(run.dir, CHECKPOINT_FILE);
  const kept = await readFile(path, 'utf8');
  const [earlier] = Object.entries((await run.checkpoint()).attempts).find(([, { stepId }]) => stepId === 'check')!;
  const spoiled: Array<[string, (next: WorkflowCheckpointV1) => void]> = [
    ['another attempt', (next) => { next.position.attempt = earlier; next.results.check!.attempt = earlier; }],
    ['another attempt, also in the result and the decision', (next) => { next.position.attempt = earlier; next.results.check!.attempt = earlier; next.decisions.last!.decision.source.attempt = earlier; }],
    ['the result of another attempt', (next) => { next.results.check!.attempt = earlier; }],
    ['a stop at another step', ({ decisions: { last } }) => { Object.assign(last!.decision, { at: 'draft' }); }],
    ['no failure', (next) => { next.results.check!.status = 'pass'; }],
    ['another edge', ({ decisions: { last } }) => { Object.assign((last!.decision as { reason: object }).reason, { edgeId: 'other', edgeIndex: 1 }); }],
    ['another cap', ({ decisions: { last } }) => { Object.assign((last!.decision as { reason: object }).reason, { cap: 2 }); }],
    ['an edge with uses left', (next) => { next.counters.edgeUses = {}; }],
    ['another decision ID', ({ decisions }) => { const id = `result:${earlier}`; decisions.applied = decisions.applied.map((each) => (each === decisions.last!.id ? `${id}-2` : each)); decisions.last!.id = `${id}-2`; }],
    ['the route of an answer already applied, without the answer', ({ position, decisions }) => { decisions.applied.push(`cap:${position.attempt}`); }],
  ];
  const refused = async (what: string): Promise<void> => {
    const before = await untouched(run);
    for (const answer of ['yes', 'no']) {
      await assert.rejects(answered(run, answer, 'I looked.'), INVALID, `${what} ${answer}`);
      assert.deepEqual(await untouched(run), before, `${what} ${answer}`);
    }
  };
  for (const [what, spoil] of spoiled) {
    const next = parseCheckpoint(JSON.parse(kept));
    spoil(next);
    // Each of them can be read, so that the answer meets its own check.
    await writeFile(path, JSON.stringify(parseCheckpoint(JSON.parse(JSON.stringify(next)))));
    await refused(what);
  }
  await rm(path);
  await refused('no checkpoint');
  await writeFile(path, kept);
  await answered(run, 'yes');
  await completed(run, [...TWICE, 'tell']);
});

readers('an answer at a used-up edge that cannot be saved follows no edge and asks again with a second line, and the next one counts', [], { steps: [command('draft', 'true'), command('check', FAILS), TELL], edge: BACK }, async (run) => {
  const asks = capped('check', 'draft');
  await heldCap(run, asks);
  const before = await run.checkpoint();
  for (const answer of ['yes', 'no']) {
    const { updated_at: at } = await run.job();
    await run.points.arm('capSaving', 'fail');
    await assert.rejects(answered(run, answer, 'I looked.'), NOT_SAVED);
    assert.notEqual((await heldCap(run, asks, 'The last answer could not be saved.')).updated_at, at);
    assert.deepEqual([await run.checkpoint(), await runsOf(run)], [before, 2]);
  }
  // The second line stays with the question when a new runner takes the job.
  await run.pickUp();
  await heldCap(run, asks, 'The last answer could not be saved.');
  await answered(run, 'yes', 'I looked again.');
  await completed(run, [...TWICE, 'tell']);
  assert.deepEqual([await capAnswers(run), await runsOf(run)], [[['check', 'yes', 'I looked again.']], 2]);
});

for (const answer of ['yes', 'no'] as const) {
  for (const at of ['retried', 'capSaving', 'capSaved', 'capApplied'] as const) {
    const saved = at === 'capSaved' || at === 'capApplied';
    readers(`a runner killed at the point ${at} of ${answer} at a used-up edge ${saved ? 'follows the answer once and asks nobody again' : 'asks the same again, and the next answer counts'}`, [], {
      steps: [command('draft', 'true'), command('check', `${COUNTED}; [ "$(wc -l < "$HOME/runs")" -gt 2 ] || exit 3`), TELL], edge: BACK,
    }, async (run) => {
      const asks = capped('check', 'draft');
      await heldCap(run, asks);
      await cutAnswer(run, at, answer, 'I looked.');
      if (!saved) {
        await heldCap(run, asks);
        assert.deepEqual([await capAnswers(run), await charged(run), await runsOf(run)], [[], [1, 1], 2]);
        await answered(run, answer, 'I looked.');
      }
      await completed(run, [...TWICE, ...(answer === 'yes' ? [] : ['draft', 'check']), 'tell']);
      assert.deepEqual([await charged(run), await runsOf(run), await capAnswers(run), (await capRoutes(run)).length], [answer === 'yes' ? [1, 1] : [2, 2], answer === 'yes' ? 2 : 3, [['check', answer, 'I looked.']], 1]);
      const stops = (await readFile(join(run.dir, 'decisions.jsonl'), 'utf8')).split('\n').filter((line) => line.includes('"to":"needs_human"'));
      assert.equal(stops.length, saved ? 1 : 2);
    });
  }
}

// Each step with commands keeps what it was given in the home, where no limit of an output cuts it.
const KEEP = 'printf "%s\\n" "$SF_STEP_RESULTS" >> "$HOME/left"';
readers('a credential in the words at a used-up edge is redacted in the checkpoint, in the prompt of a later session and in what a later command reads', [ANSWER, ANSWER, ANSWER, ANSWER], {
  steps: ['{id: draft, action: skill, skills: [tdd]}', command('check', `${KEEP}; exit 3`), command('land', KEEP), '{id: tell, action: skill, skills: [tdd]}'], edge: BACK,
}, async (run) => {
  const token = `ghp_${'a'.repeat(36)}`;
  const kept = 'It used [redacted] to play.';
  for (const answer of ['no', 'yes']) {
    await heldCap(run, capped('check', 'draft'));
    await answered(run, answer, `It used ${token} to play.`);
  }
  await completed(run, [...TWICE, 'draft', 'check', 'land', 'tell']);
  assert.deepEqual(await capAnswers(run), [['check', 'no', kept], ['check', 'yes', kept]]);
  // A draft after No and the last session after Yes; the check after No and the command after Yes.
  const words = (text: string): boolean[] => (['no', 'yes'] as const).map((answer) => text.includes(JSON.stringify({ cap_answer: { answer, text: kept } }).slice(1, -1)));
  assert.deepEqual((await run.prompts()).map(words), [[false, false], [false, false], [true, false], [false, true]]);
  const left = await readFile(join(run.env.home, 'left'), 'utf8');
  assert.deepEqual(left.trim().split('\n').map(words), [[false, false], [false, false], [true, false], [false, true]]);
  for (const text of [left, ...await run.prompts(), ...await Promise.all([run.jobs.eventsPath(APP, TICKET), join(run.dir, 'job.json'), join(run.dir, CHECKPOINT_FILE), join(run.dir, 'decisions.jsonl')].map((path) => readFile(path, 'utf8')))]) {
    assert.equal(text.includes(token), false);
  }
});

readers('at the limit of the earlier results a person\'s choice stays; the comments go first, then the words of the answer, then the summary', [ANSWER, JUDGED, ANSWER, JUDGED], REVISE, async (run) => {
  await heldCap(run, capped('second', 'first'));
  await answered(run, 'yes', 'Loud, and that is how I like it');
  const job = await completed(run, ['first', 'second', 'first', 'second']);
  const { payload: { workflow } } = (await readVerifiedSnapshot(run.dir, 'workflow'))!;
  const judged = (await earlierSteps(run.jobs, job, workflow, await run.checkpoint())).at(-1)!;
  // A step's name of this length fills the list to its last byte with these of the texts.
  const read = (name: string): Array<Record<string, unknown>> => JSON.parse(stepResultsText([{ ...judged, step: name }])) as Array<Record<string, unknown>>;
  const roomy = read('n')[0]!;
  const [comment] = JUDGED.output.comments;
  const whole = {
    step: 'n', status: 'fail', error: 'It asks for 1 change.', summary: JUDGED.output.summary, cap_answer: { answer: 'yes', text: 'Loud, and that is how I like it' },
    comments: [{ path: comment!.path, line: comment!.line, text: `[change] ${comment!.text}` }],
  };
  assert.deepEqual(roomy, whole);
  const none = { comments: [], comments_left_out: 1 };
  const bare = { cap_answer: { answer: 'yes' }, ...none };
  const steps = [whole, { ...whole, ...none }, { ...whole, ...bare }, { ...whole, summary: null, ...bare }];
  for (const [index, fits] of steps.entries()) {
    const name = 'n'.repeat(MAX_STEP_RESULTS_BYTES - Buffer.byteLength(JSON.stringify([fits])) + 1);
    assert.deepEqual(read(name), [{ ...fits, step: name }], String(index));
    const next = steps[index + 1];
    if (next !== undefined) {
      assert.deepEqual(read(`${name}n`), [{ ...next, step: `${name}n` }], String(index));
    }
  }
});

readers('a job that is already parked at the older stop of a used-up edge keeps it, also after a pickup, and takes no answer', [], { steps: [command('check', 'exit 3')], edge: failEdge('again', 'check', 'check', ', cap: 1') }, async (run) => {
  const job = await heldCap(run, capped('check', 'check'));
  const parked = { ...job, error: { code: 'workflow_edge_cap', message: 'Workflow edge again reached limit 1.' } };
  await writeFile(join(run.dir, 'job.json'), JSON.stringify(parked));
  await run.pickUp();
  assert.deepEqual((await run.job()).error, parked.error);
  assert.deepEqual(jobActions(await run.job(), { ...NO_FACTS, earlyStep: true }, new Date()).actions.map(({ action }) => action), ['restart', 'abort']);
  await assert.rejects(answered(run, 'yes'), NO_ANSWER_HERE);
  await assert.rejects(run.retry(), NOT_FAILED);
  assert.deepEqual(await capAnswers(run), []);
});

test('a used-up failure edge of a workflow with an Implementer keeps its own stop beside a step of the workspace, and takes no answer', TIMEOUT, async () => {
  const clean = { output: { verdict: 'clean', summary: 'Read.', items: [], accepted_sensitive: [] } };
  const run = await world([ANSWER, clean, clean, clean], { settings: '', reviewed: true });
  try {
    await writeFile(join(run.env.config, 'workflows', `${APP}.yaml`), 'schema_version: 1\nextends: classic\ninsert_after:\n  - {after: implement, step: {id: read_it, executor: claude, action: skill, skills: [tdd], findings: comments}}\n');
    await saveRegistry({ workspaces: { [APP]: { read_checkout: run.repo, work_checkout: run.repo, test_command: 'exit 1' } } }, run.env.config);
    await script(run.env, ['one', 'two', 'three', 'four'].map((word) => ({ write: { 'README.md': `${word}\n` }, text: `Report: ${word}` })));
    await run.start();
    const job = await eventually(run.job, ({ state }) => state === 'needs_human');
    const { attempts, counters, results } = await run.checkpoint();
    assert.deepEqual([job.error?.code, results.tests?.status, counters.edgeUses[2]], ['tests_failed', 'fail', 2]);
    assert.ok(Object.values(attempts).some(({ stepId }) => stepId === 'read_it'));
    await assert.rejects(answered(run, 'yes'), NO_ANSWER_HERE);
  } finally {
    await run.cleanup();
  }
});
