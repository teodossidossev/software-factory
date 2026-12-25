// The four steps a workflow file may turn off that the factory's own code starts: the Claude review, the
// Codex gate, Simplify and the hand-over. Through the real sf serve, runner and CLI with the fake Claude and
// Codex, on claims of the workflow engine: none of them runs where the job's frozen workflow has it off,
// whatever starts it; the claims that would lose a review the Task names, or leave the review round without
// a reviewer, are refused; the strip; and the classic engine, which reads no enabled. Simplify also turned on
// by the file or the Task, and who decides on it. And the review rules a
// settings file states (when the gate runs in full, the full and the sensitive paths) at each place that asks.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, mock, test } from 'node:test';
import type { Config } from '../src/config.js';
import { stepsFacts } from '../src/dashboard-strip.js';
import { simplifyOn, stepOff, type StepModelPorts } from '../src/execution/workflow-step-model.js';
import { type Job, JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { lockPath } from '../src/runner.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { place } from '../src/workflow-graph.js';
import { isGroup } from '../src/workflow-schema.js';
import { SNAPSHOT_FILE, type WorkflowSnapshotV1 } from '../src/workflow-snapshot.js';
import { killGroup } from './support/children.js';
import { eventsOf, exists, gateEnv, mrText, worktreeOf } from './support/gate.js';
import { call, codexLog, codexScript, type Env, git, newEnv, newRepo, putTask, refused, reviewLog, reviewScript, runCli, runnerPids, script, serve, type Served, stop } from './support/harness.js';

const TIMEOUT = { timeout: 240_000 };
const PARALLEL = { concurrency: 4 };
const T = 'S-1';
const READY = 'ready_for_human_review';
type Fields = Record<string, unknown>;

const turn = (name: string, more: Fields = {}): Fields => ({ write: { 'README.md': `hello ${name}\n` }, text: `Report of ${name}`, ...more });
const PREPARED = { write: { [`.software-factory/${T}.mr.md`]: mrText(`feat(${T}): Greet the reader`) }, text: 'prepared' };
const verdict = (...items: Fields[]): Fields => ({ output: { verdict: items.length === 0 ? 'clean' : 'fix', summary: 'Read.', items, accepted_sensitive: [] } });
const CLEAN = verdict();
const FIX = verdict({ path: 'README.md', problem: 'It greets anyone.', expected: 'Check the reader first.', severity: 'major' });
const SIMPLE = { output: { summary: 'Nothing to remove.', suggestions: [] } };
const FAILED = { subtype: 'error_during_execution', errors: ['The review broke.'] };

// A settings file with these steps turned off (on: turned on).
const file = (off: string[], on: string[] = [], base = 'classic'): string => ['schema_version: 1', `extends: ${base}`,
  ...(off.length + on.length === 0 ? [] : ['steps:', ...off.map((step) => `  ${step}: {enabled: false}`), ...on.map((step) => `  ${step}: {enabled: true}`)]), ''].join('\n');

// The workspace switched to the workflow engine, as sf workflow engine writes it (src/workspace-engine.ts).
const SWITCHED = {
  schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1,
  history: [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }],
};

interface World { env: Env; repo: string; jobs: JobStore; dir: string; served: Served }
// own and shared: the workflow files, workflows/app.yaml and workflows/_shared.yaml; front: more lines of
// the Task's front matter; turns, reviews and gates: the scripts of the Implementer, the Claude sessions and Codex.
interface Setup { own?: string; shared?: string; front?: string; turns?: Fields[]; reviews?: Fields[]; gates?: Fields[]; extra?: Record<string, string>; classic?: boolean; lastReview?: boolean }

const saveFile = (env: Env, name: string, text: string): Promise<void> => writeFile(join(env.config, 'workflows', `${name}.yaml`), text);

