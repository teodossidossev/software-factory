// The steps of a workspace's own workflow that Codex reads.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { scratchKey, scratchRoot } from '../src/agent-scratch.js';
import { frozenCodexConfig } from '../src/execution/agent-runs.js';
import { STEP_AUTH_INSTRUCTION } from '../src/execution/workflow-agent-launch.js';
import { bwrapLog, codexLog } from './support/harness.js';
import {
  ANSWER, APP, backEdge, command, completed, earlierIn, eventually, failEdge, FIRST_TITLE, GOOD, heldSandbox, JUDGE, JUDGED, judgementsOf, marksOf, NEW_TITLE, readers, savedEnds, skill, SUMMARY,
  TICKET, waiting, type World,
} from './support/own-workflow.js';

// Codex reads a step. What the fake tells of its usage by itself is TOLD, which counts as 1,100 tokens.
const codex = (id: string, more = '', skills = 'code-review'): string => `{id: ${id}, executor: codex, action: skill, skills: [${skills}]${more}}`;
const TOLD = { input: 1000, cached_input: 200, output: 100 };
const FINDS = { output: ANSWER.output };
const FINDS_GOOD = { output: GOOD.output };
const ASKS_CHANGE = { output: JUDGED.output };
const codexReadings = async (run: World) => (existsSync(join(run.env.home, 'fake-codex.log')) ? codexLog(run.env) : []);
const usageOf = async (run: World) => (await run.checkpoint()).usage;
// What the events and the results of the job say of Codex, in order.
const codexToldOf = async (run: World): Promise<unknown[]> => (await run.events('own_step')).map(({ step, executor, tokens }) => [step, executor, tokens]);
const metricsIn = async (run: World) => (await savedEnds(run)).map(({ result }) => result.metrics as Record<string, unknown>);
const CLAUDE_TOOLS = 'Your tools are Read, Grep and Glob; nothing else is available.';
const offline = (worktree: string): string[] => [
  'approval_policy="never"', 'web_search="disabled"', 'features.apps=false', 'features.plugins=false', 'features.skill_mcp_dependency_install=false', 'features.multi_agent=false', 'features.multi_agent_v2=false',
  'project_root_markers=[]', `projects={"${worktree}"={trust_level="untrusted"}}`,
].flatMap((setting) => ['-c', setting]);

