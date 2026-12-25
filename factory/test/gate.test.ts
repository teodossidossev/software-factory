// End-to-end tests of the Codex gate before Clean (SF-039) with the real sf serve, the fake Claude
// (its --json-schema runs are the Claude reviews, clean after reviewScript(env, [])) and the fake Codex
// (test/support/fake-codex.ts, scripted by $HOME/fake-codex.json), both in a joint round: a clean
// round runs Clean, a fix goes through Claude and the gate again, the argv, prompt and environment of the call, the round
// limit, the token ceiling, failures, abort and serve restart during a gate, the gate off, and the
// strict schema.
// The round limit, the token ceiling, failures, abort and serve restart during a gate, the gate
// off, sf accept and runGate on its own are test/gate-limits.test.ts's (SF-152: one file ran near
// run-tests' per-file limit).
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { gateFullPaths, loadConfig, sensitivePaths } from '../src/config.js';
import type { FactoryError } from '../src/errors.js';
import { guardedCommand } from '../src/execution/workflow-agent-launch.js';
import { codexModelUpgrade, codexRunSettings, GATE_OUTPUT_FILE, GATE_SCHEMA, gateArgs, type GateOptions, runGate } from '../src/gate.js';
import { type GateSandbox, SANDBOX_RESTARTS, type SandboxRestart } from '../src/sandbox-restart.js';
import { WITHHELD } from '../src/redact.js';
import { JobStore } from '../src/jobs.js';
import { mrNotes } from '../src/mr-notes.js';
import { writeTask } from '../src/task-file.js';
import { fetchRaw } from './support/dashboard-client.js';
import { bwrapLog, call, codexLog, codexScript, FAKE, fakeCodex, fakeLog, git, newEnv, newRepo, ownReviewMethod, putRules, putTask, reviewLog, reviewScript, runCli, script, serve, stop, task, temp, waitFor, wholeFlow } from './support/harness.js';
import { byRound, CLAUDE_CLEAN, eventsOf, exists, FIX_SECTION, GATE_CLEAN, GATE_FIX, gateEnv, iterationDir, mrText, option, taskFile, until, withoutTime, worktreeOf } from './support/gate.js';

wholeFlow();

// The run settings of a gate with no override and no config.toml (SF-350).
const UNKNOWN_SETTINGS = { model: null, model_source: 'unknown', reasoning_effort: null, reasoning_effort_source: 'unknown' } as const;

test('codexRunSettings (SF-350): each setting from its override, else the selected profile of config.toml, else its top level, else unknown', async () => {
  const home = join(temp, 'codex-run-settings');
  await mkdir(home, { recursive: true });
  const config = (text: string): Promise<void> => writeFile(join(home, 'config.toml'), text);
  const of = (overrides: { model?: string; effort?: string } = {}): Promise<unknown> => codexRunSettings(overrides, { CODEX_HOME: home });
  const settings = (model: string | null, modelSource: string, effort: string | null, effortSource: string): unknown =>
    ({ model, model_source: modelSource, reasoning_effort: effort, reasoning_effort_source: effortSource });
  // No config.toml: unknown; the overrides win on their own.
  assert.deepEqual(await of(), UNKNOWN_SETTINGS);
  assert.deepEqual(await of({ model: 'm', effort: 'high' }), settings('m', 'env', 'high', 'env'));
  // The top level, with comments and both kinds of quotes; each override independently; any
  // nonblank effort, minimal included.
  await config('# Codex\nmodel = "gpt-5.4" # the default\nmodel_reasoning_effort = \'minimal\'\n');
  assert.deepEqual(await of(), settings('gpt-5.4', 'config', 'minimal', 'config'));
  assert.deepEqual(await of({ model: 'fake-gpt' }), settings('fake-gpt', 'env', 'minimal', 'config'));
  assert.deepEqual(await of({ effort: 'xhigh' }), settings('gpt-5.4', 'config', 'xhigh', 'env'));
  // Absent, blank or not a string: unknown.
  for (const text of ['approval_policy = "never"\n', 'model = "  "\nmodel_reasoning_effort = 3\n', 'model = ["gpt-5.4"]\nmodel_reasoning_effort = { level = "high" }\n', '[model]\nname = "gpt-5.4"\n']) {
    await config(text);
    assert.deepEqual(await of(), UNKNOWN_SETTINGS, text);
  }
  // Nested keys, other tables, array tables and the text of strings are not the top level's.
  await config([
    'notify = ["model = \\"no\\"", "# not a comment"]',
    'instructions = """',
    '[profiles.x]',
    'model = "inside a string"',
    '"""',
    'tools.model = "nested"',
    'model = "gpt-6.1-terra#1" # a comment: model = "no"',
    '[mcp_servers.docs]',
    'model = "a server\'s"',
    '[[skills]]',
    'model_reasoning_effort = "an array table\'s"',
  ].join('\n'));
  assert.deepEqual(await of(), settings('gpt-6.1-terra#1', 'config', null, 'unknown'));
  // Multi-line strings opened in an array, after another string or on a line of their own (an
  // escaped quote does not close one): their lines are text, and the scan resumes after them.
  await config([
    'model = "real"',
    'instructions = ["""',
    'model = "example"',
    '""", \'\'\'',
    'model_reasoning_effort = "example"',
    '\'\'\']',
    'prompts = [',
    '  """',
    'model = "example"',
    '  \\"""',
    'model = "example"',
    '  """, "one line", # """',
    ']',
    'model_reasoning_effort = "high"',
  ].join('\n'));
  assert.deepEqual(await of(), settings('real', 'config', 'high', 'config'));
  // A selected profile: its keys win, a key it lacks falls back to the top level; its nested
  // tables and the other profiles do not count.
  await config([
    'profile = "terra"', 'model = "gpt-5.4"', 'model_reasoning_effort = "medium"',
    '[profiles.terra]', 'model = "gpt-6.1-terra"',
    '[profiles.terra.extra]', 'model_reasoning_effort = "nested"',
    '[profiles.other]', 'model_reasoning_effort = "high"',
  ].join('\n'));
  assert.deepEqual(await of(), settings('gpt-6.1-terra', 'config:terra', 'medium', 'config'));
  assert.deepEqual(await of({ model: 'm' }), settings('m', 'env', 'medium', 'config'));
  // A quoted profile name in its header, spaces and a comment around it.
  await config('profile = \'team.a\'\nmodel = "gpt-5.4"\n[ profiles . "team.a" ] # the team\'s\nmodel_reasoning_effort = "low"\n');
  assert.deepEqual(await of(), settings('gpt-5.4', 'config', 'low', 'config:team.a'));
  // A blank value in the profile is unknown, not the top level's.
  await config('profile = "p"\nmodel = "gpt-5.4"\n[profiles.p]\nmodel = ""\n');
  assert.deepEqual(await of(), settings(null, 'unknown', null, 'unknown'));
  // An invalid selector or a missing selected table (an [[array]] entry or a value is none): both
  // unknown, the overrides still theirs.
  for (const text of [
    'profile = "gone"\nmodel = "gpt-5.4"\nmodel_reasoning_effort = "low"\n', 'profile = 7\nmodel = "gpt-5.4"\n', 'profile = " "\nmodel = "gpt-5.4"\n',
    'profile = "p"\nmodel = "gpt-5.4"\nprofiles.p = "not a table"\n', 'profile = "p"\nmodel = "gpt-5.4"\n[[profiles.p]]\nmodel = "x"\n',
  ]) {
    await config(text);
    assert.deepEqual(await of(), UNKNOWN_SETTINGS, text);
    assert.deepEqual(await of({ effort: 'low' }), settings(null, 'unknown', 'low', 'env'), text);
  }
  // A file that is not TOML is Codex's to refuse: the reader gives a value or unknown, and never throws.
  for (const text of ['model = "gpt-5.4\n', '[profiles\nmodel = "a\\e"\n', 'model = "\\uD800"\n', 'instructions = """\n[x]\n', '\0\r\n"""\'\'\'[[[', 'model = "a"\nmodel = "b"\n']) {
    await config(text);
    const { model, reasoning_effort: effort } = await of() as { model: unknown; reasoning_effort: unknown };
    assert.ok((model === null || typeof model === 'string') && (effort === null || typeof effort === 'string'), text);
  }
  // A config.toml that cannot be read: both unknown.
  await rm(join(home, 'config.toml'));
  await mkdir(join(home, 'config.toml'));
  assert.deepEqual(await of(), UNKNOWN_SETTINGS);
  // An empty CODEX_HOME: $HOME/.codex, as the launched Codex finds it.
  const user = join(temp, 'codex-run-settings-home');
  await mkdir(join(user, '.codex'), { recursive: true });
  await writeFile(join(user, '.codex', 'config.toml'), 'model = "home-model"\n');
  assert.deepEqual(await codexRunSettings({}, { CODEX_HOME: '', HOME: user }), settings('home-model', 'config', null, 'unknown'));
});

