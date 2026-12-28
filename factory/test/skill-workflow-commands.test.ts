// The steps of a workspace's own workflow that run a command: its sandbox, its output, its time limit,
// and what a runner that ended in between and Retry make of it.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { commandLimit } from '../src/execution/own-command.js';
import { parseResult } from '../src/review-results.js';
import { retryCommand } from '../src/technical-retry.js';
import { CHECKPOINT_FILE } from '../src/workflow-checkpoint-schema.js';
import { bwrapLog } from './support/harness.js';
import {
  ANSWER, answered, APP, capAnswers, capped, capRoutes, charged, codesOf, command, completed, COUNTED, CUT_OFF, eventually, failEdge, heldCap, heldCommand, heldSandbox, lateFactoryRetry, markOf,
  NO_SPACE, NOT_FAILED, nothingLeft, OUTER, OUTER_NAME, readers, release, runsOf, savedEnds, SECRET, TELL, TICKET, waiting, type World,
} from './support/own-workflow.js';

// Runs until the test writes "release".
const HELD = `${COUNTED}; until [ -e "$HOME/release" ]; do sleep 0.05; done`;
const runs = (run: World): Promise<number> => eventually(() => runsOf(run), (found) => found === 1);

readers('a command that ends with exit code 0 passes, and the next step runs', [ANSWER], { steps: [command('launch', `${COUNTED}; echo "pad A"; echo clear >&2`), '{id: tell, action: skill, skills: [tdd]}'] }, async (run) => {
  await completed(run, ['launch', 'tell']);
  const [launched, told] = await run.events('own_step');
  assert.deepEqual([launched!.step, launched!.exit_code, launched!.summary, launched!.comments, 'error' in launched!, 'exit_code' in told!], ['launch', 0, 'pad A\nclear', 0, false, false]);
  const { resultRef, usageKeys } = Object.values((await run.checkpoint()).attempts)[0]!;
  const result = parseResult(JSON.parse(await readFile(join(run.dir, resultRef!.path), 'utf8')));
  assert.deepEqual([result?.status, result?.own?.exit_code, result?.own?.summary, result?.metrics.model, result?.metrics.cost_usd, usageKeys], ['pass', 0, 'pad A\nclear', null, 0, []]);
  assert.equal(await runsOf(run), 1);
});

readers('a workflow of commands alone starts at its first step, without an Implementer', [], { steps: [command('launch', COUNTED), TELL] }, async (run, started) => {
  assert.equal(started.state, 'running_step');
  await completed(run, ['launch', 'tell']);
  nothingLeft(run, started);
  assert.deepEqual([await run.prompts(), await runsOf(run)], [[], 1]);
});

// Of an end with an exit code

readers('a failed command follows its edge', [], {
  steps: [command('clear', 'true'), command('launch', `${COUNTED}; [ "$(wc -l < "$HOME/runs")" -gt 1 ] || exit 3`)], edge: failEdge('again', 'launch', 'clear', ', cap: 1'),
}, async (run) => {
  await completed(run, ['clear', 'launch', 'clear', 'launch']);
  assert.deepEqual((await run.events('own_step')).map(({ step, exit_code: code, error }) => [step, code, error]),
    [['clear', 0, undefined], ['launch', 3, 'It ended with exit code 3.'], ['clear', 0, undefined], ['launch', 0, undefined]]);
});

readers('a command that fails each time asks at the used-up edge to itself: each No runs it once more, the first of two answers counts, and Yes goes on', [], {
  steps: [command('launch', `${COUNTED}; exit 3`), TELL], edge: failEdge('again', 'launch', 'launch', ', cap: 1'),
}, async (run) => {
  const asks = capped('launch', 'launch');
  await heldCap(run, asks);
  assert.deepEqual([await runsOf(run), await charged(run)], [2, [1, 1]]);
  await answered(run, 'no');
  await heldCap(run, asks);
  assert.deepEqual([await runsOf(run), await charged(run), await capAnswers(run)], [3, [2, 2], [['launch', 'no', '']]]);
  const sent = await Promise.allSettled([answered(run, 'no'), answered(run, 'no')]);
  assert.deepEqual(sent.flatMap((one) => (one.status === 'rejected' ? [(one.reason as { code?: string }).code] : [])), ['invalid_state']);
  await heldCap(run, asks);
  assert.deepEqual([await runsOf(run), await charged(run)], [4, [3, 3]]);
  await answered(run, 'yes');
  await completed(run, ['launch', 'launch', 'launch', 'launch', 'tell']);
  assert.deepEqual([await runsOf(run), await charged(run), await codesOf(run)], [4, [3, 3], [['launch', 3], ['launch', 3], ['launch', 3], ['launch', 3], ['tell', 0]]]);
  assert.deepEqual([(await capAnswers(run)).map((said) => (said as string[])[1]), new Set(await capRoutes(run)).size], [['no', 'no', 'yes'], 3]);
});

