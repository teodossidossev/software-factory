// What the steps of a workspace's own workflow hand on: the results of the earlier steps, and the files
// that a command or a skill leaves.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { sandboxStopMessage } from '../src/execution/agent-holds.js';
import { type OwnResultDetails, parseResult, type ReviewResult } from '../src/review-results.js';
import { retryCommand } from '../src/technical-retry.js';
import { CHECKPOINT_FILE, parseCheckpoint } from '../src/workflow-checkpoint-schema.js';
import { probeLog, reviewLog } from './support/harness.js';
import {
  ANSWER, answered, APP, ask, codesOf, command, completed, COUNTED, earlierIn, eventually, FAIL, failEdge, GOOD, heldCommand, heldQuestion, JUDGE, JUDGED, judgementsOf, LEFT, leftOf, leftToAPerson,
  LIMIT, markOf, marksOf, readers, runsOf, saidOf, savedEnds, SIGN_IN, skill, TICKET, toldOf, type World,
} from './support/own-workflow.js';

// ---------- What the earlier steps left ----------

const QUESTION = 'The route is ready. Do we fly?';
const shortly = (steps: Array<Record<string, unknown>>): unknown[] => steps.map(({ step, status, exit_code: code }) => [step, status, code]);

readers('each step reads what the steps before it left, a skill in its prompt and a command in SF_STEP_RESULTS', [{ output: { summary: 'By the Moon.', comments: [] }, costTotal: 0.02 }, ANSWER], {
  steps: ['{id: route, action: skill, skills: [tdd]}', ask('go'), command('launch', LEFT), '{id: tell, action: skill, skills: [tdd]}'],
}, async (run) => {
  await heldQuestion(run);
  await answered(run, 'yes', 'Clear skies.');
  await completed(run, ['route', 'go', 'launch', 'tell']);
  const left = [{ step: 'route', status: 'pass', summary: 'By the Moon.', comments: [] }, { step: 'go', status: 'pass', question: QUESTION, answer: 'yes', summary: 'Clear skies.', comments: [] }];
  assert.deepEqual(await leftOf(run, 'launch'), [left]);
  const [first, last] = await run.prompts();
  assert.ok(!first!.includes('earlier_steps'), first);
  const block = /<earlier_steps>\n(.*)\n<\/earlier_steps>/.exec(last!)![1]!;
  assert.deepEqual(JSON.parse(block), [...left, { step: 'launch', status: 'pass', exit_code: 0, summary: JSON.stringify(left), comments: [] }]);
});

readers('a step that ran twice stands once for the later ones, with its latest result and at its latest place', [], {
  steps: [command('look', `${COUNTED}; wc -l < "$HOME/runs"`), command('launch', `${LEFT}; [ "$(wc -l < "$HOME/runs")" -gt 1 ] || exit 3`), command('land', LEFT)], edge: failEdge('again', 'launch', 'look', ', cap: 1'),
}, async (run) => {
  await completed(run, ['look', 'launch', 'look', 'launch', 'land']);
  const [first, second] = await leftOf(run, 'launch');
  assert.deepEqual(shortly(first!), [['look', 'pass', 0]]);
  // The step's own failure is an earlier result too.
  assert.deepEqual(shortly(second!), [['launch', 'fail', 3], ['look', 'pass', 0]]);
  assert.deepEqual([first![0]!.summary, second![1]!.summary].map((text) => String(text).trim()), ['1', '2']);
  assert.deepEqual(shortly((await leftOf(run, 'land'))[0]!), [['look', 'pass', 0], ['launch', 'pass', 0]]);
});

readers('a step that its condition left out and a failure that Retry took back are no earlier results', [], {
  steps: [command('look', `${LEFT}; ${COUNTED}; [ "$(wc -l < "$HOME/runs")" -gt 1 ]`), command('mend', 'true', ', when: {result: look, status: fail}'), command('land', LEFT)],
}, async (run) => {
  await heldCommand(run, /^The step look failed\./);
  await run.retry();
  await completed(run, ['look', 'look', 'land']);
  // The step that Retry runs again does not get its own failure.
  assert.deepEqual(await leftOf(run, 'look'), [[], []]);
  assert.deepEqual(await leftOf(run, 'land'), [[{ step: 'look', status: 'pass', exit_code: 0, summary: '[]', comments: [] }]]);
});

readers('a step that is left out on a later pass keeps the result of the pass on which it ran', [], {
  steps: [command('look', `${COUNTED}; [ "$(wc -l < "$HOME/runs")" -gt 1 ]`), command('mend', 'echo mended; exit 1', ', when: {result: look, status: fail}'), command('land', LEFT)],
  edge: `${failEdge('broken', 'look', 'mend')}, {id: again, from: {node: mend, status: fail}, to: look, cap: 1}`,
}, async (run) => {
  await completed(run, ['look', 'mend', 'look', 'land']);
  const [left] = await leftOf(run, 'land');
  assert.deepEqual(shortly(left!), [['mend', 'fail', 1], ['look', 'pass', 0]]);
  assert.equal(String(left![0]!.summary).trim(), 'mended');
});

readers('a first command has no earlier results, and a step whose result is gone keeps its name and its status', [], { steps: [command('route', LEFT), ask('go'), command('launch', LEFT)] }, async (run) => {
  await heldQuestion(run);
  const { resultRef } = Object.values((await run.checkpoint()).attempts)[0]!;
  await rm(join(run.dir, resultRef!.path));
  await answered(run, 'yes');
  await completed(run, ['route', 'go', 'launch']);
  assert.deepEqual(await leftOf(run, 'route'), [[]]);
  assert.deepEqual(await leftOf(run, 'launch'), [[{ step: 'route', status: 'pass', summary: null, comments: [] }, { step: 'go', status: 'pass', question: QUESTION, answer: 'yes', summary: '', comments: [] }]]);
});

readers('an answer that cannot be read leaves the name and the status of its step, without the question', [], { steps: [ask('go'), command('launch', `${COUNTED}; [ -e "$HOME/release" ]`), command('land', LEFT)] }, async (run) => {
  await heldQuestion(run);
  await answered(run, 'yes', 'Clear skies.');
  await heldCommand(run, /^The step launch failed\./);
  const [saved] = await savedEnds(run);
  await writeFile(saved!.path, '{');
  await writeFile(join(run.env.home, 'release'), '');
  await run.retry();
  await completed(run, ['go', 'launch', 'launch', 'land']);
  assert.deepEqual((await leftOf(run, 'land'))[0]![0], { step: 'go', status: 'pass', summary: null, comments: [] });
});

// ---------- Files that commands left ----------

const OUTPUTS = ', files: [route.txt, art/cover.png]';
const WRITE_OUTPUTS = 'printf moon > "$SF_OUT/route.txt" && printf sky > "$SF_OUT/art/cover.png" && touch "$SF_OUT/extra"';
const OUTPUT_NAMES = [{ path: 'route.txt', bytes: 4 }, { path: 'art/cover.png', bytes: 3 }];