test('codexModelUpgrade (SF-350): the upgrade models_cache.json lists for the model; silence for another slug\'s upgrade, an unknown model or a missing or malformed cache', async () => {
  const home = join(temp, 'codex-upgrade');
  await mkdir(home, { recursive: true });
  const env = { CODEX_HOME: home };
  const cache = (text: string): Promise<void> => writeFile(join(home, 'models_cache.json'), text);
  assert.equal(await codexModelUpgrade('gpt-5.4', env), undefined);
  await cache(JSON.stringify({
    fetched_at: '2026-12-08T09:00:00Z',
    models: [{ slug: 'gpt-5.3-codex', upgrade: { model: 'gpt-5.4' } }, { slug: 'gpt-5.4', upgrade: { model: 'gpt-6.1-terra', migration_markdown: 'Try it.' } }, { slug: 'gpt-6.1-terra', upgrade: null }],
  }));
  assert.equal(await codexModelUpgrade('gpt-5.4', env), 'gpt-6.1-terra');
  // An upgrade listed for another slug only; no entry; an unknown model.
  assert.equal(await codexModelUpgrade('gpt-6.1-terra', env), undefined);
  assert.equal(await codexModelUpgrade('o3', env), undefined);
  assert.equal(await codexModelUpgrade(null, env), undefined);
  for (const text of [
    '{not json', 'null', '[]', JSON.stringify({ models: {} }), JSON.stringify({ models: [null, 1, { slug: 'gpt-5.4', upgrade: 'gpt-6.1-terra' }] }),
    JSON.stringify({ models: [{ slug: 'gpt-5.4', upgrade: { model: '' } }] }), JSON.stringify({ models: [{ slug: 'gpt-5.4', upgrade: { model: 'gpt-5.4' } }] }),
    JSON.stringify({ models: [{ slug: 'gpt-5.4', upgrade: { model: 'two words' } }] }),
  ]) {
    await cache(text);
    assert.equal(await codexModelUpgrade('gpt-5.4', env), undefined, text);
  }
  await rm(join(home, 'models_cache.json'));
  await mkdir(join(home, 'models_cache.json'));
  assert.equal(await codexModelUpgrade('gpt-5.4', env), undefined);
});

test('SF-350: without overrides the gate\'s argv is unchanged and gate.json keeps the model and effort config.toml gave as the attempt started; a later attempt, a failed run and sf info read the changed config', async () => {
  const env = await newEnv('gate-settings', gateEnv());
  const repo = await newRepo(env, 'gate-settings-repo', false);
  const configFile = join(env.home, '.codex', 'config.toml');
  await mkdir(join(env.home, '.codex'), { recursive: true });
  await writeFile(configFile, 'model = "gpt-5.4"\nmodel_reasoning_effort = "medium"\n');
  await putTask(env, repo, 'G-30', 'Greet the reader');
  await putTask(env, repo, 'G-31', 'Greet the writer');
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' },
    { write: { 'README.md': 'hello reader\n' }, text: 'Report of iteration 2\n\n| R1 | fixed | The reader is greeted. |' },
    { write: { '.software-factory/G-30.mr.md': mrText('feat(G-30): Greet the reader') }, text: 'prepared' },
    { write: { 'WRITER.md': 'hello writer\n' }, text: 'Report of iteration 1' },
  ]);
  await reviewScript(env, []);
  await codexScript(env, [{ output: GATE_FIX, startFile: 'gate-1-started', waitFile: 'config-changed' }, { output: GATE_CLEAN }, { error: 'Codex broke.' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'G-30' });
    // The config changes while the first attempt runs: its record keeps what it started with.
    await until('the first gate run', () => exists(join(env.home, 'gate-1-started')));
    await writeFile(configFile, 'profile = "terra"\nmodel = "gpt-5.4"\nmodel_reasoning_effort = "medium"\n\n[profiles.terra]\nmodel = "gpt-6.1-terra"\n');
    await writeFile(join(env.home, 'config-changed'), '');
    await waitFor(served, 'G-30', 'ready_for_human_review', 2);
    const runs = await codexLog(env);
    assert.equal(runs.length, 2);
    for (const run of runs) {
      assert.equal(option(run.argv, 'model'), undefined);
      assert.ok(!run.argv.some((arg) => arg.startsWith('model_reasoning_effort')), run.argv.join(' '));
    }
    const jobs = new JobStore(env.state);
    const settingsOf = async (ticket: string, iteration: number): Promise<unknown> => {
      const record = (await jobs.readGate('app', ticket, iteration))!;
      return { model: record.model, model_source: record.model_source, reasoning_effort: record.reasoning_effort, reasoning_effort_source: record.reasoning_effort_source };
    };
    assert.deepEqual(await settingsOf('G-30', 1), { model: 'gpt-5.4', model_source: 'config', reasoning_effort: 'medium', reasoning_effort_source: 'config' });
    assert.deepEqual(await settingsOf('G-30', 2), { model: 'gpt-6.1-terra', model_source: 'config:terra', reasoning_effort: 'medium', reasoning_effort_source: 'config' });
    // A failed run keeps its settings beside its error.
    await call(served, 'start', { workspace: 'app', ticket: 'G-31' });
    const failed = await waitFor(served, 'G-31', 'needs_human', 1);
    assert.equal(failed.error.code, 'gate_failed');
    const record = await jobs.readGate('app', 'G-31', 1);
    assert.ok(record !== undefined && 'error' in record, JSON.stringify(record));
    assert.deepEqual(await settingsOf('G-31', 1), { model: 'gpt-6.1-terra', model_source: 'config:terra', reasoning_effort: 'medium', reasoning_effort_source: 'config' });
    assert.match((await runCli(env, ['info'])).stdout, /^gate {10}codex codex-cli 0\.0\.0-fake \(.*\), model gpt-6\.1-terra \(Codex config profile terra\)$/m);
    await writeFile(configFile, 'model = "gpt-5.4"\n');
    assert.match((await runCli(env, ['info'])).stdout, /^gate {10}codex .*, model gpt-5\.4 \(Codex config\)$/m);
    assert.match((await runCli({ ...env, extra: { ...env.extra, SF_CODEX_MODEL: 'fake-gpt' } }, ['info'])).stdout, /^gate {10}codex .*, model fake-gpt \(SF_CODEX_MODEL\)$/m);
  } finally {
    await stop(served);
  }
});

test('the strict schema: no $schema, every object has additionalProperties false and every property required', () => {
  assert.equal('$schema' in GATE_SCHEMA, false);
  const objects: Array<Record<string, unknown>> = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(walk);
    } else if (node !== null && typeof node === 'object') {
      const record = node as Record<string, unknown>;
      if (record.type === 'object') {
        objects.push(record);
      }
      Object.values(record).forEach(walk);
    }
  };
  walk(GATE_SCHEMA);
  // The verdict and its items.
  assert.equal(objects.length, 2);
  for (const object of objects) {
    assert.equal(object.additionalProperties, false);
    assert.deepEqual(object.required, Object.keys(object.properties as object));
  }
  assert.deepEqual([...(GATE_SCHEMA.required as string[])].sort(), ['accepted_sensitive', 'items', 'summary', 'verdict']);
  // Every item has a severity (SF-051), required in the strict form.
  const item = (GATE_SCHEMA.properties as { items: { items: { properties: Record<string, { enum?: string[] }>; required: string[] } } }).items.items;
  assert.deepEqual(item.required, ['path', 'problem', 'expected', 'severity', 'reopens', 'caused_by', 'outside_delta']);
  assert.deepEqual(item.properties.outside_delta?.enum, ['', 'broken_by_delta', 'asked_by_user']);
  assert.deepEqual(item.properties.severity?.enum, ['blocker', 'major', 'nit']);
  assert.deepEqual(gateArgs({ cwd: '/w', dir: '/d', model: 'm' }).slice(-3), ['--model', 'm', '-']);
});

test('gateArgs (SF-065): one --image per image before --cd, never right before the final "-"; without images the argv is as before', () => {
  const plain = gateArgs({ cwd: '/w', dir: '/d', model: undefined });
  assert.deepEqual(gateArgs({ cwd: '/w', dir: '/d', model: undefined, images: [] }), plain);
  assert.deepEqual(plain, [
    'exec', '--ephemeral', '--sandbox', 'read-only', '--disable', 'memories', '-c', 'memories.use_memories=false',
    '--cd', '/w', '--output-schema', '/d/gate-schema.json', '--output-last-message', '/d/gate-output.json', '--json', '-',
  ]);
  assert.deepEqual(gateArgs({ cwd: '/w', dir: '/d', model: undefined, images: ['/j/attachments/1.png', '/j/attachments/2.gif'] }), [
    'exec', '--ephemeral', '--sandbox', 'read-only', '--disable', 'memories', '-c', 'memories.use_memories=false',
    '--image', '/j/attachments/1.png', '--image', '/j/attachments/2.gif',
    '--cd', '/w', '--output-schema', '/d/gate-schema.json', '--output-last-message', '/d/gate-output.json', '--json', '-',
  ]);
});

test('the gate level settings (SF-092): SF_GATE_LEVEL auto (default, also empty) or full, anything else invalid_config; SF_GATE_FULL_PATHS as SF_SENSITIVE_PATHS', () => {
  const base = { HOME: '/nonexistent-home', SF_GATE: 'off' };
  assert.deepEqual([loadConfig(base).gateLevel, loadConfig(base).gateFullPaths], ['auto', []]);
  assert.equal(loadConfig({ ...base, SF_GATE_LEVEL: '' }).gateLevel, 'auto');
  assert.equal(loadConfig({ ...base, SF_GATE_LEVEL: 'auto' }).gateLevel, 'auto');
  assert.equal(loadConfig({ ...base, SF_GATE_LEVEL: 'full' }).gateLevel, 'full');
  for (const value of ['light', 'none', 'FULL', 'off']) {
    assert.throws(() => loadConfig({ ...base, SF_GATE_LEVEL: value }), (error: FactoryError) => error.code === 'invalid_config' && error.message.includes(`"${value}"`), value);
  }
  const globs = ' lib/billing/** , ,src/pay*.ts ';
  assert.deepEqual(gateFullPaths({ SF_GATE_FULL_PATHS: globs }), ['lib/billing/**', 'src/pay*.ts']);
  assert.deepEqual(gateFullPaths({ SF_GATE_FULL_PATHS: globs }), sensitivePaths({ SF_SENSITIVE_PATHS: globs }));
  assert.deepEqual(loadConfig({ ...base, SF_GATE_FULL_PATHS: globs }).gateFullPaths, ['lib/billing/**', 'src/pay*.ts']);
  assert.deepEqual(gateFullPaths({}), []);
});