readers('Codex reads a step of a workflow of its own: the inputs of Claude\'s reader, its own tools sentence, nothing to write and no network', [ANSWER], {
  codex: [FINDS], quote: CLAUDE_TOOLS,
  steps: [command('route', 'printf north > "$SF_OUT/start.txt"', ', files: [start.txt]'), codex('look', '', 'grilling'), skill('tell')],
}, async (run, started) => {
  await completed(run, ['route', 'look', 'tell']);
  const [reading, ...more] = await codexReadings(run);
  assert.deepEqual([more, reading!.cwd], [[], started.worktree]);
  const lines = reading!.prompt.split('\n');
  assert.equal(lines[1], "The current directory is the job's worktree. You work read-only and have no network: you may run read-only commands (`rg`, `git log`, `git show`, reading files) in this directory and in the folder of the earlier files named below. Read nothing else, and no credentials (`.env*` files, keys, `~/.ssh`, `~/.config`).");
  // The Task and the skill keep the sentence that they quote.
  assert.equal(lines.filter((line) => line.includes(CLAUDE_TOOLS)).length, 2);
  assert.ok(reading!.prompt.includes('<skill name="grilling">') && reading!.prompt.includes(`# S-1: ${FIRST_TITLE}`), reading!.prompt);
  assert.match(reading!.prompt, /Where the method says to run a command or to read a diff, read the files instead\./);
  assert.deepEqual(earlierIn(reading!.prompt).map(({ step, files }) => [step, files]), [['route', [{ path: 'start.txt', bytes: 5 }]]]);
  assert.deepEqual(reading!.images.map(({ sha256 }) => sha256), [createHash('sha256').update(await readFile(join(run.repo, '.software-factory', TICKET, '1.png'))).digest('hex')]);
  const inputs = /are in the folder (\/\S+\/files), which you can only read/.exec(reading!.prompt)![1]!;
  assert.ok(reading!.env.includes('SF_FILES') && !reading!.env.includes('SF_OUT'), reading!.env.join(' '));
  // The sandbox around the session: the inputs and the worktree to read, and the state folder hidden.
  const [listing, session] = (await bwrapLog(run.env)).filter((each) => each.argv.includes(inputs));
  const { argv } = session!;
  // Codex lists its MCP servers in the same sandbox, which has no network then.
  const mountsAlone = (words: string[]): string[] => words.slice(0, words.indexOf('--'));
  assert.deepEqual(mountsAlone(listing!.argv), ['--unshare-net', ...mountsAlone(argv)]);
  const mounted = (path: string): string[] => argv.flatMap((word, at) => (word === path && argv[at - 1] === path ? [argv[at - 2]!] : []));
  assert.deepEqual([[...new Set(mounted(inputs))], [...new Set(mounted(started.worktree))]], [['--ro-bind'], ['--ro-bind']]);
  assert.ok(argv.some((word, at) => word === '--tmpfs' && argv[at + 1] === run.env.state), argv.join(' '));
  // Of the job's own folder it gets the private scratch with its config, and its picture to read.
  const picture = join(run.dir, 'attachments', '1.png');
  const scratch = join(scratchRoot(run.dir), scratchKey('last_review', 'look'));
  assert.deepEqual([...new Set(argv.filter((word) => word.startsWith(run.dir)))].toSorted(), [scratch, join(scratch, 'config', 'config.toml'), picture].toSorted());
  assert.deepEqual([...new Set(mounted(picture))], ['--ro-bind']);
  const settings = ['--ignore-rules', ...offline(started.worktree)];
  assert.deepEqual(reading!.argv.slice(0, 4 + settings.length), ['exec', ...settings, '--ephemeral', '--sandbox', 'read-only']);
  assert.equal(reading!.argv.some((arg) => arg.includes('mcp_servers')), false);
  // The step after it gets its answer. Codex told tokens and no dollars.
  assert.equal(earlierIn((await run.prompts())[0]).at(-1)?.summary, SUMMARY);
  assert.deepEqual(await codexToldOf(run), [['route', undefined, undefined], ['look', 'codex', TOLD], ['tell', undefined, undefined]]);
  const [, look] = await savedEnds(run);
  assert.deepEqual([look!.result.status, look!.result.own.error], ['pass', null]);
  const metrics = look!.result.metrics as Record<string, unknown>;
  assert.deepEqual([metrics.executor, metrics.cost_usd, metrics.tokens], ['codex', null, TOLD]);
  assert.deepEqual(await usageOf(run), { claude_usd: { total: 0.02, complete: true }, codex_tokens: { total: 1100, complete: true } });
  assert.equal(existsSync(dirname(inputs)), false, 'the private folder is gone');
});

// The model and the effort that Codex got, and those that the result records.
const chosenOf = async (run: World): Promise<unknown[]> => {
  const metrics = await metricsIn(run);
  return (await codexReadings(run)).map(({ argv }, index) => {
    const effort = argv.find((arg) => arg.startsWith('model_reasoning_effort='))?.slice('model_reasoning_effort='.length);
    return [argv.includes('--model') ? argv[argv.indexOf('--model') + 1] : undefined, effort, metrics[index]!.model, metrics[index]!.effort];
  });
};
const OWN_CONFIG = 'model = "config-model"\nmodel_reasoning_effort = "low"\n';
readers('a Codex step without a model or an effort takes the factory\'s Codex settings before those of Codex\'s own config, and one with them its own', [], {
  codex: [FINDS, FINDS], config: OWN_CONFIG, extra: { SF_CODEX_MODEL: 'factory-model', SF_CODEX_EFFORT: 'high' }, steps: [codex('look'), codex('again', ', model: step-model, effort: medium')],
}, async (run) => {
  await completed(run, ['look', 'again']);
  assert.deepEqual(await chosenOf(run), [['factory-model', 'high', 'factory-model', 'high'], ['step-model', 'medium', 'step-model', 'medium']]);
});
readers('what only Codex\'s own config names goes to the record, not to its command line', [], { codex: [FINDS], config: OWN_CONFIG, steps: [codex('look')] }, async (run) => {
  await completed(run, ['look']);
  assert.deepEqual(await chosenOf(run), [[undefined, undefined, 'config-model', 'low']]);
});