// Workspace app with its files and its Task, sf serve running while work does.
async function world(name: string, setup: Setup, work: (w: World) => Promise<void>): Promise<void> {
  const env = await newEnv(`off-${name}`, gateEnv({ SF_CLAUDE_REVIEW: 'ticket', ...setup.extra }));
  if (setup.classic !== true) {
    await mkdir(join(env.state, 'workspace-engines'), { recursive: true, mode: 0o700 });
    await writeFile(join(env.state, 'workspace-engines', 'app.json'), JSON.stringify(SWITCHED), { mode: 0o600 });
  }
  const repo = await newRepo(env, `off-${name}-repo`, false);
  const skill = join(env.home, 'team-review');
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, 'SKILL.md'), '---\nname: team-review\ndescription: How the team reads a change.\n---\nRead every changed line.\n');
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed', ...(setup.lastReview === true ? { last_review_skill: skill } : {}) } } }, env.config);
  await mkdir(join(env.config, 'workflows'), { recursive: true, mode: 0o700 });
  await (setup.own === undefined ? undefined : saveFile(env, 'app', setup.own));
  await (setup.shared === undefined ? undefined : saveFile(env, '_shared', setup.shared));
  await putTask(env, repo, T, 'Greet the reader', ['main', ...(setup.front === undefined ? [] : [setup.front])].join('\n'));
  await script(env, setup.turns ?? []);
  await reviewScript(env, setup.reviews ?? []);
  await codexScript(env, setup.gates ?? []);
  const jobs = new JobStore(env.state);
  const w: World = { env, repo, jobs, dir: jobs.dir('app', T), served: await serve(env) };
  try {
    await work(w);
  } finally {
    await stop(w.served);
  }
}

const jobOf = async (w: World): Promise<Job> => (await w.jobs.read('app', T))!;
const start = async (w: World): Promise<Job> => {
  await call(w.served, 'start', { workspace: 'app', ticket: T });
  return jobOf(w);
};
async function sf(w: World, ...args: string[]): Promise<void> {
  const { code, stdout, stderr } = await runCli(w.env, [args[0]!, 'app', T, ...args.slice(1)]);
  assert.equal(code, 0, stdout + stderr);
}
async function eventually(what: string, w: World, condition: () => Promise<boolean>): Promise<void> {
  for (const deadline = Date.now() + 90_000; !(await condition()); await new Promise((done) => setTimeout(done, 50))) {
    if (Date.now() > deadline) {
      const { state, iteration, error } = await jobOf(w);
      assert.fail(`timed out waiting for ${what}: ${JSON.stringify({ state, iteration, error })}`);
    }
  }
}
// The job in a state at an iteration, its runner ended.
const reach = (w: World, state: Job['state'], iteration: number, code?: string): Promise<void> => eventually(`${state} ${iteration}`, w, async () => {
  const job = await jobOf(w);
  assert.ok(job.state !== 'needs_human' || (state === 'needs_human' && job.error?.code === code), JSON.stringify(job.error));
  return job.state === state && job.iteration === iteration && !(await exists(lockPath(w.dir)));
});
// sf serve stopped and started again with these variables beside the job's own.
async function restart(w: World, extra: Record<string, string>): Promise<void> {
  await stop(w.served);
  w.env.extra = { ...w.env.extra, ...extra };
  w.served = await serve(w.env);
}

// What ran: each Claude session but the Implementer's (review <iteration>, or Simplify), and Codex's runs.
const claudeRuns = async (w: World): Promise<string[]> => (await reviewLog(w.env).catch(() => [])).map(({ prompt }) => {
  const review = /^Code review of iteration (\d+) /.exec(prompt);
  return review === null ? 'simplify' : `review ${review[1]}`;
});
const gateRuns = async (w: World): Promise<number> => (await codexLog(w.env).catch(() => [])).length;
const typed = async (w: World, type: string): Promise<Fields[]> => (await eventsOf(w.env, T)).filter((event) => event.type === type);
const levelOf = (w: World, iteration: number) => w.jobs.readGateLevel('app', T, iteration);
const LEVEL_OFF = { level: 'none', ran: false, reasons: ['the job\'s workflow turns it off'], files: null, lines: null };
const NOTICE = { code: 'handoff_off', message: `${T}: ready; hand-over off (the job's workflow turns it off)` };