test('gateArgs (SF-320-2): an effort puts -c model_reasoning_effort=<effort> right after the memories pair; without it the argv is unchanged', () => {
  const plain = gateArgs({ cwd: '/w', dir: '/d', model: 'm' });
  assert.deepEqual(gateArgs({ cwd: '/w', dir: '/d', model: 'm', effort: undefined }), plain);
  assert.ok(!plain.some((arg) => arg.startsWith('model_reasoning_effort')), plain.join(' '));
  const args = gateArgs({ cwd: '/w', dir: '/d', model: 'm', effort: 'high' });
  const memories = args.indexOf('memories.use_memories=false');
  assert.deepEqual(args.slice(memories - 1, memories + 3), ['-c', 'memories.use_memories=false', '-c', 'model_reasoning_effort=high']);
  assert.deepEqual([...args.slice(0, memories + 1), ...args.slice(memories + 3)], plain);
});

test('the gate runs without the user\'s Codex memories: the feature off and no memories injected', () => {
  const args = gateArgs({ cwd: '/w', dir: '/d', model: undefined });
  const pairs = args.slice(0, -1).map((arg, index) => `${arg} ${args[index + 1]}`);
  assert.ok(pairs.includes('--disable memories'), args.join(' '));
  assert.ok(pairs.includes('-c memories.use_memories=false'), args.join(' '));
});