readers('each MCP server that Codex names is switched off by its name', [], { codex: [FINDS], servers: `echo '[{"name":"docs"},{"name":"my \\"wiki\\""}]'`, steps: [codex('look')] }, async (run) => {
  await completed(run, ['look']);
  const [reading] = await codexReadings(run);
  assert.ok(reading!.argv.includes('mcp_servers={"docs"={enabled=false},"my \\"wiki\\""={enabled=false}}'), reading!.argv.join(' '));
  assert.match(await readFile(join(run.env.home, 'mcp.log'), 'utf8'), /^mcp list --json /);
});

// Codex's own config, with and without one at the start, and the project's get a server after the list.
const LATE = '[mcp_servers.late]\nurl = "https://late.example"\n';
for (const [how, config, change] of [
  ['grows', OWN_CONFIG, `printf '${LATE.replaceAll('\n', '\\n')}' >> "$HOME/.codex/config.toml"`],
  ['is replaced', OWN_CONFIG, `printf '${LATE.replaceAll('\n', '\\n')}' > "$HOME/new.toml"; mv "$HOME/new.toml" "$HOME/.codex/config.toml"`],
  ['comes', undefined, `mkdir -p "$HOME/.codex"; printf '${LATE.replaceAll('\n', '\\n')}' > "$HOME/.codex/config.toml"`],
] as const) {
  readers(`a config of Codex that ${how} between the list of its MCP servers and the session changes nothing for the session`, [], {
    codex: [FINDS], ...(config === undefined ? {} : { config }), servers: `${change}; echo '[{"name":"docs"}]'`, steps: [codex('look')],
  }, async (run, started) => {
    await completed(run, ['look']);
    assert.ok((await readFile(join(run.env.home, '.codex', 'config.toml'), 'utf8')).endsWith(LATE), 'the config has the late server');
    const instructions = ['AGENTS.override.md', 'AGENTS.md'].map((name) => `${join(started.worktree, name)}\n`).join('');
    assert.deepEqual(await Promise.all(['seen-mcp', 'seen-exec'].map((name) => readFile(join(run.env.home, name), 'utf8'))), [`${instructions}${config ?? ''}`, `${instructions}${config ?? ''}`]);
    // Neither reads the config of the project, or of a folder above it.
    const [reading] = await codexReadings(run);
    const listed = await readFile(join(run.env.home, 'mcp.log'), 'utf8');
    for (const setting of offline(started.worktree)) {
      assert.deepEqual([reading!.argv.includes(setting), listed.includes(setting)], [true, true], setting);
    }
    // The copy goes with the session.
    const copies = (await bwrapLog(run.env)).slice(-2).map(({ argv }) => argv[argv.findLastIndex((word) => word.endsWith('/config/config.toml')) - 1]!);
    assert.deepEqual([copies[0] === copies[1], copies[0]!.startsWith(run.env.home), existsSync(dirname(copies[0]!))], [true, false, false]);
  });
}