// The folders of files in the iteration, with one that never got its name.
const keptFolders = async (run: World): Promise<string[]> => (await readdir(join(run.dir, 'iterations', '000'))).filter((name) => name.includes('own-files-'));

async function keptFiles(run: World): Promise<string> {
  const names = await keptFolders(run);
  assert.equal(names.length, 1);
  return join(run.dir, 'iterations', '000', names[0]!);
}

for (const real of [false, true]) {
  // Beside /tmp only SF_OUT can be written, also not the folder around it.
  const refused = (path: string): string => (real ? `(printf wrong > "${path}") 2>/dev/null && exit 4; ` : '');
  const mountCheck = `test -z "\${SF_OUT+set}" || exit 5; ${refused('$SF_FILES/route/route.txt')}${refused('$SF_FILES/new')}${refused('$SF_FILES/../new')}`;
  readers(`a detached runner hands off two declared files (${real ? 'bubblewrap' : 'test launcher'})`, [ANSWER], {
    ...(real ? { real } : {}),
    steps: [
      command('route', `${refused('$SF_OUT/../new')}test -d "$SF_FILES" && test -z "$(ls -A "$SF_FILES")" && ${WRITE_OUTPUTS}`, OUTPUTS),
      command('read', `${mountCheck}test ! -e "$SF_FILES/route/extra" && test "$(cat "$SF_FILES/route/route.txt" "$SF_FILES/route/art/cover.png")" = moonsky && ${LEFT}`),
      '{id: tell, action: skill, skills: [tdd]}',
    ],
  }, async (run) => {
    await completed(run, ['route', 'read', 'tell']);
    const [route] = await run.events('own_step');
    assert.deepEqual(route!.files, OUTPUT_NAMES);
    assert.deepEqual((await leftOf(run, 'read'))[0]?.[0]?.files, OUTPUT_NAMES);
    // A skill gets the names and the sizes, without a hash and without what is in the files.
    const [prompt] = await run.prompts();
    const block = /<earlier_steps>\n(.*)\n<\/earlier_steps>/.exec(prompt!)![1]!;
    const told = JSON.parse(block) as unknown[];
    assert.deepEqual(told[0], { step: 'route', status: 'pass', exit_code: 0, summary: '', files: OUTPUT_NAMES, comments: [] });
    assert.doesNotMatch(block, /moonsky|sha256/);
    const result = parseResult((await savedEnds(run)).find(({ result }) => result.step_id === 'route')?.result);
    const folder = await keptFiles(run);
    assert.equal(folder.endsWith(`/own-files-${result?.attempt}`), true);
    assert.deepEqual((await readdir(folder)).sort(), ['art', 'route.txt']);
    const manifest = [];
    for (const entry of OUTPUT_NAMES) {
      const file = await readFile(join(folder, entry.path));
      manifest.push({ ...entry, sha256: createHash('sha256').update(file).digest('hex') });
    }
    assert.deepEqual(result?.own?.files, manifest);
  });
}

for (const routed of [false, true]) {
  const edge = routed ? failEdge('recover', 'route', 'read') : undefined;
  readers(`a missing declared file ${routed ? 'follows a failure edge' : 'stops without a failure edge'}`, [], {
    steps: [command('route', 'true', OUTPUTS), command('read', LEFT)], edge,
  }, async (run) => {
    if (routed) await completed(run, ['route', 'read']);
    else await heldCommand(run, /The step route failed\. It did not write route\.txt\./);
    const [route] = await run.events('own_step');
    assert.deepEqual([route!.exit_code, route!.error, route!.files], [0, 'It did not write route.txt.', undefined]);
    assert.deepEqual(await keptFolders(run), []);
    if (routed) assert.equal((await leftOf(run, 'read'))[0]?.[0]?.status, 'fail');
  });
}

readers('the sentence of a missing file shows no credential of its name', [], { steps: [command('route', 'true', ', files: ["API_TOKEN=abc123"]')] }, async (run) => {
  await heldCommand(run, /The step route failed\. It did not write API_TOKEN=\[redacted\]/);
  assert.doesNotMatch(JSON.stringify([await run.checkpoint(), await saidOf(run), await run.stop()]), /abc123/);
});

readers('a command that leaves a folder without permissions beside its file passes, and its own folder is removed', [], {
  steps: [command('route', 'echo "$SF_OUT" > "$HOME/out"; printf moon > "$SF_OUT/route.txt"; mkdir "$SF_OUT/shut" && touch "$SF_OUT/shut/in" && chmod 000 "$SF_OUT/shut"', ', files: [route.txt]')],
}, async (run) => {
  await completed(run, ['route']);
  assert.deepEqual((await run.events('own_step'))[0]!.files, [{ path: 'route.txt', bytes: 4 }]);
  const out = (await readFile(join(run.env.home, 'out'), 'utf8')).trim();
  assert.match(out, /\/sf-command-[^/]+\/out$/);
  assert.equal(existsSync(dirname(out)), false, out);
});

readers('a failed revisit hides the files of the earlier pass', [], {
  steps: [
    command('route', `${COUNTED}; [ "$(wc -l < "$HOME/runs")" -eq 1 ] || exit 3; ${WRITE_OUTPUTS}`, OUTPUTS),
    command('again', 'test -f "$SF_FILES/route/route.txt" && exit 3; exit 4'),
    command('read', `test ! -e "$SF_FILES/route" && ${LEFT}`),
  ],
  edge: `${failEdge('back', 'again', 'route', ', cap: 1')}, ${failEdge('forward', 'route', 'read')}`,
}, async (run) => {
  await completed(run, ['route', 'again', 'route', 'read']);
  const [first, again, failed] = await run.events('own_step');
  assert.deepEqual(first!.files, OUTPUT_NAMES);
  assert.deepEqual([again!.exit_code, failed!.exit_code, failed!.files], [3, 3, undefined]);
  const [earlier] = await leftOf(run, 'read');
  assert.deepEqual(earlier!.filter(({ step }) => step === 'route').map(({ status, files }) => [status, files]), [['fail', undefined]]);
  assert.ok(await keptFiles(run));
});

readers('a runner killed after a missing declared file was saved as a failure follows its edge once', [], {
  cut: 'saved', steps: [command('route', COUNTED, OUTPUTS), command('read', 'true')],
  edge: failEdge('recover', 'route', 'read'),
}, async (run) => {
  await run.cut();
  await run.kill();
  await run.pickUp();
  await completed(run, ['route', 'read']);
  const own = (await savedEnds(run)).find(({ result }) => result.step_id === 'route')?.result.own;
  assert.deepEqual((await saidOf(run)).map((entry) => (entry as unknown[])[0]), ['route', 'read']);
  assert.deepEqual([own?.exit_code, own?.error, own?.files, await runsOf(run)], [0, 'It did not write route.txt.', undefined, 1]);
});