// A test command with 126 or 127 is called unavailable, and 255 is above what a signal gives.
readers('the exit codes 126, 127 and 255 are failures like any other', [], {
  steps: [command('launch', 'exit 126'), command('mend', 'exit 127'), command('steer', 'exit 255'), command('land', 'true')],
  edge: [failEdge('one', 'launch', 'mend'), failEdge('two', 'mend', 'steer'), failEdge('three', 'steer', 'land')].join(', '),
}, async (run) => {
  await completed(run, ['launch', 'mend', 'steer', 'land']);
  assert.deepEqual(await codesOf(run), [['launch', 126], ['mend', 127], ['steer', 255], ['land', 0]]);
});

readers('a failed command without an edge stops, and Retry runs it again in a new visit', [], { steps: [command('launch', `${COUNTED}; [ -e "$HOME/release" ] || { echo "pad A"; echo "is not clear"; exit 3; }`)] }, async (run) => {
  await heldCommand(run, /^The step launch failed\. It ended with exit code 3\. Its last lines: “pad A is not clear”\. Run sf retry to run its command again\.$/);
  await release(run);
  await run.retry();
  await completed(run, ['launch', 'launch']);
  assert.deepEqual([await runsOf(run), (await savedEnds(run)).length], [2, 2], 'the earlier result stays');
});

readers('a used-up budget starts no command', [ANSWER], { cost: 0.01, steps: ['{id: look, action: skill, skills: [tdd]}', command('launch', COUNTED)] }, async (run) => {
  assert.equal((await run.stop()).code, 'workflow_cost_cap');
  assert.equal(await runsOf(run), 0);
});

// Of an end without one. No edge is followed.

readers('a command that a signal ended has no result, whatever edge it has', [], { steps: [command('launch', `${COUNTED}; exit 143`), command('mend', 'true')], edge: failEdge('one', 'launch', 'mend') }, async (run) => {
  await heldCommand(run, /^The step launch has no result\. It ended with exit code 143, as a killed command does\. What its command did is not known\. Check that first, because sf retry runs it again\.$/);
  assert.deepEqual([await codesOf(run), await runsOf(run)], [[['launch', null]], 1]);
});

readers('a command that reaches its time limit has no result, and Retry runs it again in the same visit', [], { steps: [command('launch', `echo "pad A"; ${HELD}`, ', timeout_ms: 4000'), TELL], edge: failEdge('one', 'launch', 'tell') }, async (run) => {
  await heldCommand(run, /^The step launch has no result\. It reached its time limit of 4 seconds\. What its command did is not known\./);
  await release(run);
  await run.retry();
  await completed(run, ['launch', 'tell']);
  assert.deepEqual((await savedEnds(run)).map(({ result: { step_id: step, own } }) => [step, own.exit_code, own.summary, own.routable]).toSorted(), [['launch', null, 'pad A', false], ['launch', 0, 'pad A', true], ['tell', 0, '', true]]);
});

test('a command without a time limit, or with the limit null, has ten minutes', () => {
  assert.deepEqual([undefined, null, 4000].map((limit) => commandLimit({ timeout_ms: limit })), [600_000, 600_000, 4000]);
});

// The fake sandbox lets the command change the file.
readers('a command while which a protected file changed has no result, whatever its exit code and its edges', [], {
  steps: [command('launch', `${COUNTED}; echo "pad A"; echo {} > .mcp.json`), command('mend', 'true')], edge: failEdge('again', 'launch', 'launch', ', cap: 1'),
}, async (run) => {
  await heldCommand(run, /^The step launch has no result\. A file that the sandbox protects changed while its command ran\. What its command did is not known\./);
  assert.deepEqual((await run.events('own_step')).map(({ exit_code: code, summary }) => [code, summary]), [[null, 'pad A']]);
  assert.equal(await runsOf(run), 1);
});

// No result is written through a folder that is a link. What comes back undoes that.
async function unsavable(run: World): Promise<() => Promise<void>> {
  const folder = join(run.dir, 'iterations', '000');
  await mkdir(`${folder}.real`, { recursive: true });
  await rm(folder, { recursive: true, force: true });
  await symlink(`${folder}.real`, folder);
  return () => unlink(folder);
}

