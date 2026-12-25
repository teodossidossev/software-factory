// The settings of a test or e2e command's launch (src/execution/workflow-command-settings.ts). Through
// the real sf serve, runner and CLI with the fake Claude and bubblewrap: the limits, the lane and the
// merged tree of the workflow frozen at the claim reach the real command, on the first preparation, a
// Retry and a recovery, and the E2E comparison gets the same limit from its own start; the e2e ports
// stay the registry's. Through the two steps alone, on a small workflow whose cursor stands on the
// second step of the handler: which launches keep the existing settings (classic ones, pinned ones,
// stock bindings, unusable values, a workflow that cannot be read), and what is logged.
import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type Config, MAX_E2E_TIMEOUT_MS, MAX_TEST_TIMEOUT_MS } from '../src/config.js';
import { E2E_LOCK_FILE } from '../src/e2e-lock.js';
import { Core } from '../src/execution/core.js';
import { E2eStep } from '../src/execution/e2e-step.js';
import { TestStep, type TestStepPorts } from '../src/execution/test-step.js';
import { checkpointStore, pinClassic, type WorkflowPorts } from '../src/execution/workflow-dispatch-recovery.js';
import { type IterationMeta, type Job, JobStore } from '../src/jobs.js';
import { tryLock } from '../src/pid-lock.js';
import { saveRegistry, type Workspace } from '../src/registry.js';
import { lockPath } from '../src/runner.js';
import type { TestsRecord } from '../src/test-command.js';
import { TEST_LANE_FILE } from '../src/test-lane.js';
import { CHECKPOINT_FILE } from '../src/workflow-checkpoint-schema.js';
import { SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { buildWorkflow } from '../src/workflow.js';
import { eventsOf, exists, mrText, until } from './support/pause.js';
import { bwrapLog, call, type Env, git, newEnv, newRepo, putTask, reviewScript, runCli, script, serve, type Served, stop, waitFor } from './support/harness.js';

const TIMEOUT = { timeout: 300_000 };
const LANE_SKIP = spawnSync('flock', ['--no-fork', '--nonblock', '/dev/null', 'true']).status === 0 ? false : 'flock --no-fork is not supported (util-linux before 2.38)';
const LANE = { ...TIMEOUT, skip: LANE_SKIP };
const T = 'T-1';
type Kind = 'tests' | 'e2e';

// ---- through sf serve -------------------------------------------------------------------------

// The workspace switched to the workflow engine, as sf workflow engine writes it (src/workspace-engine.ts).
const SWITCHED = {
  schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1,
  history: [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }],
};
const CLEAN = { output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } };
const MR_TURN = { write: { [`.software-factory/${T}.mr.md`]: mrText('feat(T-1): Change the README') }, text: 'prepared' };
const turn = (text: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ write: { 'README.md': `${text}\n` }, text: `iteration ${text}`, ...extra });
// The first turn: started once the job is claimed, it ends when the test lets it.
const held = (text: string): Record<string, unknown> => turn(text, { startFile: 'claimed', waitFile: 'go' });

const overlay = (...lines: string[]): string => ['schema_version: 1', 'extends: classic', ...lines, ''].join('\n');
const timeouts = (tests: number, e2e: number): string[] => ['steps:', '  tests:', `    timeout_ms: ${tests}`, '  e2e:', `    timeout_ms: ${e2e}`];
const testBinding = (settings: string): string[] => ['bindings:', '  actions:', `    tests: {executor: command, handler: tests, settings: {timeout_ms: SF_TEST_TIMEOUT_MS, ${settings}}}`];

interface World { env: Env; repo: string; jobs: JobStore; dir: string }
type Registry = Partial<{ test_command: string; test_merged: boolean; e2e_command: string; e2e_ports: number[] }>;

const register = (w: Pick<World, 'env' | 'repo'>, entry: Registry): Promise<void> => saveRegistry({ workspaces: { app: { read_checkout: w.repo, ...entry } } }, w.env.config);

async function saveOverlay(env: Env, text: string): Promise<void> {
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  await writeFile(join(env.config, 'workflows', 'app.yaml'), text);
}

