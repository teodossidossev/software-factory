// The workspace's own steps before Implement: from their run through the hand-over to the Implementer's
// first prompt, a runner that ends in between, what the job takes and shows on both sides of the
// hand-over, and an ordinary job where all of them are off.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs, { mkdir, readdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { jobsPayload, ToolCallCounter } from '../src/dashboard-payloads.js';
import { GO_ON_MESSAGE } from '../src/execution/agent-holds.js';
import { STEP_CONTROLS } from '../src/execution/workflow-step-control.js';
import { handedOver } from '../src/workflow-readers.js';
import { fakeActions, fakeSetup } from './support/dashboard-client.js';
import { codexLog, git } from './support/harness.js';
import {
  ANSWER, answered, APP, ask, ASKED, command, COUNTED, type Cut, CUT_OFF, earlierIn, eventually, FAIL, FIRST_TITLE, GOOD, heldCommand, heldQuestion, insertBefore, JUDGE, JUDGED, LEFT, leftOf, leftToAPerson, NEW_TITLE,
  reader, readers, release, runsOf, saidOf, savedEnds, scanTechnicalRetries, skill, SUMMARY, TICKET, TIMEOUT, waiting, world, type World,
} from './support/own-workflow.js';

const OPEN = 'These are the results of the workflow steps before Implement.\n<earlier_steps>\n';
const left = (step: string, summary = SUMMARY, comment = '[change] Clarify the introduction.') => ({ step, status: 'pass', summary, comments: [{ path: 'README.md', line: 1, text: comment }] });
const gone = (step: string) => ({ step, status: 'pass', summary: null, comments: [] }); // Its saved result cannot be read.
const block = (...results: object[]): string => `${OPEN}${JSON.stringify(results)}\n</earlier_steps>`;
// The prompt up to the factory's own rules, with the line about the pictures left out.
const opening = (prompt: string | undefined): string[] => prompt!.split('\n\nRules from the Software Factory:\n')[0]!.split('\n\n').filter((part) => !part.startsWith('The Task\'s images are in '));
const COMMAND = `/implement .software-factory/${TICKET}.md`;
const TWO = { settings: insertBefore(reader('first'), reader('second')) };
const ONE = { settings: insertBefore(reader('look')) };
const REPORT = { write: { 'README.md': 'changed\n' }, text: 'Report: done' };
const NO_MARK = { steps: undefined, workflow: undefined, row: false };
const HANDING = { ...NO_MARK, workflow: { result: null } };
const reading = (...steps: Array<[id: string, state: string]>): object => ({ steps, workflow: { result: null }, row: true });