for (const [end, code] of [['0', 0], ['3', 3]] as const) {
  readers(`a command with exit code ${end} whose result cannot be saved has no result, whatever its edges`, [], { steps: [command('launch', `${HELD}; exit ${end}`), command('mend', 'true')], edge: failEdge('again', 'launch', 'mend') }, async (run) => {
    await runs(run);
    const undo = await unsavable(run);
    await release(run);
    await heldCommand(run, /^The step launch has no result\. Its result could not be saved\. What its command did is not known\./);
    await undo();
    assert.deepEqual((await run.events('own_step')).map(({ exit_code: said, attempt }) => [said, attempt]), [[code, null]]);
    await run.retry();
    await completed(run, ['launch', 'mend']);
    assert.equal(await runsOf(run), 2);
  });
}

readers('a runner killed after the event of a result that could not be saved: that event stays alone, and the stop says that the command was cut off', [], { cut: 'told', steps: [command('launch', HELD)] }, async (run) => {
  await runs(run);
  const undo = await unsavable(run);
  await release(run);
  await run.cut();
  await undo();
  await run.kill();
  await run.pickUp();
  await heldCommand(run, CUT_OFF);
  assert.deepEqual([await runsOf(run), await codesOf(run)], [1, [['launch', 0]]]);
});

readers('a result under its name is saved, also when the file beside it cannot be removed', [], { fails: 'linked', steps: [command('launch', COUNTED)] }, async (run) => {
  await completed(run, ['launch']);
  assert.deepEqual([await codesOf(run), await runsOf(run)], [[['launch', 0]], 1]);
  assert.equal((await readdir(join(run.dir, 'iterations', '000'))).length, 2, 'the other file is left');
});

// The sandbox does not start

readers('a command whose sandbox does not start never ran, and Retry runs it for the first time', [], { refusing: '', steps: [command('launch', COUNTED), TELL], edge: failEdge('one', 'launch', 'tell') }, async (run) => {
  await heldSandbox(run);
  await unlink(join(run.env.home, 'refuse'));
  await run.retry();
  await completed(run, ['launch', 'tell']);
  assert.equal(await runsOf(run), 1);
});

readers('a sandbox that has not started when the time limit of the command is reached started nothing', [], { refusing: 'sleep 5; ', steps: [command('launch', COUNTED, ', timeout_ms: 1000')] }, heldSandbox);

readers('Pause before the sandbox of a command has started leaves nothing, and Resume runs the command for the first time', [], { refusing: 'echo > "$HOME/starting"; sleep 5; ', steps: [command('launch', COUNTED)] }, async (run) => {
  await eventually(() => existsSync(join(run.env.home, 'starting')), Boolean);
  assert.notEqual(await markOf(run), undefined);
  assert.equal((await run.pause()).state, 'paused');
  assert.deepEqual([await markOf(run), await runsOf(run), await savedEnds(run), await run.events('own_step')], [undefined, 0, [], []]);
  await unlink(join(run.env.home, 'refuse'));
  await run.resume();
  await completed(run, ['launch']);
  assert.equal(await runsOf(run), 1);
});

const CHANGE = 'echo {} > .mcp.json; ';

// Alone, and with a time limit that is reached beside it.
for (const [beside, more, limit] of [['', '', ''], [' and its time limit', 'sleep 5; ', ', timeout_ms: 1000']] as const) {
  readers(`a protected file that changed before the sandbox started${beside}: a person looks first, and Retry runs the command for the first time`, [], { refusing: `${CHANGE}${more}`, steps: [command('launch', COUNTED, limit)] }, async (run) => {
    await heldCommand(run, /^The step launch has no result\. A file that the sandbox protects changed before its command started\. Check that first, because sf retry runs its command\.$/);
    assert.notEqual(await markOf(run), undefined);
    assert.deepEqual([await runsOf(run), await savedEnds(run), await run.events('own_step')], [0, [], []]);
    await unlink(join(run.env.home, 'refuse'));
    await run.retry();
    await completed(run, ['launch']);
    assert.equal(await runsOf(run), 1);
  });
}

readers('Pause beside a protected file that changed before the sandbox started: Resume asks a person first', [], { refusing: `${CHANGE}sleep 5; `, steps: [command('launch', COUNTED)] }, async (run, started) => {
  await eventually(() => existsSync(join(started.worktree, '.mcp.json')), Boolean);
  assert.equal((await run.pause()).state, 'paused');
  await unlink(join(run.env.home, 'refuse'));
  await run.resume();
  await heldCommand(run, CUT_OFF);
  assert.deepEqual([await runsOf(run), await savedEnds(run), await run.events('own_step')], [0, [], []]);
  await run.retry();
  await completed(run, ['launch']);
  assert.equal(await runsOf(run), 1);
});