// Workspace app on the workflow engine with an origin, the overlay and the registry entry given, its
// Task, the Implementer's turns and a clean review for each iteration.
async function world(name: string, text: string, entry: Registry, turns: unknown[], extra: Record<string, string> = {}): Promise<World> {
  const env = await newEnv(name, { SF_REVIEW: 'on', ...extra });
  await mkdir(join(env.state, 'workspace-engines'), { recursive: true, mode: 0o700 });
  await writeFile(join(env.state, 'workspace-engines', 'app.json'), JSON.stringify(SWITCHED), { mode: 0o600 });
  const repo = await newRepo(env, `${name}-repo`, true);
  // What the E2E comparison needs of the repository: its lockfile, and its dependencies ignored.
  await writeFile(join(repo, '.gitignore'), '*.log\nnode_modules/\n');
  await writeFile(join(repo, 'package-lock.json'), '{"lockfileVersion": 3}\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'dependencies');
  git(repo, 'push', '-q', 'origin', 'main');
  await register({ env, repo }, entry);
  await saveOverlay(env, text);
  await putTask(env, repo, T, 'Change README');
  await script(env, turns);
  await reviewScript(env, turns.map(() => CLEAN));
  return { env, repo, jobs: new JobStore(env.state), dir: join(env.state, 'jobs', 'app', T) };
}

async function serving(w: World, work: (served: Served) => Promise<void>): Promise<void> {
  const served = await serve(w.env);
  try {
    await work(served);
  } finally {
    await stop(served);
  }
}

// The job started and claimed; then late done (an overlay edit, a moved target), and its first turn let go.
async function claimed(w: World, served: Served, late: () => Promise<unknown>): Promise<void> {
  await call(served, 'start', { workspace: 'app', ticket: T });
  await until('the claim', () => exists(join(w.env.home, 'claimed')), 60_000);
  await late();
  await writeFile(join(w.env.home, 'go'), '');
}

const ofType = async (w: World, type: string): Promise<Array<Record<string, any>>> => (await eventsOf(w.env, T)).filter((event) => event.type === type);
const recordOf = async (w: World, kind: Kind, iteration: number): Promise<TestsRecord> => (await w.jobs.readTests('app', T, iteration, kind))!;
const fixOf = (w: World, iteration: number): Promise<string> => readFile(join(w.dir, 'iterations', String(iteration).padStart(3, '0'), 'fix.md'), 'utf8');
async function cli(w: World, ...args: string[]): Promise<void> {
  const done = await runCli(w.env, args);
  assert.equal(done.code, 0, done.stdout + done.stderr);
}

// A record stopped at its limit ms: never before it, and well before any other limit of the case.
function stoppedAt(record: TestsRecord, ms: number): void {
  assert.deepEqual([record.outcome, record.timed_out, record.exit_code], ['failed', true, null]);
  assert.ok(record.duration_ms >= ms && record.duration_ms < ms + 15_000, `${record.duration_ms} ms, limit ${ms}`);
}

// Holds a lock file as another process does (`flock <file> <cmd>`), until release ends it.
async function hold(file: string): Promise<{ child: ChildProcess; release: () => Promise<void> }> {
  const child = spawn('flock', [file, '/bin/sh', '-c', `printf 'coordinator script\\n' > "$0"; echo held; exec cat >/dev/null`, file], { stdio: ['pipe', 'pipe', 'inherit'] });
  await new Promise<void>((resolve, reject) => {
    child.stdout!.once('data', () => resolve());
    child.once('error', reject);
  });
  const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
  return { child, release: async () => {
    child.stdin!.end();
    await exited;
  } };
}

const NOT_FOUND = 'the command was not found (exit 127).';
const LIMIT = 1500;
for (const kind of ['tests', 'e2e'] as const) {
  test(`${kind}: the command stops at the limit frozen at the claim, whatever the overlay says later; the wait for the ${kind === 'tests' ? 'lane, on by the workflow alone,' : 'e2e lock'} takes none of it; its Fix follows`, LANE, async () => {
    const own = kind === 'tests' ? timeouts(LIMIT, 40_000) : timeouts(40_000, LIMIT);
    // The command hangs on the first iteration only. The factory's own limits stay at 30 minutes, its lane off.
    const hangs = 'if grep -q one README.md; then exec sleep 60; fi; echo ok';
    const w = await world(`command-limit-${kind}`, overlay(...testBinding('lane: "on"'), ...own), { test_command: kind === 'tests' ? hangs : 'exit 0', ...(kind === 'e2e' ? { e2e_command: hangs } : {}) }, [held('one'), turn('two'), MR_TURN]);
    const lock = await hold(join(w.env.state, kind === 'tests' ? TEST_LANE_FILE : E2E_LOCK_FILE));
    try {
      await serving(w, async (served) => {
        await claimed(w, served, () => saveOverlay(w.env, overlay(...testBinding('lane: "off"'), ...timeouts(39_000, 39_000))));
        await until('the wait', async () => (await ofType(w, `${kind}_waiting`)).length > 0, 60_000);
        // Held for longer than the limit: nothing ran, nothing timed out.
        await new Promise((resolve) => setTimeout(resolve, LIMIT + 1000));
        assert.deepEqual(await ofType(w, `${kind}_started`), []);
        await lock.release();
        await waitFor(served, T, 'ready_for_human_review', 2);
      });
    } finally {
      await lock.release();
    }
    const record = await recordOf(w, kind, 1);
    stoppedAt(record, LIMIT);
    const [started] = await ofType(w, `${kind}_started`);
    const [waiting] = await ofType(w, `${kind}_waiting`);
    assert.ok(Date.parse(record.started_at) - Date.parse(waiting!.ts as string) >= LIMIT + 1000, 'the clock starts after the wait');
    assert.equal(started!.run, waiting!.run);
    if (kind === 'e2e') {
      assert.deepEqual((await ofType(w, 'e2e_started')).map((event) => event.timeout_ms), [LIMIT, LIMIT]);
    }
    const fix = await fixOf(w, 1);
    assert.match(fix, kind === 'tests' ? /^## Fix 1: Tests/u : /^## Fix 1: E2E/u);
    assert.match(fix, /It timed out after \d+ s and was stopped\./u);
    assert.equal((await recordOf(w, kind, 2)).outcome, 'passed');
  });
}

test('lane: "off" of the workflow starts the tests at once while the lane is held, the factory\'s lane on', LANE, async () => {
  const w = await world('command-lane-off', overlay(...testBinding('lane: "off"')), { test_command: 'exit 0' }, [turn('one'), MR_TURN], { SF_TEST_LANE: 'on' });
  const lane = await hold(join(w.env.state, TEST_LANE_FILE));
  try {
    await serving(w, async (served) => {
      await call(served, 'start', { workspace: 'app', ticket: T });
      await waitFor(served, T, 'ready_for_human_review', 1);
    });
    assert.equal(lane.child.exitCode, null, 'held to the end');
    assert.deepEqual([(await ofType(w, 'tests_waiting')).length, (await ofType(w, 'tests_started')).length, (await recordOf(w, 'tests', 1)).outcome], [0, 1, 'passed']);
  } finally {
    await lane.release();
  }
});

test('a Retry, and a preparation its killed runner left, run the selected tests step with the limit frozen at the claim', TIMEOUT, async () => {
  const limit = 4000;
  const w = await world('command-retry', overlay(...timeouts(limit, 40_000)), { test_command: 'exit 127' }, [held('one'), turn('two'), turn('three'), MR_TURN]);
  await serving(w, async (served) => {
    await claimed(w, served, () => saveOverlay(w.env, overlay(...timeouts(39_000, 39_000))));
    // The guarded run's own stop: its Retry opens a new attempt of the step it held.
    assert.deepEqual((await waitFor(served, T, 'needs_human', 1)).error, {
      code: 'command_unavailable', message: `${NOT_FOUND}\nThe workspace's test command \`exit 127\` could not run on iteration 1. Fix it on this machine and run sf retry.`,
    });
    await register(w, { test_command: 'if grep -q three README.md; then exit 0; fi; exec sleep 60' });
    await cli(w, 'retry', 'app', T);
    await until('the second iteration\'s run', async () => (await ofType(w, 'tests_started')).some((event) => event.iteration === 2), 60_000);
    process.kill(Number((await readFile(join(w.dir, 'runner.pid'), 'utf8')).split(/\s/u)[0]), 'SIGKILL');
  });
  stoppedAt(await recordOf(w, 'tests', 1), limit);
  await serving(w, async (served) => void (await waitFor(served, T, 'ready_for_human_review', 3)));
  stoppedAt(await recordOf(w, 'tests', 2), limit);
  assert.deepEqual((await ofType(w, 'tests_started')).map((event) => event.iteration), [1, 1, 2, 2, 3]);
  const checkpoint = JSON.parse(await readFile(join(w.dir, 'workflow.checkpoint.json'), 'utf8')) as { superseded?: string };
  assert.equal(checkpoint.superseded, undefined, 'on the workflow to the end');
});

test('an e2e command that says why it cannot run stops the job at command_unavailable with its reason, the command and the iteration; no other output and no Accept; a Retry goes on', TIMEOUT, async () => {
  const command = "echo installing; echo 'E2E-CANNOT-RUN: the dependencies are not installed'; echo token=abc; exit 127";
  const w = await world('command-cannot-run', overlay(), { test_command: 'exit 0', e2e_command: command }, [turn('one'), MR_TURN]);
  await serving(w, async (served) => {
    await call(served, 'start', { workspace: 'app', ticket: T });
    assert.deepEqual((await waitFor(served, T, 'needs_human', 1)).error, {
      code: 'command_unavailable',
      message: `the dependencies are not installed (exit 127).\nThe workspace's e2e command \`${command}\` could not run on iteration 1. Fix it on this machine (for example start the backend), then run sf retry.`,
    });
    assert.deepEqual([(await recordOf(w, 'e2e', 1)).reason, (await ofType(w, 'e2e')).map((event) => event.reason)], ['the dependencies are not installed (exit 127)', ['the dependencies are not installed (exit 127)']]);
    await register(w, { test_command: 'exit 0', e2e_command: 'echo ok' });
    await cli(w, 'retry', 'app', T);
    await waitFor(served, T, 'ready_for_human_review', 1);
  });
});

test('a test command that cannot run on the merge stops the job at command_unavailable, and the message says where it ran', TIMEOUT, async () => {
  const w = await world('command-cannot-run-merged', overlay(...testBinding('merged: "true"')), { test_command: 'exit 126' }, [held('one')]);
  let target = '';
  await serving(w, async (served) => {
    await claimed(w, served, async () => (target = await moveMain(w.repo)));
    const { error } = await waitFor(served, T, 'needs_human', 1);
    assert.deepEqual(error, {
      code: 'command_unavailable',
      message: `the command could not be executed (exit 126).\nThe workspace's test command \`exit 126\` could not run on iteration 1. It ran on the change merged into origin/main (${target.slice(0, 12)}), in a new worktree: the command must install or link what it needs there. Fix it on this machine and run sf retry.`,
    });
  });
});

test('the E2E comparison\'s run at the target gets the frozen limit from its own start; the Retry\'s run has it too', TIMEOUT, async () => {
  const limit = 4000;
  // The job's own run takes over half of the limit and fails; the run at the target hangs. Fixed: both are over.
  const e2e = (fixed: string): string => [
    `if [ -e '${fixed}' ]; then echo ok; exit 0; fi`, 'if [ -n "$E2E_SPEC_SELECTION" ]; then exec sleep 60; fi', 'sleep 2.5; mkdir -p node_modules',
    'printf \'{"schema_version":1,"specs":[{"id":"a.cy.ts","outcome":"failed"}]}\' > "$E2E_ARTIFACT_DIR/spec-results.json"; exit 1',
  ].join('; ');
  const w = await world('command-comparison', overlay('bindings:', '  commands:', '    e2e: {setting: e2e_command, baseline: frozen_target}', ...timeouts(40_000, limit)), {}, [held('one'), MR_TURN]);
  const fixed = join(w.env.home, 'fixed');
  await register(w, { test_command: 'exit 0', e2e_command: e2e(fixed) });
  await serving(w, async (served) => {
    await claimed(w, served, () => saveOverlay(w.env, overlay(...timeouts(39_000, 39_000))));
    assert.equal((await waitFor(served, T, 'needs_human', 1)).error.code, 'e2e_unavailable');
    const primary = await recordOf(w, 'e2e', 1);
    assert.deepEqual([primary.outcome, primary.timed_out, primary.exit_code], ['failed', false, 1]);
    const text = await readFile(join(w.dir, 'evidence', 'e2e', (primary.workflow_result as { attempt: string }).attempt, 'baseline-comparison.txt'), 'utf8');
    const at = (name: string): number => Date.parse(new RegExp(`^${name} at: (.+)$`, 'mu').exec(text)![1]!);
    const ran = at('Ended') - at('Started');
    assert.ok(at('Started') >= Date.parse(primary.ended_at), 'after the job\'s own run');
    assert.ok(ran >= limit && ran < limit + 15_000, `${ran} ms at the target, limit ${limit}`);
    await writeFile(fixed, '');
    await cli(w, 'retry', 'app', T);
    await waitFor(served, T, 'ready_for_human_review', 1);
  });
  assert.deepEqual((await ofType(w, 'e2e_started')).map((event) => event.timeout_ms), [limit, limit]);
});

// Lands MOVED.md on origin's main from a clone of its own: the new target commit.
async function moveMain(repo: string): Promise<string> {
  const bare = git(repo, 'remote', 'get-url', 'origin').trim();
  const pusher = `${bare}-pusher`;
  execFileSync('git', ['clone', '-q', bare, pusher]);
  await writeFile(join(pusher, 'MOVED.md'), 'moved\n');
  git(pusher, 'add', 'MOVED.md');
  git(pusher, 'commit', '-q', '-m', 'chore: move');
  git(pusher, 'push', '-q', 'origin', 'main');
  return git(pusher, 'rev-parse', 'HEAD').trim();
}

// The folder each run of the test command had, in order.
const folders = async (w: World, command: string): Promise<string[]> => (await bwrapLog(w.env)).filter((run) => run.argv.at(-1) === command).map((run) => run.argv[run.argv.indexOf('--chdir') + 1]!);
const MERGE_FOLDER = /\/worktrees\/app\/\.tests-merge-T-1-[0-9a-f]{12}$/u;

for (const [name, merged, registry, onMerge] of [['off', '"false"', true, false], ['unknown', '"yes"', true, true]] as const) {
  test(`merged: ${merged} of the workflow on a moved target, test_merged ${registry}: the tests run on the ${onMerge ? 'merge, the registry\'s choice' : 'job\'s worktree and its tree'}`, TIMEOUT, async () => {
    const command = `test ${onMerge ? '-e' : '! -e'} MOVED.md`;
    const w = await world(`command-merged-${name}`, overlay(...testBinding(`merged: ${merged}`)), { test_command: command, test_merged: registry }, [held('one'), MR_TURN]);
    let target = '';
    let worktree = '';
    await serving(w, async (served) => {
      await claimed(w, served, async () => (target = await moveMain(w.repo)));
      worktree = (await w.jobs.read('app', T))!.worktree!;
      await waitFor(served, T, 'ready_for_human_review', 1);
    });
    const [folder, ...more] = await folders(w, command);
    const record = await recordOf(w, 'tests', 1);
    const tree = (await w.jobs.readMeta('app', T, 1)).commit_tree;
    assert.deepEqual([more, record.outcome, record.merged_into?.commit, record.tree === tree], [[], 'passed', onMerge ? target : undefined, !onMerge]);
    assert.equal(onMerge ? MERGE_FOLDER.test(folder!) : folder === worktree, true, folder);
  });
}

for (const killed of [false, true]) {
  test(`merged: "true" of the workflow, test_merged unset: the tests run on the merge into the moved target; the quality floor's Retry${killed ? ', its runner killed during the run and recovered,' : ''} runs them on the job's worktree`, TIMEOUT, async () => {
    const w = await world(`command-merged-${killed ? 'killed' : 'on'}`, overlay(...testBinding('merged: "true"')), {}, [held('one'), MR_TURN]);
    // An environment dump as output is withheld whole: the pass has no readable evidence for the floor.
    const marker = join(w.env.home, 'readable');
    const hang = join(w.env.home, 'hang');
    const command = `if [ -e '${hang}' ]; then exec sleep 60; fi; if [ -e '${marker}' ]; then echo ok; else printf 'ALPHA=1\\nBETA=2\\nGAMMA=3\\n'; fi`;
    await register(w, { test_command: command });
    let target = '';
    let worktree = '';
    await serving(w, async (served) => {
      await claimed(w, served, async () => (target = await moveMain(w.repo)));
      worktree = (await w.jobs.read('app', T))!.worktree!;
      assert.equal((await waitFor(served, T, 'needs_human', 1)).error.code, 'workflow_floor_unmet');
      const merge = await recordOf(w, 'tests', 1);
      assert.deepEqual([merge.outcome, merge.merged_into?.commit], ['passed', target]);
      assert.notEqual(merge.tree, (await w.jobs.readMeta('app', T, 1)).commit_tree);
      await writeFile(marker, '');
      if (killed) {
        await writeFile(hang, '');
      }
      await cli(w, 'retry', 'app', T);
      if (killed) {
        await until('the Retry\'s command', async () => (await folders(w, command)).length === 2, 60_000);
        await rm(hang);
        process.kill(Number((await readFile(join(w.dir, 'runner.pid'), 'utf8')).split(/\s/u)[0]), 'SIGKILL');
      } else {
        await waitFor(served, T, 'ready_for_human_review', 1);
      }
    });
    if (killed) {
      await serving(w, async (served) => void (await waitFor(served, T, 'ready_for_human_review', 1)));
    }
    const [first, ...later] = await folders(w, command);
    assert.match(first!, MERGE_FOLDER);
    assert.deepEqual(later, Array(killed ? 2 : 1).fill(worktree));
    const record = await recordOf(w, 'tests', 1);
    assert.deepEqual([record.outcome, record.merged_into, record.tree], ['passed', undefined, (await w.jobs.readMeta('app', T, 1)).commit_tree]);
    assert.equal((await ofType(w, 'tests_merge')).length, 1);
  });
}

// A TCP server on a free port of 127.0.0.1 that counts its connections; close: also twice. once: it
// stops listening at its first connection, as a backend that goes away after the startup probe.
async function listener(once = false): Promise<{ port: number; seen: () => number; close: () => Promise<void> }> {
  let seen = 0;
  const server = createServer((socket) => {
    seen += 1;
    socket.destroy();
    if (once) {
      server.close();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as { port: number }).port, seen: () => seen, close: () => new Promise<void>((resolve) => void server.close(() => resolve())) };
}

test('the e2e ports are the registry\'s: a matching declaration is probed there, whatever the binding says; another one is refused before any probe or spawn', TIMEOUT, async () => {
  const [registered, other] = [await listener(), await listener()];
  const overlayOf = (declared: number): string => overlay('bindings:', '  actions:', `    e2e: {executor: command, handler: e2e, settings: {timeout_ms: SF_E2E_TIMEOUT_MS, ports: "${other.port}"}}`, 'steps:', '  e2e:', `    ports: [${declared}]`);
  const run = async (name: string, declared: number): Promise<{ w: World; code: string; message: string }> => {
    const w = await world(name, overlayOf(declared), { test_command: 'exit 0', e2e_command: 'echo ran', e2e_ports: [registered.port] }, [turn('one')]);
    let error = { code: '', message: '' };
    await serving(w, async (served) => {
      await call(served, 'start', { workspace: 'app', ticket: T });
      error = (await waitFor(served, T, 'needs_human', 1)).error;
    });
    assert.deepEqual(await folders(w, 'echo ran'), [], 'the command never started');
    return { w, ...error };
  };
  try {
    const mismatch = await run('command-ports-other', other.port);
    assert.equal(mismatch.code, 'sandbox_unavailable');
    assert.deepEqual([registered.seen(), other.seen(), await ofType(mismatch.w, 'e2e_started')], [0, 0, []]);
    // Nothing listens on the registered port now: its probe says so.
    await registered.close();
    const match = await run('command-ports-same', registered.port);
    assert.deepEqual([match.code, match.message], [
      'e2e_unavailable', `nothing answers on 127.0.0.1:${registered.port}.\nThe workspace's e2e command \`echo ran\` could not run on iteration 1. Fix it on this machine (for example start the backend), then run sf retry.`,
    ]);
    assert.deepEqual([(await ofType(match.w, 'e2e_started')).map((event) => event.ports), other.seen()], [[[registered.port]], 0]);
  } finally {
    await Promise.all([registered.close(), other.close()]);
  }
});

// ---- through the steps alone --------------------------------------------------------------------

// A fake bwrap that only runs the command in --chdir's folder.
const PLAIN_BWRAP = ['#!/bin/sh', 'dir=', 'while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do', '  if [ "$1" = --chdir ]; then dir=$2; fi', '  shift', 'done', 'shift', 'cd "$dir" || exit 1', 'exec "$@"', ''].join('\n');
const SHORT = 1200;
const LONG = 50_000;

interface Launch {
  kind: Kind;
  // The factory's limit and lane.
  setting: number;
  lane?: boolean;
  // The step the cursor stands on: its timeout_ms and its action's settings.
  own?: number | null;
  settings?: Record<string, string>;
  // Its run_on in the frozen snapshot, whatever the file's check says of it.
  runOn?: string | undefined;
  classic?: 'claim' | 'move';
  pinned?: 'job and checkpoint' | 'checkpoint alone';
  // The snapshot's bytes replaced before the launch.
  snapshot?: string;
  // The command (default: one that hangs) and the registry's e2e ports (default: none).
  command?: string;
  ports?: number[];
}
// skipped: why the run did not go to GitHub, for each tests_github_skipped event.
interface Launched { record: TestsRecord; limit: number | undefined; skipped: unknown[]; lane: boolean; registryReads: number; stop: string | undefined; message: string | undefined; fixed: boolean; logged: string[] }

// One launch of a command, by the real step on Core's job store: a job of a workflow with
// two steps of the handler, the first with a limit no case expects, the cursor on the second.
async function launch(given: Launch): Promise<Launched> {
  const { kind, setting, command = 'exec sleep 60', ports: e2ePorts = [] } = given;
  const root = await mkdtemp(join(tmpdir(), 'sf-command-settings-'));
  const { PATH: path, HOME: home } = process.env;
  const log = console.error;
  const logged: string[] = [];
  try {
    const stateDir = join(root, 'state');
    const worktree = join(stateDir, 'worktrees', 'app', T);
    await Promise.all([worktree, join(root, 'home'), join(root, 'bin')].map((dir) => mkdir(dir, { recursive: true })));
    await writeFile(join(root, 'bin', 'bwrap'), PLAIN_BWRAP);
    await chmod(join(root, 'bin', 'bwrap'), 0o755);
    process.env.HOME = join(root, 'home');
    process.env.PATH = `${join(root, 'bin')}:${path ?? ''}`;
    const config = {
      stateDir, worktreeRoot: join(stateDir, 'worktrees'), checkAfterStartMin: 15, checkAfterFixMin: 5, review: true, gate: { on: true }, maxIterations: 3, gateMaxRounds: 5,
      testLane: given.lane === true, testTimeoutMs: setting, e2eTimeoutMs: setting,
    } as Config;
    const workspace = { name: 'app', workCheckout: worktree } as Workspace;
    let registryReads = 0;
    const resolve = async (): Promise<Workspace> => ((registryReads += 1), workspace);
    const core = new Core(config, resolve, () => undefined, '', {});
    // Its target moved, so the test step asks whether to run on the merge; its iteration has no tree to merge.
    const job = {
      workspace: 'app', ticket: T, branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: 'b'.repeat(40), target_commit: 'c'.repeat(40), worktree,
      prepared_commit: null, mr_attempts: 1, mr_conflict_turn: false, state: 'preparing_mr', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
      created_at: '2026-12-15T09:00:00.000Z', updated_at: '2026-12-15T09:00:00.000Z', mr: null, engine: given.classic === 'claim' ? 'classic' : 'workflow',
    } as unknown as Job;
    await core.jobs.write(job);
    const dir = core.jobs.dir('app', T);
    const unpinned = await readFile(join(dir, 'job.json'));
    const step = { executor: 'command', command: kind, lock: null, ports: [] };
    const template = {
      schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null },
      bindings: {
        executors: { command: { kind: 'command', handler: 'command' } }, commands: { [kind]: { setting: kind === 'tests' ? 'test_command' : 'e2e_command' } },
        actions: { first: { executor: 'command', handler: kind }, second: { executor: 'command', handler: kind, ...(given.settings !== undefined ? { settings: given.settings } : {}) } },
      },
      flow: { id: 'root', kind: 'sequential', children: [{ ...step, id: 'one', action: 'first', timeout_ms: 25_000 }, { ...step, id: 'two', action: 'second', ...(given.own !== undefined ? { timeout_ms: given.own } : {}) }] },
    };
    const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow: buildWorkflow('mini', JSON.stringify(template)).workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: { [kind]: null } };
    if (given.runOn !== undefined) {
      // Into the snapshot only: a file with an unusable value is refused when it is read.
      const second = payload.workflow.bindings.actions!.second!;
      second.settings = { ...second.settings, run_on: given.runOn };
    }
    await writeWorkflowSnapshot(dir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
    if (given.classic !== 'claim') {
      const taken = await tryLock(lockPath(dir));
      assert.ok('held' in taken);
      try {
        const ports = { store: core, locks: core, settings: core } as unknown as WorkflowPorts;
        await (await checkpointStore(ports, job)).initialize({ stepId: 'two', attempt: null, iterations: 1, edgeUses: {} }, { facts: {}, results: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, now: 0, edgeCapSettings: {} });
        if (given.pinned !== undefined) {
          await pinClassic(ports, job, 'command');
        }
      } finally {
        await taken.held.release();
      }
    }
    if (given.pinned === 'checkpoint alone') {
      // The pin's first write alone (the store's own write would keep the job's pin).
      await writeFile(join(dir, 'job.json'), unpinned);
    }
    if (given.pinned !== undefined) {
      const { superseded } = JSON.parse(await readFile(join(dir, CHECKPOINT_FILE), 'utf8')) as { superseded?: string };
      assert.deepEqual([(await core.jobs.read('app', T))!.workflow_superseded, superseded], [given.pinned === 'checkpoint alone' ? undefined : 'command', 'command']);
    }
    if (given.snapshot !== undefined) {
      await writeFile(join(dir, SNAPSHOT_FILE), given.snapshot);
    }
    let ended!: (end: { stop?: string; message?: string; fixed?: true }) => void;
    const end = new Promise<{ stop?: string; message?: string; fixed?: true }>((done) => (ended = done));
    const meta = { iteration: 1, base_commit: 'b'.repeat(40), changed_files: [] } as unknown as IterationMeta;
    const jobs = new Proxy(core.jobs, {
      get: (target, key) => {
        const value: unknown = Reflect.get(target, key);
        return key === 'readMeta' ? async () => meta : typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const store = {
      jobs, job: (w: string, t: string) => core.job(w, t),
      transition: async (current: Job, to: Job['state'], action: string, error?: { code: string; message: string }, ...rest: unknown[]) => {
        const next = await (core.transition as (...args: unknown[]) => Promise<Job>)(current, to, action, error, ...rest);
        ended(error === undefined ? {} : { stop: error.code, message: error.message });
        return next;
      },
    };
    const ports = {
      store, locks: core, settings: { config, handbook: '', resolve, maxRunning: undefined, archiveTicket: undefined },
      sessions: { live: new Map(), reviews: new Map(), appendLive: async () => undefined, afterSession: async () => undefined },
      runner: { serveRunners: () => assert.fail('no runners'), runnerJob: () => ({ workspace: 'app', ticket: T }), runners: undefined },
      stop: { isStopping: () => false, setStopping: () => undefined }, fix: async () => ended({ fixed: true }),
    } as unknown as TestStepPorts;
    console.error = (...args: unknown[]): void => void logged.push(args.map(String).join(' '));
    // The caller's copy of the job knows of no pin.
    const context = { attempts: 1, passed: () => assert.fail('the command hangs'), ...(given.classic === 'move' ? { classic: true } : {}) };
    if (kind === 'tests') {
      new TestStep(ports).start(job, workspace, command, context);
    } else {
      new E2eStep(ports).start(job, workspace, { command, ports: e2ePorts }, context);
    }
    const { stop: code, message, fixed } = await end;
    const events = (await readFile(core.jobs.eventsPath('app', T), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    return {
      record: (await core.jobs.readTests('app', T, 1, kind))!, limit: events.find((event) => event.type === 'e2e_started')?.timeout_ms as number | undefined,
      skipped: events.filter((event) => event.type === 'tests_github_skipped').map((event) => event.reason), lane: await exists(join(stateDir, TEST_LANE_FILE)), registryReads, stop: code, message, fixed: fixed === true, logged: logged.filter((line) => line.includes('settings in the workflow')),
    };
  } finally {
    console.error = log;
    process.env.PATH = path;
    process.env.HOME = home;
    await rm(root, { recursive: true, force: true });
  }
}

// A launch stopped at SHORT, by a Fix, with these lines logged.
async function stopsShort(name: string, given: Launch, logged: string[] = []): Promise<Launched> {
  const ran = await launch(given);
  stoppedAt(ran.record, SHORT);
  assert.deepEqual([ran.fixed, ran.logged, ran.limit], [true, logged, given.kind === 'e2e' ? SHORT : undefined], name);
  return ran;
}
const unusable = (kind: Kind, field: string): string => `app/T-1: the ${kind} command's settings in the workflow (step two): ${field} is not usable; the launch uses the existing setting.`;

test('the launch takes the settings of the step the guard selected, the second of its handler; its literals come before the factory\'s lane and the registry', LANE, async () => {
  await stopsShort('e2e', { kind: 'e2e', setting: LONG, own: SHORT });
  const on = await stopsShort('lane on, merged', { kind: 'tests', setting: LONG, own: SHORT, settings: { lane: 'on', merged: 'true' } });
  assert.deepEqual([on.lane, on.registryReads], [true, 0]);
  const off = await stopsShort('lane off, not merged', { kind: 'tests', setting: LONG, own: SHORT, lane: true, settings: { lane: 'off', merged: 'false' } });
  assert.deepEqual([off.lane, off.registryReads], [false, 0]);
});

test('a classic claim, a Move\'s classic test and a run pinned to classic, in the job or in its checkpoint alone, keep the existing settings, silently', LANE, async () => {
  const literals = { own: LONG, lane: false, settings: { lane: 'on', merged: 'true' } };
  for (const kind of ['tests', 'e2e'] as const) {
    for (const each of [{ classic: 'claim' }, ...(kind === 'tests' ? [{ classic: 'move' } as const] : []), { pinned: 'job and checkpoint' }, { pinned: 'checkpoint alone' }] as const) {
      const ran = await stopsShort(`${kind} ${JSON.stringify(each)}`, { kind, setting: SHORT, ...literals, ...(kind === 'tests' ? { runOn: 'github' } : {}), ...each });
      assert.deepEqual([ran.lane, ran.registryReads, ran.skipped], [false, kind === 'tests' ? 1 : 0, []], JSON.stringify(each));
    }
  }
});

test('run_on: github goes to GitHub, and without an origin the tests run here and an event says why; here, no line and an unusable value, which is logged, never ask', TIMEOUT, async () => {
  const github = await stopsShort('github', { kind: 'tests', setting: LONG, own: SHORT, runOn: 'github' });
  assert.deepEqual(github.skipped, ['the origin URL of the checkout names no GitHub or GitLab repository']);
  for (const [runOn, logged] of [['here', []], [undefined, []], ['GitHub', [unusable('tests', 'settings.run_on')]]] as const) {
    assert.deepEqual((await stopsShort(String(runOn), { kind: 'tests', setting: LONG, own: SHORT, runOn }, [...logged])).skipped, [], String(runOn));
  }
});

test('a command that cannot run: a run pinned to classic, whose commands still run guarded, stops at command_unavailable without the Accept, as the workflow engine\'s; a classic claim keeps its stop and its text', TIMEOUT, async () => {
  const sentence = {
    tests: ["The workspace's test command `exit 127` could not run on iteration 1. Fix it on this machine and run sf retry", ', or accept the iteration without tests (sf accept)'],
    e2e: ["The workspace's e2e command `exit 127` could not run on iteration 1. Fix it on this machine (for example start the backend), then run sf retry", ', or accept the iteration without e2e specs (sf accept)'],
  } as const;
  for (const kind of ['tests', 'e2e'] as const) {
    const [text, accept] = sentence[kind];
    for (const pinned of [{}, { pinned: 'job and checkpoint' }] as const) {
      const ran = await launch({ kind, setting: LONG, command: 'exit 127', ...pinned });
      assert.deepEqual([ran.stop, ran.message], ['command_unavailable', `${NOT_FOUND}\n${text}.`], `${kind} ${JSON.stringify(pinned)}`);
    }
    const classic = await launch({ kind, setting: LONG, command: 'exit 127', classic: 'claim' });
    assert.deepEqual([classic.stop, classic.message], [`${kind}_unavailable`, `${NOT_FOUND}\n${text}${accept}.`], kind);
  }
});

test('stock bindings, absent and null values use the existing settings, silently; unusable ones too, each logged by its field and never by its value', LANE, async () => {
  const stock = { tests: { timeout_ms: 'SF_TEST_TIMEOUT_MS', lane: 'SF_TEST_LANE', merged: 'test_merged' }, e2e: { timeout_ms: 'SF_E2E_TIMEOUT_MS', ports: 'e2e_ports' } };
  for (const kind of ['tests', 'e2e'] as const) {
    const bound = await stopsShort(`${kind} stock`, { kind, setting: SHORT, lane: true, settings: stock[kind] });
    const absent = await stopsShort(`${kind} absent`, { kind, setting: SHORT, lane: true, own: null });
    assert.deepEqual([bound, absent].map((ran) => [ran.lane, ran.registryReads]), Array(2).fill(kind === 'tests' ? [true, 1] : [false, 0]));
  }
  const tests = await stopsShort('tests unusable', { kind: 'tests', setting: SHORT, lane: true, own: MAX_TEST_TIMEOUT_MS + 1, settings: { timeout_ms: '50000', lane: 'OFF', merged: 'no' } },
    ['timeout_ms', 'settings.timeout_ms', 'settings.lane', 'settings.merged'].map((field) => unusable('tests', field)));
  assert.deepEqual([tests.lane, tests.registryReads], [true, 1]);
  // The other command's setting is no binding of this one's.
  await stopsShort('e2e unusable', { kind: 'e2e', setting: SHORT, own: MAX_E2E_TIMEOUT_MS + 1, settings: { timeout_ms: 'SF_TEST_TIMEOUT_MS', ports: '4200' } }, ['timeout_ms', 'settings.timeout_ms', 'settings.ports'].map((field) => unusable('e2e', field)));
});

test('the port probes after a failed e2e run end by the frozen step\'s own limit; a port lost within it, and any one lost under the factory\'s limit, still stop the run', TIMEOUT, async () => {
  const lost = async (given: Pick<Launch, 'setting' | 'own' | 'command'>): Promise<unknown[]> => {
    const backend = await listener(true);
    try {
      const { record, fixed, stop } = await launch({ kind: 'e2e', ports: [backend.port], ...given });
      assert.equal(backend.seen(), 1, 'it answered the startup probe');
      return [record.outcome, record.timed_out, record.exit_code, record.stop_code, fixed, stop];
    } finally {
      await backend.close();
    }
  };
  // No time is left for the probe: the run is the timeout it was.
  assert.deepEqual(await lost({ setting: LONG, own: SHORT }), ['failed', true, null, undefined, true, undefined]);
  assert.deepEqual(await lost({ setting: LONG, own: LONG, command: 'exit 1' }), ['unavailable', false, 1, 'command_unavailable', false, 'command_unavailable']);
  assert.deepEqual(await lost({ setting: SHORT }), ['unavailable', true, null, 'command_unavailable', false, 'command_unavailable']);
});

test('a workflow that cannot be read is logged without its content, and the guard refuses the run as before: nothing starts', TIMEOUT, async () => {
  for (const kind of ['tests', 'e2e'] as const) {
    const ran = await launch({ kind, setting: SHORT, own: LONG, snapshot: '{"token": sentinel-value' });
    assert.deepEqual([ran.stop, ran.fixed, ran.record.outcome, ran.record.stop_code, ran.limit, ran.lane], ['sandbox_unavailable', false, 'unavailable', 'sandbox_unavailable', undefined, false]);
    assert.equal(ran.logged.length, 1, ran.logged.join('\n'));
    assert.match(ran.logged[0]!, new RegExp(`^app/T-1: the ${kind} command's settings in the workflow \\(step ${kind}\\) cannot be read \\(snapshot_[a-z_]+\\); the launch uses the existing settings\\.$`, 'u'));
  }
});