test('clean: Claude and the gate in a read-only Codex in the worktree, then Clean; the argv, the prompt, the environment, gate.json, check, sf watch, sf info and the dashboard', async () => {
  const env = await newEnv('gate-clean', gateEnv());
  const repo = await newRepo(env, 'gate-clean-repo', false);
  await putTask(env, repo, 'G-1', 'Greet the reader');
  await script(env, [
    { write: { 'README.md': 'hello reader\n' }, text: 'Report of iteration 1' },
    { write: { '.software-factory/G-1.mr.md': mrText('feat(G-1): Greet the reader') }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: CLAUDE_CLEAN }]);
  await codexScript(env, [{ output: GATE_CLEAN, usage: { input_tokens: 1200, cached_input_tokens: 300, output_tokens: 34 }, bigMessageBytes: 20 * 1024, waitFile: 'schema-read' }]);
  const served = await serve(env);
  try {
    assert.doesNotMatch(served.output, /^gate:/m);
    await call(served, 'start', { workspace: 'app', ticket: 'G-1' });
    // The schema Codex gets, read while it runs: its folder ends with the run.
    await until('the gate run', () => exists(join(env.home, 'fake-codex.log')));
    const out = dirname(option((await codexLog(env))[0]!.argv, 'output-schema')!);
    // That folder is "out" in a session's own temporary folder (src/host-tmp.ts), directly under the
    // temporary root the harness gives sf serve: no other place may stand in for it below.
    const session = dirname(out);
    assert.equal(dirname(session), join(temp, 'tmp'));
    assert.match(basename(session), /^sf-claude-\d+-[A-Za-z0-9]{6}$/);
    assert.equal(out, join(session, 'out'));
    assert.deepEqual(JSON.parse(await readFile(join(out, 'gate-schema.json'), 'utf8')), GATE_SCHEMA);
    await writeFile(join(env.home, 'schema-read'), '');
    const ready = await waitFor(served, 'G-1', 'ready_for_human_review', 1);
    assert.deepEqual(ready.review, { status: 'done', verdict: 'clean', summary: CLAUDE_CLEAN.summary, gate: { status: 'done', verdict: 'clean', summary: GATE_CLEAN.summary } });
    assert.equal(git(repo, 'show', 'G-1-greet-the-reader:README.md'), 'hello reader\n');
    assert.deepEqual((await fakeLog(env)).map((entry) => entry.prompt.split('\n')[0]), [
      '/implement .software-factory/G-1.md',
      'MR preparation for G-1 on branch G-1-greet-the-reader. The user approved the reviewed change.',
    ]);
    assert.equal((await reviewLog(env)).length, 1);

    // The call: exec, read-only, without the user's memories, in the worktree, the schema and output
    // files in the launch's private folder, JSONL, no --model, the prompt on stdin; no SF_* variable.
    const [run] = await codexLog(env);
    const dir = iterationDir(env, 'G-1', 1);
    assert.deepEqual(run!.argv, [
      'exec', '--ephemeral', '--sandbox', 'read-only', '--disable', 'memories', '-c', 'memories.use_memories=false', '--cd', worktreeOf(env, 'G-1'),
      '--output-schema', join(out, 'gate-schema.json'), '--output-last-message', join(out, 'gate-output.json'), '--json', '-',
    ]);
    assert.equal(run!.cwd, worktreeOf(env, 'G-1'));
    // SF-125: Codex ran inside bwrap (the harness's fake, first on PATH) with the guarded launch's
    // wrapper, then "--", and, after the shell that waits for the host's approval, the codex
    // executable and its argv; it writes in its launch's own folders alone, never in the worktree, the
    // iteration's directory or the user's ~/.codex. Its private folder is gone, the raw output with it.
    const wraps = (await bwrapLog(env)).filter((each) => each.argv.includes('--output-schema'));
    assert.equal(wraps.length, 1);
    const wrapped = wraps[0]!.argv;
    const cut = wrapped.indexOf('--');
    assert.deepEqual(wrapped.slice(cut + 1), guardedCommand(wrapped[cut + 4]!, fakeCodex, run!.argv));
    assert.deepEqual(wrapped.slice(0, 2), ['--die-with-parent', '--unshare-pid']);
    const scratch = join(env.state, 'jobs', 'app', 'G-1', 'agent-scratch', 'gate-codex_gate');
    const writable = wrapped.slice(0, cut).flatMap((arg, index) => (arg === '--bind' ? [[wrapped[index + 1], wrapped[index + 2]]] : []));
    assert.deepEqual(writable, [scratch, session].map((path) => [path, path]));
    assert.ok(run!.env.includes('CODEX_HOME'));
    assert.equal(await exists(join(dir, GATE_OUTPUT_FILE)), false);
    assert.equal(await exists(session), false);
    assert.ok(!run!.env.some((name) => name.startsWith('SF_')), run!.env.join(','));
    assert.ok(run!.env.includes('HOME') && run!.env.includes('PATH'));
    const job = (await new JobStore(env.state).read('app', 'G-1'))!;
    const base = git(repo, 'rev-parse', 'main').trim();
    assert.match(run!.prompt, /^Code review of iteration 1 of ticket G-1\. You are one of two independent reviewers of this iteration; either's blocker or major item makes a fix\./);
    assert.ok(run!.prompt.includes(`against the base commit ${base}.`));
    assert.ok(run!.prompt.includes(`\`git diff ${base}\``));
    assert.ok(run!.prompt.includes('Do not leave the worktree. Do not read credentials: `.env*` files, keys, `~/.ssh`, `~/.config`.'));
    assert.ok(run!.prompt.includes(`<task_file path=".software-factory/G-1.md">\n${task('G-1', 'Greet the reader').trimEnd()}\n</task_file>`));
    assert.ok(run!.prompt.includes('<report>\nReport of iteration 1\n'));
    assert.match(run!.prompt, /<patch>\ndiff --git a\/README\.md b\/README\.md\n[\s\S]*\n\+hello reader\n<\/patch>$/);
    // The review method: the package's own code-review skill, without its front matter.
    assert.ok(run!.prompt.includes('\n<review_method>\nTwo-axis review of the diff'), run!.prompt);
    // SF-059: a repository without rule files: no block.
    assert.ok(!run!.prompt.includes('<rules>') && !run!.prompt.includes('rule violation'));

    // gate.json, the tokens, the events, sf watch, sf info and the dashboard.
    assert.equal(job.gate_tokens, 1234);
    assert.equal(job.gate_fixes, 0);
    const recorded = await new JobStore(env.state).readGate('app', 'G-1', 1);
    assert.ok(recorded !== undefined && 'verdict' in recorded);
    const { started_at: startedAt, ended_at: endedAt, result_attempt: attempt, ...rest } = recorded;
    // The record names its attempt's unified result by its id.
    assert.equal(attempt?.path, `iterations/001/gate.result-${attempt?.id}.json`);
    assert.match(attempt!.id, /^\d{8}T\d{9}Z-[0-9a-f]{8}$/);
    assert.deepEqual(rest, { reviewer: 'codex', ...GATE_CLEAN, ...UNKNOWN_SETTINGS, tokens: { input: 1200, cached_input: 300, output: 34 }, review_method: await ownReviewMethod(env, 'G-1') });
    assert.ok(Date.parse(startedAt) <= Date.parse(endedAt));
    // The two reviewers of the joint round run at the same time: their events come in the order they end.
    assert.deepEqual((await eventsOf(env, 'G-1')).filter((record) => record.type === 'review').map((record) => [record.reviewer, record.verdict]).sort(), [['claude', 'clean'], ['codex', 'clean']]);
    const watched = await runCli(env, ['watch', 'app', 'G-1', '--once']);
    assert.match(watched.stdout, /^\d\d:\d\d:\d\d \[1\] review by codex: clean$/m);
    // The gate live (SF-045): every Codex event that parses, in order, the big one cut; then the
    // verdict line. Nothing but the event itself is logged.
    const live = (await eventsOf(env, 'G-1')).filter((record) => record.type === 'gate_event');
    const kind = (record: Record<string, unknown>): string => {
      const event = record.event as { type: string; item?: { type: string } };
      return event.item !== undefined ? `${event.type} ${event.item.type}` : event.type;
    };
    assert.deepEqual(live.map(kind), [
      'thread.started', 'turn.started', 'item.completed reasoning', 'item.started command_execution', 'item.completed command_execution',
      'item.completed agent_message', 'item.completed agent_message', 'turn.completed',
    ]);
    assert.deepEqual(live.map((record) => record.truncated ?? false), [false, false, false, false, false, true, false, false]);
    assert.ok(live.every((record) => record.reviewer === 'codex' && record.iteration === 1));
    assert.ok(live.every((record) => Object.keys(record).filter((key) => key !== 'truncated').sort().join() === 'event,iteration,reviewer,ts,type'));
    const big = JSON.stringify(live[5]!.event);
    assert.ok(Buffer.byteLength(big) <= 16 * 1024 && big.includes('Big bbb'), String(Buffer.byteLength(big)));
    const codexLines = withoutTime(watched.stdout).filter((line) => /^\[1\] (codex \||review by codex)/.test(line)).map((line) => line.slice('[1] '.length));
    assert.equal(codexLines.length, 9, codexLines.join('\n'));
    assert.deepEqual([...codexLines.slice(0, 5), codexLines[5]!.replace(/b{20,}…/, 'b…'), ...codexLines.slice(6)], [
      'codex | reasoning: **Reading the diff**',
      'codex | $ bash -lc \'git status\'',
      'codex | exit 0',
      'codex |   On branch fake',
      'codex |   nothing to commit',
      'codex | Big b… (cut)',
      'codex | Reviewed.',
      'codex | turn completed (1200 in, 34 out tokens)',
      'review by codex: clean',
    ]);
    assert.match((await runCli(env, ['info'])).stdout, new RegExp(`^gate {10}codex codex-cli 0\\.0\\.0-fake \\(${fakeCodex.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\), model unknown \\(unknown\\)$`, 'm'));
    const detail = JSON.parse((await fetchRaw(new URL('api/jobs/app/G-1', served.dashboard!))).body);
    assert.deepEqual([detail.iterations[0].review.reviewer, detail.iterations[0].gate.reviewer, detail.iterations[0].gate.verdict], ['claude', 'codex', 'clean']);
  } finally {
    await stop(served);
  }
});

test('coding rules (SF-059): the gate prompt gives the job\'s <rules> block before the Task file and asks that a rule violation name the rule\'s file', async () => {
  const env = await newEnv('gate-rules', gateEnv());
  const repo = await newRepo(env, 'gate-rules-repo', false);
  const block = await putRules(env, repo);
  await putTask(env, repo, 'G-9', 'Follow the rules');
  await script(env, [
    { write: { 'README.md': 'hello reader\n' }, text: 'Report of iteration 1' },
    { write: { '.software-factory/G-9.mr.md': mrText('feat(G-9): Follow the rules') }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: CLAUDE_CLEAN }]);
  await codexScript(env, [{ output: GATE_CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'G-9' });
    await waitFor(served, 'G-9', 'ready_for_human_review', 1);
    const [run] = await codexLog(env);
    assert.ok(run!.prompt.includes(`\n${block}\n\n<task_file path=".software-factory/G-9.md">\n`), run!.prompt);
    assert.match(run!.prompt, /\n- Review the change against the Task file [^\n]*\n- A review item that is a rule violation names the rule's file \(and heading\) in `problem`\.\n/);
    assert.ok((await reviewLog(env))[0]!.prompt.includes(`\n${block}\n\n<task_file`));
  } finally {
    await stop(served);
  }
});

test('the live events and the failure records hold no environment value, key or content from outside the worktree (SF-045)', async () => {
  const secret = 'leaky-secret-value-0123456789';
  // A short secret counts as much as a long one.
  const pin = 'q7z';
  // The gate's own (SF-125: it gets OPENAI_* and CODEX_* variables, not the review's ANTHROPIC_*).
  const codexSecret = 'leaky-codex-value-9876543210';
  const codexPin = 'w4k';
  const env = await newEnv('gate-leak', gateEnv({ ANTHROPIC_FAKE_SECRET: secret, ANTHROPIC_FAKE_PIN: pin, OPENAI_FAKE_SECRET: codexSecret, OPENAI_FAKE_PIN: codexPin, SF_MAX_JOBS: '4' }));
  const repo = await newRepo(env, 'gate-leak-repo', false);
  await putTask(env, repo, 'L-1', 'Greet the reader');
  await putTask(env, repo, 'L-2', 'Greet the writer');
  await putTask(env, repo, 'L-3', 'Greet the editor');
  await putTask(env, repo, 'L-4', 'Greet the printer');
  // A literal no pattern knows, in a failure that quotes ~/.codex.
  const literal = 'fake-literal-auth-content';
  await script(env, [
    { write: { 'README.md': 'hello reader\n' }, text: 'Report of iteration 1' },
    { write: { '.software-factory/L-1.mr.md': mrText('feat(L-1): Greet the reader') }, text: 'prepared' },
    { write: { 'WRITER.md': 'hello writer\n' }, text: 'Report of iteration 1' },
    { write: { 'EDITOR.md': 'hello editor\n' }, text: 'Report of iteration 1' },
    { write: { 'PRINTER.md': 'hello printer\n' }, text: 'Report of iteration 1' },
  ]);
  await reviewScript(env, [
    { output: CLAUDE_CLEAN, leak: true }, { output: CLAUDE_CLEAN }, { output: CLAUDE_CLEAN },
    { subtype: 'error_during_execution', errors: [`~/.codex/config.toml: ${literal}`] },
  ]);
  await codexScript(env, [
    { output: GATE_CLEAN, leak: true }, { error: `quota exceeded for ${secret}` },
    { error: `${join(env.home, '.codex', 'auth.json')}: ${literal}` },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-1' });
    await waitFor(served, 'L-1', 'ready_for_human_review', 1);
    const raw = await readFile(join(env.state, 'jobs', 'app', 'L-1', 'events.jsonl'), 'utf8');
    for (const leaked of [secret, pin, codexSecret, codexPin, 'fake-codex-config-model', 'fake-codex-auth-repeated', 'fake-access-token-value', 'fake-refresh-token-value', 'fake-codex-auth-file-content']) {
      assert.ok(!raw.includes(leaked), leaked);
    }
    const watched = (await runCli(env, ['watch', 'app', 'L-1', '--once'])).stdout;
    for (const leaked of [secret, pin, codexSecret, codexPin, 'fake-codex-config-model', 'fake-codex-auth-repeated']) {
      assert.ok(!watched.includes(leaked), leaked);
    }
    const lines = withoutTime(watched);
    for (const expected of [
      `[1] review | Read(${join(env.home, '.codex', 'auth.json')})`,
      '[1] review | The secret is [redacted:ANTHROPIC_FAKE_SECRET], the pin [redacted:ANTHROPIC_FAKE_PIN].',
      '[1] codex | exit 0',
      `[1] codex |   ${WITHHELD}`,
      '[1] codex | The secret is [redacted:OPENAI_FAKE_SECRET], the pin [redacted:OPENAI_FAKE_PIN].',
      // The prose that quotes ~/.codex, and the prose after the read that repeats it.
      `[1] review | ${WITHHELD}`,
      `[1] codex | ${WITHHELD}`,
    ]) {
      assert.ok(lines.includes(expected), `${expected}\n${lines.join('\n')}`);
    }
    const events = await eventsOf(env, 'L-1');
    const results = events.filter((record) => record.type === 'review_message' && (record.message as { type: string }).type === 'user');
    // The second is the read of ~/.codex/auth.json; the third the answer's StructuredOutput call,
    // which the fake makes once the review has a hook (the file-tool guard, SF-123), after that read.
    assert.deepEqual(results.map((record) => ((record.message as { message: { content: Array<{ content: unknown }> } }).message.content[0]!.content)), ['the file', WITHHELD, WITHHELD]);
    const outputs = events.filter((record) => record.type === 'gate_event').map((record) => (record.event as { item?: { id?: string; aggregated_output?: string } }).item)
      .filter((item) => item?.id?.startsWith('leak_') === true && item.aggregated_output !== undefined).map((item) => item!.aggregated_output);
    assert.deepEqual(outputs, [WITHHELD, WITHHELD]);

    // A failed gate: Codex's error is redacted in gate.json, the event and the job's error.
    await call(served, 'start', { workspace: 'app', ticket: 'L-2' });
    const failed = await waitFor(served, 'L-2', 'needs_human', 1);
    assert.equal(failed.error.code, 'gate_failed');
    const message = 'Codex reported an error: quota exceeded for [redacted:ANTHROPIC_FAKE_SECRET]';
    assert.equal(failed.error.message, message);
    const recorded = await new JobStore(env.state).readGate('app', 'L-2', 1);
    assert.ok(recorded !== undefined && 'error' in recorded && recorded.error === message);
    const rawFailed = await readFile(join(env.state, 'jobs', 'app', 'L-2', 'events.jsonl'), 'utf8');
    assert.ok(!rawFailed.includes(secret));
    assert.ok(rawFailed.includes('quota exceeded for [redacted:ANTHROPIC_FAKE_SECRET]'));

    // A failed gate and a failed review whose error quotes ~/.codex: the detail is withheld in the
    // live event, gate.json or review.json, the review_failed line, sf watch and the job's error.
    const jobs = new JobStore(env.state);
    for (const [ticket, code, expected] of [
      ['L-3', 'gate_failed', `Codex reported an error: ${WITHHELD}`],
      ['L-4', 'review_failed', `The review ended with error_during_execution: ${WITHHELD}`],
    ] as const) {
      await call(served, 'start', { workspace: 'app', ticket });
      const stopped = await waitFor(served, ticket, 'needs_human', 1);
      assert.deepEqual([stopped.error.code, stopped.error.message], [code, expected]);
      const record = ticket === 'L-3' ? await jobs.readGate('app', ticket, 1) : await jobs.readReview('app', ticket, 1);
      assert.ok(record !== undefined && 'error' in record && record.error === expected, JSON.stringify(record));
      const rawEvents = await readFile(join(env.state, 'jobs', 'app', ticket, 'events.jsonl'), 'utf8');
      assert.ok(!rawEvents.includes(literal), ticket);
      assert.ok((await eventsOf(env, ticket)).some((event) => event.type === 'review_failed' && event.error === expected), ticket);
      const watchedFailure = (await runCli(env, ['watch', 'app', ticket, '--once'])).stdout;
      assert.ok(!watchedFailure.includes(literal), ticket);
      assert.ok(withoutTime(watchedFailure).includes(`[1] review by ${ticket === 'L-3' ? 'codex' : 'claude'} failed: ${expected}`), watchedFailure);
    }
  } finally {
    await stop(served);
  }
});

test('after a read of ~/.codex marks the run, no free-text field of any later Codex event or Claude message reaches events.jsonl, the records, sf watch or the job error (SF-045)', async () => {
  // A literal no pattern knows, in every free-text field of every event and message type.
  const literal = 'walk-literal-zq81';
  const env = await newEnv('gate-walk', gateEnv());
  const repo = await newRepo(env, 'gate-walk-repo', false);
  await putTask(env, repo, 'W-1', 'Walk the gate');
  await putTask(env, repo, 'W-2', 'Walk the review');
  await script(env, [
    { write: { 'GATE.md': 'gate\n' }, text: 'Report of iteration 1' },
    { write: { 'REVIEW.md': 'review\n' }, text: 'Report of iteration 1' },
  ]);
  await reviewScript(env, [{ output: CLAUDE_CLEAN }, { walk: literal }]);
  await codexScript(env, [{ walk: literal }]);
  const served = await serve(env);
  try {
    const jobs = new JobStore(env.state);
    for (const [ticket, code, reviewer, expected] of [
      ['W-1', 'gate_failed', 'codex', `Codex reported an error: ${WITHHELD}`],
      ['W-2', 'review_failed', 'claude', `The review ended with error_during_execution: ${WITHHELD}`],
    ] as const) {
      await call(served, 'start', { workspace: 'app', ticket });
      const stopped = await waitFor(served, ticket, 'needs_human', 1);
      assert.deepEqual([stopped.error.code, stopped.error.message], [code, expected], ticket);
      const dir = join(env.state, 'jobs', 'app', ticket);
      // events.jsonl (every live event, the review_failed line), the record, job.json.
      const raw = await readFile(join(dir, 'events.jsonl'), 'utf8');
      assert.ok(!raw.includes(literal), `${ticket} events.jsonl`);
      const record = ticket === 'W-1' ? await jobs.readGate('app', ticket, 1) : await jobs.readReview('app', ticket, 1);
      assert.ok(record !== undefined && 'error' in record && record.error === expected, JSON.stringify(record));
      assert.ok(!(await readFile(join(dir, 'job.json'), 'utf8')).includes(literal), `${ticket} job.json`);
      // The walk reached events.jsonl: the live events of the run after the read are there, withheld.
      const live = (await eventsOf(env, ticket)).filter((event) => event.type === (ticket === 'W-1' ? 'gate_event' : 'review_message'));
      assert.ok(live.length >= (ticket === 'W-1' ? 16 : 6), `${ticket}: ${live.length} live events`);
      assert.ok(JSON.stringify(live).includes(WITHHELD), ticket);
      // sf watch: no literal; the command lines, exit codes, token counts and the verdict line stay.
      const watched = (await runCli(env, ['watch', 'app', ticket, '--once'])).stdout;
      assert.ok(!watched.includes(literal), `${ticket} sf watch:\n${watched}`);
      const lines = withoutTime(watched);
      assert.ok(lines.includes(`[1] review by ${reviewer} failed: ${expected}`), watched);
      if (ticket === 'W-1') {
        for (const kept of ["[1] codex | $ bash -lc 'cat ~/.codex/auth.json'", '[1] codex | $ cat README.md', '[1] codex | exit 0', `[1] codex | error: ${WITHHELD}`, `[1] codex | ${WITHHELD}`]) {
          assert.ok(lines.includes(kept), `${kept}\n${watched}`);
        }
      } else {
        assert.ok(lines.includes(`[1] review | ${WITHHELD}`), watched);
      }
    }
  } finally {
    await stop(served);
  }
});

test('fix: the joint round\'s Fix section, the next iteration, Claude and the gate again, Clean; --model with SF_CODEX_MODEL, model_reasoning_effort with SF_CODEX_EFFORT', async () => {
  const env = await newEnv('gate-fix', gateEnv({ SF_CODEX_MODEL: 'fake-gpt', SF_CODEX_EFFORT: 'high' }));
  const repo = await newRepo(env, 'gate-fix-repo', false);
  await putTask(env, repo, 'G-2', 'Greet the reader');
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' },
    { write: { 'README.md': 'hello reader\n' }, text: 'Report of iteration 2\n\n| R1 | fixed | The reader is greeted. |' },
    { write: { '.software-factory/G-2.mr.md': mrText('feat(G-2): Greet the reader') }, text: 'prepared' },
  ]);
  await reviewScript(env, []);
  await codexScript(env, [{ output: GATE_FIX }, { output: GATE_CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'G-2' });
    await waitFor(served, 'G-2', 'ready_for_human_review', 2);
    assert.equal(await taskFile(repo, 'G-2'), `${task('G-2', 'Greet the reader')}\n\n${FIX_SECTION}`);
    assert.equal(git(repo, 'show', 'G-2-greet-the-reader:README.md'), 'hello reader\n');
    assert.deepEqual((await fakeLog(env)).map((entry) => entry.prompt.split('\n')[0]), [
      '/implement .software-factory/G-2.md',
      '/implement .software-factory/G-2.md Fix 1',
      'MR preparation for G-2 on branch G-2-greet-the-reader. The user approved the reviewed change.',
    ]);
    const reviews = await reviewLog(env);
    assert.deepEqual(reviews.map((entry) => entry.prompt.split('\n')[0]), ['Code review of iteration 1 of ticket G-2. You review; you change nothing.', 'Code review of iteration 2 of ticket G-2. You review; you change nothing.']);
    const runs = await codexLog(env);
    assert.equal(runs.length, 2);
    for (const run of runs) {
      assert.equal(option(run.argv, 'model'), 'fake-gpt');
      assert.ok(run.argv.some((arg, index) => arg === '-c' && run.argv[index + 1] === 'model_reasoning_effort=high'), run.argv.join(' '));
      assert.equal(run.argv.at(-1), '-');
    }
    assert.ok(runs[1]!.prompt.includes(`${FIX_SECTION.trimEnd()}\n</task_file>`));
    assert.ok(runs[1]!.prompt.includes('+hello reader'));
    const jobs = new JobStore(env.state);
    const job = (await jobs.read('app', 'G-2'))!;
    assert.deepEqual([job.fixes, job.gate_fixes, job.gate_tokens], [1, 1, 2200]);
    const first = await jobs.readGate('app', 'G-2', 1);
    assert.ok(first !== undefined && 'verdict' in first);
    assert.deepEqual([first.verdict, first.model, first.items], ['fix', 'fake-gpt', GATE_FIX.items.map((item) => ({ ...item, reopens: '', caused_by: '' }))]);
    assert.deepEqual(byRound((await eventsOf(env, 'G-2')).filter((record) => record.type === 'review').map((record) => [record.iteration, record.reviewer, record.verdict, record.items])), [
      [1, 'claude', 'clean', 0], [1, 'codex', 'fix', 1], [2, 'claude', 'clean', 0], [2, 'codex', 'clean', 0],
    ]);
    assert.match((await runCli(env, ['watch', 'app', 'G-2', '--once'])).stdout, /^\d\d:\d\d:\d\d \[1\] review by codex: fix \(1 item\)$/m);
  } finally {
    await stop(served);
  }
});

// SF-051: the severity of review items.
const nit = (path: string, problem: string, expected = 'Nicer.') => ({ path, problem, expected, severity: 'nit' });

test('severity: one major among nits is the round\'s Fix section with the nits as optional; a Claude fix and a gate fix with nits only go to MR preparation, and the nits of both reach the MR text', async () => {
  const env = await newEnv('gate-nits', gateEnv());
  const repo = await newRepo(env, 'gate-nits-repo', false);
  await putTask(env, repo, 'G-10', 'Greet the reader');
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' },
    { write: { 'README.md': 'hello reader\n' }, text: 'Report of iteration 2\n\n| R1 | fixed | The reader is greeted. |' },
    { write: { '.software-factory/G-10.mr.md': mrText('feat(G-10): Greet the reader') }, text: 'prepared' },
  ]);
  const claudeNit = nit('README.md', 'No capital.');
  await reviewScript(env, [
    { output: { ...CLAUDE_CLEAN, items: [claudeNit] } },
    { output: { verdict: 'fix', summary: 'Nits only.', items: [claudeNit], accepted_sensitive: [] } },
  ]);
  await codexScript(env, [
    { output: { ...GATE_FIX, items: [nit('a.txt', 'A narrower variant.'), ...GATE_FIX.items] } },
    { output: { verdict: 'fix', summary: 'Nits only.', items: [nit('README.md', 'No  capital.', 'Other.'), nit('a.txt', 'A narrower variant.')], accepted_sensitive: [] } },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'G-10' });
    await waitFor(served, 'G-10', 'ready_for_human_review', 2);
    assert.equal(await taskFile(repo, 'G-10'), `${task('G-10', 'Greet the reader')}\n\n${[
      '## Fix 1', '', 'Review by Claude: Claude found it right.', 'Review by Codex: The greeting is wrong.', '',
      '1. [R1, major] `README.md`: It greets the world. Expected: It greets the reader. (raised by Codex)', '',
      'Nits (optional):',
      '2. [R2, nit] `a.txt`: A narrower variant. Expected: Nicer. (raised by Codex)', '',
    ].join('\n')}`);
    const jobs = new JobStore(env.state);
    const job = (await jobs.read('app', 'G-10'))!;
    assert.deepEqual([job.fixes, job.gate_fixes], [1, 1]);
    assert.equal((await codexLog(env)).length, 2);
    // Recorded as given; the events carry the verdict acted on.
    const gate = await jobs.readGate('app', 'G-10', 2);
    assert.ok(gate !== undefined && 'verdict' in gate);
    assert.equal(gate.verdict, 'fix');
    assert.deepEqual(byRound((await eventsOf(env, 'G-10')).filter((record) => record.type === 'review').map((record) => [record.iteration, record.reviewer, record.verdict, record.effective])), [
      [1, 'claude', 'clean', undefined], [1, 'codex', 'fix', undefined], [2, 'claude', 'fix', 'clean'], [2, 'codex', 'fix', 'clean'],
    ]);
    assert.match((await runCli(env, ['watch', 'app', 'G-10', '--once'])).stdout, /^\d\d:\d\d:\d\d \[2\] review by codex: fix \(2 items\), acted on as clean$/m);
    // The nits of iteration 2 from both reviewers, deduplicated by path and problem, in the Merge
    // request screen's notes, never in the MR text.
    const mr = (await jobs.readMrText('app', 'G-10'))!;
    assert.ok(!mr.includes('### Nits not applied') && !mr.includes('[nit]'), mr);
    assert.equal(await mrNotes(jobs, (await jobs.read('app', 'G-10'))!), [
      '### Nits not applied',
      '- [nit] `README.md`: No capital. Expected: Nicer.',
      '- [nit] `a.txt`: A narrower variant. Expected: Nicer.',
    ].join('\n'));
  } finally {
    await stop(served);
  }
});