// A saved result counts only when it has exactly the files that the workflow names for its step.
for (const [name, files, spoil] of [
  ['with one file less', OUTPUTS, (own) => ({ ...own, files: own.files!.slice(1) })],
  ['with its files in another order', OUTPUTS, (own) => ({ ...own, files: own.files!.toReversed() })],
  ['with a file of another name', OUTPUTS, (own) => ({ ...own, files: own.files!.map((file, index) => (index === 0 ? { ...file, path: 'other.txt' } : file)) })],
  ['without files', OUTPUTS, ({ files: _, ...own }) => own],
  ['with files at a step that names none', '', (own) => ({ ...own, files: [{ path: 'route.txt', bytes: 0, sha256: createHash('sha256').digest('hex') }] })],
  ['with an error after exit code 0 at a step that names none', '', (own) => ({ ...own, error: 'It did not write route.txt.' })],
] as Array<[string, string, (own: OwnResultDetails) => object]>) {
  readers(`a saved result ${name} is no result: nothing follows it and the command waits for a person`, [], {
    cut: 'saved',
    steps: [command('route', files === '' ? COUNTED : `${COUNTED}; ${WRITE_OUTPUTS}`, files), command('read', 'true')],
    edge: failEdge('recover', 'route', 'read'),
  }, async (run) => {
    await run.cut();
    await run.kill();
    const [saved] = await savedEnds(run);
    const original = parseResult(saved?.result)?.own;
    assert.ok(original);
    const own = spoil(original) as { error: string | null };
    await writeFile(saved!.path, JSON.stringify({ ...saved!.result, status: own.error === null ? 'pass' : 'fail', own }));
    await run.pickUp();
    await heldCommand(run, /The step route has no result\./);
    assert.deepEqual([await saidOf(run), await runsOf(run)], [[], 1]);
  });
}

readers('a runner killed after keeping the files leaves them unreachable without a result', [], {
  cut: 'filesKept', steps: [command('route', `${COUNTED}; ${WRITE_OUTPUTS}`, OUTPUTS), command('read', COUNTED)],
}, async (run) => {
  await run.cut();
  const kept = await keptFiles(run);
  assert.equal(await readFile(join(kept, 'route.txt'), 'utf8'), 'moon');
  assert.deepEqual(await savedEnds(run), []);
  await run.kill();
  await run.pickUp();
  await heldCommand(run, /The step route has no result\./);
  assert.deepEqual([await saidOf(run), await runsOf(run)], [[], 1]);
});

for (const [what, fails, folders] of [['whose files cannot be kept', 'filesKept', 0], ['whose result cannot be written beside its kept files', 'writing', 1]] as const) {
  readers(`a command ${what} has no result: no edge is followed, nothing runs it again by itself, and a person can answer`, [], {
    fails, steps: [command('launch', `${COUNTED}; ${WRITE_OUTPUTS}`, OUTPUTS), command('read', `test ! -e "$SF_FILES/launch" && ${LEFT}`)], edge: failEdge('recover', 'launch', 'read'),
  }, async (run) => {
    const held = async (): Promise<void> => {
      await heldCommand(run, /^The step launch has no result\. Its result could not be saved\. What its command did is not known\./);
      assert.deepEqual([await runsOf(run), await savedEnds(run), (await keptFolders(run)).length], [1, [], folders]);
    };
    await held();
    await run.pickUp();
    await held();
    await answered(run, 'yes', 'I saw them.');
    await completed(run, ['launch', 'read']);
    assert.deepEqual([await leftOf(run, 'read'), await runsOf(run)], [[[{ step: 'launch', status: 'pass', answer: 'yes', summary: 'I saw them.', comments: [] }]], 1]);
  });
}

// The step read has not started: its mark is gone, and nobody can answer for it.
async function heldUnstarted(run: World, why: string): Promise<void> {
  await heldCommand(run, /^The step read did not start\. /);
  assert.equal((await run.stop()).message, `The step read did not start. ${why} Run sf retry to look again, or sf restart to begin with the first step.`);
  assert.deepEqual([await markOf(run), await runsOf(run)], [undefined, 0]);
  await assert.rejects(answered(run, 'yes'), { code: 'invalid_state' });
}
const fileFault = (path: string, step: string): string => `The file ${path} that the step ${step} left is missing or was changed.`;
const resultFault = (step: string): string => `The result of the step ${step}, which lists its files, is missing or was changed.`;

// What spoils the files between the two commands: an edit of the same size, a deletion, a link to a file
// with the same bytes, or the loss of the result that lists them.
for (const spoiled of ['edited', 'deleted', 'linked', 'unlisted'] as const) {
  readers(`a command does not start while a file for it is ${spoiled}: nobody can answer for it, and Retry starts it once the file is back`, [], {
    steps: [command('route', WRITE_OUTPUTS, OUTPUTS), ask('go'), command('read', `${COUNTED}; cat "$SF_FILES/route/route.txt"`)],
  }, async (run) => {
    await heldQuestion(run);
    const { resultRef } = Object.values((await run.checkpoint()).attempts)[0]!;
    const path = spoiled === 'unlisted' ? join(run.dir, resultRef!.path) : join(await keptFiles(run), 'route.txt');
    const bytes = await readFile(path);
    if (spoiled === 'linked') {
      await writeFile(join(run.dir, 'same'), bytes);
      await unlink(path);
      await symlink(join(run.dir, 'same'), path);
    } else {
      await (spoiled === 'deleted' ? unlink(path) : writeFile(path, spoiled === 'edited' ? 'mars' : '{}'));
    }
    await answered(run, 'yes');
    const why = spoiled === 'unlisted' ? resultFault('route') : fileFault('route.txt', 'route');
    await heldUnstarted(run, why);
    await run.retry();
    await heldUnstarted(run, why);
    assert.deepEqual((await run.events('own_step')).map(({ step }) => step), ['route', 'go']);
    await rm(path, { force: true });
    await writeFile(path, bytes);
    await run.retry();
    await completed(run, ['route', 'go', 'read']);
    assert.deepEqual([(await run.events('own_step')).at(-1)?.summary, await runsOf(run)], ['moon', 1]);
  });
}

readers('of several faults the first is told: a lost result before the files, and the files in the order of their step', [], {
  steps: [command('route', WRITE_OUTPUTS, OUTPUTS), command('chart', 'printf sea > "$SF_OUT/chart.txt"', ', files: [chart.txt]'), ask('go'), command('read', COUNTED)],
}, async (run) => {
  await heldQuestion(run);
  const [route, chart] = Object.values((await run.checkpoint()).attempts);
  const files = join(run.dir, 'iterations', '000', `own-files-${route!.adapterAttempt}`);
  const paths = [join(run.dir, chart!.resultRef!.path), join(files, 'route.txt'), join(files, 'art', 'cover.png')];
  const kept = await Promise.all(paths.map((path) => readFile(path)));
  for (const path of paths) await unlink(path);
  await answered(run, 'yes');
  for (const [index, why] of [resultFault('chart'), fileFault('route.txt', 'route'), fileFault('art/cover.png', 'route')].entries()) {
    await heldUnstarted(run, why);
    await writeFile(paths[index]!, kept[index]!);
    await run.retry();
  }
  await completed(run, ['route', 'chart', 'go', 'read']);
  assert.equal(await runsOf(run), 1);
});

