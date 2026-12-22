// The model of each agent launch (src/execution/workflow-step-model.ts), through the real sf serve,
// runner and CLI with the fake Claude and Codex: every step's own literal of the workflow frozen at
// the claim reaches its process's --model and its published result, and an Implementer turn takes the
// step the workflow stands on, or the one that ran last. Without literals each launch keeps the setting
// its action binding names; a classic claim, a run pinned to the classic engine and a literal the loader
// refuses now, in an older snapshot, use the settings. Some cases read the selection alone from the
// files a job left or holds while it runs.
import assert from 'node:assert/strict';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Config } from '../src/config.js';
import { Core } from '../src/execution/core.js';
import { pinClassic } from '../src/execution/workflow-dispatch-recovery.js';
import { launchModel, type StepModelPorts, turnModel } from '../src/execution/workflow-step-model.js';
import { parseImplementerResult } from '../src/implementer-results.js';
import { type Job, JobStore } from '../src/jobs.js';
import { type HeldLock, tryLock } from '../src/pid-lock.js';
import { saveRegistry } from '../src/registry.js';
import { parseResult } from '../src/review-results.js';
import { lockPath } from '../src/runner.js';
import { writeTask } from '../src/task-file.js';
import type { ModelLaunch } from '../src/workflow-agent.js';
import { CHECKPOINT_FILE, SUPERSEDED, type Superseded, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { place } from '../src/workflow-graph.js';
import { isGroup, type Step } from '../src/workflow-schema.js';
import { SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1 } from '../src/workflow-snapshot.js';
import { alive, exists, gateEnv, iterationDir, mrText, until } from './support/gate.js';
import { call, codexLog, type Env, fakeLog, git, newEnv, newRepo, reviewLog, reviewScript, runCli, runnerPids, script, serve, type Served, stop, task, temp, waitFor } from './support/harness.js';

const TIMEOUT = { timeout: 300_000 };
const T = 'M-1';
const TITLE = 'Greet the reader';
const SETTINGS = { SF_MODEL: 'set-implementer', SF_REVIEW_MODEL: 'set-review', SF_CODEX_MODEL: 'set-codex' };
const CLEAN = { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } };
const FIX = { output: { verdict: 'fix', summary: 'Unchecked.', items: [{ path: 'README.md', problem: 'It greets anyone.', expected: 'Check the reader first.', severity: 'blocker' }], accepted_sensitive: [] } };
const FAILED = { subtype: 'error_during_execution', errors: ['The review broke.'] };
const SIMPLE = { output: { summary: 'Nothing to remove.', suggestions: [] } };
const LAST = { output: { summary: 'One question.', comments: [{ path: 'README.md', line: 1, text: 'Which reader?', kind: 'question' }] } };
const MR_TURN = { write: { [`.software-factory/${T}.mr.md`]: mrText(`feat(${T}): ${TITLE}`) }, text: 'prepared' };
const turn = (text: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ write: { 'README.md': `hello ${text}\n` }, text: `Report of ${text}`, ...extra });
// A turn that tells it started (<name>.started) and waits for the test (<name>.go).
const held = (name: string, extra: Record<string, unknown> = {}): Record<string, unknown> => turn(name, { startFile: `${name}.started`, waitFile: `${name}.go`, ...extra });

// The overlay's own model for each of the seven agent steps, by step.
const STEPS: readonly ModelLaunch[] = ['implement', 'fix', 'mr_text', 'claude_review', 'codex_gate', 'simplify', 'last_review'];
const overlay = (models: Record<string, string>, extra: string[] = []): string => ['schema_version: 1', 'extends: classic', ...extra, 'steps:', ...Object.entries(models).flatMap(([id, model]) => [`  ${id}:`, `    model: ${model}`]), ''].join('\n');
const literals = (prefix: string): Record<string, string> => Object.fromEntries(STEPS.map((id) => [id, `${prefix}-${id}`]));
const OWN = overlay(literals('own'));

interface World { env: Env; repo: string; jobs: JobStore }