test('severity: a gate fix with nits only is still a fix when it leaves an undeclared sensitive path unaccepted', async () => {
  const env = await newEnv('gate-nits-sensitive', gateEnv());
  const repo = await newRepo(env, 'gate-nits-sensitive-repo', false);
  await putTask(env, repo, 'G-11', 'Add a script');
  await script(env, [
    { write: { 'package.json': '{}\n' }, text: 'iteration 1' },
    { text: 'package.json is needed.' },
    { write: { '.software-factory/G-11.mr.md': mrText('feat(G-11): Add a script') }, text: 'prepared' },
  ]);
  const accepted = { ...CLAUDE_CLEAN, summary: 'package.json is needed.', accepted_sensitive: ['package.json'] };
  await reviewScript(env, [{ output: accepted }, { output: accepted }]);
  await codexScript(env, [
    { output: { verdict: 'fix', summary: 'Nits only.', items: [nit('package.json', 'A narrower variant of the accepted risk.')], accepted_sensitive: [] } },
    { output: { ...GATE_CLEAN, accepted_sensitive: ['package.json'] } },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'G-11' });
    await waitFor(served, 'G-11', 'ready_for_human_review', 2);
    assert.ok((await taskFile(repo, 'G-11')).endsWith([
      '## Fix 1', '', 'Review by Claude: package.json is needed.', 'Review by Codex: Nits only.', '',
      '1. [R1, major] `package.json`: Undeclared sensitive path. Expected: Remove it, or justify it in the Report. (raised by Codex)', '',
      'Nits (optional):',
      '2. [R2, nit] `package.json`: A narrower variant of the accepted risk. Expected: Nicer. (raised by Codex)', '',
    ].join('\n')));
    assert.equal((await new JobStore(env.state).read('app', 'G-11'))!.gate_fixes, 1);
    assert.deepEqual(byRound((await eventsOf(env, 'G-11')).filter((record) => record.type === 'review').map((record) => [record.iteration, record.reviewer, record.verdict, record.effective])), [
      [1, 'claude', 'clean', undefined], [1, 'codex', 'fix', undefined], [2, 'claude', 'clean', undefined], [2, 'codex', 'clean', undefined],
    ]);
  } finally {
    await stop(served);
  }
});