// No folder can have the ID of the first step as its name.
const LONG_ID = `route-${'x'.repeat(250)}`;
readers('files that cannot be prepared for a command refuse its launch: nobody can answer for it, and Retry stops the same way', [], {
  steps: [command(LONG_ID, WRITE_OUTPUTS, OUTPUTS), command('read', COUNTED)],
}, async (run) => {
  const held = async (): Promise<void> => {
    assert.deepEqual(await run.stop(), { code: 'sandbox_unavailable', message: sandboxStopMessage('scratch_unsafe') });
    assert.deepEqual([await markOf(run), await runsOf(run), await run.events('own_step').then((events) => events.length)], [undefined, 0, 1]);
    await assert.rejects(answered(run, 'yes'), { code: 'invalid_state' });
  };
  await held();
  await run.retry();
  await held();
});
interface Probe { tool: string; input: Record<string, string> }
const write = (path: string, content: string): Probe => ({ tool: 'Write', input: { file_path: `$SF_OUT/${path}`, content } });
const readInput = (path: string): Probe => ({ tool: 'Read', input: { file_path: `$SF_FILES/${path}` } });
// It finds nothing in the folder for the files of the step.
const LOOK: Probe = { tool: 'Glob', input: { pattern: '**', path: '$SF_OUT' } };
const LOOK_INPUTS: Probe = { tool: 'Glob', input: { pattern: '**', path: '$SF_FILES' } };
const WRITES = [LOOK, write('route.txt', 'moon'), write('art/cover.png', 'sky'), write('extra', 'thrown away')];
const probing = (answer: object, probes: Probe[] = WRITES): object => ({ ...answer, probes });
// A Retry of the factory that nobody checked when it came in.
const QUEUED_RETRY = { kind: 'retry', by_factory: true } as const;

// The calls of the sessions, without their answers, in order.
const callsOf = async (run: World) => (await probeLog(run.env)).filter(({ tool }) => tool !== 'StructuredOutput');
// The folder for its files that each session of a writer looked at first, and what it found there.
async function outsOf(run: World): Promise<string[]> {
  const looks = (await callsOf(run)).filter(({ tool, input }) => tool === 'Glob' && String(input.path).endsWith('/out'));
  assert.deepEqual(looks.map(({ decision, output }) => [decision, output]), looks.map(() => ['allow', '']), 'each session starts with an empty folder');
  const outs = looks.map(({ input }) => String(input.path));
  assert.equal(new Set(outs).size, outs.length, 'each session has a folder of its own');
  return outs;
}
// Nothing of the private folders is left on the machine.
const outsGone = async (run: World, count: number): Promise<void> => {
  const outs = await outsOf(run);
  assert.deepEqual([outs.length, outs.filter((out) => existsSync(dirname(out)))], [count, []]);
};
const filesTold = async (run: World): Promise<unknown[]> => (await run.events('own_step')).map(({ step, files }) => [step, files]);

// The saved result of a step's latest visit names the files that stand in the folder of its session.
async function manifestOf(run: World, step: string): Promise<{ session: string; bytes: string[] }> {
  const { attempts, results } = await run.checkpoint();
  const { resultRef, adapterAttempt } = attempts[results[step]!.attempt]!;
  const saved = parseResult(JSON.parse(await readFile(join(run.dir, resultRef!.path), 'utf8')));
  assert.equal(saved?.attempt, adapterAttempt);
  const bytes: string[] = [];
  for (const { path, bytes: size, sha256 } of saved?.own?.files ?? []) {
    const data = await readFile(join(run.dir, 'iterations', '000', `own-files-${adapterAttempt}`, path));
    assert.deepEqual([data.length, createHash('sha256').update(data).digest('hex')], [size, sha256]);
    bytes.push(data.toString('utf8'));
  }
  return { session: adapterAttempt!, bytes };
}