// The workspace switched to the workflow engine, as sf workflow engine writes it (src/workspace-engine.ts).
const SWITCHED = {
  schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1,
  history: [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }],
};

// Workspace app with tests, a last review and the overlay given (undefined: none), and its Task; its
// jobs are claimed on the workflow engine unless classic.
async function world(name: string, text: string | undefined, options: { env?: Record<string, string>; front?: string; guard?: boolean; classic?: boolean; test?: string } = {}): Promise<World> {
  const env = await newEnv(name, gateEnv({ SF_SIMPLIFY: 'on', ...SETTINGS, ...options.env }));
  if (options.classic !== true) {
    await mkdir(join(env.state, 'workspace-engines'), { recursive: true, mode: 0o700 });
    await writeFile(join(env.state, 'workspace-engines', 'app.json'), JSON.stringify(SWITCHED), { mode: 0o600 });
  }
  const repo = await newRepo(env, `${name}-repo`, false);
  const skill = join(env.home, 'team-review');
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, 'SKILL.md'), '---\nname: team-review\ndescription: How the team reads a change.\n---\nRead every changed line.\n');
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: options.test ?? 'echo all tests passed', last_review_skill: skill, ...(options.guard === true ? { guard: true } : {}) } } }, env.config);
  if (text !== undefined) {
    await saveOverlay(env, text);
  }
  const jobs = new JobStore(env.state);
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, T, task(T, TITLE).replace('---\n', `---\n${options.front ?? ''}`), jobs);
  return { env, repo, jobs };
}

async function saveOverlay(env: Env, text: string): Promise<void> {
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  await writeFile(join(env.config, 'workflows', 'app.yaml'), text);
}

// Runs work against one sf serve of the environment; a second call is a new serve and a new runner.
async function serving(env: Env, work: (served: Served) => Promise<void>): Promise<void> {
  const served = await serve(env);
  try {
    await work(served);
  } finally {
    await stop(served);
  }
}