test("scope (SF-053): a gate that does not accept a path outside the Task's scope makes it a major fix item; accepted by both, Clean passes it on; the gate's prompt marks it", async () => {
  const env = await newEnv('gate-scope', gateEnv());
  const repo = await newRepo(env, 'gate-scope-repo', false);
  const content = '---\nticket: G-12\ntitle: Greet the reader\nbase: main\nscope:\n  - README.md\n---\n\n# G-12: Greet the reader\n\nChange the README.\n';
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, 'G-12', content, new JobStore(env.state));
  await script(env, [
    { write: { 'README.md': 'hello reader\n', 'notes.txt': 'n\n' }, text: 'iteration 1' },
    { text: 'notes.txt holds the wording the README cites.' },
    { write: { '.software-factory/G-12.mr.md': mrText('feat(G-12): Greet the reader') }, text: 'prepared' },
  ]);
  const accepted = { ...CLAUDE_CLEAN, summary: 'notes.txt is cited by the README.', accepted_sensitive: ['notes.txt'] };
  await reviewScript(env, [{ output: accepted }, { output: accepted }]);
  await codexScript(env, [{ output: GATE_CLEAN }, { output: { ...GATE_CLEAN, accepted_sensitive: ['notes.txt'] } }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'G-12' });
    await waitFor(served, 'G-12', 'ready_for_human_review', 2);
    assert.ok((await taskFile(repo, 'G-12')).endsWith([
      '## Fix 1', '', 'Review by Claude: notes.txt is cited by the README.', 'Review by Codex: Codex found it right.', '',
      "1. [R1, major] `notes.txt`: Outside the Task's scope. Expected: Remove the change, or justify it in the Report. (raised by Codex)", '',
    ].join('\n')));
    const [first] = await codexLog(env);
    assert.ok(first!.prompt.includes("<marked_paths>\n- outside the Task's scope: notes.txt\n</marked_paths>"), first!.prompt);
    assert.equal((await new JobStore(env.state).read('app', 'G-12'))!.gate_fixes, 1);
    assert.deepEqual(byRound((await eventsOf(env, 'G-12')).filter((record) => record.type === 'review').map((record) => [record.iteration, record.reviewer, record.verdict, record.effective])), [
      [1, 'claude', 'clean', undefined], [1, 'codex', 'clean', 'fix'], [2, 'claude', 'clean', undefined], [2, 'codex', 'clean', undefined],
    ]);
    assert.equal(git(repo, 'show', '--name-only', '--format=', 'G-12-greet-the-reader').trim(), 'README.md\nnotes.txt');
  } finally {
    await stop(served);
  }
});

test('a missing review skill (SF_REVIEW_SKILL): both prompts as without a method, and review_method none in review.json and gate.json', async () => {
  const env = await newEnv('gate-no-skill', gateEnv({ SF_REVIEW_SKILL: join(tmpdir(), 'sf-no-such-skill', 'SKILL.md') }));
  const repo = await newRepo(env, 'gate-no-skill-repo', false);
  await putTask(env, repo, 'G-20', 'Greet the reader');
  await script(env, [
    { write: { 'README.md': 'hello reader\n' }, text: 'Report of iteration 1' },
    { write: { '.software-factory/G-20.mr.md': mrText('feat(G-20): Greet the reader') }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: CLAUDE_CLEAN }]);
  await codexScript(env, [{ output: GATE_CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'G-20' });
    await waitFor(served, 'G-20', 'ready_for_human_review', 1);
    const prompts = [...(await reviewLog(env)), ...(await codexLog(env))].map((entry) => entry.prompt);
    assert.equal(prompts.length, 2);
    for (const prompt of prompts) {
      assert.ok(!prompt.includes('<review_method>') && !prompt.includes('`Spec:`, `Standards:` or `Decision:`'), prompt);
    }
    const jobs = new JobStore(env.state);
    assert.equal((await jobs.readReview('app', 'G-20', 1) as { review_method?: unknown }).review_method, 'none');
    assert.equal((await jobs.readGate('app', 'G-20', 1) as { review_method?: unknown }).review_method, 'none');
  } finally {
    await stop(served);
  }
});

// SF-448: a fake bwrap whose first `fails` starts fail as bwrap does on a hidden entry gone since
// (the path after the wrapper's last --tmpfs), or with `line` when given, then runs the command;
// a fake Codex that answers Clean; and rewrap, each call a wrapper hiding a new gone entry
// (<root>/gone <n>, a space in its name), counted.
async function vanishingGate(name: string, fails: number, line?: string): Promise<{ options: GateOptions; root: string; rewraps: () => number }> {
  const root = join(temp, name);
  const dir = join(root, 'iteration');
  await mkdir(dir, { recursive: true });
  const counter = join(root, 'fails');
  await writeFile(counter, `${fails}\n`);
  if (line !== undefined) {
    await writeFile(join(root, 'line'), `${line}\n`);
  }
  const bwrap = join(root, 'bwrap');
  await writeFile(bwrap, [
    '#!/bin/sh',
    `left=$(cat '${counter}')`,
    'if [ "$left" -gt 0 ]; then',
    `  echo $((left - 1)) > '${counter}'`,
    '  hidden=',
    '  while [ "$1" != "--" ]; do if [ "$1" = --tmpfs ]; then hidden=$2; fi; shift; done',
    line === undefined ? `  printf "bwrap: Can't mkdir %s: Read-only file system\\n" "$hidden" >&2` : `  cat '${join(root, 'line')}' >&2`,
    '  exit 1',
    'fi',
    'while [ "$1" != "--" ]; do shift; done',
    'shift',
    'exec "$@"',
    '',
  ].join('\n'));
  const codex = join(root, 'codex');
  await writeFile(codex, `#!${process.execPath}
const { writeFileSync } = require('node:fs');
const argv = process.argv.slice(2);
process.stdin.resume();
process.stdin.on('end', () => {
  writeFileSync(argv[argv.indexOf('--output-last-message') + 1], JSON.stringify(${JSON.stringify(GATE_CLEAN)}));
  process.exit(0);
});
`);
  await chmod(bwrap, 0o755);
  await chmod(codex, 0o755);
  let rewraps = 0;
  const wrapping = (n: number): GateSandbox => ({ wrapper: ['--die-with-parent', '--ro-bind', '/', '/', '--tmpfs', join(root, `gone ${n}`)], listed: [join(root, `gone ${n}`)] });
  const options: GateOptions = {
    codexPath: codex, cwd: dir, dir, model: undefined, timeoutMs: 30_000, signal: new AbortController().signal, bwrapPath: bwrap, platform: 'linux',
    ...wrapping(0), rewrap: async () => wrapping((rewraps += 1)),
  };
  return { options, root, rewraps: () => rewraps };
}