readers('a skill reads the files of a command, writes and edits its own, and hands them to a skill and a command', [
  probing(ANSWER, [LOOK, readInput('route/start.txt'), write('route.txt', 'the sun'), { tool: 'Edit', input: { file_path: '$SF_OUT/route.txt', old_string: 'the sun', new_string: 'moon' } }, write('art/cover.png', 'sky'), write('extra', 'thrown away')]),
  probing(ANSWER, [readInput('draw/route.txt'), readInput('draw/art/cover.png'), readInput('draw/extra'), readInput('route/start.txt')]),
], {
  steps: [
    command('route', 'printf north > "$SF_OUT/start.txt"', ', files: [start.txt]'), skill('draw', OUTPUTS), skill('tell'),
    command('read', 'test ! -e "$SF_FILES/draw/extra" && cat "$SF_FILES/draw/route.txt" "$SF_FILES/draw/art/cover.png"'),
  ],
}, async (run) => {
  await completed(run, ['route', 'draw', 'tell', 'read']);
  assert.deepEqual(await filesTold(run), [['route', [{ path: 'start.txt', bytes: 5 }]], ['draw', OUTPUT_NAMES], ['tell', undefined], ['read', undefined]]);
  assert.equal((await run.events('own_step')).at(-1)?.summary, 'moonsky');
  assert.deepEqual((await manifestOf(run, 'draw')).bytes, ['moon', 'sky']);
  const calls = await callsOf(run);
  assert.deepEqual(calls.map(({ decision }) => decision), calls.map(() => 'allow'));
  assert.deepEqual(calls.map(({ output }) => output.split(':')[0]), ['', 'north', 'written', 'edited', 'written', 'written', 'moon', 'sky', 'error', 'north']);
  await outsGone(run, 1);
  const [drawing, telling] = await run.prompts();
  const [out] = await outsOf(run);
  assert.ok(drawing!.includes('You read; you change nothing outside the folder for your files.'), drawing);
  assert.ok(drawing!.includes('Your tools are Read, Grep, Glob, Write and Edit; nothing else is available.'));
  assert.ok(drawing!.includes(`The folder for your files (SF_OUT) is ${out}. `));
  assert.ok(drawing!.includes('in this order: ["route.txt","art/cover.png"]'));
  assert.ok(drawing!.includes(`are in the folder ${join(dirname(out!), 'files')}, which you can only read`));
  assert.doesNotMatch(drawing!, /The files stay also when your answer asks for changes/);
  assert.deepEqual(earlierIn(drawing)[0]!.files, [{ path: 'start.txt', bytes: 5 }]);
  // A step that names no files gets the inputs and stays as it was in all else.
  assert.match(telling!, /You read; you change nothing\.\n/);
  assert.match(telling!, /Your tools are Read, Grep and Glob; nothing else is available\./);
  assert.match(telling!, /The files that the steps before this one left are in the folder \/\S+\/files, which you can only read/);
  assert.doesNotMatch(telling!, /SF_OUT/);
  assert.deepEqual(earlierIn(telling)[1]!.files, OUTPUT_NAMES);
  const [writer, reader] = (await reviewLog(run.env)).map(({ argv }) => (name: string) => {
    const at = argv.findIndex((arg) => arg === `--${name}` || arg.startsWith(`--${name}=`));
    return at === -1 ? undefined : argv[at]!.includes('=') ? argv[at]!.slice(name.length + 3) : argv[at + 1];
  });
  assert.deepEqual(['tools', 'permission-mode', 'setting-sources'].map((name) => writer!(name)), ['Read,Grep,Glob,Write,Edit', 'dontAsk', '']);
  assert.deepEqual(['tools', 'permission-mode', 'setting-sources', 'allowedTools'].map((name) => reader!(name)), ['Read,Grep,Glob', 'auto', 'project', undefined]);
  assert.equal(writer!('allowedTools'), `Read,Grep,Glob,StructuredOutput,Write(/${out}/**),Edit(/${out}/**)`);
  const [denied, deniedReader] = [writer!, reader!].map((option) => option('disallowedTools')!.split(','));
  for (const tool of ['Bash', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task', 'Agent', 'mcp__*']) {
    assert.ok(denied!.includes(tool) && deniedReader!.includes(tool), tool);
  }
  assert.deepEqual(['Write', 'Edit'].map((tool) => [denied!.includes(tool), deniedReader!.includes(tool)]), [[false, true], [false, true]]);
});

readers('the guard of a writer refuses every place outside its folder', [
  probing(ANSWER, [
    ...['README.md', `.software-factory/${TICKET}.md`, '$SF_FILES/route/route.txt', '$SF_FILES/new', '$SF_OUT/../new', '$SF_OUT/../files/new', '$SF_OUT', '$SF_OUT/../../new', `../../../jobs/${APP}/${TICKET}/job.json`]
      .flatMap((path): Probe[] => [{ tool: 'Write', input: { file_path: path, content: 'wrong' } }, { tool: 'Edit', input: { file_path: path, old_string: 'a', new_string: 'wrong' } }]),
    ...WRITES,
  ]),
], { steps: [command('route', WRITE_OUTPUTS, OUTPUTS), skill('draw', OUTPUTS), command('read', 'cat "$SF_FILES/route/route.txt"; git status --porcelain')] }, async (run) => {
  await completed(run, ['route', 'draw', 'read']);
  const calls = await callsOf(run);
  const refused = calls.slice(0, 18);
  assert.deepEqual(refused.map(({ decision }) => decision), refused.map(() => 'deny'));
  for (const { output } of refused) {
    assert.match(output, /is outside the folder for this step's files, \/\S+\/out\.$/);
  }
  assert.deepEqual(calls.slice(18).map(({ decision }) => decision), WRITES.map(() => 'allow'));
  assert.equal((await run.events('own_step')).at(-1)?.summary, 'moon');
});

// The step judge names the file notes.md, and the writer that it sends back gets it.
const NOTES = [LOOK, write('notes.md', 'redraw')];
for (const cut of [undefined, 'judged'] as const) {
  readers(cut === undefined ? 'the files of a judgement stay and go to the step that it sends the work back to' : 'a pickup follows a saved judgement once, with the same files', [
    probing(ANSWER), probing(JUDGED, [...NOTES, readInput('draw/route.txt')]), probing(ANSWER, [readInput('judge/notes.md'), ...WRITES]), probing(GOOD, NOTES),
  ], { ...(cut === undefined ? {} : { cut }), steps: [skill('draw', OUTPUTS), skill('judge', `${JUDGE}, files: [notes.md]`)], edge: failEdge('revise', 'judge', 'draw', ', cap: 1') }, async (run) => {
    let judged: string | undefined;
    if (cut !== undefined) {
      await run.cut();
      judged = (await savedEnds(run)).find(({ result }) => result.step_id === 'judge')?.path;
      await run.kill();
      assert.deepEqual([(await run.prompts()).length, await toldOf(run)], [2, ['draw']]);
      await run.pickUp();
    }
    await completed(run, ['draw', 'judge', 'draw', 'judge']);
    const notes = [{ path: 'notes.md', bytes: 6 }];
    assert.deepEqual(await filesTold(run), [['draw', OUTPUT_NAMES], ['judge', notes], ['draw', OUTPUT_NAMES], ['judge', notes]]);
    const [judgement] = await judgementsOf(run);
    assert.deepEqual([judgement!.changes_requested, judgement!.files], [1, notes]);
    if (judged !== undefined) {
      const { attempt, own } = parseResult(JSON.parse(await readFile(judged, 'utf8')))!;
      assert.deepEqual([judgement!.attempt, own?.changes_requested, own?.files?.map(({ path }) => path)], [attempt, 1, ['notes.md']]);
    }
    const prompts = await run.prompts();
    assert.equal(prompts.length, 4);
    assert.match(prompts[1]!, /The files stay also when your answer asks for changes, for the user and for the steps after this one\./);
    const judge = earlierIn(prompts[2]).find(({ step }) => step === 'judge');
    assert.deepEqual([judge?.status, judge?.files], ['fail', notes]);
    const redraw = (await callsOf(run)).find(({ input }) => String(input.file_path).endsWith('/judge/notes.md') && !String(input.file_path).includes('/out/'));
    assert.equal(redraw?.output, 'redraw');
    assert.equal((await run.checkpoint()).counters.edgeUses[0], 1);
    await outsGone(run, 4);
  });
}

for (const [what, answer] of [['a pass', ANSWER], ['a judgement', JUDGED]] as const) {
  const judge = answer === JUDGED ? JUDGE : '';
  for (const [name, probes, why] of [
    ['a missing file', [LOOK, write('route.txt', 'moon')], 'It did not write art/cover.png.'],
    ['a folder in the place of a file', [LOOK, write('route.txt/moon', 'moon'), write('art/cover.png', 'sky')], 'route.txt is no plain file.'],
  ] as const) {
    readers(`${name} beside ${what} fails the step as every session that fails, and Retry starts with an empty folder`, [probing(answer, [...probes]), probing(GOOD)], { steps: [skill('draw', `${judge}${OUTPUTS}`)] }, async (run) => {
      assert.deepEqual(await run.stop(), { code: 'own_step_failed', message: `The step draw failed. ${why} Run sf retry to run it again.` });
      const [event] = await run.events('own_step');
      assert.deepEqual([event!.error, event!.files, event!.changes_requested, await keptFolders(run), await marksOf(run)], [why, undefined, undefined, [], [false]]);
      await run.retry();
      await completed(run, ['draw', 'draw']);
      assert.deepEqual((await manifestOf(run, 'draw')).bytes, ['moon', 'sky']);
      await outsGone(run, 2);
    });
  }
}

readers('a missing file of a judgement leads on as a failure, and the next step gets no files', [probing(JUDGED, [LOOK]), probing(ANSWER, [LOOK_INPUTS])], {
  steps: [skill('draw', `${JUDGE}${OUTPUTS}`), skill('tell')], edge: failEdge('on', 'draw', 'tell'),
}, async (run) => {
  await completed(run, ['draw', 'tell']);
  assert.deepEqual((await callsOf(run)).at(-1)?.output, '');
  const [draw] = earlierIn((await run.prompts())[1]);
  assert.deepEqual([draw!.status, draw!.error, draw!.files], ['fail', 'It did not write route.txt.', undefined]);
});

readers('the sentence of a missing file of a skill shows no credential of its name', [ANSWER], { steps: [skill('draw', ', files: ["API_TOKEN=abc123"]')] }, async (run) => {
  assert.match((await run.stop()).message, /^The step draw failed\. It did not write API_TOKEN=\[redacted\]/);
  assert.doesNotMatch(JSON.stringify([await run.checkpoint(), await saidOf(run)]), /abc123/);
});

// Each wrote its files and gave no answer that counts.
for (const [name, answer] of [['an answer of another form', { output: { summary: 7 } }], ['no answer', { noOutput: true }], ['a failed session', FAIL]] as const) {
  readers(`${name} keeps no files, and Retry starts with an empty folder`, [probing(answer), probing(ANSWER)], { steps: [skill('draw', OUTPUTS)] }, async (run) => {
    assert.match((await run.stop()).message, /^The step draw failed\. /);
    assert.deepEqual([await keptFolders(run), await filesTold(run)], [[], [['draw', undefined]]]);
    await run.retry();
    await completed(run, ['draw', 'draw']);
    await outsGone(run, 2);
  });
}

readers('a usage limit at a writer keeps no files, and Resume starts with an empty folder', [probing(LIMIT), probing(ANSWER)], { steps: [skill('draw', OUTPUTS)] }, async (run) => {
  await run.state('waiting_limit');
  assert.deepEqual([await keptFolders(run), (await savedEnds(run)).map(({ result }) => result.own.files)], [[], [undefined]]);
  await run.resume();
  await completed(run, ['draw']);
  assert.deepEqual((await manifestOf(run, 'draw')).bytes, ['moon', 'sky']);
  await outsGone(run, 2);
});

readers('an expired sign-in at a writer keeps no files, and Retry starts with an empty folder', [probing(SIGN_IN), probing(ANSWER)], { signIn: true, steps: [skill('draw', OUTPUTS)] }, async (run) => {
  assert.equal((await run.stop()).code, 'workflow_auth_refresh_required');
  assert.deepEqual([await keptFolders(run), (await savedEnds(run)).map(({ result }) => result.own.files)], [[], [undefined]]);
  await run.retry();
  await completed(run, ['draw']);
  assert.deepEqual((await manifestOf(run, 'draw')).bytes, ['moon', 'sky']);
  await outsGone(run, 2);
});

for (const [end, answer, judge] of [['Pause', ANSWER, ''], ['Pause', JUDGED, JUDGE], ['Abort', ANSWER, '']] as const) {
  readers(`${end} after ${judge === '' ? 'a writer' : 'a judging writer'} wrote its files keeps none of them`, [{ ...probing(answer), probedFile: 'probed' }, probing(GOOD)], { steps: [skill('draw', `${judge}${OUTPUTS}`)] }, async (run) => {
    await eventually(() => existsSync(join(run.env.home, 'probed')), Boolean);
    const [out] = await outsOf(run);
    assert.equal(await readFile(join(out!, 'route.txt'), 'utf8'), 'moon');
    await (end === 'Pause' ? run.pause() : run.execution.abort(APP, TICKET, true));
    assert.deepEqual([await keptFolders(run), (await filesTold(run)).filter((entry) => (entry as unknown[])[1] !== undefined), await marksOf(run)], [[], [], [false]]);
    await outsGone(run, 1);
    if (end === 'Pause') {
      await run.resume();
      await completed(run, ['draw']);
      assert.deepEqual((await manifestOf(run, 'draw')).bytes, ['moon', 'sky']);
      await outsGone(run, 2);
    }
  });
}

// The session of the step read has not started. Its mark is gone and nothing is told of it, and the
// factory leaves the stop to a person.
async function skillUnstarted(run: World, why: string, sessions = 0): Promise<void> {
  const job = await run.state('needs_human');
  assert.deepEqual(job.error, { code: 'own_step_failed', message: `The step read did not start. ${why} Run sf retry to look again, or sf restart to begin with the first step.` });
  assert.deepEqual([retryCommand(job, new Date()), await markOf(run)], [undefined, undefined]);
  await leftToAPerson(run, job, sessions);
}

for (const spoiled of ['edited', 'deleted', 'linked', 'unlisted'] as const) {
  // The retry comes from a person, or it is one of the factory's that was queued when the stop came.
  const byFactory = spoiled === 'deleted';
  readers(`a skill does not start while a file for it is ${spoiled}, and ${byFactory ? 'a queued Retry of the factory' : 'Retry'} starts it once the file is back`, [probing(ANSWER, [readInput('route/route.txt')])], {
    steps: [command('route', WRITE_OUTPUTS, OUTPUTS), ask('go'), skill('read')], edge: failEdge('never', 'read', 'route', ', cap: 1'),
  }, async (run) => {
    await heldQuestion(run);
    const { resultRef } = Object.values((await run.checkpoint()).attempts)[0]!;
    const path = spoiled === 'unlisted' ? join(run.dir, resultRef!.path) : join(await keptFiles(run), 'route.txt');
    const bytes = await readFile(path);
    if (spoiled === 'linked') {
      await writeFile(join(run.dir, 'same'), bytes);
      await unlink(path);
      await symlink(join(run.dir, 'same'), path);
    } else {
      await (spoiled === 'deleted' ? unlink(path) : writeFile(path, spoiled === 'edited' ? 'mars' : '{}'));
    }
    await answered(run, 'yes');
    const why = spoiled === 'unlisted' ? resultFault('route') : fileFault('route.txt', 'route');
    await skillUnstarted(run, why);
    await run.retry();
    await skillUnstarted(run, why);
    assert.deepEqual([await toldOf(run), (await run.checkpoint()).counters.edgeUses], [['route', 'go'], {}], 'no edge is taken and nothing is told of it');
    await rm(path, { force: true });
    await writeFile(path, bytes);
    await (byFactory ? run.send(QUEUED_RETRY) : run.retry());
    await completed(run, ['route', 'go', 'read']);
    assert.equal((await callsOf(run))[0]?.output, 'moon');
  });
}

readers('a judgement that lost its result keeps the next step from starting', [probing(JUDGED), probing(ANSWER, [readInput('draw/route.txt')])], {
  steps: [skill('draw', `${JUDGE}${OUTPUTS}`), ask('go'), skill('read', ', files: [notes.md]')], edge: failEdge('on', 'draw', 'go'),
}, async (run) => {
  await heldQuestion(run);
  await unlink(join(run.dir, Object.values((await run.checkpoint()).attempts)[0]!.resultRef!.path));
  await answered(run, 'yes');
  await skillUnstarted(run, resultFault('draw'), 1);
});

readers('the reason why a skill did not start shows no credential of a file\'s name', [], {
  steps: [command('route', 'printf moon > "$SF_OUT/API_TOKEN=abc123"', ', files: ["API_TOKEN=abc123"]'), ask('go'), skill('read')],
}, async (run) => {
  await heldQuestion(run);
  await unlink(join(await keptFiles(run), 'API_TOKEN=abc123'));
  await answered(run, 'yes');
  const { message } = await run.stop();
  assert.match(message, /^The step read did not start\. The file API_TOKEN=\[redacted\]/);
  assert.doesNotMatch(message, /abc123/);
});

readers('a sandbox that refuses a writer starts no session, and Retry runs it', [probing(ANSWER)], { refusing: '', steps: [skill('draw', OUTPUTS)] }, async (run) => {
  assert.deepEqual(await run.stop(), { code: 'sandbox_unavailable', message: sandboxStopMessage('startup_failed') });
  assert.deepEqual([await markOf(run), await run.prompts(), await savedEnds(run), await run.events('own_step')], [undefined, [], [], []]);
  await unlink(join(run.env.home, 'refuse'));
  await run.retry();
  await completed(run, ['draw']);
  assert.deepEqual((await manifestOf(run, 'draw')).bytes, ['moon', 'sky']);
});

readers('files that cannot be prepared for a skill refuse its launch as a sandbox that does not start', [], { steps: [command(LONG_ID, WRITE_OUTPUTS, OUTPUTS), skill('read')] }, async (run) => {
  assert.deepEqual(await run.stop(), { code: 'sandbox_unavailable', message: sandboxStopMessage('scratch_unsafe') });
  assert.deepEqual([await markOf(run), await run.prompts(), (await run.events('own_step')).length], [undefined, [], 1]);
});

for (const [cut, folders] of [['filesKept', 2], ['writing', 2]] as const) {
  readers(`a runner killed at the point ${cut} has no result of its writer, and a pickup runs it with an empty folder`, [probing(ANSWER), probing(ANSWER, [LOOK, write('route.txt', 'mars'), write('art/cover.png', 'sea')]), probing(ANSWER, [readInput('draw/route.txt')])], {
    cut, steps: [skill('draw', OUTPUTS), skill('tell')],
  }, async (run) => {
    await run.cut();
    const [first] = await keptFolders(run);
    assert.deepEqual([await savedEnds(run), await toldOf(run)], [[], []]);
    await run.kill();
    await run.pickUp();
    await completed(run, ['draw', 'tell']);
    const { session, bytes } = await manifestOf(run, 'draw');
    assert.deepEqual([bytes, (await keptFolders(run)).length, (await callsOf(run)).at(-1)?.output, (await run.prompts()).length], [['mars', 'sea'], folders, 'mars', 3]);
    assert.notEqual(first, `own-files-${session}`);
    assert.deepEqual(await filesTold(run), [['draw', OUTPUT_NAMES], ['tell', undefined]]);
    assert.equal((await outsOf(run)).length, 2);
  });
}

for (const cut of ['saved', 'told', 'bound'] as const) {
  readers(`a runner killed at the point ${cut} has the answer of its writer, and a pickup follows it once with its files`, [probing(ANSWER), probing(ANSWER, [readInput('draw/route.txt')])], { cut, steps: [skill('draw', OUTPUTS), skill('tell')] }, async (run) => {
    await run.cut();
    const [saved] = await savedEnds(run);
    await run.kill();
    await run.pickUp();
    await completed(run, ['draw', 'tell']);
    assert.equal((await manifestOf(run, 'draw')).session, saved!.result.attempt);
    assert.deepEqual([(await run.prompts()).length, (await callsOf(run)).at(-1)?.output, await filesTold(run)], [2, 'moon', [['draw', OUTPUT_NAMES], ['tell', undefined]]]);
  });
}

for (const [answer, judge] of [[ANSWER, ''], [JUDGED, JUDGE]] as const) {
  const kind = judge === '' ? 'a pass' : 'a judgement';
  for (const fails of ['filesKept', 'writing'] as const) {
    readers(`${kind} whose ${fails === 'writing' ? 'result' : 'files'} cannot be kept is not recorded, and Retry starts with an empty folder`, [probing(answer), probing(GOOD)], { fails, steps: [skill('draw', `${judge}${OUTPUTS}`)] }, async (run) => {
      assert.deepEqual(await run.stop(), { code: 'own_step_failed', message: 'The step draw failed. Its result could not be recorded. Run sf retry to run it again.' });
      const [event] = await run.events('own_step');
      assert.deepEqual([event!.attempt, event!.files, event!.changes_requested, await savedEnds(run), await marksOf(run)], [null, undefined, undefined, [], [false]]);
      await run.retry();
      await completed(run, ['draw', 'draw']);
      assert.deepEqual((await manifestOf(run, 'draw')).bytes, ['moon', 'sky']);
      await outsGone(run, 2);
    });
  }

  // What stands where the answer was saved. After its event it may not be gone either.
  type Spoil = (own: OwnResultDetails) => object | string | undefined;
  const unreadable: Spoil = () => '{';
  const misfit: Spoil = (own) => ({ ...own, files: own.files!.slice(1) });
  const bare: Spoil = ({ files: _, ...own }) => own;
  const gone: Spoil = () => undefined;
  for (const [cut, name, spoil] of [
    ['saved', 'unreadable', unreadable], ['saved', 'saved with one file less', misfit], ['saved', 'saved without files', bare],
    ['told', 'unreadable', unreadable], ['told', 'saved with one file less', misfit], ['told', 'gone', gone],
    ['bound', 'unreadable', unreadable], ['bound', 'saved with one file less', misfit], ['bound', 'gone', gone],
    ['settled', 'unreadable', unreadable], ['settled', 'saved with one file less', misfit], ['settled', 'gone', gone],
    ['decided', 'unreadable', unreadable], ['decided', 'saved with one file less', misfit], ['decided', 'gone', gone],
  ] as const) {
    readers(`the answer of ${kind} that is ${name} at the point ${cut} stops the job, without a session and without an edge`, [probing(answer)], {
      cut, steps: [skill('draw', `${judge}${OUTPUTS}`), skill('tell')], edge: failEdge('again', 'draw', 'tell'),
    }, async (run) => {
      await run.cut();
      await run.kill();
      const [saved] = await savedEnds(run);
      const told = await toldOf(run);
      const own = spoil(parseResult(saved!.result)!.own!);
      await (own === undefined ? unlink(saved!.path) : writeFile(saved!.path, typeof own === 'string' ? own : JSON.stringify({ ...saved!.result, own })));
      await run.pickUp();
      assert.deepEqual(await run.stop(), { code: 'workflow_recovery_invalid', message: 'Workflow recovery data is missing or invalid.' });
      assert.deepEqual([(await run.prompts()).length, await toldOf(run), (await run.checkpoint()).counters.edgeUses], [1, told, {}]);
    });
  }
}

// A session's saved details without what only a pass or a judgement has.
const plainEnd = ({ own }: ReviewResult): OwnResultDetails => {
  const { files: _files, changes_requested: _changes, ...plain } = own!;
  return plain;
};
const A_JUDGEMENT = 'a judgement';
// Another end in the place of a session's answer. Each reads as a result, but no session of the step
// ends so: only one of a step with findings: fail judges.
const SUBSTITUTES: Record<string, (saved: ReviewResult) => Partial<ReviewResult>> = {
  [A_JUDGEMENT]: ({ own }) => ({ status: 'fail', own: { ...own!, error: 'It asks for 1 change.', changes_requested: 1 } }),
  'a person\'s answer': (saved) => ({ own: { ...plainEnd(saved), answer: saved.status === 'pass' ? 'yes' : 'no' } }),
  'the end of a command': (saved) => ({ own: { ...plainEnd(saved), exit_code: saved.status === 'pass' ? 0 : 3 } }),
  'a command without an exit code': (saved) => ({ status: 'fail', findings: [], own: { ...plainEnd(saved), error: 'It was cut off.', exit_code: null, routable: false } }),
  'an answer that nothing may follow': (saved) => { const { files: _files, ...own } = saved.own!; return { own: { ...own, routable: false } }; },
};
for (const [kind, answer, more] of [['a pass', ANSWER, `, findings: comments${OUTPUTS}`], [A_JUDGEMENT, JUDGED, `${JUDGE}${OUTPUTS}`], ['a pass without files', ANSWER, '']] as const) {
  const names = Object.keys(SUBSTITUTES).filter((name) => name !== kind);
  // A binding takes no result that nothing may follow.
  const bindable = names.filter((name) => [A_JUDGEMENT, 'a person\'s answer', 'the end of a command'].includes(name));
  for (const [cut, name] of [...names.map((each) => ['saved', each] as const), ...bindable.map((each) => ['bound', each] as const)]) {
    readers(`${name} in the place of ${kind} at the point ${cut} stops the job, without a session and without an edge`, [probing(answer)], {
      cut, steps: [skill('draw', more), skill('tell')], edge: failEdge('again', 'draw', 'tell'),
    }, async (run) => {
      await run.cut();
      await run.kill();
      const [saved] = await savedEnds(run);
      const told = await toldOf(run);
      const was = parseResult(saved!.result)!;
      const text = JSON.stringify({ ...was, ...SUBSTITUTES[name]!(was) });
      assert.ok(parseResult(JSON.parse(text)), 'it reads as a result');
      await writeFile(saved!.path, text);
      if (cut === 'bound') {
        // The binding names these very bytes, so only their form is wrong.
        const checkpoint = await run.checkpoint();
        const attempt = checkpoint.attempts[checkpoint.position.attempt!]!;
        attempt.resultRef = { ...attempt.resultRef!, sha256: createHash('sha256').update(text).digest('hex') };
        delete attempt.judged;
        if (name === A_JUDGEMENT) {
          attempt.judged = true;
        }
        await writeFile(join(run.dir, CHECKPOINT_FILE),JSON.stringify(parseCheckpoint(checkpoint)));
      }
      await run.pickUp();
      assert.deepEqual(await run.stop(), { code: 'workflow_recovery_invalid', message: 'Workflow recovery data is missing or invalid.' });
      assert.deepEqual([(await run.prompts()).length, await toldOf(run), (await run.checkpoint()).counters.edgeUses], [1, told, {}]);
    });
  }
}

// A step that names no files is held to the same.
for (const cut of ['saved', 'told', 'bound', 'settled', 'decided'] as const) {
  readers(`the unreadable answer of a step without files at the point ${cut} stops the job, without a session and without an edge`, [ANSWER], { cut }, async (run) => {
    await run.cut();
    await run.kill();
    const [saved] = await savedEnds(run);
    const told = await toldOf(run);
    await writeFile(saved!.path, '{');
    await run.pickUp();
    assert.equal((await run.stop()).code, 'workflow_recovery_invalid');
    assert.deepEqual([(await run.prompts()).length, await toldOf(run)], [1, told]);
  });
}

readers('a revisit of a writer that fails cannot hand on the files of the earlier pass', [probing(ANSWER), probing(FAIL), probing(ANSWER, [LOOK_INPUTS])], {
  steps: [skill('draw', OUTPUTS), command('again', 'test -f "$SF_FILES/draw/route.txt" && exit 3; exit 4'), skill('read')],
  edge: `${failEdge('back', 'again', 'draw', ', cap: 1')}, ${failEdge('forward', 'draw', 'read')}`,
}, async (run) => {
  await completed(run, ['draw', 'again', 'draw', 'read']);
  assert.deepEqual(await codesOf(run), [['draw', undefined], ['again', 3], ['draw', undefined], ['read', undefined]]);
  assert.deepEqual(await filesTold(run), [['draw', OUTPUT_NAMES], ['again', undefined], ['draw', undefined], ['read', undefined]]);
  assert.equal((await callsOf(run)).at(-1)?.output, '');
  const draw = earlierIn((await run.prompts()).at(-1)).find(({ step }) => step === 'draw');
  assert.deepEqual([draw?.status, draw?.files], ['fail', undefined]);
  assert.ok(await keptFiles(run), 'the history keeps the old files');
});

// The names of 16 such steps are longer than the list of the earlier steps may be.
const LONG_NAMES = Array.from({ length: 20 }, (_, index) => `${index + 10}-${'n'.repeat(180)}`);
const MANY = Array.from({ length: 16 }, (_, index) => `s${index}`);
readers('a skill opens the copy of a file whose step was left out of the list for room', [probing(ANSWER, [readInput(`s0/${LONG_NAMES[0]}`)])], {
  steps: [...MANY.map((id) => command(id, `cd "$SF_OUT"; for at in $(seq 10 29); do printf ${id} > "$at-${'n'.repeat(180)}"; done`, `, files: [${LONG_NAMES.join(', ')}]`)), skill('read')],
}, async (run) => {
  await completed(run, [...MANY, 'read']);
  const [prompt] = await run.prompts();
  const listed = earlierIn(prompt).map(({ step }) => step);
  assert.deepEqual([listed.includes('s0'), listed.includes('s15')], [false, true]);
  assert.match(prompt!, /An entry can be left out there for room, but its files are in the folder all the same\./);
  assert.equal((await callsOf(run))[0]?.output, 's0');
});