// A dead runner, and Pause

readers('a runner killed between the mark of a command and its start: nothing ran, and Retry runs it for the first time', [], { cut: 'launched', steps: [command('launch', COUNTED)] }, async (run) => {
  await run.cut();
  await run.kill();
  await run.pickUp();
  await heldCommand(run, CUT_OFF);
  assert.deepEqual([await runsOf(run), await run.events('own_step')], [0, []]);
  await run.retry();
  await completed(run, ['launch']);
  assert.equal(await runsOf(run), 1);
});

for (const end of ['killed', 'paused'] as const) {
  readers(`a command whose runner was ${end} while it ran has no result and does not run again by itself`, [], { steps: [command('launch', `echo "pad A"; ${HELD}`), TELL], edge: failEdge('one', 'launch', 'tell') }, async (run) => {
    await runs(run);
    if (end === 'killed') {
      await run.kill();
      await run.pickUp();
    } else {
      assert.equal((await run.pause()).state, 'paused');
      await run.resume();
    }
    await heldCommand(run, CUT_OFF);
    // The last lines of the command that Pause cut off stay in its result.
    assert.deepEqual((await savedEnds(run)).map(({ result: { reason, own } }) => [reason, own.exit_code, own.summary, own.routable]), end === 'killed' ? [] : [['cancelled', null, 'pad A', false]]);
    assert.deepEqual([await runsOf(run), await run.events('own_step')], [1, []]);
    // The stop is saved, so a later pickup asks nothing again.
    await run.pickUp();
    await heldCommand(run, CUT_OFF);
    await release(run);
    await run.retry();
    await completed(run, ['launch', 'tell']);
    assert.equal(await runsOf(run), 2);
  });
}

readers('Pause just after a command ended, before the runner took its end, leaves no code', [], { cut: 'ended', steps: [command('launch', `${COUNTED}; echo "pad A"`), TELL] }, async (run) => {
  await run.cut();
  assert.equal(await run.pauseHeld(), 'paused');
  assert.deepEqual((await savedEnds(run)).map(({ result: { status, reason, own } }) => [status, reason, own.exit_code, own.summary]), [['fail', 'cancelled', null, 'pad A']]);
  await run.resume();
  await heldCommand(run, CUT_OFF);
  assert.deepEqual([await runsOf(run), await run.events('own_step')], [1, []]);
});

readers('Pause while the result of a command is being written keeps its code, and Resume follows it', [], { cut: 'writing', steps: [command('launch', COUNTED), TELL] }, async (run) => {
  await run.cut();
  assert.deepEqual([await savedEnds(run), await run.events('own_step')], [[], []]);
  assert.equal(await run.pauseHeld(), 'paused');
  await run.resume();
  await completed(run, ['launch', 'tell']);
  assert.deepEqual([await codesOf(run), await runsOf(run)], [[['launch', 0], ['tell', 0]], 1]);
});

for (const paused of [false, true]) {
  readers(`a runner killed between the saved code of a command and its event${paused ? ', then Pause and Resume' : ''}: the event comes once, and the command does not run again`, [], { cut: 'saved', steps: [command('launch', `${COUNTED}; echo "pad A"`), TELL] }, async (run) => {
    await run.cut();
    assert.deepEqual(await run.events('own_step'), []);
    await run.kill();
    if (paused) {
      await run.pause();
      await run.resume();
    } else {
      await run.pickUp();
    }
    await completed(run, ['launch', 'tell']);
    assert.deepEqual((await run.events('own_step')).map(({ step, exit_code: code, summary }) => [step, code, summary]), [['launch', 0, 'pad A'], ['tell', 0, '']]);
    assert.equal(await runsOf(run), 1);
  });
}

readers('a runner killed after an end without a code was saved: its event and its reason come once', [], { cut: 'saved', steps: [command('launch', HELD, ', timeout_ms: 2000')] }, async (run) => {
  await run.cut();
  assert.deepEqual(await run.events('own_step'), []);
  await run.kill();
  await run.pickUp();
  await heldCommand(run, /^The step launch has no result\. It reached its time limit of 2 seconds\. What its command did/);
  assert.deepEqual((await run.events('own_step')).map(({ exit_code: code, error }) => [code, error]), [[null, 'It reached its time limit of 2 seconds.']]);
  assert.equal(await runsOf(run), 1);
});