const vanishedLines = (calls: ReadonlyArray<{ arguments: unknown[] }>): string[] => calls.map((call) => String(call.arguments[0])).filter((entry) => entry.includes('vanished'));

test('SF-448: the gate\'s bubblewrap that fails once on a hidden entry gone since starts again under a wrapper built anew and the gate runs; one line in the log names the entry', async (t) => {
  const { options, root, rewraps } = await vanishingGate('gate-vanished-once', 1);
  const logged = t.mock.method(console, 'error', () => undefined);
  // The restart goes to onRestart (the job's log), once the wrapper was built anew; nothing to stderr.
  const restarts: Array<SandboxRestart & { rewrapsThen: number }> = [];
  const outcome = await runGate('the prompt', { ...options, onRestart: async (restart) => void restarts.push({ ...restart, rewrapsThen: rewraps() }) });
  logged.mock.restore();
  assert.ok(outcome.ok, JSON.stringify(outcome));
  assert.deepEqual(outcome.output, GATE_CLEAN);
  assert.equal(rewraps(), 1);
  assert.deepEqual(restarts, [{ what: "The gate's sandbox", entry: join(root, 'gone 0'), restart: 1, of: SANDBOX_RESTARTS, rewrapsThen: 1 }]);
  assert.deepEqual(vanishedLines(logged.mock.calls), []);
  // Without onRestart, its line goes to stderr.
  const bare = await vanishingGate('gate-vanished-once-bare', 1);
  const stderr = t.mock.method(console, 'error', () => undefined);
  assert.ok((await runGate('the prompt', bare.options)).ok);
  stderr.mock.restore();
  assert.deepEqual(vanishedLines(stderr.mock.calls), [`The gate's sandbox did not start: ${JSON.stringify(join(bare.root, 'gone 0'))}, a denied entry, vanished before bwrap could hide it; its denials are built again and it starts again (restart 1 of ${SANDBOX_RESTARTS}).`]);
});

test('SF-448: a job whose Implementer turn and gate each fail once to start on a denied home entry gone since: both start again, and the job\'s events.jsonl holds one sandbox_restarted for each, naming its entry, shown by sf watch', async () => {
  const env = await newEnv('gate-vanished-job', gateEnv());
  const repo = await newRepo(env, 'gate-vanished-job-repo', false);
  await putTask(env, repo, 'G-48', 'Greet the reader');
  await script(env, [
    { write: { 'README.md': 'hello reader\n' }, text: 'Report of iteration 1' },
    { write: { '.software-factory/G-48.mr.md': mrText('feat(G-48): Greet the reader') }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: CLAUDE_CLEAN }]);
  await codexScript(env, [{ output: GATE_CLEAN }]);
  // Two home entries the denials list: the fake bwrap removes each at the first start that hides it,
  // the Implementer's (the fake Claude Code) and the gate's (the fake Codex), as a deletion between
  // the listing and bwrap's start would.
  const [implementerEntry, gateEntry] = [join(env.home, '.vanishing implementer'), join(env.home, '.vanishing-gate')];
  await writeFile(implementerEntry, '');
  await writeFile(gateEntry, '');
  await writeFile(join(env.home, 'fake-bwrap.json'), JSON.stringify({ vanish: [{ entry: implementerEntry, command: FAKE }, { entry: gateEntry, command: fakeCodex }] }));
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'G-48' });
    await waitFor(served, 'G-48', 'ready_for_human_review', 1);
    const restarts = (await eventsOf(env, 'G-48')).filter((record) => record.type === 'sandbox_restarted').map(({ ts, ...record }) => (assert.equal(typeof ts, 'string'), record));
    assert.deepEqual(restarts, [
      { iteration: 1, type: 'sandbox_restarted', what: "The Implementer's sandbox", entry: '~/.vanishing implementer', restart: 1, of: SANDBOX_RESTARTS },
      { iteration: 1, type: 'sandbox_restarted', what: "The gate's sandbox", entry: '~/.vanishing-gate', restart: 1, of: SANDBOX_RESTARTS },
    ]);
    assert.equal((await codexLog(env)).length, 1);
    const watched = (await runCli(env, ['watch', 'app', 'G-48', '--once'])).stdout;
    assert.match(watched, /^\d\d:\d\d:\d\d \[1\] The Implementer's sandbox did not start: "~\/\.vanishing implementer", a denied entry, vanished before bwrap could hide it; its denials are built again and it starts again \(restart 1 of 2\)\.$/m);
    assert.match(watched, /^\d\d:\d\d:\d\d \[1\] The gate's sandbox did not start: "~\/\.vanishing-gate", a denied entry, vanished before bwrap could hide it; its denials are built again and it starts again \(restart 1 of 2\)\.$/m);
  } finally {
    await stop(served);
  }
});

test('SF-448: the gate\'s bubblewrap that fails on a vanished entry three times in a row fails the gate as today, with bwrap\'s last line, after two restarts', async (t) => {
  const { options, root, rewraps } = await vanishingGate('gate-vanished-always', 3);
  const logged = t.mock.method(console, 'error', () => undefined);
  const restarts: SandboxRestart[] = [];
  const outcome = await runGate('the prompt', { ...options, onRestart: async (restart) => void restarts.push(restart) });
  logged.mock.restore();
  assert.ok(!outcome.ok && outcome.code === undefined, JSON.stringify(outcome));
  assert.equal(outcome.message, `Codex exited with code 1: bwrap: Can't mkdir ${join(root, 'gone 2')}: Read-only file system`);
  assert.equal(rewraps(), SANDBOX_RESTARTS);
  assert.deepEqual(restarts.map((restart) => [restart.entry, restart.restart]), [[join(root, 'gone 0'), 1], [join(root, 'gone 1'), 2]]);
  assert.deepEqual(vanishedLines(logged.mock.calls), []);
  assert.equal(await exists(join(options.dir, GATE_OUTPUT_FILE)), false);
});

test('SF-448: the gate starts no second time for a hidden entry that still exists, an unlisted path, another bwrap error or a run without rewrap; a wrapper that cannot be built again fails the gate as one that could not start', async (t) => {
  const existing = join(temp, 'gate-vanished-existing');
  await mkdir(existing, { recursive: true });
  const temporary = join(temp, 'gate-vanished-own-tmp');
  for (const [name, line] of [
    ['exists', `bwrap: Can't mkdir ${existing}: Read-only file system`],
    ['unlisted', `bwrap: Can't mkdir ${join(temp, 'never-hidden')}: Read-only file system`],
    // The wrapper's own temporary folder (a tmpfs it mounts, not an entry the denials listed), gone.
    ['temporary', `bwrap: Can't mkdir ${temporary}: Read-only file system`],
    ['other', 'bwrap: Can\'t mount tmpfs on /x: Operation not permitted'],
  ] as const) {
    const { options, rewraps } = await vanishingGate(`gate-vanished-${name}`, 1, line);
    // An existing path is hidden and listed too; the temporary folder only mounted.
    const extra = name === 'exists' ? { wrapper: [...options.wrapper!, '--tmpfs', existing], listed: [...options.listed!, existing] } : name === 'temporary' ? { wrapper: [...options.wrapper!, '--tmpfs', temporary] } : {};
    const outcome = await runGate('the prompt', { ...options, ...extra });
    assert.deepEqual(outcome.ok ? outcome : outcome.message, `Codex exited with code 1: ${line}`, name);
    assert.equal(rewraps(), 0, name);
  }
  const without = await vanishingGate('gate-vanished-no-rewrap', 1);
  const outcome = await runGate('the prompt', { ...without.options, rewrap: undefined });
  assert.ok(!outcome.ok && outcome.message === `Codex exited with code 1: bwrap: Can't mkdir ${join(without.root, 'gone 0')}: Read-only file system`, JSON.stringify(outcome));
  const refused = await vanishingGate('gate-vanished-rewrap-fails', 1);
  const logged = t.mock.method(console, 'error', () => undefined);
  const failed = await runGate('the prompt', { ...refused.options, rewrap: async () => Promise.reject(new Error('the user settings weaken the sandbox')) });
  logged.mock.restore();
  assert.ok(!failed.ok && failed.code === undefined && failed.message === 'The gate could not start: the user settings weaken the sandbox', JSON.stringify(failed));
  assert.deepEqual(vanishedLines(logged.mock.calls), []);
});

test('SF-448: a gate cancelled while its wrapper is built again starts no more: cancelled, as any cancelled run', async (t) => {
  const { options, root } = await vanishingGate('gate-vanished-cancelled', 1);
  const controller = new AbortController();
  const logged = t.mock.method(console, 'error', () => undefined);
  const outcome = await runGate('the prompt', { ...options, signal: controller.signal, rewrap: async () => (controller.abort(), { wrapper: ['--tmpfs', join(root, 'gone 1')], listed: [join(root, 'gone 1')] }) });
  logged.mock.restore();
  assert.ok(!outcome.ok && outcome.message === 'The gate was cancelled.', JSON.stringify(outcome));
  assert.deepEqual(vanishedLines(logged.mock.calls), []);
  // The fake's one failure was used by the first start; a second start would have run Codex.
  assert.equal(await exists(join(options.dir, GATE_OUTPUT_FILE)), false);
  assert.equal((await readFile(join(root, 'fails'), 'utf8')).trim(), '0');
});

test('SF-448: a gate cancelled while its restart is written to the log starts no more: no second spawn, cancelled', async () => {
  const { options, root } = await vanishingGate('gate-vanished-cancelled-log', 1);
  // The fake bwrap behind a script that counts its spawns.
  const spawns = join(root, 'spawns');
  const counting = join(root, 'counting-bwrap');
  await writeFile(counting, `#!/bin/sh\necho spawn >> '${spawns}'\nexec '${options.bwrapPath}' "$@"\n`);
  await chmod(counting, 0o755);
  const controller = new AbortController();
  const written: SandboxRestart[] = [];
  const outcome = await runGate('the prompt', { ...options, bwrapPath: counting, signal: controller.signal, onRestart: async (restart) => void (written.push(restart), controller.abort()) });
  assert.ok(!outcome.ok && outcome.message === 'The gate was cancelled.', JSON.stringify(outcome));
  assert.equal(written.length, 1);
  assert.equal((await readFile(spawns, 'utf8')).trim().split('\n').length, 1);
  assert.equal(await exists(join(options.dir, GATE_OUTPUT_FILE)), false);
});