test('the machine\'s own config of Codex is frozen with the user\'s; one that comes later is seen, and a config reached through a link is refused', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sf-frozen-config-'));
  try {
    const [home, system] = [join(root, 'codex'), join(root, 'system')];
    await mkdir(home);
    const freeze = () => frozenCodexConfig({ env: { CODEX_HOME: home } }, '/private', system);
    const none = await freeze();
    assert.deepEqual([none.mounts.length, none.mounts[2], await readFile(none.mounts[1]!, 'utf8'), none.current()], [3, '/private/config.toml', '', true]);
    await mkdir(system);
    assert.equal(none.current(), false, 'the machine has a config that the list did not see');
    await writeFile(join(system, 'requirements.toml'), 'rules');
    await writeFile(join(system, 'config.toml'), LATE);
    await writeFile(join(home, 'config.toml'), OWN_CONFIG);
    const both = await freeze();
    await writeFile(join(system, 'config.toml'), 'changed');
    await writeFile(join(system, 'managed_config.toml'), 'new');
    const [, user, , option, copy, target] = both.mounts;
    assert.deepEqual([option, target, both.current(), await readFile(user!, 'utf8'), (await readdir(copy!)).toSorted(), await readFile(join(copy!, 'config.toml'), 'utf8')], ['--ro-bind', system, true, OWN_CONFIG, ['config.toml', 'requirements.toml'], LATE]);
    await Promise.all([none.dispose(), both.dispose()]);
    assert.deepEqual([existsSync(user!), existsSync(copy!)], [false, false]);
    await rename(join(home, 'config.toml'), join(home, 'real.toml'));
    await symlink('real.toml', join(home, 'config.toml'));
    await assert.rejects(freeze(), { reason: 'mount_unsafe' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Codex was refused before it read: the job is held as for a sandbox that does not start, nothing is
// counted, no edge is followed, and the proof names the visit and the reader of the frozen workflow.
async function heldReading(run: World): Promise<void> {
  await heldSandbox(run);
  const { counters, position, results } = await run.checkpoint();
  assert.deepEqual([await codexReadings(run), await usageOf(run), counters.edgeUses, results], [[], { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, {}, {}]);
  const { step_id: step, attempt, executor } = JSON.parse(await readFile(join(run.dir, 'agent-refusals', (await readdir(join(run.dir, 'agent-refusals')))[0]!), 'utf8')) as Record<string, unknown>;
  assert.deepEqual([step, attempt, executor], ['look', position.attempt, { handler: 'skill', vendor: 'codex' }]);
}

// Until the test writes "listed" the list goes wrong in one of these ways. The last one is cut at the
// time limit of the step.
for (const [how, wrong, more = ''] of [
  ['fails', `echo '[{"name":"docs","env":{"KEY":"fake-server-key"}}]'; echo fake-server-key >&2; exit 1`], ['is no list', 'echo {}'], ['names no server', "echo '[{}]'"], ['is cut off', "echo '[{'"],
  ['does not come before the time limit of the step', 'exec sleep 60', ', timeout_ms: 3000'],
] as const) {
  readers(`where the list of the MCP servers ${how}, Codex is refused: the job is held without a result, usage or an edge, and Retry reads`, [], {
    codex: [FINDS, FINDS], servers: `if [ -e "$HOME/listed" ]; then echo '[]'; else ${wrong}; fi`, steps: [codex('look', more), codex('again')], edge: failEdge('repair', 'look', 'again'),
  }, async (run) => {
    await heldReading(run);
    const log = await readFile(join(run.dir, 'runner.log'), 'utf8');
    assert.match(log, /The own step did not start: the MCP servers of Codex could not be listed, so they could not be switched off\./);
    // The list can hold credentials.
    assert.doesNotMatch(log + await readFile(join(run.dir, 'events.jsonl'), 'utf8'), /fake-server-key/);
    await writeFile(join(run.env.home, 'listed'), '');
    await run.retry();
    await completed(run, ['look', 'again']);
    assert.deepEqual([(await codexReadings(run)).length, (await usageOf(run)).codex_tokens], [2, { total: 2200, complete: true }]);
  });
}

// The sandbox lets Codex list its servers and does not start for the session.
const ONLY_THE_LIST = 'case "$*" in *" mcp list "*) PATH="${PATH#*:}" exec bwrap "$@";; esac; ';
for (const [how, refusing, more] of [['refuses', '', ''], ['has not started at the time limit of', 'exec sleep 60; ', ', timeout_ms: 3000']] as const) {
  readers(`a sandbox that ${how} the session after the list of the MCP servers holds the job too, and Retry reads`, [], {
    refusing: `${ONLY_THE_LIST}${refusing}`, codex: [FINDS, FINDS], steps: [codex('look', more), codex('again')], edge: failEdge('repair', 'look', 'again'),
  }, async (run) => {
    await heldReading(run);
    assert.equal((await readFile(join(run.env.home, 'mcp.log'), 'utf8')).trim().split('\n').length, 1);
    await unlink(join(run.env.home, 'refuse'));
    await run.retry();
    await completed(run, ['look', 'again']);
    assert.equal((await codexReadings(run)).length, 2);
  });
}

readers('Pause while Codex lists its MCP servers starts no session, and Resume reads', [], { codex: [FINDS], servers: 'echo > "$HOME/listing"; [ -e "$HOME/listed" ] || exec sleep 60; echo "[]"', steps: [codex('look')] }, async (run) => {
  await eventually(() => existsSync(join(run.env.home, 'listing')), Boolean);
  assert.equal((await run.pause()).state, 'paused');
  assert.deepEqual([await codexReadings(run), (await run.checkpoint()).results.look], [[], undefined]);
  await writeFile(join(run.env.home, 'listed'), '');
  await run.resume();
  await completed(run, ['look']);
  assert.equal((await codexReadings(run)).length, 1);
});

// The tests set SF_TUNNEL to off, so the word is redacted wherever it stands.
for (const [how, extra, reason] of [['SF_GATE=off', { SF_GATE: 'off' }, 'SF_GATE=[redacted:SF_TUNNEL]'], ['no executable', { SF_CODEX: '/nowhere/codex' }, 'SF_CODEX /nowhere/codex is not an executable file']] as const) {
  readers(`${how}: the Codex step fails with that reason, nothing starts, and its failure edge is followed`, [ANSWER], { codex: [], extra, steps: [codex('look'), skill('tell')], edge: failEdge('repair', 'look', 'tell') }, async (run) => {
    await completed(run, ['look', 'tell']);
    assert.deepEqual((await run.events('own_step')).map(({ step, error }) => [step, error]), [['look', `The session could not start: Codex is not available (${reason}).`], ['tell', undefined]]);
    assert.deepEqual([await codexReadings(run), (await run.checkpoint()).results.look?.status], [[], 'fail']);
  });
}

readers('a sandbox that refuses Codex holds the job, with no result, no usage and no edge, and Retry reads', [], { refusing: '', codex: [FINDS, FINDS], steps: [codex('look'), codex('again')], edge: failEdge('repair', 'look', 'again') }, async (run) => {
  await heldReading(run);
  await unlink(join(run.env.home, 'refuse'));
  await run.retry();
  await completed(run, ['look', 'again']);
  assert.equal((await codexReadings(run)).length, 2);
});

// Whatever ends a session that had started. The last one is cut at its time limit and told nothing.
readers('each Codex session that started and failed counts what it told and follows the failure edge', [ANSWER], {
  codex: [{ ...FINDS, exitCode: 3 }, { noOutput: true }, { invalid: true, usage: { input_tokens: 700, cached_input_tokens: 0, output_tokens: 0 } }, { ...FINDS, usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 }, exitCode: 3 }, { delayMs: 60_000 }],
  steps: [codex('ends'), codex('silent'), codex('broken'), codex('unmeasured'), codex('late', ', timeout_ms: 3000'), skill('tell')],
  edge: [failEdge('one', 'ends', 'silent'), failEdge('two', 'silent', 'broken'), failEdge('three', 'broken', 'unmeasured'), failEdge('four', 'unmeasured', 'late'), failEdge('five', 'late', 'tell')].join(', '),
}, async (run) => {
  await completed(run, ['ends', 'silent', 'broken', 'unmeasured', 'late', 'tell']);
  const only = { input: 700, cached_input: 0, output: 0 };
  assert.deepEqual(await codexToldOf(run), [['ends', 'codex', TOLD], ['silent', 'codex', TOLD], ['broken', 'codex', only], ['unmeasured', 'codex', undefined], ['late', 'codex', undefined], ['tell', undefined, undefined]]);
  assert.deepEqual((await metricsIn(run)).map(({ tokens }) => tokens).slice(0, 5), [TOLD, TOLD, only, null, null]);
  const events = await run.events('own_step');
  assert.deepEqual([events[4]!.error, events[4]!.timed_out], ['It reached its time limit of 3 seconds.', true]);
  assert.deepEqual((await usageOf(run)).codex_tokens, { total: 1100 + 1100 + 700, complete: false });
});

readers('a Codex step that fails without a failure edge stops the job, and Retry reads again', [], { codex: [{ ...FINDS, exitCode: 3 }, FINDS], steps: [codex('look')] }, async (run) => {
  const { code, message } = await run.stop();
  assert.equal(code, 'own_step_failed');
  assert.match(message, /^The step look failed\. .*Run sf retry to run it again\.$/s);
  await run.retry();
  await completed(run, ['look', 'look']);
  assert.deepEqual(await usageOf(run), { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 2200, complete: true } });
});

for (const cut of [undefined, 'judged'] as const) {
  readers(cut === undefined ? 'a judgement by Codex sends the writer back with its comments' : 'a pickup follows and counts a saved judgement by Codex once', [ANSWER, ANSWER], {
    codex: [ASKS_CHANGE, FINDS_GOOD], steps: [skill('first'), codex('second', JUDGE)], edge: backEdge('revise', 'fail', 1), ...(cut === undefined ? {} : { cut }),
  }, async (run) => {
    if (cut !== undefined) {
      await run.cut();
      await run.kill();
      await run.pickUp();
    }
    await completed(run, ['first', 'second', 'first', 'second']);
    assert.match((await codexReadings(run))[0]!.prompt, /A comment of the kind change fails this step/);
    const back = earlierIn((await run.prompts())[1]).at(-1)!;
    assert.deepEqual([back.step, back.status, back.error, back.summary], ['second', 'fail', 'It asks for 1 change.', JUDGED.output.summary]);
    const { counters, usage } = await run.checkpoint();
    assert.deepEqual([counters.edgeUses[0], usage.codex_tokens, await marksOf(run)], [1, { total: 2200, complete: true }, [false, true, false, false]]);
    assert.deepEqual((await judgementsOf(run)).map(({ step, changes_requested, executor, tokens }) => [step, changes_requested, executor, tokens]), [['second', 1, 'codex', TOLD]]);
  });
}

readers('an expired sign-in of Codex stops the step, and Retry reads', [], { codex: [{ error: 'unexpected status 401 Unauthorized', noOutput: true, exitCode: 1 }, FINDS], steps: [codex('look')] }, async (run) => {
  assert.deepEqual(await run.stop(), { code: 'workflow_auth_refresh_required', message: STEP_AUTH_INSTRUCTION });
  await run.retry();
  await completed(run, ['look']);
  assert.deepEqual((await codexReadings(run)).length, 2);
});

readers('a usage limit of Codex parks the step, and Resume reads the changed Task', [], { codex: [{ error: "You've hit your usage limit. Try again in 40 minutes.", noOutput: true, exitCode: 1 }, FINDS], steps: [codex('look')] }, async (run) => {
  const { limit, paused } = await run.state('waiting_limit');
  assert.deepEqual([limit?.provider, typeof limit?.resets_at, paused?.step], ['codex', 'string', 'workflow_step']);
  await run.retitle();
  await run.resume();
  await completed(run, ['look']);
  assert.deepEqual((await codexReadings(run)).map(({ prompt }) => prompt.includes(NEW_TITLE)), [false, true]);
  assert.deepEqual((await usageOf(run)).codex_tokens, { total: 2200, complete: true });
});

for (const end of ['Pause', 'Abort'] as const) {
  readers(`${end} cuts a Codex session, whose answer decides nothing`, [], { codex: [waiting(ASKS_CHANGE), FINDS_GOOD], steps: [codex('look', JUDGE)] }, async (run) => {
    await eventually(() => existsSync(join(run.env.home, 'reading')), Boolean);
    await (end === 'Pause' ? run.pause() : run.execution.abort(APP, TICKET, true));
    const { results } = await run.checkpoint();
    assert.deepEqual([results.look, await judgementsOf(run), await marksOf(run)], [undefined, [], [false]]);
    assert.deepEqual((await usageOf(run)).codex_tokens, { total: 0, complete: false });
    if (end === 'Pause') {
      await run.resume();
      await completed(run, ['look']);
      assert.deepEqual((await usageOf(run)).codex_tokens, { total: 1100, complete: false });
    }
  });
}

// The answer is saved, and Codex is switched off and its model changed before the next runner. The
// pickup follows the answer of the visit, tells it once and counts its tokens once.
for (const cut of ['linked', 'saved', 'told', 'bound', 'settled', 'over'] as const) {
  readers(`a runner killed at the point ${cut} of a Codex step, and other settings: the saved answer is followed and counted once`, [], { codex: [FINDS], extra: { SF_CODEX_MODEL: 'first-model' }, cut, steps: [codex('first')] }, async (run) => {
    await run.cut();
    await run.kill();
    Object.assign(run.settings, { SF_GATE: 'off', SF_CODEX_MODEL: 'other-model' });
    await run.pickUp();
    await completed(run, ['first']);
    assert.equal((await codexReadings(run)).length, 1);
    const [{ attempt, comments, ts: _ts, ...told }, ...more] = await run.events('own_step') as [Record<string, unknown>];
    assert.deepEqual([more, attempt, comments], [[], Object.values((await run.checkpoint()).attempts)[0]!.adapterAttempt, 1]);
    assert.deepEqual([told.executor, told.tokens, told.summary], ['codex', TOLD, SUMMARY]);
    assert.deepEqual((await metricsIn(run)).map(({ model, tokens }) => [model, tokens]), [['first-model', TOLD]]);
    assert.deepEqual(await usageOf(run), { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 1100, complete: true } });
  });
}

readers('a runner killed before the answer of Codex was saved: its usage is unknown, and the step reads again with the settings of that start', [], { codex: [FINDS, FINDS], cut: 'writing', steps: [codex('look')] }, async (run) => {
  await run.cut();
  await run.kill();
  Object.assign(run.settings, { SF_CODEX_MODEL: 'other-model' });
  await run.pickUp();
  await completed(run, ['look']);
  assert.deepEqual([(await codexReadings(run)).length, (await metricsIn(run)).at(-1)?.model], [2, 'other-model']);
  assert.deepEqual((await usageOf(run)).codex_tokens, { total: 1100, complete: false });
});

readers('the workflow\'s limit of Codex tokens stops the job after a reading, and the gate\'s own ceiling does not', [], { codex: [FINDS, FINDS], extra: { SF_GATE_MAX_TOKENS: '10' }, tokens: 1500, steps: [codex('look'), codex('again'), codex('more')] }, async (run) => {
  assert.equal((await run.stop()).code, 'workflow_cost_cap');
  assert.deepEqual([(await codexReadings(run)).length, (await usageOf(run)).codex_tokens], [2, { total: 2200, complete: true }]);
});