const payloadOf = async (w: World): Promise<WorkflowSnapshotV1> => (JSON.parse(await readFile(join(w.dir, SNAPSHOT_FILE), 'utf8')) as { payload: WorkflowSnapshotV1 }).payload;
// The frozen enabled of the two reviews: Claude's, then the gate's.
async function frozen(w: World): Promise<Array<boolean | undefined>> {
  const nodes = place((await payloadOf(w)).workflow.flow).map(({ node }) => node);
  return ['claude_review', 'codex_gate'].map((id) => {
    const step = nodes.find((node) => node.id === id)!;
    assert.ok(!isGroup(step));
    return step.enabled;
  });
}
// The run went to its end on the workflow engine, pinned nowhere.
async function unpinned(w: World): Promise<void> {
  const checkpoint = JSON.parse(await readFile(join(w.dir, CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
  const job = await jobOf(w);
  assert.deepEqual([job.engine, job.workflow_superseded, checkpoint.superseded], ['workflow', undefined, undefined]);
}
// The strip's Codex gate, with the gate on or off in sf serve.
async function shownGate(w: World, gate: boolean): Promise<boolean | null> {
  const facts = await stepsFacts(w.jobs, await jobOf(w), { gate, results: [], events: '', landings: { records: [], unreadable: [] }, progress: null, configRoot: w.env.config });
  return facts.enabled.codex_gate;
}

describe('the Claude review off', PARALLEL, () => {
  // The change is README.md alone in both rounds: beside a Claude review, SF_GATE_LEVEL=auto would skip the gate ("docs only").
  test('with SF_CLAUDE_REVIEW=always the gate reviews every round alone and in full, although the change is a .md file alone', TIMEOUT, () => world('claude', {
    own: file(['claude_review']), extra: { SF_CLAUDE_REVIEW: 'always', SF_GATE_LEVEL: 'auto' }, turns: [turn('world'), turn('reader'), PREPARED], gates: [FIX, CLEAN],
  }, async (w) => {
    await start(w);
    await reach(w, READY, 2);
    assert.deepEqual([(await jobOf(w)).claude_review, await claudeRuns(w), await gateRuns(w), await frozen(w)], [false, [], 2, [false, true]]);
    assert.deepEqual((await typed(w, 'review_setup')).map((event) => [event.claude_review, event.reason]), [[false, 'the job\'s workflow turns the Claude review off']]);
    for (const iteration of [1, 2]) {
      const [{ files }, level] = [await w.jobs.readMeta('app', T, iteration), await levelOf(w, iteration)];
      assert.deepEqual([files?.map(({ path }) => path), level?.level, level?.ran, level?.reasons], [['README.md'], 'full', true, ['no Claude review']], `iteration ${iteration}`);
    }
    await unpinned(w);
  }));

  // The code alone: the harness's SF_TUNNEL=off makes the redactor mask that word in the message.
  test('the gate goes after the claim: the round stops with gate_failed, nothing prepared; once the gate is on again, a message gets its review', TIMEOUT, () => world('gone', {
    own: file(['claude_review']), turns: [turn('reader'), PREPARED, turn('user'), turn('user, dear reader'), PREPARED], gates: [CLEAN, CLEAN],
  }, async (w) => {
    await start(w);
    await reach(w, READY, 1);
    await restart(w, { SF_GATE: 'off' });
    await sf(w, 'say', 'Greet the user.');
    await reach(w, 'needs_human', 2, 'gate_failed');
    assert.deepEqual([(await jobOf(w)).prepared_commit, await claudeRuns(w), await gateRuns(w)], [null, [], 1]);
    await restart(w, { SF_GATE: 'codex' });
    await sf(w, 'say', 'Greet the dear reader.');
    await reach(w, READY, 3);
    assert.deepEqual([await claudeRuns(w), await gateRuns(w)], [[], 2]);
    await unpinned(w);
  }));
});

describe('the Codex gate off', PARALLEL, () => {
  test('Claude reviews every round alone: a Fix, a change asked for in the finished job, a failed review with its Retry, a quick fix in the full loop', TIMEOUT, () => world('gate', {
    own: file(['codex_gate']), extra: { SF_QUICK_FIX_MAX_LINES: '1' },
    turns: [turn('world'), turn('reader'), PREPARED, turn('user'), PREPARED, turn('guest'), PREPARED], reviews: [FIX, CLEAN, FAILED, CLEAN, CLEAN],
  }, async (w) => {
    assert.equal((await start(w)).claude_review, true);
    assert.deepEqual((await typed(w, 'review_setup')).map((event) => event.reason), ['the gate is off (the job\'s workflow turns it off)']);
    await reach(w, READY, 2);
    await sf(w, 'say', 'Greet the user.');
    await reach(w, 'needs_human', 3, 'review_failed');
    await sf(w, 'review');
    await reach(w, READY, 3);
    await sf(w, 'quickfix', 'Greet the guest.');
    await reach(w, READY, 4);
    assert.deepEqual((await typed(w, 'quick_fix')).map((event) => event.action), ['asked', 'full']);
    assert.deepEqual([await claudeRuns(w), await gateRuns(w)], [['review 1', 'review 2', 'review 3', 'review 3', 'review 4'], 0]);
    for (const iteration of [1, 2, 3, 4]) {
      const { at: _at, ...level } = (await levelOf(w, iteration))!;
      assert.deepEqual(level, LEVEL_OFF, `iteration ${iteration}`);
    }
    assert.deepEqual((await typed(w, 'gate_level')).map(({ iteration, level, ran, reasons }) => ({ iteration, level, ran, reasons })), [1, 2, 3, 4].map((iteration) => ({ iteration, level: 'none', ran: false, reasons: LEVEL_OFF.reasons })));
    const watched = await runCli(w.env, ['watch', 'app', T, '--once']);
    assert.ok(watched.stdout.includes('Codex gate: none, skipped (the job\'s workflow turns it off)'), watched.stdout);
    await unpinned(w);
    assert.deepEqual([await shownGate(w, true), await shownGate(w, false)], [false, false]);

    // A frozen run that cannot be read turns nothing off.
    const ports: StepModelPorts = { store: { jobs: w.jobs }, settings: { config: {} as Config } };
    const job = await jobOf(w);
    assert.deepEqual([await stepOff(ports, job, 'codex_gate'), await stepOff(ports, job, 'handover')], [true, false]);
    await writeFile(join(w.dir, SNAPSHOT_FILE), '{');
    const logged = mock.method(console, 'error', () => undefined);
    try {
      assert.equal(await stepOff(ports, job, 'codex_gate'), false);
      assert.equal(logged.mock.callCount(), 1);
      assert.ok(String(logged.mock.calls[0]!.arguments[0]).includes('the workflow run cannot be read, so the step runs as the settings say'));
    } finally {
      logged.mock.restore();
    }
  }));
});

test('Simplify off with SF_SIMPLIFY=on: after a Fix no pass and no offer', TIMEOUT, () => world('simplify', {
  own: file(['simplify']), extra: { SF_SIMPLIFY: 'on' }, front: 'review: claude', turns: [turn('world'), turn('reader'), PREPARED], reviews: [FIX, CLEAN], gates: [CLEAN, CLEAN],
}, async (w) => {
  await start(w);
  await reach(w, READY, 2);
  assert.deepEqual([(await jobOf(w)).simplify_iteration, await claudeRuns(w), await gateRuns(w)], [undefined, ['review 1', 'review 2'], 2]);
  assert.deepEqual((await eventsOf(w.env, T)).filter((event) => String(event.type).includes('simplif')), []);
  await unpinned(w);
}));

describe('who decides on Simplify', PARALLEL, () => {
  const ROUNDS: Setup = { front: 'review: claude', extra: { SF_SIMPLIFY: 'off' }, turns: [turn('world'), turn('reader'), PREPARED], reviews: [FIX, CLEAN, SIMPLE], gates: [CLEAN, CLEAN] };
  // Whether the pass runs in the job, asked with the setting on and with it off.
  async function asked(w: World): Promise<boolean[]> {
    const job = await jobOf(w);
    const ports = (simplify: boolean): StepModelPorts => ({ store: { jobs: w.jobs }, settings: { config: { simplify } as Config } });
    return [await simplifyOn(ports(true), job), await simplifyOn(ports(false), job)];
  }
  // The pass ran once, after the clean round of the job's one Fix.
  async function passed(w: World): Promise<void> {
    await start(w);
    await reach(w, READY, 2);
    assert.deepEqual([(await jobOf(w)).simplify_iteration, await claudeRuns(w), (await typed(w, 'simplify')).map(({ iteration, error }) => [iteration, error])], [2, ['review 1', 'review 2', 'simplify'], [[2, undefined]]]);
    await unpinned(w);
  }

  test('the workspace\'s file says enabled: true with SF_SIMPLIFY=off: the pass runs; the setting alone decides for a classic claim, a run pinned to classic and one that cannot be read', TIMEOUT, () => world('simplify-on', {
    ...ROUNDS, own: file([], ['simplify']),
  }, async (w) => {
    await passed(w);
    assert.deepEqual(await asked(w), [true, true]);
    const job = await jobOf(w);
    await w.jobs.write({ ...job, engine: 'classic' });
    assert.deepEqual(await asked(w), [true, false], 'a classic claim');
    await w.jobs.write(job);
    assert.deepEqual(await asked(w), [true, true]);
    const snapshot = await readFile(join(w.dir, SNAPSHOT_FILE), 'utf8');
    await writeFile(join(w.dir, SNAPSHOT_FILE), '{');
    const logged = mock.method(console, 'error', () => undefined);
    try {
      assert.deepEqual(await asked(w), [true, false], 'a run that cannot be read');
      assert.deepEqual(logged.mock.calls.map(({ arguments: [line] }) => line), Array(2).fill(`app/${T}: the workflow run cannot be read, so the step runs as the settings say:`), 'one line for each question');
    } finally {
      logged.mock.restore();
    }
    await writeFile(join(w.dir, SNAPSHOT_FILE), snapshot);
    assert.deepEqual(await asked(w), [true, true]);
    // Last: a pin never leaves the job.
    await w.jobs.write({ ...job, workflow_superseded: 'command' });
    assert.deepEqual(await asked(w), [true, false], 'pinned to classic');
  }));

  test('the Task alone says overrides: simplify:enabled=true with SF_SIMPLIFY=off: the pass runs', TIMEOUT, () => world('simplify-task', {
    ...ROUNDS, own: file([]), front: `${ROUNDS.front}\noverrides: simplify:enabled=true`,
  }, passed));

  // The template's step off in the file, beside one that the file adds.
  for (const [what, line, expected] of [['says nothing: the setting decides', '', [true, false]], ['says enabled: true: the pass runs', ', enabled: true', [true, true]], ['says enabled: false too: no pass', ', enabled: false', [false, false]]] as const) {
    test(`two Simplify steps, the template's off and an added one that ${what}`, TIMEOUT, () => world(`simplify-two-${String(expected[0])}-${String(expected[1])}`, {
      own: `${file(['simplify'])}insert_after:\n  - {after: clean, step: {id: tidy, executor: claude, action: simplify, session: fresh, when: {fact: simplify_due, equals: true}, optional: true${line}}}\n`, turns: [turn('reader'), PREPARED], gates: [CLEAN],
    }, async (w) => {
      await start(w);
      assert.deepEqual(await asked(w), expected);
      await reach(w, READY, 1);
    }));
  }
});

test('the hand-over off with SF_HANDOFF=checkout: ready with the notice, the checkout untouched; sf handover hands it over, and a small quick fix from there is handed over again', TIMEOUT, () => world('handover', {
  own: file(['handover']), extra: { SF_HANDOFF: 'checkout' }, front: 'scope: [README.md]', turns: [turn('reader'), PREPARED, turn('user'), PREPARED], gates: [CLEAN],
}, async (w) => {
  await start(w);
  await reach(w, READY, 1);
  assert.deepEqual([(await jobOf(w)).handoff_skipped, git(w.repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim()], [NOTICE, 'main']);
  await sf(w, 'handover');
  const handed = await jobOf(w);
  assert.deepEqual([handed.state, git(w.repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim()], ['handed_over', handed.branch]);
  await sf(w, 'quickfix', 'Greet the user.');
  await reach(w, 'handed_over', 2);
  assert.deepEqual((await typed(w, 'quick_fix')).map((event) => event.action), ['asked', 'quick']);
  assert.deepEqual([git(w.repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), await readFile(join(w.repo, 'README.md'), 'utf8'), await gateRuns(w)], [handed.branch, 'hello user\n', 1]);
  await unpinned(w);
}));

describe('the review rules of a settings file', PARALLEL, () => {
  const rules = (...lines: string[]): string => `${file([])}reviews:\n${lines.map((line) => `  ${line}\n`).join('')}`;
  const written = (path: string, text: string): Fields => ({ write: { [path]: `${text}\n` }, text: `Report of ${text}` });
  const [DEPLOY, DB] = ['deploy/run.txt', 'db/a.sql'];
  const accepting: Fields = { output: { verdict: 'clean', summary: 'Read.', items: [], accepted_sensitive: [DEPLOY] } };
  const reasonsOf = async (w: World, iteration: number): Promise<unknown[]> => {
    const level = await levelOf(w, iteration);
    return [level?.level, level?.ran, level?.reasons];
  };

  // The settings name neither folder where the file does: a place that reads one of them gives another level, mark, whole file or hand-over below.
  test('gate_level: auto and one folder in each list, over SF_GATE_LEVEL=full and other lists: the level, the marks, the hand-over, a delta round\'s whole file and a quick fix go by the file', TIMEOUT, () => world('rules', {
    own: rules('gate_level: auto', 'gate_full_paths: ["db/**"]', 'sensitive_paths: ["deploy/**"]'), front: 'review: claude',
    extra: { SF_GATE_LEVEL: 'full', SF_HANDOFF: 'checkout', SF_GATE_FULL_PATHS: 'deploy/**', SF_SENSITIVE_PATHS: 'other/**' },
    turns: [written(DEPLOY, 'one'), PREPARED, written(DB, 'two'), PREPARED, written(DB, 'three'), PREPARED], reviews: [accepting, accepting, accepting], gates: [accepting, accepting, accepting],
  }, async (w) => {
    const marksOf = async (iteration: number): Promise<unknown[]> => ((await w.jobs.readMeta('app', T, iteration)).files ?? []).map(({ path, sensitive }) => [path, sensitive]).sort();
    const waits = { code: 'handoff_sensitive', message: `it changes files your IDE or tools may run: ${DEPLOY}; read them, then hand it over` };
    const NAMED = `the workflow's gate_full_paths: ${DB}`;
    await start(w);
    await reach(w, READY, 1);
    assert.deepEqual([await reasonsOf(w, 1), await marksOf(1), (await jobOf(w)).handoff_skipped], [['full', true, [`sensitive: ${DEPLOY}`]], [[DEPLOY, 'undeclared']], waits]);

    await sf(w, 'say', 'Add the table.');
    await reach(w, READY, 2);
    assert.deepEqual([await reasonsOf(w, 2), await marksOf(2), (await jobOf(w)).handoff_skipped], [['full', true, ['delta since iteration 1: 1 file, 1 line', NAMED]], [[DB, 'no'], [DEPLOY, 'undeclared']], waits]);
    const whole = `their whole section of the change is in <patch> below and judged whole: ${DB}.`;
    for (const { prompt } of [(await reviewLog(w.env)).at(-1)!, (await codexLog(w.env)).at(-1)!]) {
      assert.ok(prompt.includes(whole), prompt.slice(0, 3000));
    }

    await sf(w, 'quickfix', 'Rename the table.');
    await reach(w, READY, 3);
    assert.deepEqual((await typed(w, 'quick_fix')).map(({ action, reasons }) => [action, reasons]), [['asked', undefined], ['full', [NAMED]]]);
    assert.deepEqual(await reasonsOf(w, 3), ['full', true, ['delta since iteration 2: 1 file, 2 lines', NAMED]]);
    assert.deepEqual((await typed(w, 'gate_level')).map(({ iteration, reasons }) => [iteration, (reasons as string[]).at(-1)]), [[1, `sensitive: ${DEPLOY}`], [2, NAMED], [3, NAMED]]);
    assert.deepEqual([await claudeRuns(w), await gateRuns(w)], [['review 1', 'review 2', 'review 3'], 3]);
    await unpinned(w);
  }));

  test('gate_level: full with SF_GATE_LEVEL=auto: Codex reads both rounds of a change of Markdown alone, beside Claude', TIMEOUT, () => world('rules-text', {
    own: rules('gate_level: full'), front: 'review: claude', extra: { SF_GATE_LEVEL: 'auto' }, turns: [turn('world'), turn('reader'), PREPARED], reviews: [FIX, CLEAN], gates: [CLEAN, CLEAN],
  }, async (w) => {
    await start(w);
    await reach(w, READY, 2);
    for (const iteration of [1, 2]) {
      assert.deepEqual([(await w.jobs.readMeta('app', T, iteration)).files?.map(({ path }) => path), await reasonsOf(w, iteration)], [['README.md'], ['full', true, ['the workflow\'s gate_level: full']]], `iteration ${iteration}`);
    }
    assert.deepEqual([await claudeRuns(w), await gateRuns(w)], [['review 1', 'review 2'], 2]);
    await unpinned(w);
  }));
});

describe('the frozen run decides, not the file of the moment', PARALLEL, () => {
  const steps = ['codex_gate', 'simplify', 'handover'];
  // The first turn cut with its runner and sf serve once the file has changed, and the job picked up.
  async function changed(w: World, text: string): Promise<void> {
    await start(w);
    await eventually('the first turn', w, () => exists(join(w.env.home, 'first')));
    await saveFile(w.env, 'app', text);
    await stop(w.served);
    for (const pid of await runnerPids(w.env.state)) {
      assert.ok(await killGroup(pid));
    }
    w.served = await serve(w.env);
  }
  const held = turn('nobody', { startFile: 'first', waitFile: 'never' });
  const extra = { SF_SIMPLIFY: 'on', SF_HANDOFF: 'checkout' };

  test('the lines leave the file after the claim: the steps still do not run', TIMEOUT, () => world('left', {
    own: file(steps), extra, turns: [held, turn('world'), turn('reader'), PREPARED], reviews: [FIX, CLEAN],
  }, async (w) => {
    await changed(w, file([]));
    await eventually('ready', w, async () => (await jobOf(w)).state === READY);
    const job = await jobOf(w);
    assert.deepEqual([await gateRuns(w), (await claudeRuns(w)).includes('simplify'), job.simplify_iteration, job.handoff_skipped], [0, false, undefined, NOTICE]);
  }));

  test('the lines come after the claim: every step runs', TIMEOUT, () => world('came', {
    own: file([]), extra, front: 'review: claude', turns: [held, turn('world'), turn('reader'), PREPARED], reviews: [FIX, CLEAN, SIMPLE], gates: [CLEAN, CLEAN],
  }, async (w) => {
    await changed(w, file(steps));
    await eventually('handed_over', w, async () => (await jobOf(w)).state === 'handed_over');
    assert.deepEqual([await gateRuns(w), (await claudeRuns(w)).at(-1), typeof (await jobOf(w)).simplify_iteration], [2, 'simplify', 'number']);
  }));
});

describe('a claim', PARALLEL, () => {
  const asks = (at: string, review: string): string => `${at}: The Task asks for this review (review: ${review}), but the job's workflow turns it off. Change one of the two.`;
  const none = (at: string, gate: string): string => `${at}: No review is left: the Claude review is off here, and the Codex gate is off too (${gate}). The last review does not replace them.`;
  const [OWN, SHARED] = ['workflows/app.yaml', 'workflows/_shared.yaml'];
  const claude = (at: string): string => `${at}: steps.claude_review.enabled`;
  const gate = (at: string): string => `${at}: steps.codex_gate.enabled`;
  const cases: Array<[string, Setup, string]> = [
    ['review: claude, its review off', { own: file(['claude_review']), front: 'review: claude' }, asks(claude(OWN), 'claude')],
    ['review: codex, the gate off', { own: file(['codex_gate']), front: 'review: codex' }, asks(gate(OWN), 'codex')],
    ['review: claude, its review off in the shared file', { shared: file(['claude_review']), front: 'review: claude' }, asks(claude(SHARED), 'claude')],
    ['review: codex, the gate off in the shared file, beside a last review', { shared: file(['codex_gate']), front: 'review: codex', lastReview: true }, asks(gate(SHARED), 'codex')],
    ['review: claude, both reviews off: the first refusal', { own: file(['claude_review', 'codex_gate']), front: 'review: claude' }, asks(claude(OWN), 'claude')],
    ['review: claude and the Task\'s own entry, which the file repeats', { own: file(['claude_review']), front: 'review: claude\noverrides: claude_review:enabled=false' }, asks(`.software-factory/${T}.md: overrides entry 1`, 'claude')],
    ['both reviews off', { own: file(['claude_review', 'codex_gate']) }, none(claude(OWN), gate(OWN))],
    ['both reviews off, a last review configured', { own: file(['claude_review', 'codex_gate']), lastReview: true }, none(claude(OWN), gate(OWN))],
    ['the Claude review off in the workspace\'s file, the gate in the shared one', { shared: file(['codex_gate']), own: file(['claude_review'], [], 'shared') }, none(claude(OWN), gate(SHARED))],
    ['both reviews off in the shared file', { shared: file(['claude_review', 'codex_gate']) }, none(claude(SHARED), gate(SHARED))],
    ['the Claude review off and SF_GATE=off', { own: file(['claude_review']), extra: { SF_GATE: 'off' } }, none(claude(OWN), 'SF_GATE=off')],
    ['the Claude review off and SF_GATE=off, a last review configured', { own: file(['claude_review']), extra: { SF_GATE: 'off' }, lastReview: true }, none(claude(OWN), 'SF_GATE=off')],
  ];
  cases.forEach(([what, setup, sentence], index) => {
    test(`refused: ${what}`, TIMEOUT, () => world(`refused-${index}`, setup, async (w) => {
      const { code, message } = await refused(w.served, 'start', { workspace: 'app', ticket: T });
      assert.equal(code, 'invalid_content');
      assert.ok(message.endsWith(sentence), message);
      assert.deepEqual([await w.jobs.read('app', T), await exists(worktreeOf(w.env, T))], [undefined, false]);
    }));
  });

  test('SF_REVIEW=off: a Task that names a review the workflow turns off starts, both reviews frozen off', TIMEOUT, () => world('review-off', {
    own: file(['claude_review']), front: 'review: claude', extra: { SF_REVIEW: 'off' }, turns: [turn('reader')],
  }, async (w) => {
    await start(w);
    await reach(w, 'awaiting_review', 1);
    assert.deepEqual([(await jobOf(w)).claude_review, await frozen(w), (await payloadOf(w)).floor_gaps, await claudeRuns(w), await gateRuns(w)], [true, [false, false], ['review'], [], 0]);
  }));

  test('the merged workflow alone counts: the Claude review off in the shared file and on again in the workspace\'s, which turns the gate off', TIMEOUT, () => world('merged', {
    shared: file(['claude_review']), own: file(['codex_gate'], ['claude_review'], 'shared'), front: 'review: claude', turns: [turn('reader'), PREPARED], reviews: [CLEAN],
  }, async (w) => {
    await start(w);
    await reach(w, READY, 1);
    assert.deepEqual([await frozen(w), await claudeRuns(w), await gateRuns(w)], [[true, false], ['review 1'], 0]);
  }));

  test('SF_GATE=off and nothing off in the file: Claude reviews, and the frozen gate is on; the strip takes the setting into account', TIMEOUT, () => world('setting', {
    own: file([]), extra: { SF_GATE: 'off' }, turns: [turn('reader'), PREPARED], reviews: [CLEAN],
  }, async (w) => {
    await start(w);
    await reach(w, READY, 1);
    assert.deepEqual([(await jobOf(w)).claude_review, await frozen(w), (await payloadOf(w)).required_check_ids.at(0), await claudeRuns(w), await gateRuns(w)], [true, [true, true], { any_of: ['claude_review'] }, ['review 1'], 0]);
    assert.deepEqual([await shownGate(w, false), await shownGate(w, true)], [false, true]);
    await writeFile(join(w.dir, SNAPSHOT_FILE), '{');
    const logged = mock.method(console, 'error', () => undefined);
    try {
      assert.deepEqual([await shownGate(w, true), await shownGate(w, false)], [null, null]);
    } finally {
      logged.mock.restore();
    }
  }));

  test('the classic engine reads no enabled: with the gate off in the file and review: claude both reviewers run, the frozen flags as ever', TIMEOUT, () => world('classic', {
    own: file(['codex_gate']), front: 'review: claude', classic: true, turns: [turn('reader'), PREPARED], reviews: [CLEAN], gates: [CLEAN],
  }, async (w) => {
    await start(w);
    await reach(w, READY, 1);
    assert.deepEqual([(await jobOf(w)).engine ?? 'classic', await frozen(w), await claudeRuns(w), await gateRuns(w)], ['classic', [true, false], ['review 1'], 1]);
  }));
});
