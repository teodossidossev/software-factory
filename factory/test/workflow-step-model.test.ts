// The model and turn limits of each agent launch, and the limits and the rules of a job's reviews (src/execution/workflow-step-model.ts), through the real sf serve,
// runner and CLI with the fake Claude and Codex: every step's own literal of the workflow frozen at
// the claim reaches its process's --model and its published result, and an Implementer turn takes the
// step the workflow stands on, or the one that ran last, with that step's effort as its --effort (none
// without one in the file). A Claude reviewer's --effort and its result name its step's effort, else
// SF_REVIEW_EFFORT's. Without literals each launch keeps the setting
// its action binding names; a classic claim, a run pinned to the classic engine and a literal the loader
// refuses now, in an older snapshot, use the settings. Some cases read the selection alone from the
// files a job left or holds while it runs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { Config } from '../src/config.js';
import { Core } from '../src/execution/core.js';
import { pinClassic } from '../src/execution/workflow-dispatch-recovery.js';
import { launchModel, quickFixLimits, reviewLimits, reviewRules, type StepModelPorts, turnModel } from '../src/execution/workflow-step-model.js';
import type { ReviewRules } from '../src/gate-level.js';
import { parseImplementerResult } from '../src/implementer-results.js';
import { type Job, JobStore } from '../src/jobs.js';
import { type HeldLock, tryLock } from '../src/pid-lock.js';
import { saveRegistry } from '../src/registry.js';
import { parseResult } from '../src/review-results.js';
import type { ReviewLimits } from '../src/round.js';
import { lockPath } from '../src/runner.js';
import { writeTask } from '../src/task-file.js';
import type { ModelLaunch } from '../src/workflow-agent.js';
import { CHECKPOINT_FILE, SUPERSEDED, type Superseded, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { place } from '../src/workflow-graph.js';
import { isGroup, LIMIT_NAMES, type Step } from '../src/workflow-schema.js';
import type { ReviewRoundInputV1 } from '../src/workflow-review-input.js';
import { SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1 } from '../src/workflow-snapshot.js';
import { alive, eventsOf, exists, gateEnv, iterationDir, mrText, until } from './support/gate.js';
import { call, codexLog, codexScript, type Env, fakeLog, git, newEnv, newRepo, refused, reviewLog, reviewScript, runCli, runnerPids, script, serve, type Served, stop, task, temp, waitFor } from './support/harness.js';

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
const overlay = (models: Record<string, string>, extra: string[] = [], efforts: Record<string, string> = {}): string => ['schema_version: 1', 'extends: classic', ...extra, 'steps:',
  ...Object.entries(models).flatMap(([id, model]) => [`  ${id}:`, `    model: ${model}`, ...(efforts[id] !== undefined ? [`    effort: ${efforts[id]}`] : [])]), ''].join('\n');
const literals = (prefix: string): Record<string, string> => Object.fromEntries(STEPS.map((id) => [id, `${prefix}-${id}`]));
const OWN = overlay(literals('own'));
// OWN with an effort of its own on each Claude step; the three reviewers' differ, and none is SF_REVIEW_EFFORT's default.
const EFFORTS = { implement: 'low', fix: 'xhigh', mr_text: 'medium', claude_review: 'medium', simplify: 'max', last_review: 'low' };
const TUNED = overlay(literals('own'), [], EFFORTS);
// An overlay's turn limits, each different from the template's and from CAPS, the settings beside them.
const limitsLine = (turns: number, continues: number, review: number): string => `limits: {implementer_max_turns: ${turns}, implementer_turn_limit_continues: ${continues}, review_max_turns: ${review}}`;
const LIMITED = limitsLine(9, 1, 7);
const limited = (line: string): string => `schema_version: 1\nextends: classic\n${line}\n`;
// LIMITED with the limits of the reviews beside them (reviewLimitsOf(true, 4, 2, 8_000_000, 100)), then
// with a quick fix's size and the minutes of a hung command too (workOf(60, 4, 25)).
const REVIEW_LIMITED = LIMITED.replace('}', ', stalled_review_rounds: 4, stalled_gate_rounds: 2, gate_token_budget: {tokens_per_block: 8000000, changed_lines_per_block: 100}}');
const ALL_LIMITED = REVIEW_LIMITED.replace(/\}$/, ', quick_fix_max_lines: 60, quick_fix_max_files: 4, tool_stall_minutes: 25}');
const CAPS = { SF_MAX_TURNS: '40', SF_TURN_LIMIT_CONTINUES: '2', SF_REVIEW_MAX_TURNS: '30' };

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
const snapshotOf = async (w: World): Promise<{ payload: WorkflowSnapshotV1 }> => JSON.parse(await readFile(join(w.jobs.dir('app', T), SNAPSHOT_FILE), 'utf8')) as { payload: WorkflowSnapshotV1 };
const checkpointOf = async (w: World): Promise<WorkflowCheckpointV1> => JSON.parse(await readFile(join(w.jobs.dir('app', T), CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
async function cli(w: World, ...args: string[]): Promise<void> {
  const done = await runCli(w.env, args);
  assert.equal(done.code, 0, done.stdout + done.stderr);
}

// A flag's value each process was started with: --flag <v> or --flag=<v>, undefined without one.
const flagArgs = (flag: string, runs: Array<{ argv: string[] }>): Array<string | undefined> => runs.map(({ argv }) => {
  const at = argv.findIndex((arg) => arg === flag || arg.startsWith(`${flag}=`));
  return at < 0 ? undefined : argv[at] === flag ? argv[at + 1] : argv[at]!.slice(flag.length + 1);
});
const modelArgs = (runs: Array<{ argv: string[] }>): Array<string | undefined> => flagArgs('--model', runs);
// The turn caps of the Implementer's turns and of the Claude reviewers' sessions, in order.
const turnCaps = async (w: World): Promise<number[]> => flagArgs('--max-turns', await fakeLog(w.env)).map(Number);
const caps = async (w: World): Promise<{ turns: number[]; reviews: number[] }> => ({ turns: await turnCaps(w), reviews: flagArgs('--max-turns', await reviewLog(w.env)).map(Number) });
const resumed = ({ argv }: { argv: string[] }): string | undefined => argv.find((arg) => arg.startsWith('--resume='))?.slice('--resume='.length) ?? (argv.includes('--resume') ? argv[argv.indexOf('--resume') + 1] : undefined);
const turnArgs = async (w: World): Promise<Array<string | undefined>> => modelArgs(await fakeLog(w.env));
// The effort each Implementer turn's process was started with, and the Claude reviewers'.
const turnEfforts = async (w: World): Promise<Array<string | undefined>> => flagArgs('--effort', await fakeLog(w.env));
const reviewEfforts = async (w: World): Promise<Array<string | undefined>> => flagArgs('--effort', await reviewLog(w.env));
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
type Stem = 'review' | 'gate' | 'simplify' | 'last-review';
const metrics = async (w: World, stem: Stem, iteration: number): Promise<Array<{ model: string | null; effort: string | null }>> => (await resultsIn(iterationDir(w.env, T, iteration), stem, (value) => parseResult(value))).map((result) => result.metrics);
const results = async (w: World, stem: Stem, iteration: number): Promise<Array<string | null>> => (await metrics(w, stem, iteration)).map(({ model }) => model);
// The effort every published reviewer's result of an iteration names, oldest first.
const resultEfforts = async (w: World, stem: Stem, iteration: number): Promise<Array<string | null>> => (await metrics(w, stem, iteration)).map(({ effort }) => effort);
async function gateRecord(w: World, iteration: number): Promise<unknown[]> {
  const record = JSON.parse(await readFile(join(iterationDir(w.env, T, iteration), 'gate.json'), 'utf8')) as Record<string, unknown>;
  return [record.model, record.model_source];
}

// The selection of the job's next launch as a new runner makes it, from its files alone.
const ports = (w: World): StepModelPorts => ({
  store: { jobs: w.jobs },
  settings: { config: { model: SETTINGS.SF_MODEL, reviewModel: SETTINGS.SF_REVIEW_MODEL, codexModel: SETTINGS.SF_CODEX_MODEL, maxTurns: 40, turnLimitContinues: 2, reviewMaxTurns: 30, maxIterations: 8, gateMaxRounds: 7, gateMaxTokens: 9000,
    gateLevel: 'auto', gateFullPaths: ['set-full/**'], sensitivePaths: ['set-sensitive/**'] } as unknown as Config },
});
// The rules of the job's reviews from its files alone, those of ports' settings, and a settings file's lines that state all three.
const nextRules = async (w: World): Promise<ReviewRules> => reviewRules(ports(w), await jobOf(w));
const FACTORY_RULES: ReviewRules = { setting: 'auto', fullPaths: ['set-full/**'], sensitivePaths: ['set-sensitive/**'] };
const RULED = 'reviews: {gate_level: full, gate_full_paths: ["own-full/**"], sensitive_paths: ["own-sensitive/**"]}';
const OWN_RULES: ReviewRules = { setting: 'full', fullPaths: ['own-full/**'], sensitivePaths: ['own-sensitive/**'], stated: ['gate_level', 'gate_full_paths'] };
// The limits of the job's next launches from its files alone: the turn's cap, whether it is frozen and its continuations, then the reviewers' cap.
async function nextLimits(w: World): Promise<unknown[]> {
  const { maxTurns, frozenCap, turnLimitContinues } = await turnModel(ports(w), await jobOf(w));
  return [maxTurns, frozenCap, turnLimitContinues, (await launchModel(ports(w), await jobOf(w), 'claude_review')).maxTurns];
}
const FACTORY_LIMITS = [40, false, 2, 30];
// The limits of the job's reviews as its next round takes them, and those of ports' settings.
const nextReviewLimits = async (w: World): Promise<ReviewLimits> => reviewLimits(ports(w), await jobOf(w));
const reviewLimitsOf = (frozen: boolean, rounds: number, gateRounds: number, tokens: number, lines: number): ReviewLimits => ({
  stalled_review_rounds: { value: rounds, frozen }, stalled_gate_rounds: { value: gateRounds, frozen }, gate_token_budget: { value: { tokens_per_block: tokens, changed_lines_per_block: lines }, frozen },
});
const FACTORY_REVIEW_LIMITS = reviewLimitsOf(false, 8, 7, 9000, 2000);
// A quick fix's size and the watch of a turn, as the job's next ones take them from its files under
// ports' settings with these three beside them; without a watch the turn has no such field.
const WORK_SETTINGS = { quickFixMaxLines: 50, quickFixMaxFiles: 5, toolStallMin: 15 };
async function nextWork(w: World, set: Partial<Config> = WORK_SETTINGS, job?: Job): Promise<unknown[]> {
  const given = ports(w);
  const own: StepModelPorts = { ...given, settings: { ...given.settings, config: { ...given.settings.config, ...set } } };
  const at = job ?? await jobOf(w);
  const selection = await turnModel(own, at);
  return [await quickFixLimits(own, at), ...(Object.hasOwn(selection, 'toolStall') ? [selection.toolStall] : [])];
}
const watch = (minutes: number): { afterMs: number } => ({ afterMs: minutes * 60_000 });
const workOf = (maxLines: number, maxFiles: number, minutes: number): unknown[] => [{ maxLines, maxFiles }, watch(minutes)];
const FACTORY_WORK = workOf(50, 5, 15);
const nextTurn = async (w: World): Promise<string | undefined> => (await turnModel(ports(w), await jobOf(w))).model;
// The model and the effort of the job's next turn.
async function nextRun(w: World): Promise<Array<string | undefined>> {
  const { model, effort } = await turnModel(ports(w), await jobOf(w));
  return [model, effort];
}
const nextLaunch = async (w: World, handler: ModelLaunch): Promise<string | undefined> => (await launchModel(ports(w), await jobOf(w), handler)).model;

test('each agent step launches with its own model of the workflow frozen at the claim, and each Claude step with its own effort, the Task\'s override over the overlay\'s; its result and gate.json name the model, and a reviewer\'s result its effort; Fix keeps the session; so does each step a quick fix runs again', TIMEOUT, async () => {
  const w = await world('step-model-all', TUNED, { front: 'overrides: simplify:model=task-simplify, fix:effort=max\n' });
  await script(w.env, [held('world'), turn('reader'), MR_TURN, turn('quick reader'), MR_TURN]);
  await reviewScript(w.env, [FIX, CLEAN, SIMPLE, LAST, CLEAN, LAST]);
  await serving(w.env, async (served) => {
    await start(served);
    await started(w, 'world');
    // An edit after the claim reaches none of the job's launches.
    await saveOverlay(w.env, overlay(literals('late'), [], Object.fromEntries(Object.keys(EFFORTS).map((id) => [id, 'high']))));
    await release(w, 'world');
    await waitFor(served, T, 'ready_for_human_review', 2);
    const turns = await fakeLog(w.env);
    assert.deepEqual(modelArgs(turns), ['own-implement', 'own-fix', 'own-mr_text']);
    // The turns' efforts reach their processes alone, not their records; the reviewers' reach both.
    assert.deepEqual([await turnEfforts(w), await reviewEfforts(w)], [['low', 'max', 'medium'], ['medium', 'medium', 'max', 'low']]);
    assert.deepEqual([await resultEfforts(w, 'review', 1), await resultEfforts(w, 'review', 2), await resultEfforts(w, 'simplify', 2), await resultEfforts(w, 'last-review', 2)], [['medium'], ['medium'], ['max'], ['low']]);
    assert.deepEqual((await resultsIn(w.jobs.dir('app', T), 'implementer', parseImplementerResult)).map((result) => result.metrics.effort), [null, null, null]);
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
    assert.equal((await jobOf(w)).workflow_superseded, undefined);
    assert.deepEqual([(await turnArgs(w)).slice(3), (await turnEfforts(w)).slice(3)], [['own-fix', 'own-mr_text'], ['max', 'medium']]);
    assert.deepEqual(await turnResults(w), await turnArgs(w));
  });
});

test('without an effort in the file the three Claude reviewers\' processes and results name SF_REVIEW_EFFORT\'s', TIMEOUT, async () => {
  const { w } = await sevenSteps('step-effort-setting', undefined, { SF_REVIEW_EFFORT: 'xhigh' });
  assert.deepEqual(await reviewEfforts(w), Array(4).fill('xhigh'));
  assert.deepEqual([await resultEfforts(w, 'review', 1), await resultEfforts(w, 'review', 2), await resultEfforts(w, 'simplify', 2), await resultEfforts(w, 'last-review', 2)], Array(4).fill(['xhigh']));
});

test('a launched session that failed names its step\'s effort in its result; one that failed before it was given an effort names none', TIMEOUT, async () => {
  const w = await world('step-effort-failed', TUNED);
  await script(w.env, [turn('world'), turn('go on'), MR_TURN]);
  await reviewScript(w.env, [FAILED, { ...CLEAN, startFile: 'review.started', waitFile: 'review.go' }]);
  await serving(w.env, async (served) => {
    await start(served);
    await waitFor(served, T, 'needs_human', 1);
    assert.deepEqual([await reviewEfforts(w), await resultEfforts(w, 'review', 1)], [['medium'], ['medium']]);
    await cli(w, 'say', 'app', T, 'Go on.');
    await started(w, 'review');
    // Without its skill the last review fails before its session, both times.
    await rm(join(w.env.home, 'team-review'), { recursive: true });
    await release(w, 'review');
    const stopped = await waitFor(served, T, 'needs_human', 2);
    assert.equal(stopped.error.code, 'last_review_failed', JSON.stringify(stopped.error));
  });
  assert.deepEqual([await reviewEfforts(w), await resultEfforts(w, 'last-review', 2)], [['medium', 'medium'], [null, null]]);
});

test('a resumed turn and a continued one keep Implement\'s model; Go on at the failed review takes Fix\'s, and every launch after it its own step\'s, in a new runner too', TIMEOUT, async () => {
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
    assert.equal((await jobOf(w)).workflow_superseded, undefined);
    assert.deepEqual((await turnArgs(w)).slice(before.length), ['own-fix', 'own-fix']);
  });
  await serving(w.env, async (served) => {
    await cli(w, 'say', 'app', T, 'Go on.');
    await waitFor(served, T, 'ready_for_human_review', 4);
  });
  const turns = await fakeLog(w.env);
  assert.deepEqual([(await jobOf(w)).workflow_superseded, (await checkpointOf(w)).superseded], [undefined, undefined]);
  assert.deepEqual(modelArgs(turns).filter((model) => model !== 'own-implement'), ['own-fix', 'own-fix', 'own-fix', 'own-mr_text']);
  assert.deepEqual((await turnResults(w)).slice(-4), ['own-fix', 'own-fix', 'own-fix', 'own-mr_text']);
  assert.deepEqual((await reviewArgs(w)).slice(1), ['own-claude_review', 'own-claude_review', 'own-claude_review', 'own-simplify', 'own-last_review']);
  assert.deepEqual([await results(w, 'review', 4), await results(w, 'gate', 4), await gateRecord(w, 4), await results(w, 'simplify', 4), await results(w, 'last-review', 4)],
    [['own-claude_review'], ['own-codex_gate'], ['own-codex_gate', 'overlay'], ['own-simplify'], ['own-last_review']]);
  // The new runner's turns resume the session of the run's earlier ones.
  assert.deepEqual(turns.slice(-3).map(resumed), Array(3).fill(turns.at(-4)!.sessionId));
});

test('an effort without a model runs on SF_MODEL; a turn resumed after its runner died and one continued after the turn limit keep Implement\'s effort, and the MR text takes its own, with a suffix in its model\'s name', TIMEOUT, async () => {
  const w = await world('step-effort-resumed', ['schema_version: 1', 'extends: classic', 'steps:', '  implement:', '    effort: low', '  mr_text:', '    model: claude-opus-5-6[1m]', '    effort: high', ''].join('\n'));
  await script(w.env, [held('cut'), turn('resumed', { maxTurns: true }), turn('continued'), MR_TURN]);
  await reviewScript(w.env, [CLEAN, LAST]);
  const served = await serve(w.env);
  await start(served);
  await started(w, 'cut');
  const [runner] = await runnerPids(w.jobs.dir('app', T));
  await stop(served, 'SIGKILL');
  process.kill(-runner!, 'SIGKILL');
  await until('the runner to die', async () => !alive(runner!));
  await serving(w.env, async (again) => void (await waitFor(again, T, 'ready_for_human_review', 1)));
  assert.equal((await jobOf(w)).workflow_superseded, undefined);
  // The turn cut off left no line in the log.
  const turns = await fakeLog(w.env);
  assert.deepEqual(turns.slice(0, 2).map((each) => /^You reached the turn limit/.test(String(each.prompt))), [false, true]);
  assert.deepEqual([modelArgs(turns), await turnEfforts(w)], [['set-implementer', 'set-implementer', 'claude-opus-5-6[1m]'], ['low', 'low', 'high']]);
});

test('a Fix step with escalate starts one rung higher after an attempt of its own that ended with fail, its continued turn too; after a pass it runs at its own effort', TIMEOUT, async () => {
  const w = await world('step-effort-escalate', ['schema_version: 1', 'extends: classic', 'steps:', '  fix:', '    effort: medium', '    escalate: true', ''].join('\n'));
  await script(w.env, [turn('world'), turn('first'), turn('second', { maxTurns: true }), turn('continued'), turn('third'), MR_TURN]);
  await reviewScript(w.env, [FIX, { ...FIX, startFile: 'judged.started', waitFile: 'judged.go' }, FIX, CLEAN, SIMPLE, LAST]);
  await serving(w.env, async (served) => {
    await start(served);
    await started(w, 'judged');
    await until('the gate beside the review', () => exists(join(iterationDir(w.env, T, 2), 'gate.json')));
    // The first Fix's attempt, which passed, recorded as failed while the review of it runs.
    const file = join(w.jobs.dir('app', T), CHECKPOINT_FILE);
    const checkpoint = await checkpointOf(w);
    assert.equal(checkpoint.results.fix!.status, 'pass');
    checkpoint.results.fix!.status = 'fail';
    await writeFile(file, `${JSON.stringify(checkpoint, null, 2)}\n`);
    assert.deepEqual(await nextRun(w), ['set-implementer', 'high']);
    await release(w, 'judged');
    await waitFor(served, T, 'ready_for_human_review', 4);
  });
  assert.equal((await jobOf(w)).workflow_superseded, undefined);
  assert.deepEqual(await turnEfforts(w), [undefined, 'medium', 'high', 'high', 'medium', undefined]);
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

test('the Fix of a conflict at Commit, which enters the frozen workflow\'s Fix step, takes that step\'s own model, effort and session', TIMEOUT, async () => {
  const w = await world('step-model-conflict', TUNED.replace('model: own-fix\n', 'model: own-fix\n    session: fresh\n'));
  await script(w.env, [held('world'), MR_TURN, turn('world and upstream')]);
  await reviewScript(w.env, [CLEAN, LAST, FAILED]);
  await serving(w.env, async (served) => {
    await start(served);
    await started(w, 'world');
    // The target moves in the line the job changes.
    await writeFile(join(w.repo, 'README.md'), 'hello upstream\n');
    git(w.repo, 'commit', '-q', '-am', 'upstream');
    await release(w, 'world');
    // The Fix's iteration is reviewed; that review's failure ends the case.
    await waitFor(served, T, 'needs_human', 2);
  });
  assert.match((await w.jobs.readFix('app', T, { kind: 'iteration', n: 1 }))!, /^## Fix 1: Conflict$/m);
  const turns = await fakeLog(w.env);
  assert.deepEqual([resumed(turns[1]!), resumed(turns[2]!)], [turns[0]!.sessionId, undefined]);
  assert.deepEqual([modelArgs(turns), await turnResults(w)], [['own-implement', 'own-mr_text', 'own-fix'], ['own-implement', 'own-mr_text', 'own-fix']]);
  assert.deepEqual(await turnEfforts(w), ['low', 'medium', 'xhigh']);
  // No turn is Commit's own, and the run is not pinned to the classic engine.
  const { superseded, attempts } = await checkpointOf(w);
  assert.deepEqual([(await jobOf(w)).workflow_superseded, superseded, Object.values(attempts).filter((record) => record.turn_stamp !== undefined)], [undefined, undefined, []]);
});

test('a Guard Fix, which enters the frozen workflow\'s Fix step, takes that step\'s own model', TIMEOUT, async () => {
  const w = await guardedWorld('step-model-guard');
  await script(w.env, [turn('world'), NAMES_TICKET, NAMES_NONE, MR_TURN]);
  await reviewScript(w.env, [FIX, CLEAN, SIMPLE, LAST]);
  await serving(w.env, async (served) => {
    await start(served);
    await until('the Guard Fix\'s result', async () => (await turnResults(w)).length >= 3);
  });
  assert.match((await w.jobs.readFix('app', T, { kind: 'iteration', n: 2 }))!, /^## Fix 2: Guard$/m);
  assert.deepEqual([(await jobOf(w)).workflow_superseded, (await checkpointOf(w)).superseded], [undefined, undefined]);
  assert.deepEqual([(await turnArgs(w)).slice(0, 3), (await turnResults(w)).slice(0, 3)], [['own-implement', 'own-fix', 'own-fix'], ['own-implement', 'own-fix', 'own-fix']]);
});

// The run pinned as its command would, with sf serve and the runner gone.
async function pin(w: World, kind: Superseded): Promise<void> {
  const core = new Core({ stateDir: dirname(w.jobs.root) } as Config, async () => assert.fail('no workspace'), () => undefined, '', {});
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
  const w = await world('step-model-pin', overlay(literals('own'), [ALL_LIMITED, RULED], EFFORTS));
  await script(w.env, [turn('world')]);
  await reviewScript(w.env, [FAILED]);
  await serving(w.env, async (served) => {
    await start(served);
    await waitFor(served, T, 'needs_human', 1);
  });
  // The workflow stands on the review round, and Implement's attempt ran last.
  assert.deepEqual(await nextRun(w), ['own-implement', 'low']);
  assert.deepEqual(await nextLimits(w), [9, true, 1, 7]);
  assert.deepEqual(await nextReviewLimits(w), reviewLimitsOf(true, 4, 2, 8_000_000, 100));
  assert.deepEqual(await nextRules(w), OWN_RULES);
  assert.deepEqual(await nextWork(w), workOf(60, 4, 25));
  const files = ['job.json', CHECKPOINT_FILE].map((name) => join(w.jobs.dir('app', T), name));
  const [job, checkpoint] = await Promise.all(files.map((file) => readFile(file))) as [Buffer, Buffer];
  const unpinned = await jobOf(w);
  for (const kind of SUPERSEDED) {
    await writeFile(files[0]!, job);
    await writeFile(files[1]!, checkpoint);
    await pin(w, kind);
    assert.deepEqual([(await jobOf(w)).workflow_superseded, (await checkpointOf(w)).superseded], [kind, kind]);
    const selected = async (): Promise<unknown[]> => [await turnModel(ports(w), unpinned), await launchModel(ports(w), unpinned, 'codex_gate'), await launchModel(ports(w), unpinned, 'simplify'), await reviewLimits(ports(w), unpinned), await reviewRules(ports(w), unpinned), await nextWork(w, WORK_SETTINGS, unpinned)];
    // The settings of ports have no minutes: the default's watch.
    const settings = [{ model: 'set-implementer', literal: false, maxTurns: 40, frozenCap: false, turnLimitContinues: 2, toolStall: watch(10) }, { model: 'set-codex', literal: false, maxTurns: 30 }, { model: 'set-review', literal: false, maxTurns: 30 }, FACTORY_REVIEW_LIMITS, FACTORY_RULES, FACTORY_WORK];
    assert.deepEqual(await selected(), settings, kind);
    // Each record alone: job.json's, then the pin's first write, which job.json does not name yet.
    const pinned = await readFile(files[1]!);
    await writeFile(files[1]!, checkpoint);
    assert.deepEqual(await selected(), settings, `${kind}, job.json alone`);
    await writeFile(files[1]!, pinned);
    await writeFile(files[0]!, job);
    assert.deepEqual(await selected(), settings, `${kind}, checkpoint alone`);
  }
});

// One job through all seven agent steps, and what they were launched with; none of its turns gets an effort.
async function sevenSteps(name: string, text: string | undefined, env: Record<string, string>, classic = false): Promise<{ w: World; turns: unknown[]; reviews: unknown[]; gates: unknown[] }> {
  const w = await world(name, text, { env, classic });
  await script(w.env, [turn('world'), turn('reader'), MR_TURN]);
  await reviewScript(w.env, [FIX, CLEAN, SIMPLE, LAST]);
  await serving(w.env, async (served) => {
    await start(served);
    await waitFor(served, T, 'ready_for_human_review', 2);
  });
  assert.deepEqual(await turnResults(w), (await turnArgs(w)).map((model) => model ?? null));
  assert.deepEqual(await turnEfforts(w), [undefined, undefined, undefined]);
  return { w, turns: await turnArgs(w), reviews: await reviewArgs(w), gates: await gateArgs(w) };
}

const FROM_SETTINGS = { turns: Array(3).fill('set-implementer'), reviews: Array(4).fill('set-review'), gates: ['set-codex'] };
const NO_MODEL = { turns: Array(3).fill(undefined), reviews: Array(4).fill(undefined), gates: [undefined] };

test('a job claimed on classic uses the settings, whatever the overlay says', TIMEOUT, async () => {
  const { w, ...launched } = await sevenSteps('step-model-classic', overlay(literals('own'), [ALL_LIMITED, RULED], EFFORTS), CAPS, true);
  assert.equal((await jobOf(w)).engine, 'classic');
  assert.deepEqual(launched, FROM_SETTINGS);
  assert.deepEqual(await caps(w), { turns: [40, 40, 40], reviews: [30, 30, 30, 30] });
  assert.deepEqual([await reviewEfforts(w), await resultEfforts(w, 'simplify', 2)], [Array(4).fill('high'), ['high']]);
  assert.deepEqual(await launchModel(ports(w), await jobOf(w), 'simplify'), { model: 'set-review', literal: false, maxTurns: 30 });
  assert.equal(Object.hasOwn((await snapshotOf(w)).payload, 'resolved_limits'), false);
  assert.deepEqual(await nextReviewLimits(w), FACTORY_REVIEW_LIMITS);
  // A setting of 0 minutes gives the turn no watch; without any setting the defaults.
  assert.deepEqual([await nextWork(w), await nextWork(w, { toolStallMin: 0 }), await nextWork(w, {})], [FACTORY_WORK, [{ maxLines: 30, maxFiles: 2 }], workOf(30, 2, 10)]);
  // Its snapshot holds the section, and nothing goes by it.
  assert.deepEqual([(await snapshotOf(w)).payload.workflow.reviews?.gate_level, await nextRules(w)], ['full', FACTORY_RULES]);
});

test('the review rules a settings file states hold for the rounds of a new runner after the file and the settings changed; one it does not state follows the setting', TIMEOUT, async () => {
  const w = await world('step-rules-frozen', limited('reviews: {gate_level: auto, sensitive_paths: [greetings/**]}'), { env: { SF_GATE_LEVEL: 'full' }, front: 'review: claude\n' });
  const file = (name: string): Record<string, unknown> => turn(name, { write: { 'greetings/a.txt': `hello ${name}\n` } });
  await script(w.env, [file('world'), file('reader'), MR_TURN]);
  const accepted = (verdict: { output: object }): Record<string, unknown> => ({ output: { ...verdict.output, accepted_sensitive: ['greetings/a.txt'] } });
  await reviewScript(w.env, [{ ...accepted(FIX), startFile: 'review.started', waitFile: 'review.go' }, accepted(FIX), accepted(CLEAN), SIMPLE, LAST]);
  await codexScript(w.env, Array(3).fill(accepted(CLEAN)));
  const served = await serve(w.env);
  await start(served);
  await started(w, 'review');
  const [runner] = await runnerPids(w.jobs.dir('app', T));
  await stop(served, 'SIGKILL');
  process.kill(-runner!, 'SIGKILL');
  await until('the runner to die', async () => !alive(runner!));
  // The file and the setting say the opposite; the full paths, which no file stated, change with the setting.
  w.env.extra = { ...w.env.extra, SF_GATE_FULL_PATHS: 'greetings/**' };
  await saveOverlay(w.env, limited('reviews: {gate_level: full, gate_full_paths: [], sensitive_paths: []}'));
  await serving(w.env, async (again) => void (await waitFor(again, T, 'ready_for_human_review', 2)));
  const levels = await Promise.all([1, 2].map(async (iteration) => (await w.jobs.readGateLevel('app', T, iteration))?.reasons));
  assert.deepEqual(levels, [['sensitive: greetings/a.txt'], ['sensitive: greetings/a.txt', 'SF_GATE_FULL_PATHS: greetings/a.txt']]);
  assert.deepEqual((await w.jobs.readMeta('app', T, 2)).files?.map(({ path, sensitive }) => [path, sensitive]), [['greetings/a.txt', 'undeclared']]);
  assert.deepEqual(await nextRules(w), { setting: 'auto', fullPaths: ['set-full/**'], sensitivePaths: ['greetings/**'], stated: ['gate_level'] });
});

test('each review rule comes from the frozen workflow where that states it and from the setting where not; all three from the settings without the section, and for a run that cannot be read, which is logged', TIMEOUT, async (t) => {
  const w = await world('step-rules', limited(RULED));
  await script(w.env, [turn('world')]);
  await reviewScript(w.env, [FAILED]);
  await serving(w.env, async (served) => {
    await start(served);
    await waitFor(served, T, 'needs_human', 1);
  });
  assert.deepEqual(await nextRules(w), OWN_RULES);
  const stating = async (reviews: WorkflowSnapshotV1['workflow']['reviews']): Promise<ReviewRules> => {
    await refreeze(w, (workflow) => {
      delete workflow.reviews;
      Object.assign(workflow, reviews === undefined ? {} : { reviews });
    });
    return nextRules(w);
  };
  assert.deepEqual(await stating({ gate_level: 'full' }), { ...FACTORY_RULES, setting: 'full', stated: ['gate_level'] });
  assert.deepEqual(await stating({ gate_full_paths: ['own/**'] }), { ...FACTORY_RULES, fullPaths: ['own/**'], stated: ['gate_full_paths'] });
  assert.deepEqual(await stating({ sensitive_paths: ['own/**'] }), { ...FACTORY_RULES, sensitivePaths: ['own/**'] });
  // An empty list is a stated value.
  assert.deepEqual(await stating({ gate_full_paths: [], sensitive_paths: [] }), { setting: 'auto', fullPaths: [], sensitivePaths: [], stated: ['gate_full_paths'] });
  assert.deepEqual([await stating({ claude_review: 'always' }), await stating(undefined)], [FACTORY_RULES, FACTORY_RULES]);
  await stating({ gate_level: 'full' });
  await writeFile(join(w.jobs.dir('app', T), SNAPSHOT_FILE), '{');
  const logged = t.mock.method(console, 'error', () => undefined);
  assert.deepEqual(await nextRules(w), FACTORY_RULES);
  const lines = logged.mock.calls.map(({ arguments: [text, error] }) => [text, (error as { code?: string }).code]);
  logged.mock.restore();
  assert.deepEqual(lines, [[`app/${T}: the workflow run cannot be read, so the review's rules are the factory's settings:`, 'snapshot_malformed']]);
});

test('without an overlay the settings the environment sets win over the template\'s limits on the workflow engine, and an unset one leaves the template\'s', TIMEOUT, async () => {
  const { w } = await sevenSteps('step-limits-settings', undefined, { SF_MAX_TURNS: '40', SF_REVIEW_MAX_TURNS: '30' });
  assert.deepEqual(await caps(w), { turns: [40, 40, 40], reviews: [30, 30, 30, 30] });
  const { resolved_limits: resolved, workflow } = (await snapshotOf(w)).payload;
  assert.deepEqual([resolved, workflow.limits.implementer_max_turns, workflow.limits.implementer_turn_limit_continues, workflow.limits.review_max_turns], [LIMIT_NAMES, 40, 1, 30]);
});

// The settings and the overlay's limits changed after a claim.
const LATER = { SF_MAX_TURNS: '50', SF_TURN_LIMIT_CONTINUES: '3', SF_REVIEW_MAX_TURNS: '35', SF_MAX_ITERATIONS: '6', SF_GATE_MAX_ROUNDS: '9', SF_GATE_MAX_TOKENS: '7000000', SF_QUICK_FIX_MAX_LINES: '45', SF_TOOL_STALL_MIN: '20' };
const LATER_OVERLAY = 'limits: {implementer_max_turns: 11, stalled_gate_rounds: 3, quick_fix_max_files: 3}';

// The limits each round's capture of an iteration records, oldest first.
async function capturedLimits(w: World, iteration: number): Promise<unknown[]> {
  const dir = iterationDir(w.env, T, iteration);
  const names = (await readdir(dir)).filter((name) => name.startsWith('review-round-')).sort();
  return Promise.all(names.map(async (name) => {
    const { policy } = JSON.parse(await readFile(join(dir, name), 'utf8')) as ReviewRoundInputV1;
    return [policy.max_iterations, policy.gate_max_rounds, policy.gate_max_tokens];
  }));
}

test('the overlay\'s limits frozen at the claim reach Implement, the resumed Fix, the MR text, the three review sessions and the review rounds, in a new runner with other settings and another overlay too', TIMEOUT, async () => {
  const w = await world('step-limits-frozen', limited(ALL_LIMITED), { env: CAPS });
  await script(w.env, [turn('world'), turn('reader'), MR_TURN]);
  await reviewScript(w.env, [{ ...FIX, startFile: 'review.started', waitFile: 'review.go' }, FIX, CLEAN, SIMPLE, LAST]);
  const served = await serve(w.env);
  await start(served);
  await started(w, 'review');
  const [runner] = await runnerPids(w.jobs.dir('app', T));
  await stop(served, 'SIGKILL');
  process.kill(-runner!, 'SIGKILL');
  await until('the runner to die', async () => !alive(runner!));
  w.env.extra = { ...w.env.extra, ...LATER };
  await saveOverlay(w.env, limited(LATER_OVERLAY));
  await serving(w.env, async (again) => {
    await waitFor(again, T, 'ready_for_human_review', 2);
    const turns = await fakeLog(w.env);
    assert.equal(resumed(turns[1]!), turns[0]!.sessionId);
    // The new runner's: the two rounds' reviews, Simplify and the last review (the review cut off left no line in the log).
    assert.deepEqual(await caps(w), { turns: [9, 9, 9], reviews: [7, 7, 7, 7] });
    assert.deepEqual([await capturedLimits(w, 1), await capturedLimits(w, 2)], [[[4, 2, 8_000_000]], [[4, 2, 8_000_000]]]);
    assert.deepEqual(await nextReviewLimits(w), reviewLimitsOf(true, 4, 2, 8_000_000, 100));
    assert.deepEqual(await nextWork(w), workOf(60, 4, 25));
    assert.equal((await jobOf(w)).workflow_superseded, undefined);
  });
});

test('Restart freezes the overlay\'s and the settings\' turn limits of its own time', TIMEOUT, async () => {
  const w = await world('step-limits-restart', limited(LIMITED), { env: CAPS });
  await script(w.env, [turn('world'), held('again')]);
  await reviewScript(w.env, [FAILED]);
  await serving(w.env, async (served) => {
    await start(served);
    await waitFor(served, T, 'needs_human', 1);
  });
  assert.deepEqual(await caps(w), { turns: [9], reviews: [7] });
  w.env.extra = { ...w.env.extra, ...LATER };
  await saveOverlay(w.env, limited(LATER_OVERLAY));
  await serving(w.env, async () => {
    assert.deepEqual(await nextLimits(w), [9, true, 1, 7]);
    // Nothing set the three at the first claim: it froze the factory's own.
    assert.deepEqual(await nextWork(w), workOf(30, 2, 10));
    await cli(w, 'restart', 'app', T);
    await started(w, 'again');
    const { resolved_limits: resolved, workflow } = (await snapshotOf(w)).payload;
    assert.deepEqual([resolved, workflow.limits.implementer_max_turns, workflow.limits.implementer_turn_limit_continues, workflow.limits.review_max_turns], [LIMIT_NAMES, 11, 3, 35]);
    assert.deepEqual(await nextLimits(w), [11, true, 3, 35]);
    assert.deepEqual(await nextReviewLimits(w), reviewLimitsOf(true, 6, 3, 7_000_000, 2000));
    assert.deepEqual(await nextWork(w), workOf(45, 3, 20));
    await release(w, 'again');
    await until('the restarted job\'s turn', async () => (await turnCaps(w)).length === 2);
    assert.deepEqual(await turnCaps(w), [9, 11]);
    await cli(w, 'abort', 'app', T);
  });
});

// A turn that reaches its limit after it changed the worktree.
const progress = (name: string): Record<string, unknown> => ({ write: { [`${name}.txt`]: `${name}\n` }, maxTurns: true });
const continuations = async (w: World): Promise<unknown[]> => (await eventsOf(w.env, T)).filter((event) => event.type === 'turn_limit_continued').map((event) => [event.continued, event.allowed, event.max_turns]);

test('a progressing chain runs with the frozen cap and allowance to its stop, whose advice names the workflow file; Go on starts a new chain with the frozen numbers and the same advice', TIMEOUT, async () => {
  const w = await world('step-limits-chain', limited(LIMITED), { env: CAPS });
  await script(w.env, ['a', 'b', 'c', 'd', 'e'].map(progress));
  const advice = "The Implementer used all 9 steps of this turn twice in a row; it may need a smaller task or a higher implementer_max_turns in the workspace's workflow file.";
  await serving(w.env, async (served) => {
    await start(served);
    const stopped = await waitFor(served, T, 'needs_human');
    assert.deepEqual(stopped.error, { code: 'max_turns', message: advice });
    assert.deepEqual([await turnCaps(w), await continuations(w), (await jobOf(w)).turn_limit], [[9, 9], [[1, 1, 9]], { continued: 1, allowed: 1 }]);
    await cli(w, 'say', 'app', T, 'Go on.');
    await until('the second chain to stop', async () => (await fakeLog(w.env)).length === 4 && (await jobOf(w)).state === 'needs_human');
    const job = await jobOf(w);
    assert.deepEqual([job.workflow_superseded, (await checkpointOf(w)).superseded, job.error], [undefined, undefined, { code: 'max_turns', message: advice }]);
    assert.deepEqual([await turnCaps(w), await continuations(w)], [[9, 9, 9, 9], [[1, 1, 9], [1, 1, 9]]]);
  });
});

test('a frozen 0 stops the job at the first turn limit, whatever the factory allows, and frozen 0 minutes give its turns no watch', TIMEOUT, async () => {
  const w = await world('step-limits-zero', limited('limits: {implementer_turn_limit_continues: 0, tool_stall_minutes: 0}'), { env: CAPS });
  await script(w.env, [progress('a'), {}]);
  await serving(w.env, async (served) => {
    await start(served);
    const stopped = await waitFor(served, T, 'needs_human');
    assert.deepEqual(stopped.error, { code: 'max_turns', message: "The Implementer used all 40 steps of this turn; it may need a smaller task or a higher implementer_max_turns in the workspace's workflow file." });
  });
  assert.deepEqual([(await fakeLog(w.env)).length, await continuations(w)], [1, []]);
  assert.deepEqual(await nextWork(w), [{ maxLines: 30, maxFiles: 2 }]);
});

test('a snapshot without resolved_limits leaves the launches and the reviews the settings, whatever numbers its workflow holds, and stays as it is; one that names some fields, the turn limits alone or the first six too, freezes those alone', TIMEOUT, async () => {
  const w = await world('step-limits-legacy', limited(ALL_LIMITED), { env: { ...CAPS, SF_MAX_ITERATIONS: '6' } });
  await script(w.env, [held('world'), MR_TURN]);
  await reviewScript(w.env, [CLEAN, LAST]);
  const file = join(w.jobs.dir('app', T), SNAPSHOT_FILE);
  await serving(w.env, async (served) => {
    await start(served);
    await started(w, 'world');
    const partial = await copied(w, 'step-limits-partial');
    await refreeze(partial, (_workflow, payload) => void (payload.resolved_limits = ['review_max_turns']));
    assert.deepEqual([await nextLimits(partial), await nextReviewLimits(partial)], [[40, false, 2, 7], FACTORY_REVIEW_LIMITS]);
    // As a claim froze it before the reviews' limits joined the list.
    const older = await copied(w, 'step-limits-older');
    await refreeze(older, (_workflow, payload) => void (payload.resolved_limits = ['implementer_max_turns', 'implementer_turn_limit_continues', 'review_max_turns']));
    assert.deepEqual([await nextLimits(older), await nextReviewLimits(older)], [[9, true, 1, 7], FACTORY_REVIEW_LIMITS]);
    const one = await copied(w, 'step-limits-one');
    await refreeze(one, (_workflow, payload) => void (payload.resolved_limits = ['stalled_gate_rounds']));
    assert.deepEqual(await nextReviewLimits(one), { ...FACTORY_REVIEW_LIMITS, stalled_gate_rounds: { value: 2, frozen: true } });
    // As a claim froze it before the quick fix's size and the hung command's minutes joined the list.
    const six = await copied(w, 'step-limits-six');
    await refreeze(six, (_workflow, payload) => void (payload.resolved_limits = LIMIT_NAMES.slice(0, 6)));
    assert.deepEqual([await nextLimits(six), await nextReviewLimits(six), await nextWork(six)], [[9, true, 1, 7], reviewLimitsOf(true, 4, 2, 8_000_000, 100), FACTORY_WORK]);
    await refreeze(six, (_workflow, payload) => void (payload.resolved_limits = ['quick_fix_max_files']));
    assert.deepEqual(await nextWork(six), workOf(50, 4, 15));
    assert.deepEqual(await nextWork(w), workOf(60, 4, 25));
    await refreeze(w, (_workflow, payload) => void delete payload.resolved_limits);
    const legacy = await readFile(file);
    assert.deepEqual([(await snapshotOf(w)).payload.workflow.limits.implementer_max_turns, await nextLimits(w)], [9, FACTORY_LIMITS]);
    assert.deepEqual([await nextReviewLimits(w), await nextWork(w)], [FACTORY_REVIEW_LIMITS, FACTORY_WORK]);
    await release(w, 'world');
    await waitFor(served, T, 'ready_for_human_review', 1);
    assert.deepEqual(await readFile(file), legacy);
    // The round of the running job took the settings of its environment.
    assert.deepEqual(await capturedLimits(w, 1), [[6, 5, 5_000_000]]);
  });
  // The turn already running kept the cap it had taken.
  assert.deepEqual(await caps(w), { turns: [9, 40], reviews: [30, 30] });
});

test('a snapshot the run\'s checkpoint is not bound to gives no launch its model or limits, no review its limits and no quick fix its size, though it verifies on its own and the original is back for the checkpoint\'s own read; nor does an unreadable one', TIMEOUT, async (t) => {
  const w = await world('step-limits-swapped', overlay(literals('own'), [ALL_LIMITED]), { env: CAPS });
  await script(w.env, [turn('world')]);
  await reviewScript(w.env, [FAILED]);
  await serving(w.env, async (served) => {
    await start(served);
    await waitFor(served, T, 'needs_human', 1);
  });
  const other = await copied(w, 'step-limits-swapped-other');
  await refreeze(other, (workflow) => void Object.assign(workflow.limits, { implementer_max_turns: 99, implementer_turn_limit_continues: 9, review_max_turns: 98 }));
  assert.deepEqual(await nextLimits(other), [99, true, 9, 98]);
  const [file, replacement] = [w, other].map((each) => join(each.jobs.dir('app', T), SNAPSHOT_FILE)) as [string, string];
  const logged = t.mock.method(console, 'error', () => undefined);
  // Runs select with the replacement served to its first read of the snapshot alone.
  const swapped = async <R>(select: () => Promise<R>): Promise<R> => {
    const open = fs.promises.open;
    let reads = 0;
    fs.promises.open = async (path, ...rest) => open(String(path) === file && reads++ === 0 ? replacement : path, ...rest);
    syncBuiltinESMExports();
    try {
      return await select();
    } finally {
      fs.promises.open = open;
      syncBuiltinESMExports();
      assert.equal(reads, 2, 'the snapshot read twice');
    }
  };
  const job = await jobOf(w);
  assert.deepEqual(await swapped(() => turnModel(ports(w), job)), { model: 'set-implementer', literal: false, maxTurns: 40, frozenCap: false, turnLimitContinues: 2, toolStall: watch(10) });
  assert.deepEqual(await swapped(() => launchModel(ports(w), job, 'claude_review')), { model: 'set-review', literal: false, maxTurns: 30 });
  assert.deepEqual(logged.mock.calls.map(({ arguments: [text, error] }) => [/the workflow run cannot be read/.test(String(text)), (error as { code?: string }).code]), Array(2).fill([true, 'checkpoint_mismatch']));
  logged.mock.resetCalls();
  const UNREAD = `app/${T}: the workflow run cannot be read, so the review's limits are the factory's settings:`;
  const lines = (): unknown[] => logged.mock.calls.map(({ arguments: [text, error] }) => [text, (error as { code?: string }).code]);
  assert.deepEqual(await swapped(() => reviewLimits(ports(w), job)), FACTORY_REVIEW_LIMITS);
  assert.deepEqual(lines(), [[UNREAD, 'checkpoint_mismatch']]);
  logged.mock.resetCalls();
  // The size of a quick fix from one read of the run, its line in the log its own.
  const UNREAD_SIZE = `app/${T}: the workflow run cannot be read, so the quick fix's limits are the factory's settings:`;
  assert.deepEqual(await swapped(() => quickFixLimits(ports(w), job)), { maxLines: 30, maxFiles: 2 });
  assert.deepEqual(lines(), [[UNREAD_SIZE, 'checkpoint_mismatch']]);
  logged.mock.resetCalls();
  const whole = await readFile(file);
  await writeFile(file, whole.subarray(0, whole.length / 2));
  assert.deepEqual(await reviewLimits(ports(w), job), FACTORY_REVIEW_LIMITS);
  assert.deepEqual(lines(), [[UNREAD, 'snapshot_malformed']]);
  logged.mock.resetCalls();
  assert.deepEqual(await nextWork(w), FACTORY_WORK);
  assert.deepEqual(lines().slice(1), [[UNREAD_SIZE, 'snapshot_malformed']]);
  await writeFile(file, whole);
  logged.mock.restore();
  assert.deepEqual([await nextLimits(w), await nextReviewLimits(w), await nextWork(w)], [[9, true, 1, 7], reviewLimitsOf(true, 4, 2, 8_000_000, 100), workOf(60, 4, 25)]);
});

test('Start refuses an overlay with empty limits in the loader\'s words for a missing budget switch', TIMEOUT, async () => {
  const w = await world('step-limits-empty', limited('limits: {}'));
  await serving(w.env, async (served) => {
    const { code, message } = await refused(served, 'start', { workspace: 'app', ticket: T });
    assert.equal(code, 'invalid_content');
    assert.match(message, /workflows\/app\.yaml:\d+:\d+: limits\.calibrated_budget: Required field is missing\.$/);
  });
  assert.equal(await w.jobs.read('app', T), undefined);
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
async function refreeze(w: World, change: (workflow: WorkflowSnapshotV1['workflow'], payload: WorkflowSnapshotV1) => void): Promise<void> {
  const [snapshotFile, checkpointFile] = [SNAPSHOT_FILE, CHECKPOINT_FILE].map((name) => join(w.jobs.dir('app', T), name)) as [string, string];
  const { payload } = JSON.parse(await readFile(snapshotFile, 'utf8')) as { payload: WorkflowSnapshotV1 };
  change(payload.workflow, payload);
  const digest = workflowSnapshotDigest(payload);
  await writeFile(snapshotFile, `${JSON.stringify({ digest, payload }, null, 2)}\n`);
  await writeFile(checkpointFile, `${JSON.stringify({ ...JSON.parse(await readFile(checkpointFile, 'utf8')) as object, snapshot_digest: digest }, null, 2)}\n`);
}
// A copy of the job's folder as it is now, in a state directory of its own, without the runner's lock
// and the temporary files of writes under way: a running job removes them during the copy.
async function copied(w: World, name: string): Promise<World> {
  const jobs = new JobStore(join(temp, name));
  const dir = w.jobs.dir('app', T);
  await cp(dir, jobs.dir('app', T), { recursive: true, filter: (path) => path !== lockPath(dir) && !path.endsWith('.tmp') });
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
    // Two running children of the Fix's handler: the turn takes the model and the effort they share, and no effort when theirs differ.
    const fixes = (review: Pick<Step, 'model' | 'effort'>, gate: Pick<Step, 'model' | 'effort'>) => (workflow: WorkflowSnapshotV1['workflow']): void => {
      for (const { node } of place(workflow.flow)) {
        if (node.id === 'claude_review' || node.id === 'codex_gate') {
          Object.assign(node, { executor: 'claude', action: 'fix', effort: null }, node.id === 'claude_review' ? review : gate);
        }
      }
    };
    const shared = { model: 'one-model', effort: 'low' };
    const parallel: Array<[Pick<Step, 'model' | 'effort'>, Array<string | undefined>]> = [[shared, ['one-model', 'low']], [{ ...shared, effort: 'high' }, ['one-model', undefined]], [{ ...shared, effort: null }, ['one-model', undefined]], [{ ...shared, model: 'two-model' }, ['set-implementer', undefined]]];
    const twin = await copied(round, 'step-model-round-fixes');
    for (const [gate, expected] of parallel) {
      await refreeze(twin, fixes(shared, gate));
      assert.deepEqual(await nextRun(twin), expected);
    }
    await refreeze(round, (workflow) => void (workflow.bindings.actions!.implement!.handler = 'arbiter'));
    assert.equal(await nextTurn(round), 'set-implementer');
    // A snapshot that cannot be read stops no launch either.
    await writeFile(join(round.jobs.dir('app', T), SNAPSHOT_FILE), '{');
    assert.deepEqual([await nextLaunch(round, 'claude_review'), await nextTurn(round), await nextLimits(round)], ['set-review', 'set-implementer', FACTORY_LIMITS]);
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

for (const [name, text, model, effort] of [['bound', undefined, null, null], ['literal', TUNED, 'own-simplify', 'max']] as const) {
  test(`a simplification pass, launched while the workflow stands on Clean, and cut off with its runner records the ${name} model and effort it asked for${model === null ? ' as unknown, never the settings of the runner that picks it up' : ''}`, TIMEOUT, async () => {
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
    assert.equal((await checkpointOf(w)).position.stepId, 'clean');
    const { maxTurns: _maxTurns, ...launch } = await launchModel(ports(w), await jobOf(w), 'simplify');
    assert.deepEqual(launch, model === null ? { model: 'set-review', literal: false } : { model, literal: true, effort });
    const pinned = await copied(w, `step-model-cut-${name}-pinned`);
    await pin(pinned, SUPERSEDED[0]!);
    assert.deepEqual(await launchModel(ports(pinned), await jobOf(pinned), 'simplify'), { model: 'set-review', literal: false, maxTurns: 30 });
    w.env.extra = { ...w.env.extra, SF_REVIEW_MODEL: 'set-later', SF_REVIEW_EFFORT: 'xhigh' };
    await serving(w.env, async (again) => void (await waitFor(again, T, 'ready_for_human_review', 2)));
    // The pass that was cut off left no line in the log, and none ran again; the last review took the new setting.
    assert.equal((await reviewArgs(w)).at(-1), text === undefined ? 'set-later' : 'own-last_review');
    assert.equal((await reviewArgs(w)).length, 3);
    assert.deepEqual([await results(w, 'simplify', 2), await resultEfforts(w, 'simplify', 2)], [[model], [effort]]);
    // The pick-up's last review took the new setting, or its step's own.
    assert.deepEqual([(await reviewEfforts(w)).at(-1), await resultEfforts(w, 'last-review', 2)], text === undefined ? ['xhigh', ['xhigh']] : ['low', ['low']]);
  });
}