test('SF-448: a Codex that started never starts again, though it fails writing bwrap\'s very line for a listed entry gone: that line alone (nothing on stdout), after an event on stdout, or with other output on stderr', async () => {
  const { options, root, rewraps } = await vanishingGate('gate-vanished-started', 0);
  const line = `bwrap: Can't mkdir ${join(root, 'gone 0')}: Read-only file system`;
  for (const [name, body] of [
    ['only the line', `process.stderr.write(${JSON.stringify(`${line}\n`)}); process.exit(1);`],
    ['event', `process.stdout.write('{"type":"thread.started","thread_id":"t"}\\n'); process.stderr.write(${JSON.stringify(`${line}\n`)}); process.exit(1);`],
    ['more stderr', `process.stderr.write(${JSON.stringify(`Error: the turn failed\n${line}\n`)}); process.exit(1);`],
  ] as const) {
    const codex = join(root, `codex ${name}`);
    await writeFile(codex, `#!${process.execPath}\nprocess.stdin.resume();\nprocess.stdin.on('end', () => { ${body} });\n`);
    await chmod(codex, 0o755);
    const outcome = await runGate('the prompt', { ...options, codexPath: codex });
    assert.ok(!outcome.ok, name);
    assert.equal(rewraps(), 0, name);
    if (name === 'only the line') {
      // The start line (the shell's, before Codex) is cut out of what the failure shows.
      assert.equal(outcome.message, `Codex exited with code 1: ${line}`);
    }
  }
});

// SF-471: a fake bwrap that logs each launch's arguments (a line each) and fails its first `fails`
// launches as bwrap does when Claude Code rewrote its config while bwrap set up the sandbox, its line
// derived from the wrapper's hide of the config (the last --ro-bind /dev/null <path>), then runs the
// command; a fake Codex that answers Clean and logs each run; and rewrap, each call a wrapper hiding
// a new config (<root>/<home> <n>/.claude <n>.json) with its configBind under <root>/<home> <n>, counted.
// split: bwrap writes its line in two pieces, a moment apart, cut inside the first multibyte
// character of home (which then holds one), as a pipe may hand it on.
async function configBindGate(name: string, fails: number, home = 'home', split = false): Promise<{ options: GateOptions; root: string; rewraps: () => number; launches: () => Promise<string[]>; runs: () => Promise<number> }> {
  const root = join(temp, name);
  const dir = join(root, 'iteration');
  await mkdir(dir, { recursive: true });
  const counter = join(root, 'fails');
  await writeFile(counter, `${fails}\n`);
  const [launchLog, runLog] = [join(root, 'launches'), join(root, 'runs')];
  const bwrap = join(root, 'bwrap');
  const prefix = "bwrap: Can't bind mount /oldroot/dev/null on /newroot";
  const multibyte = [...`${root}/${home}`].findIndex((char) => Buffer.byteLength(char) > 1);
  // The bytes of the first piece: up to and into the multibyte character, one byte of it.
  const cut = Buffer.byteLength(prefix) + Buffer.byteLength([...`${root}/${home}`].slice(0, multibyte).join('')) + 1;
  assert.ok(!split || multibyte !== -1, home);
  await writeFile(bwrap, [
    '#!/bin/sh',
    // Codex's own arguments may hold newlines: one line a launch all the same.
    `{ printf '%s' "$*" | tr '\\n' ' '; echo; } >> '${launchLog}'`,
    `left=$(cat '${counter}')`,
    'if [ "$left" -gt 0 ]; then',
    `  echo $((left - 1)) > '${counter}'`,
    '  hidden=',
    '  while [ "$1" != "--" ]; do if [ "$1" = --ro-bind ] && [ "$2" = /dev/null ]; then hidden=$3; fi; shift; done',
    `  line=$(printf "${prefix}%s: Unable to find \\"/newroot%s\\" in mount table" "$hidden" "$hidden")`,
    ...(split
      ? [`  printf '%s\\n' "$line" | head -c ${cut} >&2`, '  sleep 0.2', `  printf '%s\\n' "$line" | tail -c +${cut + 1} >&2`]
      : [`  printf '%s\\n' "$line" >&2`]),
    '  exit 1',
    'fi',
    'while [ "$1" != "--" ]; do shift; done',
    'shift',
    'exec "$@"',
    '',
  ].join('\n'));
  const codex = join(root, 'codex');
  await writeFile(codex, `#!${process.execPath}
const { appendFileSync, writeFileSync } = require('node:fs');
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(runLog)}, 'run\\n');
process.stdin.resume();
process.stdin.on('end', () => {
  writeFileSync(argv[argv.indexOf('--output-last-message') + 1], JSON.stringify(${JSON.stringify(GATE_CLEAN)}));
  process.exit(0);
});
`);
  await chmod(bwrap, 0o755);
  await chmod(codex, 0o755);
  let rewraps = 0;
  const wrapping = (n: number): GateSandbox => {
    const [folder, entry] = [join(root, `${home} ${n}`), join(root, `${home} ${n}`, `.claude ${n}.json`)];
    return { wrapper: ['--die-with-parent', '--ro-bind', '/', '/', '--ro-bind', '/dev/null', entry], listed: [], configBind: { source: '/dev/null', destination: entry, entry, home: folder } };
  };
  const options: GateOptions = {
    codexPath: codex, cwd: dir, dir, model: undefined, timeoutMs: 30_000, signal: new AbortController().signal, bwrapPath: bwrap, platform: 'linux',
    ...wrapping(0), rewrap: async () => wrapping((rewraps += 1)),
  };
  const lines = async (path: string): Promise<string[]> => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter((line) => line !== '');
  return { options, root, rewraps: () => rewraps, launches: () => lines(launchLog), runs: async () => (await lines(runLog)).length };
}

test('SF-471: the gate\'s bubblewrap that fails once on its hide of the config, rewritten meanwhile, starts again after a short wait under a wrapper built anew; Codex runs once and one config restart names the failed start\'s config under its home', async () => {
  const { options, root, rewraps, launches, runs } = await configBindGate('gate-config-once', 1);
  const restarts: SandboxRestart[] = [];
  const started = Date.now();
  const outcome = await runGate('the prompt', { ...options, onRestart: async (restart) => void restarts.push(restart) });
  assert.ok(outcome.ok, JSON.stringify(outcome));
  assert.deepEqual(outcome.output, GATE_CLEAN);
  // Two launches, the second under the wrapper built anew: its hide of the new config, not the first's.
  const launched = await launches();
  assert.equal(launched.length, 2);
  assert.ok(launched[0]!.includes(`--ro-bind /dev/null ${join(root, 'home 0', '.claude 0.json')} --`), launched[0]);
  assert.ok(launched[1]!.includes(`--ro-bind /dev/null ${join(root, 'home 1', '.claude 1.json')} --`) && !launched[1]!.includes('.claude 0.json'), launched[1]);
  assert.equal(rewraps(), 1);
  assert.equal(await runs(), 1);
  // The failed start's config, spelled ~ under its own home (home 0), not the rebuilt one's.
  assert.deepEqual(restarts, [{ what: "The gate's sandbox", entry: '~/.claude 0.json', restart: 1, of: SANDBOX_RESTARTS, reason: 'config_bind' }]);
  assert.ok(Date.now() - started >= 100);
});

test('SF-471: bwrap\'s line on a failed config bind, its config\'s path holding a multibyte character and the line handed on in two pieces cut inside that character, still matches: the gate starts again', async () => {
  const { options, root, launches, runs } = await configBindGate('gate-config-split', 1, 'hôme', true);
  const restarts: SandboxRestart[] = [];
  const heard: string[] = [];
  const outcome = await runGate('the prompt', { ...options, onStderr: (text) => void heard.push(text), onRestart: async (restart) => void restarts.push(restart) });
  assert.ok(outcome.ok, JSON.stringify(outcome));
  assert.equal((await launches()).length, 2);
  assert.equal(await runs(), 1);
  assert.deepEqual(restarts, [{ what: "The gate's sandbox", entry: '~/.claude 0.json', restart: 1, of: SANDBOX_RESTARTS, reason: 'config_bind' }]);
  // The line came in two pieces, none of them holding a broken character.
  const entry = join(root, 'hôme 0', '.claude 0.json');
  assert.ok(heard.length >= 2, JSON.stringify(heard));
  assert.equal(heard.join(''), `bwrap: Can't bind mount /oldroot/dev/null on /newroot${entry}: Unable to find "/newroot${entry}" in mount table\n`);
  assert.ok(heard.every((text) => !text.includes('�')), JSON.stringify(heard));
});

test('SF-471: a gate cancelled while it waits to start again after a failed config bind starts no more: one launch, nothing built again or written, cancelled', async () => {
  const { options, rewraps, launches, runs } = await configBindGate('gate-config-cancelled', 1);
  const controller = new AbortController();
  const restarts: SandboxRestart[] = [];
  // Cancelled 60 ms after bwrap's line: its start has ended by then, and the wait (100 ms at least) still runs.
  const onStderr = (text: string): void => void (text.includes('in mount table') && setTimeout(() => controller.abort(), 60));
  const outcome = await runGate('the prompt', { ...options, signal: controller.signal, onStderr, onRestart: async (restart) => void restarts.push(restart) });
  assert.ok(!outcome.ok && outcome.message === 'The gate was cancelled.', JSON.stringify(outcome));
  assert.equal((await launches()).length, 1);
  assert.equal(rewraps(), 0);
  assert.equal(await runs(), 0);
  assert.deepEqual(restarts, []);
});