const start = (served: Served): Promise<unknown> => call(served, 'start', { workspace: 'app', ticket: T });
const started = (w: World, name: string): Promise<void> => until(`${name} to start`, () => exists(join(w.env.home, `${name}.started`)));
const release = (w: World, name: string): Promise<void> => writeFile(join(w.env.home, `${name}.go`), '');
const jobOf = async (w: World): Promise<Job> => (await w.jobs.read('app', T))!;
const checkpointOf = async (w: World): Promise<WorkflowCheckpointV1> => JSON.parse(await readFile(join(w.jobs.dir('app', T), CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
async function cli(w: World, ...args: string[]): Promise<void> {
  const done = await runCli(w.env, args);
  assert.equal(done.code, 0, done.stdout + done.stderr);
}

// The model each process was started with: --model <m> or --model=<m>, undefined without one.
const modelArgs = (runs: Array<{ argv: string[] }>): Array<string | undefined> => runs.map(({ argv }) => {
  const at = argv.findIndex((arg) => arg === '--model' || arg.startsWith('--model='));
  return at < 0 ? undefined : argv[at] === '--model' ? argv[at + 1] : argv[at]!.slice('--model='.length);
});
const resumed = ({ argv }: { argv: string[] }): string | undefined => argv.find((arg) => arg.startsWith('--resume='))?.slice('--resume='.length) ?? (argv.includes('--resume') ? argv[argv.indexOf('--resume') + 1] : undefined);
const turnArgs = async (w: World): Promise<Array<string | undefined>> => modelArgs(await fakeLog(w.env));
const reviewArgs = async (w: World): Promise<Array<string | undefined>> => modelArgs(await reviewLog(w.env));
const gateArgs = async (w: World): Promise<Array<string | undefined>> => [...new Set(modelArgs(await codexLog(w.env)))];

async function resultsIn<R>(dir: string, stem: string, parse: (value: unknown) => R | undefined): Promise<R[]> {
  const names = (await readdir(dir)).filter((name) => name.startsWith(`${stem}.result-`)).sort();
  return Promise.all(names.map(async (name) => {
    const result = parse(JSON.parse(await readFile(join(dir, name), 'utf8')));
    assert.ok(result !== undefined, name);
    return result;
  }));
}
// The model every published Implementer turn asked for, oldest first; the reviewers' of an iteration.
const turnResults = async (w: World): Promise<Array<string | null>> => (await resultsIn(w.jobs.dir('app', T), 'implementer', parseImplementerResult)).map((result) => result.metrics.model);
const results = async (w: World, stem: 'review' | 'gate' | 'simplify' | 'last-review', iteration: number): Promise<Array<string | null>> => (await resultsIn(iterationDir(w.env, T, iteration), stem, (value) => parseResult(value))).map((result) => result.metrics.model);
async function gateRecord(w: World, iteration: number): Promise<unknown[]> {
  const record = JSON.parse(await readFile(join(iterationDir(w.env, T, iteration), 'gate.json'), 'utf8')) as Record<string, unknown>;
  return [record.model, record.model_source];
}

// The selection of the job's next launch as a new runner makes it, from its files alone.
const ports = (w: World): StepModelPorts => ({ store: { jobs: w.jobs }, settings: { config: { model: SETTINGS.SF_MODEL, reviewModel: SETTINGS.SF_REVIEW_MODEL, codexModel: SETTINGS.SF_CODEX_MODEL } as Config } });
const nextTurn = async (w: World): Promise<string | undefined> => (await turnModel(ports(w), await jobOf(w))).model;
const nextLaunch = async (w: World, handler: ModelLaunch): Promise<string | undefined> => (await launchModel(ports(w), await jobOf(w), handler)).model;

test('each agent step launches with its own model of the workflow frozen at the claim, the Task\'s override over the overlay\'s; its result and gate.json name it; Fix keeps the session; a quick fix pins the run to the settings', TIMEOUT, async () => {
  const w = await world('step-model-all', OWN, { front: 'overrides: simplify:model=task-simplify\n' });
  await script(w.env, [held('world'), turn('reader'), MR_TURN, turn('quick reader'), MR_TURN]);
  await reviewScript(w.env, [FIX, CLEAN, SIMPLE, LAST, CLEAN, LAST]);
  await serving(w.env, async (served) => {
    await start(served);
    await started(w, 'world');
    // An edit after the claim reaches none of the job's launches.
    await saveOverlay(w.env, overlay(literals('late')));
    await release(w, 'world');
    await waitFor(served, T, 'ready_for_human_review', 2);
    const turns = await fakeLog(w.env);
    assert.deepEqual(modelArgs(turns), ['own-implement', 'own-fix', 'own-mr_text']);
    assert.equal(resumed(turns[1]!), turns[0]!.sessionId);
    assert.deepEqual(await reviewArgs(w), ['own-claude_review', 'own-claude_review', 'task-simplify', 'own-last_review']);
    assert.deepEqual(await gateArgs(w), ['own-codex_gate']);
    assert.deepEqual(await turnResults(w), ['own-implement', 'own-fix', 'own-mr_text']);
    for (const iteration of [1, 2]) {
      assert.deepEqual([await results(w, 'review', iteration), await results(w, 'gate', iteration), await gateRecord(w, iteration)], [['own-claude_review'], ['own-codex_gate'], ['own-codex_gate', 'overlay']]);
    }
    assert.deepEqual([await results(w, 'simplify', 2), await results(w, 'last-review', 2)], [['task-simplify'], ['own-last_review']]);
    await cli(w, 'quickfix', 'app', T, 'Say it quickly.');
    await waitFor(served, T, 'ready_for_human_review', 3);
    assert.equal((await jobOf(w)).workflow_superseded, 'quick_fix');
    assert.deepEqual((await turnArgs(w)).slice(3), ['set-implementer', 'set-implementer']);
    assert.deepEqual(await turnResults(w), await turnArgs(w));
  });
});

test('a resumed turn and a continued one keep Implement\'s model; a command at the review pins the run, and every launch after it uses the settings, in a new runner too', TIMEOUT, async () => {
  const w = await world('step-model-extra', OWN);
  await script(w.env, [held('paused'), held('resumed', { maxTurns: true }), turn('continued'), turn('go on'), turn('fixed'), turn('go on again'), MR_TURN]);
  await reviewScript(w.env, [FAILED, FIX, FAILED, CLEAN, SIMPLE, LAST]);
  await serving(w.env, async (served) => {
    await start(served);
    await started(w, 'paused');
    await cli(w, 'pause', 'app', T);
    await waitFor(served, T, 'paused');
    await cli(w, 'resume', 'app', T);
    await started(w, 'resumed');
    await release(w, 'resumed');
    await waitFor(served, T, 'needs_human', 1);
    assert.equal((await jobOf(w)).workflow_superseded, undefined);
    const before = await turnArgs(w);
    assert.deepEqual([before.slice(-2), [...new Set(before)], await reviewArgs(w), await gateArgs(w)], [['own-implement', 'own-implement'], ['own-implement'], ['own-claude_review'], ['own-codex_gate']]);
    // A failed launch's result names the model it asked for.
    assert.deepEqual(await results(w, 'review', 1), ['own-claude_review']);
    await cli(w, 'say', 'app', T, 'Go on.');
    await waitFor(served, T, 'needs_human', 3);
    assert.equal((await jobOf(w)).workflow_superseded, 'command');
    assert.deepEqual((await turnArgs(w)).slice(before.length), ['set-implementer', 'set-implementer']);
  });
  await serving(w.env, async (served) => {
    await cli(w, 'say', 'app', T, 'Go on.');
    await waitFor(served, T, 'ready_for_human_review', 4);
  });
  const turns = await fakeLog(w.env);
  assert.deepEqual(modelArgs(turns).filter((model) => model !== 'own-implement'), Array(4).fill('set-implementer'));
  assert.deepEqual((await turnResults(w)).slice(-4), Array(4).fill('set-implementer'));
  assert.deepEqual((await reviewArgs(w)).slice(1), Array(5).fill('set-review'));
  assert.deepEqual([await results(w, 'review', 4), await results(w, 'gate', 4), await gateRecord(w, 4), await results(w, 'simplify', 4), await results(w, 'last-review', 4)],
    [['set-review'], ['set-codex'], ['set-codex', 'env'], ['set-review'], ['set-review']]);
  // The new runner's turns resume the session of the pinned run.
  assert.deepEqual(turns.slice(-3).map(resumed), Array(3).fill(turns.at(-4)!.sessionId));
});

// A guarded workspace beside a private one, whose tickets (ABC-1) no published text may name.
async function guardedWorld(name: string): Promise<World> {
  const w = await world(name, OWN, { guard: true });
  const other = join(temp, `${name}-other`);
  await mkdir(join(other, '.software-factory'), { recursive: true });
  git(other, 'init', '-q', '-b', 'main');
  git(other, 'config', 'user.email', 'me@users.noreply.github.com');
  await writeFile(join(other, '.software-factory', 'ABC-1.md'), '# ABC-1\n');
  git(other, 'add', '.');
  git(other, 'commit', '-q', '-m', 'task');
  const file = join(w.env.config, 'workspaces.json');
  const registry = JSON.parse(await readFile(file, 'utf8')) as { workspaces: Record<string, unknown> };
  await writeFile(file, JSON.stringify({ workspaces: { ...registry.workspaces, 'product-frontend': { read_checkout: other } } }));
  return w;
}
const NAMES_TICKET = { write: { 'a.txt': 'see ABC-123 here\n' }, text: 'one' };
const NAMES_NONE = { write: { 'a.txt': 'see the other ticket\n' }, text: 'two' };

test('a rebase conflict\'s turn, taken while the workflow stands on Commit, takes the model of the step that ran last, the MR text', TIMEOUT, async () => {
  const w = await world('step-model-conflict', OWN);
  await script(w.env, [held('world'), MR_TURN, turn('world and upstream')]);
  await reviewScript(w.env, [CLEAN, LAST, FAILED]);
  await serving(w.env, async (served) => {
    await start(served);
    await started(w, 'world');
    // The target moves in the line the job changes.
    await writeFile(join(w.repo, 'README.md'), 'hello upstream\n');
    git(w.repo, 'commit', '-q', '-am', 'upstream');
    await release(w, 'world');
    // The resolution goes back to review, whose failure ends the case.
    await waitFor(served, T, 'needs_human', 2);
  });
  const turns = await fakeLog(w.env);
  assert.match(String(turns[2]!.prompt), /conflict/);
  assert.equal(resumed(turns[2]!), turns[1]!.sessionId);
  assert.deepEqual([modelArgs(turns), await turnResults(w)], [['own-implement', 'own-mr_text', 'own-mr_text'], ['own-implement', 'own-mr_text', 'own-mr_text']]);
  // The turn is Commit's own on the workflow engine, not a classic one.
  const { superseded, attempts } = await checkpointOf(w);
  assert.deepEqual([(await jobOf(w)).workflow_superseded, superseded, Object.values(attempts).filter((record) => record.turn_stamp !== undefined).map((record) => [record.stepId, record.turn_stamp!.role])],
    [undefined, undefined, [['commit', 'rebase']]]);
});

test('a Guard Fix, which pins the run to the classic engine before it is written, uses the setting', TIMEOUT, async () => {
  const w = await guardedWorld('step-model-guard');
  await script(w.env, [turn('world'), NAMES_TICKET, NAMES_NONE, MR_TURN]);
  await reviewScript(w.env, [FIX, CLEAN, SIMPLE, LAST]);
  await serving(w.env, async (served) => {
    await start(served);
    await until('the Guard Fix\'s result', async () => (await turnResults(w)).length >= 3);
  });
  assert.match((await w.jobs.readFix('app', T, { kind: 'iteration', n: 2 }))!, /^## Fix 2: Guard$/m);
  assert.deepEqual([(await jobOf(w)).workflow_superseded, (await checkpointOf(w)).superseded], ['delivery', 'delivery']);
  assert.deepEqual([(await turnArgs(w)).slice(0, 3), (await turnResults(w)).slice(0, 3)], [['own-implement', 'own-fix', 'set-implementer'], ['own-implement', 'own-fix', 'set-implementer']]);
});

// The run pinned as its command would, with sf serve and the runner gone.
async function pin(w: World, kind: Superseded): Promise<void> {
  const core = new Core({ stateDir: w.env.state } as Config, async () => assert.fail('no workspace'), () => undefined, '', {});
  // The stopped serve's runner may still be ending: its lock is the sign it is gone.
  let lock: HeldLock | undefined;
  await until('the runner to end', async () => {
    const taken = await tryLock(lockPath(w.jobs.dir('app', T)));
    lock = 'held' in taken ? taken.held : undefined;
    return lock !== undefined;
  });
  try {
    await pinClassic({ store: core, locks: core, settings: core }, await jobOf(w), kind);
  } finally {
    await lock!.release();
  }
}

test('each kind of pin, on the job or in the checkpoint alone, leaves the launches their settings, whatever copy of the job the caller holds', TIMEOUT, async () => {
  const w = await world('step-model-pin', OWN);
  await script(w.env, [turn('world')]);
  await reviewScript(w.env, [FAILED]);
  await serving(w.env, async (served) => {
    await start(served);
    await waitFor(served, T, 'needs_human', 1);
  });
  // The workflow stands on the review round, and Implement's attempt ran last.
  assert.equal(await nextTurn(w), 'own-implement');
  const files = ['job.json', CHECKPOINT_FILE].map((name) => join(w.jobs.dir('app', T), name));
  const [job, checkpoint] = await Promise.all(files.map((file) => readFile(file))) as [Buffer, Buffer];
  const unpinned = await jobOf(w);
  for (const kind of SUPERSEDED) {
    await writeFile(files[0]!, job);
    await writeFile(files[1]!, checkpoint);
    await pin(w, kind);
    assert.deepEqual([(await jobOf(w)).workflow_superseded, (await checkpointOf(w)).superseded], [kind, kind]);
    const selected = async (): Promise<unknown[]> => [await turnModel(ports(w), unpinned), await launchModel(ports(w), unpinned, 'codex_gate'), await launchModel(ports(w), unpinned, 'simplify')];
    const settings = [{ model: 'set-implementer', literal: false }, { model: 'set-codex', literal: false }, { model: 'set-review', literal: false }];
    assert.deepEqual(await selected(), settings, kind);
    // The pin's first write alone: job.json does not name it yet.
    await writeFile(files[0]!, job);
    assert.deepEqual(await selected(), settings, `${kind}, checkpoint alone`);
  }
});

// One job through all seven agent steps, and what they were launched with.
async function sevenSteps(name: string, text: string | undefined, env: Record<string, string>, classic = false): Promise<{ w: World; turns: unknown[]; reviews: unknown[]; gates: unknown[] }> {
  const w = await world(name, text, { env, classic });
  await script(w.env, [turn('world'), turn('reader'), MR_TURN]);
  await reviewScript(w.env, [FIX, CLEAN, SIMPLE, LAST]);
  await serving(w.env, async (served) => {
    await start(served);
    await waitFor(served, T, 'ready_for_human_review', 2);
  });
  assert.deepEqual(await turnResults(w), (await turnArgs(w)).map((model) => model ?? null));
  return { w, turns: await turnArgs(w), reviews: await reviewArgs(w), gates: await gateArgs(w) };
}

const FROM_SETTINGS = { turns: Array(3).fill('set-implementer'), reviews: Array(4).fill('set-review'), gates: ['set-codex'] };
const NO_MODEL = { turns: Array(3).fill(undefined), reviews: Array(4).fill(undefined), gates: [undefined] };

test('a job claimed on classic uses the settings, whatever the overlay says', TIMEOUT, async () => {
  const { w, ...launched } = await sevenSteps('step-model-classic', OWN, {}, true);
  assert.equal((await jobOf(w)).engine, 'classic');
  assert.deepEqual(launched, FROM_SETTINGS);
});

test('without literals the stock bindings give each launch its setting, and none when the settings are unset', TIMEOUT, async () => {
  const { w, ...launched } = await sevenSteps('step-model-stock', undefined, {});
  assert.deepEqual(launched, FROM_SETTINGS);
  assert.deepEqual(await gateRecord(w, 2), ['set-codex', 'env']);
  const { w: _w, ...unset } = await sevenSteps('step-model-unset', undefined, { SF_MODEL: '', SF_REVIEW_MODEL: '', SF_CODEX_MODEL: '' });
  assert.deepEqual(unset, NO_MODEL);
});

test('a null model follows its action\'s changed binding, and a binding without a model or to another setting leaves it to the provider', TIMEOUT, async () => {
  const bindings = ['bindings:', '  actions:', '    fix: {executor: claude, handler: fix, settings: {model: SF_REVIEW_MODEL, session: SF_FIX_SESSION}}', '    simplify: {executor: claude, handler: simplify, settings: {model: SF_MODEL}}',
    '    mr_text: {executor: claude, handler: mr_text}', '    claude_review: {executor: claude, handler: claude_review, settings: {model: SF_REVIEW_EFFORT}}', '    codex_gate: {executor: codex, handler: codex_gate}'];
  const { w: _w, ...launched } = await sevenSteps('step-model-bindings', overlay({ fix: 'null', simplify: 'null', codex_gate: 'null' }, bindings), {});
  assert.deepEqual(launched, { turns: ['set-implementer', 'set-review', undefined], reviews: [undefined, undefined, 'set-implementer', 'set-review'], gates: [undefined] });
});

// The job's frozen workflow as an older loader could have frozen it, its checkpoint bound to it.
async function refreeze(w: World, change: (workflow: WorkflowSnapshotV1['workflow']) => void): Promise<void> {
  const [snapshotFile, checkpointFile] = [SNAPSHOT_FILE, CHECKPOINT_FILE].map((name) => join(w.jobs.dir('app', T), name)) as [string, string];
  const { payload } = JSON.parse(await readFile(snapshotFile, 'utf8')) as { payload: WorkflowSnapshotV1 };
  change(payload.workflow);
  const digest = workflowSnapshotDigest(payload);
  await writeFile(snapshotFile, `${JSON.stringify({ digest, payload }, null, 2)}\n`);
  await writeFile(checkpointFile, `${JSON.stringify({ ...JSON.parse(await readFile(checkpointFile, 'utf8')) as object, snapshot_digest: digest }, null, 2)}\n`);
}
// A copy of the job's folder as it is now, in a state directory of its own.
async function copied(w: World, name: string): Promise<World> {
  const jobs = new JobStore(join(temp, name));
  await cp(w.jobs.dir('app', T), jobs.dir('app', T), { recursive: true });
  return { ...w, jobs };
}

test('a literal an older snapshot holds and its launch does not take leaves that launch its setting, and the job goes on', TIMEOUT, async () => {
  const w = await world('step-model-older', OWN);
  await script(w.env, [held('world'), MR_TURN]);
  await reviewScript(w.env, [CLEAN, LAST]);
  await serving(w.env, async (served) => {
    await start(served);
    await started(w, 'world');
    // The gate's step on an executor that is not Codex's.
    await refreeze(w, (workflow) => void (workflow.bindings.executors!.codex!.handler = 'claude'));
    await release(w, 'world');
    await waitFor(served, T, 'ready_for_human_review', 1);
  });
  assert.deepEqual([await gateArgs(w), await results(w, 'gate', 1), await gateRecord(w, 1)], [['set-codex'], ['set-codex'], ['set-codex', 'env']]);
  assert.deepEqual([await turnArgs(w), await reviewArgs(w)], [['own-implement', 'own-mr_text'], ['own-claude_review', 'own-last_review']]);
});

test('while the review round runs, a reviewer takes its own child\'s model and a turn Implement\'s; children of one handler that differ, and a handler nothing launches, leave the setting', TIMEOUT, async () => {
  const w = await world('step-model-round', OWN);
  await script(w.env, [turn('world')]);
  await reviewScript(w.env, [{ ...FAILED, startFile: 'review.started', waitFile: 'review.go' }]);
  await serving(w.env, async (served) => {
    await start(served);
    await started(w, 'review');
    const round = await copied(w, 'step-model-round-copy');
    assert.deepEqual([await nextLaunch(round, 'claude_review'), await nextTurn(round)], ['own-claude_review', 'own-implement']);
    const twins = (model?: string) => (workflow: WorkflowSnapshotV1['workflow']): void => {
      workflow.bindings.actions!.codex_gate!.handler = 'claude_review';
      for (const { node } of place(workflow.flow)) {
        if (model !== undefined && (node.id === 'claude_review' || node.id === 'codex_gate')) {
          (node as Step).model = model;
        }
      }
    };
    await refreeze(round, twins());
    assert.equal(await nextLaunch(round, 'claude_review'), 'set-review');
    await refreeze(round, twins('one-model'));
    assert.equal(await nextLaunch(round, 'claude_review'), 'one-model');
    await refreeze(round, (workflow) => void (workflow.bindings.actions!.implement!.handler = 'arbiter'));
    assert.equal(await nextTurn(round), 'set-implementer');
    // A snapshot that cannot be read stops no launch either.
    await writeFile(join(round.jobs.dir('app', T), SNAPSHOT_FILE), '{');
    assert.deepEqual([await nextLaunch(round, 'claude_review'), await nextTurn(round)], ['set-review', 'set-implementer']);
    await release(w, 'review');
    await waitFor(served, T, 'needs_human', 1);
  });
});

// The template's own simplification step off, and one inserted after it.
const TIDY = ['schema_version: 1', 'extends: classic', 'steps:', '  simplify:', '    model: own-simplify', '    enabled: false',
  'insert_after:', '  - after: simplify', '    step: {id: tidy, executor: claude, action: simplify, model: own-tidy, session: fresh, when: {fact: simplify_due, equals: true}}', ''].join('\n');
const SUGGESTED = { output: { summary: 'One line too many.', suggestions: [{ path: 'extra.txt', what: 'The second greeting.', why: 'Nobody reads it.', saves_lines: 1, ledger_ids: [] }] } };

test('the simplification pass takes the model of the first enabled simplification step after Clean: an inserted one\'s with the template\'s own off', TIMEOUT, async () => {
  const w = await world('step-model-tidy', TIDY);
  await script(w.env, [turn('world'), turn('reader', { write: { 'README.md': 'hello reader\n', 'extra.txt': 'hello again\n' } })]);
  await reviewScript(w.env, [FIX, CLEAN, SUGGESTED]);
  await serving(w.env, async (served) => {
    await start(served);
    await waitFor(served, T, 'needs_human', 2);
  });
  assert.deepEqual([(await jobOf(w)).error?.code, (await reviewArgs(w)).at(-1), await results(w, 'simplify', 2)], ['simplify_offered', 'own-tidy', ['own-tidy']]);
  // The step the offer's result is bound to.
  assert.equal((await checkpointOf(w)).position.stepId, 'tidy');
});

test('a turn at a stopped MR preparation whose MR text child was skipped, as an older workflow holds it, takes the step that ran last', TIMEOUT, async () => {
  const w = await world('step-model-skipped', OWN, { test: 'false', env: { SF_SIMPLIFY: 'off' } });
  // The tests fail past their two Fixes.
  await script(w.env, [held('world'), turn('first fix'), turn('second fix')]);
  await reviewScript(w.env, [CLEAN, CLEAN, CLEAN]);
  await serving(w.env, async (served) => {
    await start(served);
    await started(w, 'world');
    // The MR text inside mr_prep, after the checks.
    await refreeze(w, (workflow) => {
      const groups = place(workflow.flow).flatMap(({ node }) => (isGroup(node) ? [node] : []));
      const holder = groups.find((group) => group.children.some((child) => child.id === 'mr_text'))!;
      const at = holder.children.findIndex((child) => child.id === 'mr_text');
      groups.find((group) => group.id === 'mr_prep')!.children.push(...holder.children.splice(at, 1));
    });
    await release(w, 'world');
    await waitFor(served, T, 'needs_human', 3);
  });
  const checkpoint = await checkpointOf(w);
  const skipped = Object.values(checkpoint.attempts).findLast((record) => record.stepId === 'mr_text');
  assert.deepEqual([(await jobOf(w)).error?.code, checkpoint.position.stepId, skipped?.disposition], ['tests_failed', 'mr_prep', 'completed']);
  assert.deepEqual([await turnArgs(w), await nextTurn(w)], [['own-implement', 'own-fix', 'own-fix'], 'own-fix']);
});

for (const [name, text, model] of [['bound', undefined, null], ['literal', OWN, 'own-simplify']] as const) {
  test(`a simplification pass cut off with its runner records the ${name} model it asked for${model === null ? ' as unknown, never the setting of the runner that picks it up' : ''}`, TIMEOUT, async () => {
    const w = await world(`step-model-cut-${name}`, text);
    await script(w.env, [turn('world'), turn('reader'), MR_TURN]);
    await reviewScript(w.env, [FIX, CLEAN, { ...SIMPLE, startFile: 'pass.started', waitFile: 'pass.go' }, LAST]);
    const served = await serve(w.env);
    await start(served);
    await started(w, 'pass');
    const [runner] = await runnerPids(w.jobs.dir('app', T));
    await stop(served, 'SIGKILL');
    process.kill(-runner!, 'SIGKILL');
    await until('the runner to die', async () => !alive(runner!));
    w.env.extra = { ...w.env.extra, SF_REVIEW_MODEL: 'set-later' };
    await serving(w.env, async (again) => void (await waitFor(again, T, 'ready_for_human_review', 2)));
    // The pass that was cut off left no line in the log, and none ran again; the last review took the new setting.
    assert.equal((await reviewArgs(w)).at(-1), text === undefined ? 'set-later' : 'own-last_review');
    assert.equal((await reviewArgs(w)).length, 3);
    assert.deepEqual(await results(w, 'simplify', 2), [model]);
  });
}