const visitsOf = async (run: World): Promise<string[]> => Object.keys((await run.checkpoint()).attempts);
const logOf = async (run: World): Promise<Array<Record<string, any>>> => (await readFile(join(run.dir, 'events.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
const movesOf = async (run: World): Promise<string[]> => (await logOf(run)).flatMap(({ state }) => (state === undefined ? [] : [`${state.from} ${state.to}`]));
const toldOf = async (run: World): Promise<string[]> => (await logOf(run)).flatMap(({ prompt }) => (typeof prompt === 'string' ? [prompt] : []));
const inSession = (run: World): Promise<unknown> => eventually(run.job, ({ session_id: session }) => session !== null);

// The first turn is over and saved, which with the reviews off is the end of what these tests drive.
// steps are the visits up to the hand-over, and a message can bring another one of Implement.
async function implemented(run: World, steps: string[], turns = 1): Promise<void> {
  const job = await run.state('awaiting_review');
  const visits = Object.values((await run.checkpoint()).attempts).map(({ stepId }) => stepId).filter((stepId) => stepId !== 'review_round');
  assert.deepEqual([job.iteration, visits.slice(0, steps.length + 1), visits.slice(steps.length).every((stepId) => stepId === 'implement')], [1, [...steps, 'implement'], true]);
  assert.ok((await movesOf(run)).filter((move) => move === 'running_step working').length <= 1); // None after a cut before the event of a saved state.
  assert.equal((await run.turns()).length, turns);
  assert.deepEqual(await run.shown(), NO_MARK);
}

// From the readers to the first prompt

for (const reviewed of [false, true]) {
  readers(`readers of the three files run in their order, one read by Codex, and the first prompt has what all of them left, as does a step after Implement beside its patch, with the reviews ${reviewed ? 'on' : 'off'}`, [ANSWER, GOOD, ANSWER], {
    code: {
      shared: insertBefore(reader('look_first')), own: insertBefore(reader('codex_look', '', 'codex')),
      settings: `${insertBefore(reader('last_look'))}insert_after:\n  - {after: implement, step: {id: look_back, executor: claude, action: skill, skills: [tdd], findings: comments}}\n`,
      turns: [REPORT],
    },
    codex: [{ output: ANSWER.output }], extra: { SF_REVIEW: reviewed ? 'on' : 'off' },
  }, async (run, started) => {
    assert.equal(started.state, 'running_step');
    await eventually(async () => (await run.events('own_step')).map(({ step }) => step), (steps) => steps.length === (reviewed ? 4 : 3));
    await eventually(run.turns, (turns) => turns.length > 0);
    assert.deepEqual(Object.values((await run.checkpoint()).attempts).map(({ stepId }) => stepId).slice(0, reviewed ? 5 : 4), ['look_first', 'codex_look', 'last_look', 'implement', ...(reviewed ? ['look_back'] : [])]);
    const [first, ...more] = await run.turns();
    assert.deepEqual([opening(first), more], [[COMMAND, block(left('look_first'), left('codex_look'), left('last_look', GOOD.output.summary, '[question] Who is the audience?'))], []]);
    // Each reader gets what those before it left, without a change.
    const [one, three, after] = await run.prompts();
    assert.doesNotMatch(one!, /<earlier_steps>|<patch>/);
    assert.match(three!, /<earlier_steps>\n\[\{"step":"look_first".*"step":"codex_look"/);
    assert.match((await codexLog(run.env))[0]!.prompt, /<earlier_steps>\n\[\{"step":"look_first"/);
    if (!reviewed) {
      assert.deepEqual([(await run.state('awaiting_review')).iteration, after], [1, undefined]); // Without reviews nothing reads the change.
      return;
    }
    // Beside the patch it has what all of them left. None of them asked the Implementer for a change.
    assert.match(after!, /\nThe latest results of the steps that read before you are in <earlier_steps>, the oldest first\.\n<earlier_steps>\n\[\{"step":"look_first".*"step":"codex_look".*"step":"last_look".*\]\n<\/earlier_steps>\n\n<patch>\n/);
    assert.doesNotMatch(after!, /"step":"implement"|What a step with the status findings|before Implement/);
    const lines = after!.split('\n');
    assert.equal(lines[lines.indexOf(KEPT_LINE) - 1], 'Every comment, of each kind, stays on the job\'s page for the user; none goes to the change\'s author and none holds the change back.');
    assert.ok(lines.includes('- summary: one note on the whole change. No comment is a good answer when nothing stands out.'));
  });
}

readers('a judging reader stops the job before the first change, only a person\'s Retry lets it judge again, and after a pass the Implementer begins once', [JUDGED, GOOD], { code: { settings: insertBefore(reader('look', JUDGE)), turns: [REPORT] } }, async (run) => {
  const stopped = await run.state('needs_human');
  assert.deepEqual([stopped.error?.code, stopped.iteration, stopped.session_id, await run.turns()], ['own_step_failed', 0, null, []]);
  assert.deepEqual(await run.shown(), reading(['look', 'failed']));
  await leftToAPerson(run, stopped, 1);
  await assert.rejects(run.say('Go on.'), { code: 'invalid_state', message: STEP_CONTROLS });
  await run.retry();
  await implemented(run, ['look', 'look']);
  const first = (await run.turns())[0]!;
  assert.deepEqual(opening(first), [COMMAND, block(left('look', GOOD.output.summary, '[question] Who is the audience?'))]);
  assert.ok(!first.includes(JUDGED.output.summary) && !first.includes(JUDGED.output.comments[0]!.text));
});

// What the prompt of a step says of its answer

const KEPT_LINE = 'At most 30 comments are kept: write the most important first.';
const TO_IMPLEMENTER = 'Your summary and your comments go to the Implementer with the first prompt. They stay on the job\'s page for the user too.';
const STOPS = 'A comment of the kind change stops the job before the first change, until a person lets this step read again. Write one only for what has to change before the work begins. '
  + 'When you ask for no change, your summary and your comments go to the Implementer with the first prompt. The user reads them on the job\'s page either way.';
const STAYS = 'Every comment, of each kind, stays on the job\'s page for the user.';
const FAILS = 'A comment of the kind change fails this step. Write one only for what must change before the work is good enough.';
const summaryLine = (readBy: string): string => `- summary: the result of this step. ${readBy} read it. No comment is a good answer when nothing stands out.`;
const FOR_STEPS = summaryLine('The steps after this one');
const FOR_IMPLEMENTER = summaryLine('The steps after this one and the Implementer');
// The lines from the folder's rules to the number of comments, and the line about the summary.
function saysOf(prompt: string): string[] {
  const lines = prompt.split('\n');
  const [from, to] = [lines.findIndex((line) => line.startsWith('Do for the Task below ')), lines.indexOf(KEPT_LINE)];
  assert.ok(from > 0 && to > from, prompt);
  return [...lines.slice(from + 1, to).filter((line) => !/<earlier_steps>|^The files that the steps before /.test(line)), ...lines.filter((line) => line.startsWith('- summary: '))];
}

readers('the prompt of a reader before Implement says that its answer goes to the Implementer, and of a judging one what a change does, for Claude and for Codex', [GOOD, GOOD, GOOD], {
  code: {
    settings: insertBefore(...(['claude', 'codex'] as const).flatMap((by) => [reader(`${by}_plain`, '', by), reader(`${by}_comments`, ', findings: comments', by), reader(`${by}_judge`, JUDGE, by)])), turns: [REPORT],
  },
  codex: [GOOD, GOOD, GOOD].map(({ output }) => ({ output })),
}, async (run) => {
  await implemented(run, ['claude', 'codex'].flatMap((by) => [`${by}_plain`, `${by}_comments`, `${by}_judge`]));
  const told = [[TO_IMPLEMENTER, FOR_IMPLEMENTER], [TO_IMPLEMENTER, FOR_IMPLEMENTER], [STOPS, FOR_IMPLEMENTER]];
  assert.deepEqual([(await run.prompts()).map(saysOf), (await codexLog(run.env)).map(({ prompt }) => saysOf(prompt))], [told, told]);
});

readers('the prompt of a step in a workflow of own steps alone says nothing of an Implementer, with and without findings: fail, for Claude and for Codex', [GOOD, GOOD], {
  steps: [reader('plain'), reader('judge', JUDGE), reader('codex_plain', '', 'codex'), reader('codex_judge', JUDGE, 'codex')], codex: [GOOD, GOOD].map(({ output }) => ({ output })),
}, async (run) => {
  await run.state('completed');
  const told = [[STAYS, FOR_STEPS], [FAILS, STAYS, FOR_STEPS]];
  assert.deepEqual([(await run.prompts()).map(saysOf), (await codexLog(run.env)).map(({ prompt }) => saysOf(prompt))], [told, told]);
});

// While the readers run, and what the hand-over puts into the worktree

readers('the Task and its pictures stay out of the worktree while the readers run, and the hand-over puts the ones that they read there, whatever the checkout has then', [waiting(ANSWER), ANSWER], { code: { ...TWO, turns: [REPORT] } }, async (run, started) => {
  const folder = join(started.worktree, '.software-factory');
  let saved = '';
  await run.whileReading(async () => {
    assert.deepEqual([git(started.worktree, 'status', '--porcelain', '--ignored'), existsSync(folder), await readdir(run.jobs.attachmentsDir(APP, TICKET))], ['', false, ['1.png']]);
    saved = await readFile(join(run.dir, 'review-task.md'), 'utf8');
    assert.ok(saved.includes(FIRST_TITLE) && saved.includes('1.png'));
    assert.equal(existsSync(join(run.dir, 'carried-files.md')), false);
    await run.retitle();
    await writeFile(join(run.repo, '.software-factory', TICKET, '1.png'), 'Another picture.');
    await writeFile(join(run.dir, 'task.md'), 'Another text.\n'); // A base that differs is written anew.
  });
  await implemented(run, ['first', 'second']);
  assert.deepEqual([await readFile(join(folder, `${TICKET}.md`), 'utf8'), await readFile(join(run.dir, 'task.md'), 'utf8'), (await readFile(join(folder, TICKET, '1.png'))).length], [saved, saved, 8]);
  assert.ok((await run.prompts()).every((prompt) => prompt.includes(FIRST_TITLE) && !prompt.includes(NEW_TITLE)));
  assert.match((await run.turns())[0]!, /The Task's images are in \S+: 1\.png\./);
});

// A runner that ends in between, or a Pause there

const CUTS: ReadonlyArray<readonly [cut: Cut, shown: object]> = [
  ['entry', HANDING], ['saved', reading(['first', 'running'], ['second', 'waiting'])], ['bound', reading(['first', 'running'], ['second', 'waiting'])], ['between', reading(['first', 'passed'], ['second', 'running'])],
  ['arrived', HANDING], ['begun', HANDING], ['copying', HANDING], ['handing', HANDING], ['handed', NO_MARK], ['prompted', NO_MARK],
];
for (const [cut, shown] of CUTS) {
  for (const paused of [false, true]) {
    readers(`a runner killed at the point ${cut}${paused ? ', then Pause and Resume' : ''}`, [ANSWER, ANSWER], { cut, code: { ...TWO, turns: [REPORT] } }, async (run) => {
      await run.cut();
      const begun = await visitsOf(run).catch(() => []); // Before the entry there is no checkpoint.
      const { state } = await run.job();
      await run.kill();
      assert.deepEqual([state, await run.shown()], [cut === 'handed' || cut === 'prompted' ? 'working' : 'running_step', shown]);
      if (paused) {
        assert.equal((await run.pause()).state, 'paused');
        assert.deepEqual(await run.shown(), shown);
        // Where no reader is left to run, Resume hands the job over before it answers.
        assert.equal((await run.resume()).state, ['arrived', 'begun', 'copying', 'handing'].includes(cut) ? 'working' : state);
      } else {
        await run.pickUp();
      }
      await implemented(run, ['first', 'second']);
      assert.deepEqual([(await run.prompts()).length, (await visitsOf(run)).slice(0, begun.length)], [2, begun]);
      // A prompt that no session answered is sent again as it was.
      const first = [COMMAND, block(left('first'), left('second'))];
      assert.deepEqual([(await run.turns()).map(opening), (await toldOf(run)).map(opening)], [[first], cut === 'prompted' ? [first, first] : [first]]);
    });
  }
}

for (const cut of ['begun', 'copying', 'handing', 'handed', 'prompted'] as const) {
  readers(`Pause while the runner is at the point ${cut}, and Resume`, [ANSWER, ANSWER], { cut, code: { ...TWO, turns: [REPORT] } }, async (run) => {
    await run.cut();
    assert.equal(await run.pauseHeld(), 'paused');
    assert.deepEqual([(await run.job()).error, await run.turns()], [undefined, []]);
    await run.resume();
    await implemented(run, ['first', 'second']);
    assert.deepEqual([(await run.prompts()).length, opening((await run.turns())[0])], [2, [COMMAND, block(left('first'), left('second'))]]);
  });
}

readers('a runner killed in the middle of the first turn: the Implementer goes on in its session', [ANSWER, ANSWER], { code: { ...TWO, turns: [{ hangTool: {} }, REPORT] } }, async (run) => {
  await inSession(run);
  await run.kill();
  await run.pickUp();
  await implemented(run, ['first', 'second'], 2);
  assert.equal((await run.prompts()).length, 2);
  const [first, again] = await run.turns();
  assert.deepEqual(opening(first), [COMMAND, block(left('first'), left('second'))]);
  assert.doesNotMatch(again!, /<earlier_steps>/);
});

// A hand-over that fails

readers('a hand-over whose write fails is tried again by itself with the same attempt, and no reader reads again', [ANSWER], { fails: 'copying', code: { ...ONE, turns: [REPORT] } }, async (run, started) => {
  const stopped = await run.state('needs_human');
  assert.deepEqual(stopped.error, { code: 'own_step_failed', message: 'The Task could not be handed to the Implementer (no space left). Run sf retry to try again.' });
  assert.deepEqual([await run.shown(), existsSync(join(started.worktree, '.software-factory', `${TICKET}.md`))], [HANDING, false]);
  await assert.rejects(run.say('Go on.'), { code: 'invalid_state', message: STEP_CONTROLS });
  const visits = await visitsOf(run);
  await scanTechnicalRetries(run, stopped);
  await implemented(run, ['look']);
  assert.deepEqual([(await visitsOf(run)).slice(0, 2), (await run.prompts()).length, (await run.events('technical_retry')).map(({ outcome }) => outcome)], [visits, 1, ['planned', 'started']]);
});

const TASK_LOST = 'The saved Task is missing or was changed.';
const PICTURE_LOST = 'The saved picture 1.png is missing or was changed.';
const LOSSES: ReadonlyArray<readonly [name: string, file: string, says: string, harm: (path: string, run: World) => Promise<unknown>]> = [
  ['Task that is gone', 'review-task.md', TASK_LOST, async (path, run) => { await rm(path); await rm(join(run.dir, 'task.md')); }],
  ['Task with other bytes', 'review-task.md', TASK_LOST, (path) => writeFile(path, 'Another text.\n')],
  ['picture that is gone', 'attachments/1.png', PICTURE_LOST, (path) => rm(path)],
  ['picture with other bytes', 'attachments/1.png', PICTURE_LOST, (path) => writeFile(path, 'Another picture.')],
  ['picture behind a link', 'attachments/1.png', PICTURE_LOST, async (path, run) => { await fs.rename(path, join(run.dir, 'moved.png')); await symlink('../moved.png', path); }],
];
for (const [name, file, says, harm] of LOSSES) {
  readers(`a saved ${name} waits for a person, and Retry goes on once it is right again`, [waiting(ANSWER)], { code: { ...ONE, turns: [REPORT] } }, async (run, started) => {
    const path = join(run.dir, file);
    let saved = Buffer.alloc(0);
    await run.whileReading(async () => {
      saved = await readFile(path);
      await harm(path, run);
    });
    const stopped = await run.state('needs_human');
    assert.deepEqual(stopped.error, { code: 'own_step_failed', message: `The step implement did not start. ${says} Run sf retry to look again, or sf restart to begin with the first step.` });
    assert.deepEqual([await run.shown(), existsSync(join(started.worktree, '.software-factory'))], [HANDING, false]);
    await leftToAPerson(run, stopped, 1);
    const visits = await visitsOf(run);
    await run.retry();
    await eventually(() => movesOf(run), (moves) => moves.filter((move) => move === 'running_step needs_human').length === 2);
    await run.state('needs_human');
    await rm(path, { force: true });
    await writeFile(path, saved);
    await run.retry();
    await implemented(run, ['look']);
    assert.deepEqual([(await visitsOf(run)).slice(0, 2), (await run.prompts()).length], [visits, 1]);
  });
}

readers('a saved Task that is gone beside the right task.md is taken from there', [waiting(ANSWER)], { code: { ...ONE, turns: [REPORT] } }, async (run, started) => {
  await run.whileReading(() => unlink(join(run.dir, 'review-task.md')));
  await implemented(run, ['look']);
  assert.ok((await readFile(join(started.worktree, '.software-factory', `${TICKET}.md`), 'utf8')).includes(FIRST_TITLE));
});

// What the job takes at a reader

readers('Pause, a refused message, and Resume with the Task as it is then at a reader', [waiting(ANSWER), ANSWER], { code: { ...ONE, turns: [REPORT] } }, async (run, started) => {
  await eventually(() => existsSync(join(run.env.home, 'reading')), Boolean);
  await assert.rejects(run.say('Look at the tests too.'), { code: 'invalid_state', message: STEP_CONTROLS });
  assert.deepEqual(await run.pause(), { state: 'paused', branch: started.branch, step: 'workflow_step' });
  assert.deepEqual(await run.shown(), reading(['look', 'running']));
  await assert.rejects(run.execution.resumePaused(APP, TICKET, 'Look at the tests too.'), { code: 'invalid_content', message: 'Resume this step without a message.' });
  await run.replan();
  assert.deepEqual(await run.resume(), { state: 'running_step', iteration: 0, step: 'workflow_step', task_changed: true });
  await implemented(run, ['look']);
  assert.ok((await run.prompts()).at(-1)!.includes(NEW_TITLE));
  const folder = join(started.worktree, '.software-factory');
  assert.ok((await readFile(join(folder, `${TICKET}.md`), 'utf8')).includes(NEW_TITLE));
  assert.deepEqual(await readdir(join(folder, TICKET)), ['2.png']);
});

readers('a Task that has lost its pictures between a Pause in the hand-over and Resume leaves none of them in the worktree', [ANSWER], { cut: 'copying', code: { ...ONE, turns: [REPORT] } }, async (run, started) => {
  const pictures = join(started.worktree, '.software-factory', TICKET);
  await run.cut();
  await run.kill();
  assert.deepEqual(await readdir(pictures), ['1.png']);
  await run.pause();
  const task = join(run.repo, '.software-factory', `${TICKET}.md`);
  await writeFile(task, (await readFile(task, 'utf8')).replace(/\n!\[The plan\].*\n/, '\n'));
  await run.resume();
  await implemented(run, ['look']);
  assert.deepEqual([existsSync(pictures), (await run.job()).attachments], [false, undefined]);
});

readers('a judging reader\'s stop whose checkpoint is damaged still stands before the hand-over', [JUDGED], { code: { settings: insertBefore(reader('look', JUDGE)) } }, async (run) => {
  await run.state('needs_human');
  await writeFile(join(run.dir, 'workflow.checkpoint.json'), '{');
  assert.deepEqual(await run.shown(), HANDING);
  await assert.rejects(run.say('Go on.'), { code: 'invalid_state', message: STEP_CONTROLS });
});

readers('a first prompt that cannot be sent once the job is the Implementer\'s stops as an ordinary first turn, and a message goes on with the results', [ANSWER], { fails: 'moved', code: { ...ONE, turns: [REPORT] } }, async (run) => {
  const { error, iteration } = await run.state('needs_human');
  assert.deepEqual([error, iteration, await run.shown(), await run.turns()], [{ code: 'workflow_recovery_failed', message: 'The first prompt could not be sent: no space left' }, 0, NO_MARK, []]);
  await run.say('Mind the tests.');
  await implemented(run, ['look']);
  assert.deepEqual(opening((await run.turns())[0]), [block(left('look')), 'Mind the tests.']);
});

readers('Restart at a reader that failed begins with the first one again', [FAIL, ANSWER], { code: { ...ONE, turns: [REPORT] } }, async (run) => {
  assert.equal((await run.stop()).code, 'own_step_failed');
  assert.equal((await run.restart()).state, 'running_step');
  await implemented(run, ['look']);
});

// Abort: the readers keep their row where the job ended at one of them.

readers('Abort at a reader', [waiting(ANSWER)], { code: ONE }, async (run) => {
  await eventually(() => existsSync(join(run.env.home, 'reading')), Boolean);
  await run.abort();
  assert.deepEqual([(await run.job()).state, await run.shown(), await run.turns()], ['aborted', reading(['look', 'running']), []]);
});

readers('Abort after a hand-over that failed', [ANSWER], { fails: 'copying', code: ONE }, async (run) => {
  await run.state('needs_human');
  await run.abort();
  assert.deepEqual([(await run.job()).state, await run.shown(), await run.turns()], ['aborted', NO_MARK, []]);
});

readers('Abort in the first turn before a session has begun', [ANSWER], { cut: 'handed', code: ONE }, async (run) => {
  await run.cut();
  await run.kill();
  await run.abort();
  const { state, session_id: session } = await run.job();
  assert.deepEqual([state, session, await run.shown(), await run.turns()], ['aborted', null, NO_MARK, []]);
});

// A person's words after the hand-over, before the first iteration is over

readers('Resume with words before a session has begun gives it the results in front of them', [ANSWER], { cut: 'handed', code: { ...ONE, turns: [REPORT] } }, async (run) => {
  await run.cut();
  await run.kill();
  await run.pause();
  await run.execution.resumePaused(APP, TICKET, 'Mind the tests.');
  await implemented(run, ['look']);
  assert.deepEqual(opening((await run.turns())[0]), [block(left('look')), 'Mind the tests.']);
});

for (const [name, words] of [['a message', 'Mind the tests.'], ['Go on', GO_ON_MESSAGE]] as const) {
  readers(`${name} after a session that could not start gives the next one the results in front of it`, [ANSWER], { code: { ...ONE, turns: [{ startupFailure: 'The sandbox could not start.' }, REPORT] } }, async (run) => {
    const stopped = await run.state('needs_human');
    assert.deepEqual([stopped.iteration, stopped.session_id, await run.shown()], [0, null, NO_MARK]);
    await run.say(words);
    await implemented(run, ['look'], 2);
    assert.deepEqual(opening((await run.turns())[1]), [block(left('look')), words]);
    assert.deepEqual((await logOf(run)).filter(({ prompt }) => prompt !== undefined).map(({ by, said }) => [by, said]), [['factory', undefined], ['user', words]]);
  });
}

for (const words of ['', 'Mind the tests.']) {
  readers(`Pause in the first turn and Resume ${words === '' ? 'without' : 'with'} words go on in the session, which has the results`, [ANSWER], { code: { ...ONE, turns: [{ hangTool: {} }, REPORT] } }, async (run) => {
    await inSession(run);
    await run.pause();
    assert.deepEqual([(await run.job()).iteration, await run.shown()], [0, NO_MARK]);
    await run.execution.resumePaused(APP, TICKET, words);
    await implemented(run, ['look'], 2);
    assert.deepEqual(opening((await run.turns())[1]), [words === '' ? 'Continue where you stopped.' : words]);
  });
}

readers('a message to the first turn at work goes there as it is', [ANSWER], { code: { ...ONE, turns: [{ ...REPORT, messagesBeforeResult: 1 }] } }, async (run) => {
  await inSession(run);
  await run.say('Mind the tests.');
  await run.state('awaiting_review');
  assert.equal((await toldOf(run))[1], 'Mind the tests.');
});

const FIX = { output: { verdict: 'fix', summary: 'Unchecked.', items: [{ path: 'README.md', problem: 'It greets anyone.', expected: 'Check the reader first.', severity: 'blocker' }], accepted_sensitive: [] } };
readers('from iteration 1 on a prompt for a fresh session has none of the results', [ANSWER, waiting(FIX)], { reviewed: true, extra: { SF_FIX_SESSION: 'fresh' }, code: { ...ONE, turns: [REPORT, { text: 'Report: fixed' }] } }, async (run) => {
  await run.whileReading(() => run.points.arm('prompted', 'hold'));
  await run.cut();
  await run.kill();
  const { iteration, session_id: session } = await run.job();
  assert.deepEqual([iteration, session], [1, null]);
  await run.pause();
  await run.execution.resumePaused(APP, TICKET, 'Mind the tests.');
  await eventually(run.turns, (turns) => turns.length === 2);
  assert.deepEqual((await toldOf(run)).map((prompt) => prompt.includes(OPEN)), [true, false, false]);
  assert.match((await run.turns())[1]!, /Mind the tests\./);
});

// The files that Restart carried over

const mergeTest = { ...TIMEOUT, skip: spawnSync('git', ['--attr-source=HEAD', 'version']).status === 0 ? false : 'this Git has no --attr-source' };
const LINES = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`);
const lines = (changes: Record<number, string> = {}): string => LINES.map((line, index) => `${changes[index] ?? line}\n`).join('');
const KEPT = ['conflict.txt', 'merge.txt', 'new.txt'];
const RESTARTED = `This job restarts an earlier job of ${TICKET}.`;
const NOT_CARRIED = 'These files of the earlier job were not carried over, because the base changed or removed them: gone.txt. Make the change again where the Task still asks for it.';
const CARRIED = [
  `The files that job had changed or added were copied into this worktree before this turn, uncommitted: ${KEPT.join(', ')}. They may predate the current Task file: keep what fits it, change or remove the rest.`,
  'The base changed these files too, and both changes were merged: merge.txt. Check that they fit together.',
  'The base and the earlier job changed the same lines of these files: conflict.txt. Resolve Git\'s conflict markers in them first: keep the base\'s change and fit the earlier job\'s change to it.',
  NOT_CARRIED,
].join(' ');

// An earlier job changed files and was aborted, and the base changed them too. few leaves only the one
// that the base removed.
function carrying(name: string, few: boolean, readings: unknown[], check: (run: World) => Promise<void>): void {
  test(name, mergeTest, async () => {
    const turn = { write: { 'gone.txt': 'job\n', ...(few ? {} : { 'merge.txt': lines({ 1: 'job' }), 'conflict.txt': lines({ 5: 'job' }), 'new.txt': 'job\n' }) } };
    const run = await world([ANSWER, ...readings], { code: { ...ONE, turns: [turn, REPORT] } });
    const put = async (files: Record<string, string>): Promise<void> => {
      for (const [path, text] of Object.entries(files)) {
        await writeFile(join(run.repo, path), text);
      }
      git(run.repo, 'add', ...Object.keys(files));
      git(run.repo, 'commit', '-q', '-m', 'files');
    };
    try {
      await put({ 'merge.txt': lines(), 'conflict.txt': lines(), 'gone.txt': 'old\n' });
      await run.start();
      await run.state('awaiting_review');
      await run.abort();
      git(run.repo, 'rm', '-q', 'gone.txt');
      await put({ 'merge.txt': lines({ 8: 'base' }), 'conflict.txt': lines({ 5: 'base' }) });
      await check(run);
    } catch (error) {
      console.error((await readFile(join(run.dir, 'runner.log'), 'utf8').catch(() => 'no runner.log')).slice(-6000));
      throw error;
    } finally {
      await run.cleanup();
    }
  });
}

carrying('the carried files stand in the worktree while the readers run, and the first prompt names those of each kind', false, [waiting(ANSWER)], async (run) => {
  const { kept, worktree } = await run.restart(true);
  assert.deepEqual(kept, KEPT);
  await run.whileReading(async () => {
    assert.deepEqual([await readFile(join(worktree, 'new.txt'), 'utf8'), existsSync(join(worktree, '.software-factory'))], ['job\n', false]);
    assert.equal(await readFile(join(run.dir, 'carried-files.md'), 'utf8'), `${RESTARTED} ${CARRIED}`);
  });
  await implemented(run, ['look'], 2);
  assert.deepEqual(opening((await run.turns())[1]), [COMMAND, `${RESTARTED} ${CARRIED}`, block(left('look'))]);
});

for (const few of [false, true]) {
  for (const cut of ['begun', 'handed'] as const) {
    carrying(`a runner killed at the point ${cut} leaves the first prompt the carried files${few ? ', also where none was carried' : ''}`, few, [ANSWER], async (run) => {
      await run.points.arm(cut, 'hold');
      assert.deepEqual((await run.restart(true)).kept, few ? [] : KEPT);
      await run.cut();
      await run.kill();
      await run.pickUp();
      await implemented(run, ['look'], 2);
      assert.deepEqual(opening((await run.turns())[1]), [COMMAND, `${RESTARTED} ${few ? NOT_CARRIED : CARRIED}`, block(left('look'))]);
    });
  }
}

carrying('a list of the carried files that cannot be saved ends the start, and the next one has the kept files', false, [ANSWER], async (run) => {
  const { rename } = fs;
  const failing = mock.method(fs, 'rename', async (from: string, to: string) => {
    if (String(to).endsWith('/carried-files.md')) {
      throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  let told: { code?: string; message?: string } = {};
  try {
    await assert.rejects(run.restart(true), (error: Error) => { told = error; return true; });
  } finally {
    failing.mock.restore();
    syncBuiltinESMExports();
  }
  const { state, error } = await run.job();
  assert.deepEqual([state, error, (await run.prompts()).length], ['failed', { code: 'start_failed', message: told.message }, 1]);
  assert.equal(told.code, 'start_failed');
  const folder = /^The list of the carried files could not be saved \(ENOSPC\)\. Fix it, then sf restart the ticket\. The files kept from the previous job are in (\S+)\.$/.exec(error!.message)?.[1];
  assert.ok(folder !== undefined, error!.message);
  assert.equal(await readFile(join(folder, 'new.txt'), 'utf8'), 'job\n');
  await new Promise((resolve) => setTimeout(resolve, 1100)); // An archived job is named by its second.
  assert.deepEqual((await run.restart(true)).kept, KEPT);
  await implemented(run, ['look'], 2);
  assert.ok((await run.turns())[1]!.includes(KEPT.join(', ')));
});

carrying('what cannot be read any more is left out of the first prompt, and the job goes on', false, [ANSWER], async (run) => {
  await run.points.arm('handed', 'hold');
  await run.restart(true);
  await run.cut();
  await run.kill();
  await rm(join(run.dir, 'carried-files.md'));
  await mkdir(join(run.dir, 'carried-files.md'));
  const [saved] = await savedEnds(run);
  await unlink(saved!.path);
  await run.pickUp();
  await implemented(run, ['look'], 2);
  assert.deepEqual(opening((await run.turns())[1]), [COMMAND, block(gone('look'))]);
});

readers('a reader\'s saved result with other bytes leaves its name and its end', [ANSWER, GOOD], { cut: 'handed', code: { ...TWO, turns: [REPORT] } }, async (run) => {
  await run.cut();
  await run.kill();
  const [, second] = await savedEnds(run);
  await writeFile(second!.path, '{');
  await run.pickUp();
  await implemented(run, ['first', 'second']);
  assert.deepEqual(opening((await run.turns())[0]), [COMMAND, block(left('first'), gone('second'))]);
});

// Commands and questions in the row

const TOKEN = `ghp_${'a'.repeat(36)}`;
const GO = 'The route is ready. Do we fly?';
const ran = (step: string, summary = '') => ({ step, status: 'pass', exit_code: 0, summary, comments: [] });
const agreed = (step: string, question = GO, summary = '') => ({ step, status: 'pass', question, answer: 'yes', summary, comments: [] });
const NO_AGAIN = `${ASKED}\nThe last answer was No, and this workflow has no transition for it.`;
// What the job's page offers now, from the saved job.
const offered = async (run: World): Promise<string[]> => {
  const { jobs } = await jobsPayload(run.jobs, fakeSetup(), fakeActions(), new ToolCallCounter());
  return jobs.find(({ ticket }) => ticket === TICKET)!.actions.map(({ action }) => action);
};
// A stop in the row: it stays on the job's page, offers these and takes no message.
async function inRow(run: World, actions: string[], ...steps: Array<[id: string, state: string]>): Promise<void> {
  assert.deepEqual([await run.shown(), await offered(run), await run.turns()], [reading(...steps), actions, []]);
  await assert.rejects(run.say('Go on.'), { code: 'invalid_state', message: STEP_CONTROLS });
}
const [AT_QUESTION, AT_FAILURE, AT_UNKNOWN] = [['answer-yes', 'answer-no', 'abort'], ['retry', 'abort'], ['retry', 'answer-yes', 'answer-no', 'abort']];

for (const reviewed of [false, true]) {
  readers(`commands, a reader and questions of the three files run in their order, each with what those before it left, and the first prompt has all of it without a secret, with the reviews ${reviewed ? 'on' : 'off'}`, [ANSWER, GOOD, ANSWER], {
    code: {
      shared: insertBefore(command('setup', `echo "ready ${TOKEN}"`), reader('look')), own: `bindings: {commands: {count: {shell: ${JSON.stringify(LEFT)}}}}\n${insertBefore('{id: listed, action: run, command: count}', ask('go', 'Is API_TOKEN="abc123\n  def456" right?'))}`,
      settings: insertBefore(skill('judge', JUDGE), command('last', LEFT)), turns: [REPORT],
    }, extra: { SF_REVIEW: reviewed ? 'on' : 'off' },
  }, async (run) => {
    const asked = 'Is API_TOKEN=[redacted] right?';
    await heldQuestion(run, `The step go asks: ${asked}`);
    await inRow(run, AT_QUESTION, ['setup', 'passed'], ['look', 'passed'], ['listed', 'passed'], ['go', 'asks'], ['judge', 'waiting'], ['last', 'waiting']);
    await answered(run, 'yes', `It is ${TOKEN}.`);
    await eventually(run.turns, (turns) => turns.length > 0);
    assert.deepEqual(Object.values((await run.checkpoint()).attempts).map(({ stepId }) => stepId).slice(0, 7), ['setup', 'look', 'listed', 'go', 'judge', 'last', 'implement']);
    // What each step got is what those before it left.
    const before = [ran('setup', 'ready [redacted]\n'), left('look')].map((each) => ({ ...each, summary: String(each.summary).trim() }));
    const listed = ran('listed', JSON.stringify(before));
    const four = [...before, listed, agreed('go', asked, 'It is [redacted].')];
    const five = [...four, left('judge', GOOD.output.summary, '[question] Who is the audience?')];
    assert.deepEqual([await leftOf(run, 'listed'), await leftOf(run, 'last')], [[before], [five]]);
    const [look, judge] = await run.prompts();
    assert.deepEqual([earlierIn(look), earlierIn(judge)], [[before[0]], four]);
    const [first, ...more] = await run.turns();
    assert.deepEqual([opening(first), more], [[COMMAND, block(...five, ran('last', JSON.stringify(five)))], []]);
    for (const path of [join(run.dir, 'events.jsonl'), join(run.dir, 'job.json'), join(run.dir, 'workflow.checkpoint.json'), ...(await savedEnds(run)).map((each) => each.path)]) {
      assert.doesNotMatch(await readFile(path, 'utf8'), /ghp_a|abc123|def456/, path);
    }
  });
}

readers('two readers after Implement get what a command and a question before it left, and the second one the result of the first too', [ANSWER, GOOD], {
  code: {
    settings: `${insertBefore(command('launch', 'echo pad A'), ask('go'))}insert_after:\n${['one', 'two'].map((id) => `  - {after: implement, step: ${reader(id, ', findings: comments')}}\n`).join('')}`,
    turns: [REPORT],
  }, extra: { SF_REVIEW: 'on' },
}, async (run) => {
  await heldQuestion(run);
  await answered(run, 'yes', 'Clear skies.');
  await eventually(async () => (await run.events('own_step')).map(({ step }) => step), (steps) => steps.length === 4);
  assert.deepEqual(Object.values((await run.checkpoint()).attempts).map(({ stepId }) => stepId).slice(0, 5), ['launch', 'go', 'implement', 'one', 'two']);
  const before = [ran('launch', 'pad A'), agreed('go', GO, 'Clear skies.')];
  const [one, two] = await run.prompts();
  assert.deepEqual([earlierIn(one), earlierIn(two)], [before, [...before, left('one')]]);
  assert.ok([one!, two!].every((prompt) => prompt.includes('\nThe latest results of the steps that read before you are in <earlier_steps>, the oldest first.\n') && prompt.includes('<patch>')));
});

readers('an action called run that has the handler skill reads before Implement', [ANSWER], {
  code: { settings: `bindings: {actions: {run: {executor: claude, handler: skill}}}\n${insertBefore('{id: look, action: run, skills: [tdd]}')}`, turns: [REPORT] },
}, async (run) => {
  await implemented(run, ['look']);
  assert.deepEqual(opening((await run.turns())[0]), [COMMAND, block(left('look'))]);
});

readers('a failed command before Implement stops the job, and Retry runs it again before the hand-over', [], { code: { settings: insertBefore(ask('go'), command('launch', `${COUNTED}; echo pad A; [ -e "$HOME/release" ] || exit 3`)), turns: [REPORT] } }, async (run) => {
  await heldQuestion(run);
  await answered(run, 'yes');
  await heldCommand(run, /^The step launch failed\. It ended with exit code 3\. Its last lines: “pad A”\. Run sf retry to run its command again\.$/);
  await inRow(run, AT_FAILURE, ['go', 'passed'], ['launch', 'failed']);
  await release(run);
  await run.retry();
  await implemented(run, ['go', 'launch', 'launch']);
  assert.deepEqual([await runsOf(run), opening((await run.turns())[0])], [2, [COMMAND, block(agreed('go'), ran('launch', 'pad A'))]]);
});

readers('No to a question before Implement is saved and brings it back, and Yes with words leads on', [], { code: { settings: insertBefore(ask('go')), turns: [REPORT] } }, async (run) => {
  await heldQuestion(run);
  await inRow(run, AT_QUESTION, ['go', 'asks']);
  await assert.rejects(run.retry(), { code: 'invalid_state' });
  await answered(run, 'no', 'Too much wind.');
  await heldQuestion(run, NO_AGAIN);
  await inRow(run, AT_QUESTION, ['go', 'asks']);
  await answered(run, 'yes', 'Clear skies.');
  await implemented(run, ['go', 'go']);
  assert.deepEqual((await saidOf(run)).map((said) => (said as unknown[]).slice(2, 4)), [['no', 'Too much wind.'], ['yes', 'Clear skies.']]);
  assert.deepEqual(opening((await run.turns())[0]), [COMMAND, block(agreed('go', GO, 'Clear skies.'))]);
});

const HANGS = `${COUNTED}; until [ -e "$HOME/release" ]; do sleep 0.05; done`;
readers('a command before Implement at its time limit, and one that a signal ended, wait for a person, who says how each ended; its entry has no question', [], {
  code: { settings: insertBefore(command('launch', HANGS, ', timeout_ms: 2000'), command('land', `${COUNTED}; exit 143`)), turns: [REPORT] },
}, async (run) => {
  await heldCommand(run, /^The step launch has no result\. It reached its time limit of 2 seconds\. What its command did is not known\./);
  await inRow(run, AT_UNKNOWN, ['launch', 'asks'], ['land', 'waiting']);
  await answered(run, 'yes', 'It flew.');
  await eventually(run.job, ({ error }) => error?.message.startsWith('The step land has no result. It ended with exit code 143') === true);
  await inRow(run, AT_UNKNOWN, ['launch', 'passed'], ['land', 'asks']);
  await answered(run, 'yes');
  await implemented(run, ['launch', 'land']);
  const said = (step: string, summary: string): object => ({ step, status: 'pass', answer: 'yes', summary, comments: [] });
  assert.deepEqual([await runsOf(run), opening((await run.turns())[0])], [2, [COMMAND, block(said('launch', 'It flew.'), said('land', ''))]]);
});

readers('a question after a reader that passed keeps the row, also over a new factory, and a command whose sandbox refuses it after a reader has the Retry before Implement', [{ ...ANSWER, startFile: 'refuse' }], {
  refusing: '', code: { settings: insertBefore(reader('look'), command('launch', COUNTED), ask('go')), turns: [REPORT] },
}, async (run) => {
  await run.state('needs_human'); // The first reader is refused too, because the sandbox starts nothing yet.
  await unlink(join(run.env.home, 'refuse'));
  await run.retry();
  await eventually(run.job, ({ state, workflow_decision: named }) => state === 'needs_human' && named !== undefined);
  assert.equal((await run.job()).error?.code, 'sandbox_unavailable');
  assert.deepEqual([Object.values((await run.checkpoint()).attempts).map(({ stepId }) => stepId), await runsOf(run)], [['look', 'launch'], 0]);
  await inRow(run, AT_FAILURE, ['look', 'passed'], ['launch', 'running'], ['go', 'waiting']);
  await unlink(join(run.env.home, 'refuse'));
  await run.retry();
  await heldQuestion(run);
  await inRow(run, AT_QUESTION, ['look', 'passed'], ['launch', 'passed'], ['go', 'asks']);
  await run.pickUp();
  await inRow(run, AT_QUESTION, ['look', 'passed'], ['launch', 'passed'], ['go', 'asks']);
  await answered(run, 'yes');
  await implemented(run, ['look', 'launch', 'go']);
  assert.deepEqual([(await run.prompts()).length, await runsOf(run)], [1, 1]);
});

test('a job is the Implementer\'s by the decision that it names: a passing visit of the last step that is on, or one behind the row; a stop at a used-up budget counts as the decision before it', () => {
  const visits = { a: 'look', b: 'launch', c: 'launch', d: 'implement' };
  const attempts = Object.fromEntries(Object.entries(visits).map(([visit, stepId]) => [visit, { stepId }]));
  const results = { look: { attempt: 'a', status: 'pass' }, launch: { attempt: 'c', status: 'pass' } };
  const row = ['look', 'launch'].map((id, index) => ({ step: { id }, path: ['flow', 'children', index] }));
  const handed = (named: string | undefined, saved: object | undefined = { attempts, results }): boolean => handedOver({ state: 'needs_human', ...(named === undefined ? {} : { workflow_decision: named }) }, row as never, saved as never);
  for (const [named, theirs] of [[undefined, false], ['start', false], ['entry:start', false], ['result:a', false], ['result:b', false], ['result:c', true], ['result:d', true], ['review_fix:1', true]] as const) {
    assert.equal(handed(named), theirs, String(named));
    assert.equal(named === undefined ? false : handed(`budget:after:${named}`), theirs, `budget ${named}`);
  }
  assert.equal(handed('result:c', { attempts, results: { launch: { attempt: 'c', status: 'fail' } } }), false);
});

// The first prompt cannot be sent, so the job stops at iteration 0 as the Implementer's.
const OFF = command('off', 'exit 3', ', optional: true, enabled: false');
const LAST: ReadonlyArray<readonly [kind: string, steps: string[], visits: string[]]> = [
  ['a command', [reader('look'), command('launch', 'true')], ['look', 'launch']], ['a question', [reader('look'), ask('go')], ['look', 'go']],
  ['a reader', [command('launch', 'true'), reader('look')], ['launch', 'look']], ['a command before one that is off', [ask('go'), command('launch', 'true'), OFF], ['go', 'launch']],
  ['a question before a command that is off', [command('launch', 'true'), ask('go'), OFF], ['launch', 'go']],
];
for (const [kind, steps, visits] of LAST) {
  readers(`after the hand-over from ${kind} the row and its controls are gone, and a message reaches the Implementer`, [ANSWER], { fails: 'moved', code: { settings: insertBefore(...steps), turns: [REPORT] } }, async (run) => {
    if (visits.includes('go')) {
      await heldQuestion(run);
      await answered(run, 'yes');
    }
    const { iteration } = await eventually(run.job, ({ state, error }) => state === 'needs_human' && error?.code === 'workflow_recovery_failed');
    assert.deepEqual([iteration, await run.shown(), (await offered(run)).includes('say'), await run.turns()], [0, NO_MARK, true, []]);
    await run.say('Mind the tests.');
    await implemented(run, visits);
    assert.match(opening((await run.turns())[0])[0]!, /^These are the results of the workflow steps before Implement\./);
  });
}

for (const cut of ['arrived', 'begun', 'handing', 'handed', 'prompted'] as const) {
  readers(`a runner killed at the point ${cut} after a command and a question sends the same results to one Implementer`, [], { code: { settings: insertBefore(command('launch', `${COUNTED}; echo pad A`), ask('go'), command('land', COUNTED)), turns: [REPORT] } }, async (run) => {
    await heldQuestion(run);
    await run.points.arm(cut, 'hold');
    const sent = answered(run, 'yes', 'Clear skies.').catch(() => undefined);
    await run.cut();
    await run.kill();
    assert.deepEqual(await run.shown(), ['handed', 'prompted'].includes(cut) ? NO_MARK : HANDING);
    await run.pickUp();
    await sent;
    await implemented(run, ['launch', 'go', 'land']);
    assert.deepEqual([await runsOf(run), (await run.turns()).map(opening)], [2, [[COMMAND, block(ran('launch', 'pad A'), agreed('go', GO, 'Clear skies.'), ran('land'))]]]);
  });
}

for (const cut of ['saved', 'told', 'bound', 'settled'] as const) {
  readers(`a runner killed at the point ${cut} follows the saved result of a command before Implement once`, [], { cut, code: { settings: insertBefore(command('launch', COUNTED), command('land', COUNTED)), turns: [REPORT] } }, async (run) => {
    await run.cut();
    await run.kill();
    assert.equal(await runsOf(run), 1);
    await run.pickUp();
    await implemented(run, ['launch', 'land']);
    assert.deepEqual([await runsOf(run), (await saidOf(run)).map((said) => (said as unknown[])[0]), (await savedEnds(run)).length], [2, ['launch', 'land'], 2]);
  });
}

readers('a runner killed while a command before Implement runs starts nothing again by itself: the row stays, and a person\'s Retry runs it once more', [ANSWER], { code: { settings: insertBefore(reader('look'), command('launch', HANGS)), turns: [REPORT] } }, async (run) => {
  await eventually(() => runsOf(run), (runs) => runs === 1);
  await run.kill();
  await run.pickUp();
  await heldCommand(run, CUT_OFF);
  await inRow(run, AT_UNKNOWN, ['look', 'passed'], ['launch', 'asks']);
  assert.equal(await runsOf(run), 1);
  await release(run);
  await run.retry();
  await implemented(run, ['look', 'launch']);
  assert.deepEqual([await runsOf(run), (await run.prompts()).length], [2, 1]);
});

// A row that is off

test('with every step of the row off the job has the events, the first prompt and the saved files of an ordinary one', TIMEOUT, async () => {
  const seen = [];
  const off = ', optional: true, enabled: false';
  for (const settings of ['', insertBefore(reader('first', off), reader('second', `${off}, findings: fail`)), insertBefore(command('setup', 'exit 3', off), reader('first', off), ask('go').replace('}', `${off}}`))]) {
    const run = await world([], { code: { settings, turns: [REPORT] } });
    try {
      assert.equal((await run.start()).state, 'working');
      await run.state('awaiting_review');
      await eventually(run.owner, (pid) => pid === undefined);
      const same = (text: string): string => text.replaceAll(run.env.state, '<state>').replaceAll(/\b[0-9a-f]{40}\b/g, '<commit>').replaceAll(/\d{8}T\d{9}Z-[0-9a-f]{8}/g, '<attempt>');
      seen.push({
        events: (await logOf(run)).map((event) => [Object.keys(event).filter((key) => key !== 'ts').toSorted(), event.type, event.state, event.message?.type]),
        prompts: (await run.turns()).map(same), files: (await readdir(run.dir)).map(same).toSorted(), readings: await run.prompts(), shown: await run.shown(),
      });
    } finally {
      await run.cleanup();
    }
  }
  assert.deepEqual(seen.slice(1), [seen[0], seen[0]]);
  assert.deepEqual([seen[0]!.readings, seen[0]!.shown, seen[0]!.files.includes('carried-files.md')], [[], NO_MARK, false]);
});

readers('a reader that is off beside one that is on does not run', [ANSWER], { code: { settings: insertBefore(reader('first', ', optional: true, enabled: false'), reader('second')), turns: [REPORT] } }, async (run) => {
  await implemented(run, ['second']);
  assert.deepEqual(opening((await run.turns())[0]), [COMMAND, block(left('second'))]);
});