// The clock was set back between the start of the run and its event.
for (const [name, shell, more] of [['a code', COUNTED, ''], ['no code', HELD, ', timeout_ms: 2000']] as const) {
  readers(`an event with ${name} that stands already is not written again, whatever its time`, [], { cut: 'told', steps: [command('launch', shell, more)] }, async (run) => {
    await run.cut();
    await run.kill();
    const log = join(run.dir, 'events.jsonl');
    await writeFile(log, (await readFile(log, 'utf8')).replace(/^(\{"ts":")[^"]*("[^\n]*"type":"own_step")/m, '$12026-01-01T00:00:00.000Z$2'));
    await run.pickUp();
    await (more === '' ? completed(run, ['launch']) : heldCommand(run, /^The step launch has no result\. It reached its time limit of 2 seconds\./));
    assert.deepEqual((await run.events('own_step')).map(({ ts, step }) => [ts, step]), [['2026-01-01T00:00:00.000Z', 'launch']]);
    assert.equal(await runsOf(run), 1);
  });
}

// What a pickup finds beside the mark of a launch and cannot follow.
for (const [name, whole, change] of [
  ['that contradicts itself', {}, { exit_code: null }],
  ['whose status does not fit its code', { status: 'fail' }, {}],
  ['with the code of a signal', { status: 'fail' }, { exit_code: 143, error: 'It ended with exit code 143.' }],
  ['with a code that nothing may follow', {}, { routable: false }],
  ['without a code', {}, { exit_code: undefined }],
  ['that Pause cut off', { status: 'fail', reason: 'cancelled' }, { exit_code: null, error: 'It ended without an exit code.', routable: false }],
] as const) {
  readers(`a saved end ${name} leads nowhere`, [], { cut: 'saved', steps: [command('launch', COUNTED), TELL] }, async (run) => {
    await run.cut();
    await run.kill();
    const [saved] = await savedEnds(run);
    await writeFile(saved!.path, JSON.stringify({ ...saved!.result, ...whole, own: { ...saved!.result.own, ...change } }));
    await run.pickUp();
    await heldCommand(run, CUT_OFF);
    assert.deepEqual([await runsOf(run), await run.events('own_step')], [1, []]);
  });
}

readers('a runner killed before the stop of a failed command was saved', [], { cut: 'stopping', steps: [command('launch', `${COUNTED}; echo "pad A"; exit 3`)] }, async (run) => {
  await run.cut();
  assert.equal((await run.job()).state, 'running_step');
  await run.kill();
  await run.pickUp();
  await heldCommand(run, /^The step launch failed\. It ended with exit code 3\. Its last lines: “pad A”\. Run sf retry to run its command again\.$/);
  assert.equal(await runsOf(run), 1);
});

// The factory gives this Retry by itself. It brings the stop and runs nothing.
for (const [code, stop] of [[3, /^The step launch failed\. It ended with exit code 3\. Run sf retry to run its command again\.$/], [143, /^The step launch has no result\. It ended with exit code 143, as a killed command does\./]] as const) {
  readers(`the stop of a command with exit code ${code} that could not be saved comes with the next Retry`, [], { fails: 'unstopped', steps: [command('launch', `${COUNTED}; exit ${code}`)] }, async (run) => {
    const held = await run.state('needs_human');
    assert.deepEqual([held.error, retryCommand(held, new Date())], [{ code: 'own_step_failed', message: NO_SPACE }, 'retry']);
    await run.retry();
    await eventually(run.job, ({ error }) => error !== undefined && error.code !== 'own_step_failed');
    await heldCommand(run, stop);
    assert.deepEqual([await runsOf(run), (await codesOf(run)).length], [1, 1]);
  });
}

// The factory's own Retry and a person's can both wait for the runner. The first brings a stop that
// nobody has seen, so the second must not run the command.
for (const code of [3, 143]) {
  readers(`two Retries at a stop that could not be saved, after exit code ${code}: only one asked for at the new stop runs the command again`, [], { fails: 'unstopped', steps: [command('launch', `${COUNTED}; exit ${code}`)] }, async (run) => {
    await run.state('needs_human');
    // Either of the two can be the first in the queue.
    const refused = (await Promise.allSettled([run.retry(), run.retry()])).flatMap((answer) => (answer.status === 'rejected' ? [String(answer.reason)] : []));
    assert.equal(refused.length, 1);
    assert.match(refused[0]!, /The job has stopped anew since this Retry was asked for/);
    assert.deepEqual([(await run.job()).error?.code, await runsOf(run)], [code === 3 ? 'own_command_failed' : 'own_command_unknown', 1]);
    await run.retry();
    await eventually(() => runsOf(run), (found) => found === 2);
    await run.state('needs_human');
    assert.equal(await runsOf(run), 2);
  });
}

for (const [code, stop] of [[3, 'own_command_failed'], [143, 'own_command_unknown']] as const) {
  readers(`the factory's own Retry that comes in after a person's brought the stop of exit code ${code} is refused`, [], { fails: 'unstopped', steps: [command('launch', `${COUNTED}; exit ${code}`)] }, async (run) => {
    const refused = await lateFactoryRetry(run, ({ error }) => error?.code === stop);
    assert.deepEqual(refused.map((error) => (error as { code?: string }).code), ['invalid_state']);
    assert.match(String(refused[0]), /The factory does not run a command again by itself/);
    assert.deepEqual([(await run.job()).error?.code, await runsOf(run)], [stop, 1]);
    await run.retry();
    await eventually(() => runsOf(run), (found) => found === 2);
    await run.state('needs_human');
    assert.equal(await runsOf(run), 2);
  });
}

// The event of a saved end cannot be written. Nothing follows that end before its event stands.
for (const [code, said] of [[0, 0], [143, null]] as const) {
  readers(`a command with exit code ${code} whose event cannot be written stops, and Retry writes the event once and runs nothing again`, [], { fails: 'saved', steps: [command('launch', `${COUNTED}; exit ${code}`), TELL] }, async (run) => {
    const held = await run.state('needs_human');
    assert.deepEqual([held.error, retryCommand(held, new Date())], [{ code: 'own_step_failed', message: NO_SPACE }, 'retry']);
    assert.deepEqual([(await savedEnds(run)).map(({ result }) => result.own.exit_code), await run.events('own_step')], [[said], []]);
    assert.notEqual(await markOf(run), undefined);
    await run.retry();
    if (said === null) {
      await eventually(run.job, ({ error }) => error?.code === 'own_command_unknown');
      await heldCommand(run, /^The step launch has no result\. It ended with exit code 143, as a killed command does\./);
    } else {
      await completed(run, ['launch', 'tell']);
    }
    assert.deepEqual([await codesOf(run), await runsOf(run)], [said === null ? [['launch', null]] : [['launch', 0], ['tell', 0]], 1]);
  });
}

// A lost checkpoint. Before the first command the workflow is entered as ever, and after it nobody
// can tell which commands ran.
for (const cut of ['entry', 'named'] as const) {
  readers(`a runner killed at the point ${cut}, before the first command started, runs it once`, [], { cut, steps: [command('launch', COUNTED), TELL] }, async (run) => {
    await run.cut();
    assert.equal(await runsOf(run), 0);
    await run.kill();
    await run.pickUp();
    await completed(run, ['launch', 'tell']);
    assert.equal(await runsOf(run), 1);
  });
}

for (const end of ['killed', 'paused'] as const) {
  readers(`a checkpoint lost after a command has passed, with the runner ${end}: the workflow does not start again`, [waiting(ANSWER), ANSWER], { steps: [command('launch', COUNTED), '{id: tell, action: skill, skills: [tdd]}'] }, async (run) => {
    await eventually(() => existsSync(join(run.env.home, 'reading')), Boolean);
    const path = join(run.dir, CHECKPOINT_FILE);
    if (end === 'killed') {
      await unlink(path);
      await run.kill();
      await run.pickUp();
    } else {
      assert.equal((await run.pause()).state, 'paused');
      await unlink(path);
      await assert.rejects(run.resume(), { code: 'workflow_recovery_invalid' });
    }
    assert.equal((await run.stop()).code, 'workflow_recovery_invalid');
    await assert.rejects(run.retry(), NOT_FAILED);
    assert.equal(await runsOf(run), 1);
    await run.execution.restart(APP, TICKET);
    await completed(run, ['launch', 'tell']);
    assert.equal(await runsOf(run), 2);
  });
}

readers('a checkpoint lost at the stop of a command: Retry is refused and runs nothing', [], { steps: [command('launch', COUNTED), command('mend', 'exit 143')] }, async (run) => {
  assert.equal((await run.stop()).code, 'own_command_unknown');
  await unlink(join(run.dir, CHECKPOINT_FILE));
  await assert.rejects(run.retry(), { code: 'workflow_recovery_invalid' });
  assert.deepEqual([(await run.job()).error?.code, await runsOf(run)], ['own_command_unknown', 1]);
});

readers('a second Retry of a command that waited while the first one ran it does not run it once more', [], { steps: [command('launch', `${COUNTED}; exit 143`)] }, async (run) => {
  await run.state('needs_human');
  await run.points.arm('retried', 'hold');
  const asked = [run.retry(), run.retry()];
  await run.cut();
  await run.points.letGo();
  const answers = await Promise.allSettled(asked);
  assert.deepEqual(answers.map(({ status }) => status).toSorted(), ['fulfilled', 'rejected']);
  await eventually(() => runsOf(run), (found) => found === 2);
  await run.state('needs_human');
  assert.equal(await runsOf(run), 2);
});

readers('a pickup whose stop at the mark of a command cannot be saved runs nothing, and neither does the next Retry', [], { cut: 'launched', steps: [command('launch', COUNTED)] }, async (run) => {
  await run.cut();
  await run.kill();
  await run.points.arm('unstopped', 'fail');
  await run.pickUp();
  assert.deepEqual(await run.stop(), { code: 'own_step_failed', message: NO_SPACE });
  await run.retry();
  await eventually(run.job, ({ error }) => error?.code === 'own_command_unknown');
  await heldCommand(run, CUT_OFF);
  assert.equal(await runsOf(run), 0);
});

// Retry takes the mark of the launch out of the checkpoint, then changes the job's state, and then the command runs.
for (const cut of ['unmarked', 'retried'] as const) {
  readers(`a runner killed during Retry of a command without a result when it had ${cut}`, [], { steps: [command('launch', `${COUNTED}; [ "$(wc -l < "$HOME/runs")" -gt 1 ] || exit 143`)] }, async (run) => {
    const unknown = /^The step launch has no result\. It ended with exit code 143, as a killed command does\./;
    await heldCommand(run, unknown);
    await run.points.arm(cut, 'hold');
    const asked = run.retry().catch(() => undefined);
    await run.cut();
    assert.deepEqual([(await run.job()).state, await runsOf(run)], [cut === 'unmarked' ? 'needs_human' : 'running_step', 1]);
    await run.kill();
    // Without its runner the request is served by the next one, where it is still in the queue.
    await run.pickUp();
    await asked;
    if ((await run.job()).state === 'needs_human') {
      await heldCommand(run, unknown);
      assert.equal(await runsOf(run), 1);
      await run.retry();
    }
    await completed(run, ['launch']);
    assert.equal(await runsOf(run), 2);
  });
}

// What stays of the output

// A key that begins before the kept end of an output, with a line in it that no key has.
const longKey = (end = ''): string => `echo '-----BEGIN PRIVATE'' KEY-----'; seq 100000 145000; echo a warning; seq 145001 146000${end}`;

readers('nothing shows of a line or of a private key that began before the kept end of the output', [], {
  steps: [
    command('closed', longKey("; echo '-----END PRIVATE'' KEY-----'; echo last")), command('open', longKey()),
    command('line', "printf 'API_TOKEN='; head -c 300000 /dev/zero | tr '\\0' q; echo; echo last"), command('launch', longKey('; exit 3')),
  ],
}, async (run) => {
  await heldCommand(run, /^The step launch failed\. It ended with exit code 3\. Its last lines: “\[redacted\]”\. Run sf retry to run its command again\.$/);
  assert.deepEqual((await run.events('own_step')).map(({ step, summary }) => [step, summary]), [['closed', '[redacted]\nlast'], ['open', '[redacted]'], ['line', 'last'], ['launch', '[redacted]']]);
  const saved = JSON.stringify([await savedEnds(run), await run.events('own_step')]);
  assert.doesNotMatch(saved, /145999|a warning|qqq/);
});

// In the real sandbox
const PROBES = [
  '(echo made > made.txt) 2>/dev/null && echo wrote', '(cat "$HOME/.ssh/key") 2>/dev/null && echo read', 'env | grep -vE "^SF_(STEP_RESULTS|FILES)=" | grep -c "^SF_\\|FAKE_SECRET" || true',
  // Outside the sandbox there is more than the loopback.
  'grep -c : /proc/net/dev', `echo ${SECRET}`,
].join('; ');

readers('a command changes nothing, reaches nothing that is hidden, and leaves its last 40 lines without a secret', [], {
  real: true, steps: [
    command('probe', PROBES), command('count', 'seq 1 60'),
    // The secret stands where the end of the line is cut.
    command('wide', `printf 'x%.0s' $(seq 1 3000); printf ' %s ' ${SECRET}; printf 'y%.0s' $(seq 1 1992)`),
    // 3,000 bytes in one line. Of the 1,999 that are kept, the first is half a character.
    command('split', "printf 'я%.0s' $(seq 1 1500)"), command('launch', `echo pad ${SECRET}; exit 3`),
  ],
}, async (run) => {
  await heldCommand(run, /^The step launch failed\. It ended with exit code 3\. Its last lines: “pad \[redacted\]”\./);
  assert.deepEqual((await run.events('own_step')).map(({ step, summary }) => [step, summary]), [
    ['probe', '0\n1\n[redacted]'], ['count', Array.from({ length: 40 }, (_, index) => String(index + 21)).join('\n')],
    // The secret is masked before the cut, so none of it is left.
    ['wide', `acted] ${'y'.repeat(1992)}`], ['split', 'я'.repeat(999)], ['launch', 'pad [redacted]'],
  ]);
  const saved = await savedEnds(run);
  assert.equal(saved.length, 5);
  assert.ok(!JSON.stringify([saved, await run.events('own_step'), (await run.job()).error]).includes(SECRET.slice(0, 12)));
});

readers('a command that kills its own shell in the real sandbox has no result', [], { real: true, steps: [command('launch', 'kill -KILL $$')] }, async (run) => {
  await heldCommand(run, /^The step launch has no result\. It ended with exit code 137, as a killed command does\./);
});

// The mounts of a command that the fake sandbox logged: which folders are hidden, and where the worktree is mounted back.
async function mountsOf(run: World, shell: string): Promise<{ argv: string[]; hidden: string[] }> {
  const { argv } = (await bwrapLog(run.env)).find((each) => each.argv.at(-1) === shell)!;
  return { argv, hidden: argv.flatMap((word, at) => (word === '--tmpfs' ? [argv[at + 1]!] : [])) };
}

readers('a command has a read-only worktree, and the state folder around it is hidden', [], { steps: [command('launch', 'true')] }, async (run, started) => {
  await completed(run, ['launch']);
  const { argv, hidden } = await mountsOf(run, 'true');
  const state = argv.indexOf(run.env.state);
  assert.ok(hidden.includes(run.env.state), hidden.join(' '));
  // Mounted back after the folder was hidden, and never to write in.
  const back = argv.flatMap((word, at) => (word === started.worktree && argv[at - 1] === started.worktree ? [[argv[at - 2], at > state]] : []));
  assert.ok(back.length > 0);
  assert.deepEqual(back.filter(([how, after]) => how !== '--ro-bind' || after !== true), []);
});

readers('a temporary folder outside /tmp is hidden from a command, with what is in it, and its own one stands in /tmp', [], { outer: 'tmp', steps: [command('launch', 'true')] }, async (run) => {
  await completed(run, ['launch']);
  const { argv, hidden } = await mountsOf(run, 'true');
  // Nothing is mounted inside the hidden folder: the sandbox could not start then.
  assert.deepEqual([...new Set(argv.filter((word) => word.startsWith(run.outer!)))], [run.outer]);
  assert.ok(hidden.includes(run.outer!), hidden.join(' '));
  assert.ok(argv.some((word, at) => argv[at - 1] === '--ro-bind' && /^\/tmp\/sf-command-[^/]+$/.test(word)), argv.join(' '));
});

readers('in the real sandbox a command starts beside a temporary folder outside /tmp, finds nothing in it and writes in its own', [], {
  real: true, outer: 'tmp', steps: [command('launch', `cat ${OUTER}/${OUTER_NAME}*/left.txt 2>/dev/null; echo own > "$TMPDIR/own.txt" && cat "$TMPDIR/own.txt"`)],
}, async (run) => {
  await completed(run, ['launch']);
  assert.equal((await run.events('own_step'))[0]!.summary, 'own');
});

readers('in the real sandbox a command finds nothing in a state folder outside /tmp but its own worktree', [], { real: true, outer: 'state', steps: [command('launch', 'ls -A ../../..; ls -A ../..; ls; (echo made > ../../../made.txt) 2>/dev/null || echo closed')] }, async (run) => {
  await completed(run, ['launch']);
  assert.equal((await run.events('own_step'))[0]!.summary, `worktrees\n${APP}\nREADME.md\nclosed`);
});

// Written as such a template has it.
readers('a Task runs a template of commands that it names', [], { template: true, whole: `bindings:
  executors: {sh: {kind: command, handler: command}}
  actions: {run: {executor: sh, handler: run}}
  commands: {go: {shell: ${JSON.stringify(COUNTED)}}}
flow: {id: mission, kind: sequential, children: [{id: launch, executor: sh, action: run, command: go, lock: null, ports: []}]}` }, async (run) => {
  await completed(run, ['launch']);
  assert.deepEqual([await codesOf(run), await runsOf(run)], [[['launch', 0]], 1]);
});
