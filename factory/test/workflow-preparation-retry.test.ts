// Retry at a failed step of MR preparation on a run of the workflow engine, end to end with the real
// sf serve, CLI and runner: the run stays on its frozen workflow and goes on from the step that failed.
// A Clean that refused (the fetch, the guard's list) or found no test command runs again, and goes on in
// the preparation an earlier Accept, Skip or Retry began, with the workspace's commands and the target as
// they are by then; a preparation that had begun goes on at the evidence
// check or at the last review, with no test run and no text turn again; a Retry cut after a write before
// its state change leaves the stop, and the next one goes on; a refused one changes no file; a pinned run
// and a run at the commit keep the classic Retry. The dashboard's screenshots and the last review alone
// are test/last-review-flow.test.ts's, the guard's stops test/guard-flow.test.ts's.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { HELD_PHASE_UNKNOWN } from '../src/execution/agent-holds.js';
import { type Job, JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1 } from '../src/workflow-snapshot.js';
import { killGroup } from './support/children.js';
import { mrTurn } from './support/handoff.js';
import { call, type Env, fakeLog, git, newEnv, newRepo, putTask, reviewScript, runCli, runnerPids, script, serve, type Served, stop, temp } from './support/harness.js';
import { count, jobDir, until } from './support/pause.js';

const T = 'T-1';
const TIMEOUT = { timeout: 120_000 };
const PARALLEL = { concurrency: 4 };
const CLEAN = { output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } };
const BROKE = { subtype: 'error_during_execution', errors: ['The last review broke.'] };
const SPEC_FAILS = 'echo the spec fails; exit 1';
const lastReview = (summary: string, comments: unknown[] = []): unknown => ({ output: { summary, comments } });
const change = (n: number): unknown => ({ write: { 'README.md': `hello ${n}\n` }, text: `iteration ${n}` });

interface World {
  env: Env;
  repo: string;
  jobs: JobStore;
  served: Served;
}
interface Options {
  // What the test command does once it has counted its run (default: it passes); null: the workspace has none.
  command?: string | null;
  // The workspace's e2e command (default: none).
  e2e?: string;
  // The tests run on the change merged into the target, once that moved (test_merged).
  merged?: boolean;
  // The workspace has a last_review_skill.
  lastReview?: boolean;
  // A recorded workflow claim (the production selector), which a workflow's hooks need.
  recorded?: boolean;
  // More environment of every sf process.
  extra?: Record<string, string>;
  turns?: unknown[];
  reviews?: unknown[];
  beforeStart?: (w: Omit<World, 'served'>) => Promise<void>;
}

// Workspace app as its registry entry says, written again by a test that changes it.
async function setWorkspace(w: Pick<World, 'env' | 'repo'>, options: Pick<Options, 'command' | 'e2e' | 'merged' | 'lastReview'>): Promise<void> {
  const skill = join(w.env.home, 'last-review');
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, 'SKILL.md'), '---\nname: last-review\ndescription: Reads a change.\n---\nRead every changed line.\n');
  const command = `echo run >> '${join(w.env.home, 'test-runs')}'; ${options.command ?? 'true'}`;
  await saveRegistry({ workspaces: { app: {
    read_checkout: w.repo, work_checkout: w.repo, guard: true, ...(options.command === null ? {} : { test_command: command }), ...(options.e2e === undefined ? {} : { e2e_command: `echo run >> '${join(w.env.home, 'e2e-runs')}'; ${options.e2e}` }), ...(options.merged === true ? { test_merged: true } : {}), ...(options.lastReview === true ? { last_review_skill: skill } : {}),
  } } }, w.env.config);
}

// The job T-1 on the workflow engine, started.
async function started(name: string, options: Options): Promise<World> {
  const env = await newEnv(name, { SF_REVIEW: 'on', ...(options.recorded === true ? {} : { SF_TEST_ENGINE: 'workflow' }), ...options.extra });
  const repo = await newRepo(env, `${name}-repo`, true);
  await setWorkspace({ env, repo }, options);
  if (options.recorded === true) {
    const engines = join(env.state, 'workspace-engines');
    await mkdir(engines, { recursive: true, mode: 0o700 });
    const history = [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }];
    await writeFile(join(engines, 'app.json'), JSON.stringify({ schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1, history }), { mode: 0o600 });
  }
  await putTask(env, repo, T, 'Prepared');
  await script(env, options.turns ?? [change(1), mrTurn(T)]);
  await reviewScript(env, options.reviews ?? [CLEAN]);
  const jobs = new JobStore(env.state);
  await options.beforeStart?.({ env, repo, jobs });
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: T });
  } catch (error) {
    await stop(served);
    throw error;
  }
  return { env, repo, jobs, served };
}

const jobOf = async (w: World): Promise<Job> => (await w.jobs.read('app', T))!;
const checkpointOf = async (w: World): Promise<WorkflowCheckpointV1> => JSON.parse(await readFile(join(jobDir(w.env, T), CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
const attemptsOf = (checkpoint: WorkflowCheckpointV1, stepId: string): number => Object.values(checkpoint.attempts).filter((attempt) => attempt.stepId === stepId).length;
const runsOf = async (w: World, check: 'test' | 'e2e'): Promise<number> => (await readFile(join(w.env.home, `${check}-runs`), 'utf8').catch(() => '')).split('\n').length - 1;
const testRuns = (w: World): Promise<number> => runsOf(w, 'test');
const mrTexts = async (w: World): Promise<number> => (await fakeLog(w.env)).filter((run) => run.prompt.includes(`${T}.mr.md`)).length;
// What was run and paid for: the test runs, the reviews (the last reviews too) and the MR text turns.
const ran = async (w: World): Promise<{ tests: number; reviews: number; texts: number }> => ({ tests: await testRuns(w), reviews: await count(w.env, 'fake-review'), texts: await mrTexts(w) });

// The job once it waits for the user, at the stop given or (none) ready.
async function waits(w: World, code?: string): Promise<Job> {
  await until(`the job to wait for the user (${code ?? 'ready'})`, async () => ['ready_for_human_review', 'needs_human'].includes((await jobOf(w)).state), 60_000);
  const job = await jobOf(w);
  assert.deepEqual([job.state, job.error?.code], [code === undefined ? 'ready_for_human_review' : 'needs_human', code], JSON.stringify(job.error));
  return job;
}

// The job's next wait for the user after sf <command>, which is taken.
async function after(w: World, command: 'retry' | 'accept' | 'resume', code?: string): Promise<Job> {
  const answered = await runCli(w.env, [command, 'app', T]);
  assert.equal(answered.code, 0, answered.stdout + answered.stderr);
  return waits(w, code);
}

interface Saved { checkpoint: WorkflowCheckpointV1; snapshot: string }
const saved = async (w: World): Promise<Saved> => ({ checkpoint: await checkpointOf(w), snapshot: await readFile(join(jobDir(w.env, T), SNAPSHOT_FILE), 'utf8') });
const commands = ({ continuations, decisions }: WorkflowCheckpointV1): string[] => [...Object.keys(continuations ?? {}), ...decisions.applied].filter((id) => id.startsWith('command:'));

// The run as it was at the stop but for the steps run since: never pinned, no counter charged, no command recorded.
async function onWorkflow(w: World, before: Saved): Promise<void> {
  const { checkpoint, snapshot } = await saved(w);
  assert.deepEqual([(await jobOf(w)).workflow_superseded, checkpoint.superseded], [undefined, undefined]);
  assert.deepEqual([checkpoint.counters, commands(checkpoint), snapshot], [before.checkpoint.counters, commands(before.checkpoint), before.snapshot]);
}

const originOf = (w: Pick<World, 'repo'>): string => git(w.repo, 'remote', 'get-url', 'origin').trim();
// The checkout's origin at a URL that does not exist, so that a fetch fails; and back.
const originGone = (w: Pick<World, 'repo'>): void => void git(w.repo, 'remote', 'set-url', 'origin', `${originOf(w)}.gone`);
const originBack = (w: Pick<World, 'repo'>): void => void git(w.repo, 'remote', 'set-url', 'origin', originOf(w).replace(/\.gone$/, ''));

// A newer commit of origin's main that adds a file; its id.
function pushed(w: Pick<World, 'repo'>, file: string): string {
  const pusher = `${w.repo}-pusher-${file}`;
  execFileSync('git', ['clone', '-q', originOf(w), pusher]);
  writeFileSync(join(pusher, file), 'moved\n');
  git(pusher, 'add', file);
  git(pusher, 'commit', '-q', '-m', `chore: ${file}`);
  git(pusher, 'push', '-q', 'origin', 'main');
  return git(pusher, 'rev-parse', 'HEAD').trim();
}

const guardList = (env: Env, text: string): Promise<void> => writeFile(join(env.config, 'guard-terms.txt'), text);

// A workflow whose evidence check waits, before it reads anything, until go exists; bindings: more of the overlay's.
async function heldEvidence(env: Env, go: string, bindings = ''): Promise<void> {
  const hook = `#!/bin/sh\nuntil [ -e '${go}' ]; do kill -0 $PPID || exit 1; sleep 0.1; done\necho '{"schema_version":1}'\n`;
  await mkdir(join(env.config, 'hooks'), { recursive: true });
  await writeFile(join(env.config, 'hooks', 'hold.sh'), hook);
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  await writeFile(join(env.config, 'workflows', 'app.yaml'), [
    'schema_version: 1', 'extends: classic', 'bindings:', '  hooks:', `    hold: {script: hold, sha256: ${createHash('sha256').update(hook).digest('hex')}, timeout_ms: 60000}`, bindings,
    'steps:', '  evidence:', '    hooks: {before: [hold]}', '',
  ].join('\n'));
}

// The job paused while its evidence check waits; meanwhile runs, and the hook lets go.
async function pausedAtEvidence(w: World, go: string, meanwhile: () => Promise<void>): Promise<void> {
  await until('the evidence check', async () => {
    const position = await checkpointOf(w).then((checkpoint) => checkpoint.position, () => undefined);
    return position?.stepId === 'evidence' && position.attempt !== null;
  }, 60_000);
  const paused = await runCli(w.env, ['pause', 'app', T]);
  assert.equal(paused.code, 0, paused.stderr);
  await meanwhile();
  await writeFile(go, '');
}

// sf serve and the job's runner end, change the job's files, and sf serve starts again.
async function restarted(w: World, changeFiles: () => Promise<void>): Promise<void> {
  await stop(w.served);
  for (const pid of await runnerPids(w.env.state)) {
    assert.ok(await killGroup(pid), 'the runner to end');
  }
  await changeFiles();
  w.served = await serve(w.env);
}

const writeCheckpoint = (w: World, checkpoint: WorkflowCheckpointV1): Promise<void> => writeFile(join(jobDir(w.env, T), CHECKPOINT_FILE), JSON.stringify(checkpoint));

// The checkpoint with its position at a step, no attempt and no result of that step, as the Retry puts it back.
async function putBack(w: World, stepId: string): Promise<void> {
  const checkpoint = await checkpointOf(w);
  checkpoint.position = { stepId, attempt: null };
  delete checkpoint.results[stepId];
  await writeCheckpoint(w, checkpoint);
}

// A job whose last review failed twice, and passes when it runs again.
const failedReview = (name: string): Promise<World> => started(name, { lastReview: true, reviews: [CLEAN, BROKE, BROKE, lastReview('Fine.')] });

// Time for a start of sf serve to pick up what it would.
const pickup = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 2000));

describe('Retry goes on from the step that failed', PARALLEL, () => {
  test('the fetch of the target fails at Clean: Retry takes the newer commit of origin as the target, and the run stays on its workflow to ready', TIMEOUT, async () => {
    const w = await started('prep-retry-fetch', { reviews: [{ ...CLEAN, startFile: 'review-started', waitFile: 'review' }] });
    try {
      await until('the review', async () => (await count(w.env, 'fake-review')) === 1, 60_000);
      originGone(w);
      await writeFile(join(w.env.home, 'review'), '');
      await waits(w, 'fetch_failed');
      const before = await saved(w);
      originBack(w);
      const newer = pushed(w, 'MOVED.md');
      const ready = await after(w, 'retry');
      assert.equal(ready.target_commit, newer);
      await onWorkflow(w, before);
      assert.deepEqual(await ran(w), { tests: 1, reviews: 1, texts: 1 });
    } finally {
      await stop(w.served);
    }
  });

  test('Clean refused in a workspace without a test command: Retry runs Clean, and the job stops at tests_unavailable; with a command added, Retry goes on to ready', TIMEOUT, async () => {
    const w = await started('prep-retry-uncommanded', { command: null, beforeStart: ({ env }) => guardList(env, 're:(unclosed\n') });
    try {
      await waits(w, 'guard_terms_invalid');
      const before = await saved(w);
      await guardList(w.env, 'zebra\n');
      await after(w, 'retry', 'tests_unavailable');
      await setWorkspace(w, {});
      await after(w, 'retry');
      await onWorkflow(w, before);
      assert.deepEqual(await ran(w), { tests: 1, reviews: 1, texts: 1 });
    } finally {
      await stop(w.served);
    }
  });

  test('an Accept at tests_failed that Clean\'s guard refuses: Retry goes on in the preparation the Accept began and runs the tests once more; they fail again, and the Accept given again makes the job ready', TIMEOUT, async () => {
    const w = await started('prep-retry-accept', { command: 'exit 1', turns: [change(1), change(2), change(3), mrTurn(T)], reviews: [CLEAN, CLEAN, CLEAN] });
    try {
      await waits(w, 'tests_failed');
      const runs = await testRuns(w);
      await guardList(w.env, 're:(unclosed\n');
      await after(w, 'accept', 'guard_terms_invalid');
      const before = await saved(w);
      await guardList(w.env, 'zebra\n');
      await after(w, 'retry', 'tests_failed');
      await onWorkflow(w, before);
      const { checkpoint } = await saved(w);
      assert.equal(checkpoint.position.attempt, before.checkpoint.position.attempt, 'the same preparation');
      assert.equal(await testRuns(w), runs + 1);
      await after(w, 'accept');
      assert.deepEqual([(await jobOf(w)).workflow_superseded, await mrTexts(w)], [undefined, 1]);
    } finally {
      await stop(w.served);
    }
  });

  test('a Retry at tests_unavailable whose fetch fails ends with that error; a second Retry goes on in the same preparation and runs the tests once, fresh', TIMEOUT, async () => {
    const w = await started('prep-retry-unavailable', { command: 'exit 127' });
    try {
      await waits(w, 'tests_unavailable');
      await setWorkspace(w, {});
      const runs = await testRuns(w);
      originGone(w);
      const failed = await runCli(w.env, ['retry', 'app', T]);
      assert.notEqual(failed.code, 0);
      assert.match(failed.stderr, /fetch/);
      await waits(w, 'fetch_failed');
      const before = await saved(w);
      originBack(w);
      await after(w, 'retry');
      await onWorkflow(w, before);
      assert.equal((await checkpointOf(w)).results.mr_prep?.attempt, before.checkpoint.position.attempt, 'the same preparation');
      assert.deepEqual(await ran(w), { tests: runs + 1, reviews: 1, texts: 1 });
    } finally {
      await stop(w.served);
    }
  });

  for (const floor of ['met', 'unmet'] as const) {
    test(`mr_failed at the evidence check (the tests' output file is not readable): Retry runs the check and no text turn; the floor ${floor === 'met' ? 'met, the job is ready' : 'unmet, it stops before the commit'}`, TIMEOUT, async () => {
      const go = join(temp, `prep-retry-evidence-${floor}-go`);
      const w = await started(`prep-retry-evidence-${floor}`, { recorded: true, beforeStart: ({ env }) => heldEvidence(env, go) });
      const output = join(jobDir(w.env, T), 'tests-1.json');
      try {
        await pausedAtEvidence(w, go, () => chmod(output, 0o000));
        await after(w, 'resume', 'mr_failed');
        const before = await saved(w);
        assert.equal(before.checkpoint.position.stepId, 'evidence');
        await (floor === 'met' ? chmod(output, 0o600) : rm(output));
        const job = await after(w, 'retry', floor === 'met' ? undefined : 'workflow_floor_unmet');
        assert.equal(job.prepared_commit === null, floor === 'unmet');
        await onWorkflow(w, before);
        assert.equal(attemptsOf(await checkpointOf(w), 'evidence'), 1, 'its active attempt went on');
        assert.deepEqual(await ran(w), { tests: 1, reviews: 1, texts: 1 });
      } finally {
        await writeFile(go, '');
        await stop(w.served);
      }
    });
  }

  test('last_review_failed at the triage, the last review\'s proof gone: Retry begins the last review anew, with no text turn and no test run', TIMEOUT, async () => {
    const go = join(temp, 'prep-retry-triage-go');
    const comment = { path: 'README.md', line: 1, text: 'Say which reader.', kind: 'question' };
    const triage = '  decisions:\n    comments: {category_handler: last_review_comments, mode: human, rule_version: v1, actions: {select_comments: select_comments, dismiss_comments: dismiss_comments}}';
    const w = await started('prep-retry-triage', {
      recorded: true, lastReview: true, reviews: [CLEAN, lastReview('One.', [comment]), lastReview('Two.', [comment])], beforeStart: ({ env }) => heldEvidence(env, go, triage),
    });
    try {
      await pausedAtEvidence(w, go, async () => {
        const dir = w.jobs.iterationDir('app', T, 1);
        await Promise.all((await readdir(dir)).filter((name) => name.startsWith('last-review.result')).map((name) => rm(join(dir, name))));
      });
      await after(w, 'resume', 'last_review_failed');
      const before = await saved(w);
      assert.equal(before.checkpoint.position.stepId, 'last_review_triage');
      // The new review's comments wait for their decision.
      await after(w, 'retry', 'decision_requested');
      await onWorkflow(w, before);
      const { checkpoint } = await saved(w);
      assert.deepEqual([checkpoint.position.stepId, attemptsOf(checkpoint, 'last_review')], ['last_review_triage', 2]);
      assert.deepEqual(await ran(w), { tests: 1, reviews: 3, texts: 1 });
    } finally {
      await writeFile(go, '');
      await stop(w.served);
    }
  });

  for (const moved of [false, true]) {
    test(`the runner ends after the position was put back${moved ? ' and the state changed: the new runner goes on by itself' : ': the job is still at its stop, and Retry goes on'}, with one new attempt of the last review`, TIMEOUT, async () => {
      const w = await failedReview(`prep-retry-cut-${moved ? 'moved' : 'back'}`);
      try {
        const stopped = await waits(w, 'last_review_failed');
        const before = await saved(w);
        await restarted(w, async () => {
          await putBack(w, 'last_review');
          if (moved) {
            const { error: _error, ...job } = stopped;
            await w.jobs.write({ ...job, state: 'preparing_mr', updated_at: new Date().toISOString() });
          }
        });
        if (moved) {
          await waits(w);
        } else {
          await pickup();
          assert.deepEqual([(await waits(w, 'last_review_failed')).error, await count(w.env, 'fake-review')], [stopped.error, 3]);
          await after(w, 'retry');
        }
        await onWorkflow(w, before);
        assert.equal(attemptsOf(await checkpointOf(w), 'last_review'), attemptsOf(before.checkpoint, 'last_review') + 1);
        assert.deepEqual(await ran(w), { tests: 1, reviews: 4, texts: 1 });
      } finally {
        await stop(w.served);
      }
    });
  }

  test('the runner ends after the position was put back at Clean, before Clean\'s attempt: the job is still at tests_unavailable, and Retry runs Clean and then the tests of the command added since', TIMEOUT, async () => {
    const w = await started('prep-retry-cut-clean', { command: null });
    try {
      await waits(w, 'tests_unavailable');
      const before = await saved(w);
      await restarted(w, () => putBack(w, 'clean'));
      await setWorkspace(w, {});
      await after(w, 'retry');
      await onWorkflow(w, before);
      assert.equal(attemptsOf(await checkpointOf(w), 'clean'), 2);
      assert.deepEqual(await ran(w), { tests: 1, reviews: 1, texts: 1 });
    } finally {
      await stop(w.served);
    }
  });
});

// Preloaded into every sf process: a runner is killed once, right after the checkpoint write that the
// file cut in its home names (<the store's method>:<the step it is about>).
const CUTS = `
  import { readFileSync, unlinkSync } from 'node:fs';
  import { join } from 'node:path';
  import { WorkflowCheckpointStore } from ${JSON.stringify(new URL('../src/workflow-checkpoint.js', import.meta.url).href)};
  const file = join(process.env.HOME, 'cut');
  const named = () => { try { return readFileSync(file, 'utf8'); } catch { return undefined; } };
  const store = WorkflowCheckpointStore.prototype;
  const cutAfter = (method, stepOf) => {
    const write = store[method];
    store[method] = async function (...args) {
      const written = await write.apply(this, args);
      if (named() === method + ':' + stepOf(args, written)) {
        unlinkSync(file);
        process.kill(process.pid, 'SIGKILL');
      }
      return written;
    };
  };
  for (const method of ['amend', 'beginAttempt', 'beginJoin', 'stageContinuation']) cutAfter(method, (_args, written) => written.position.stepId);
  for (const method of ['interruptAttempt', 'bindResult']) cutAfter(method, ([attempt], written) => written.attempts[attempt].stepId);
  cutAfter('completeAttempt', ([result]) => result.stepId);
  cutAfter('completeChild', ([, result]) => result.stepId);
  cutAfter('stageDecision', ([, decision]) => decision.source.stepId);
  cutAfter('applyDecision', (_args, written) => written.decisions.last.decision.source.stepId);
`;
const CUTTING = { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(CUTS).replaceAll('\'', '%27')}` };

// sf retry with the runner killed right after each write in turn, every Retry on what the cut before it
// left: the job stays at its stop each time, never pinned.
async function cutRetries(w: World, writes: string[]): Promise<void> {
  const stopped = await jobOf(w);
  const cut = join(w.env.home, 'cut');
  for (const write of writes) {
    await writeFile(cut, write);
    await runCli(w.env, ['retry', 'app', T]);
    await until(`the runner to be killed after ${write}`, async () => !(await readdir(w.env.home)).includes('cut'));
    const job = await jobOf(w);
    assert.deepEqual([job.state, job.error, job.workflow_superseded, (await checkpointOf(w)).superseded], ['needs_human', stopped.error, undefined, undefined], write);
  }
}

// What Clean's gate writes once Clean passed, up to the state change: with checks to run, and without a test command.
const TO_CHECKS = ['completeAttempt:clean', 'stageDecision:clean', 'applyDecision:clean', 'beginAttempt:mr_prep', 'beginJoin:mr_prep'];
const TO_STOP = [...TO_CHECKS, 'completeChild:tests', 'completeAttempt:mr_prep', 'stageDecision:mr_prep', 'applyDecision:mr_prep'];

// A job whose second iteration, a Fix, is reviewed clean and then simplified: the pass offers what is given.
const simplified = (name: string, suggestions: unknown[], options: Options = {}): Promise<World> => started(name, {
  extra: { ...CUTTING, SF_SIMPLIFY: 'on' },
  turns: [change(1), { ...(change(2) as object), text: '| R1 | fixed | Checked now. |' }, mrTurn(T)],
  reviews: [
    { output: { verdict: 'fix', summary: 'One thing.', items: [{ path: 'README.md', problem: 'It greets no one.', expected: 'It greets the reader.', severity: 'major' }], accepted_sensitive: [] } },
    CLEAN, { output: { summary: 'Read.', suggestions } },
  ],
  ...options,
});

describe('the runner killed between the writes of a Retry', PARALLEL, () => {
  test('Retry at tests_unavailable without a test command, the runner killed after each of its writes: the next Retry gives the same stop, and once a command is added goes on to ready', TIMEOUT, async () => {
    const w = await started('prep-retry-cuts-stop', { command: null, extra: CUTTING });
    try {
      const stopped = await waits(w, 'tests_unavailable');
      const before = await saved(w);
      await cutRetries(w, ['amend:clean', 'beginAttempt:clean', ...TO_STOP, 'beginJoin:mr_prep', 'interruptAttempt:tests', 'interruptAttempt:mr_prep']);
      const cleans = attemptsOf(await checkpointOf(w), 'clean');
      const again = await runCli(w.env, ['retry', 'app', T]);
      assert.equal(again.code, 0, again.stdout + again.stderr);
      assert.deepEqual((await waits(w, 'tests_unavailable')).error, stopped.error);
      assert.equal(attemptsOf(await checkpointOf(w), 'clean'), cleans + 1);
      await setWorkspace(w, {});
      await after(w, 'retry');
      await onWorkflow(w, before);
      assert.deepEqual(await ran(w), { tests: 1, reviews: 1, texts: 1 });
    } finally {
      await stop(w.served);
    }
  });

  test('Retry at tests_unavailable with a test command added, the runner killed after each write before the state change: the next Retry goes on to ready, the tests run once', TIMEOUT, async () => {
    const w = await started('prep-retry-cuts-command', { command: null, extra: CUTTING });
    try {
      await waits(w, 'tests_unavailable');
      const before = await saved(w);
      await setWorkspace(w, {});
      await cutRetries(w, TO_CHECKS);
      await after(w, 'retry');
      await onWorkflow(w, before);
      assert.deepEqual(await ran(w), { tests: 1, reviews: 1, texts: 1 });
    } finally {
      await stop(w.served);
    }
  });

  test('Retry after Clean refused, the runner killed after each write before the state change: the next Retry goes on to ready, the tests run once', TIMEOUT, async () => {
    const w = await started('prep-retry-cuts-refused', { extra: CUTTING, beforeStart: ({ env }) => guardList(env, 're:(unclosed\n') });
    try {
      await waits(w, 'guard_terms_invalid');
      const before = await saved(w);
      await guardList(w.env, 'zebra\n');
      await cutRetries(w, TO_CHECKS);
      await after(w, 'retry');
      await onWorkflow(w, before);
      assert.deepEqual(await ran(w), { tests: 1, reviews: 1, texts: 1 });
    } finally {
      await stop(w.served);
    }
  });

  test('a Retry at tests_unavailable whose Clean finds a guarded name, the runner killed after each part of the Guard Fix\'s entry: the next Retry goes on with that one Fix, to ready', TIMEOUT, async () => {
    const w = await started('prep-retry-cuts-guard', {
      command: null, extra: CUTTING, reviews: [CLEAN, CLEAN], turns: [{ write: { 'z.txt': 'zebra\n' }, text: 'iteration 1' }, { write: { 'z.txt': 'gone\n' }, text: 'Guard fixed.' }, mrTurn(T)],
    });
    try {
      await waits(w, 'tests_unavailable');
      const before = await saved(w);
      await guardList(w.env, 'zebra\n');
      await setWorkspace(w, {});
      await cutRetries(w, ['interruptAttempt:clean', 'stageDecision:clean', 'applyDecision:clean', 'beginAttempt:fix']);
      const ready = await after(w, 'retry');
      await onWorkflow(w, before);
      assert.deepEqual([ready.iteration, (await checkpointOf(w)).decisions.applied.filter((id) => id.startsWith('guard-fix:'))], [2, ['guard-fix:1']]);
      assert.deepEqual(await ran(w), { tests: 1, reviews: 2, texts: 1 });
    } finally {
      await stop(w.served);
    }
  });

  test('a Retry in the preparation of an Accept at e2e_failed that Clean refused, the runner killed once the passed tests were carried over: the next Retry runs the e2e specs once more, and no tests', TIMEOUT, async () => {
    const w = await started('prep-retry-cuts-carried', { e2e: SPEC_FAILS, extra: CUTTING, turns: [change(1), change(2), change(3), mrTurn(T)], reviews: [CLEAN, CLEAN, CLEAN] });
    try {
      await waits(w, 'e2e_failed');
      const runs = await testRuns(w);
      await guardList(w.env, 're:(unclosed\n');
      await after(w, 'accept', 'guard_terms_invalid');
      const before = await saved(w);
      await guardList(w.env, 'zebra\n');
      await cutRetries(w, ['completeChild:tests']);
      await after(w, 'retry', 'e2e_failed');
      await onWorkflow(w, before);
      await after(w, 'accept');
      assert.deepEqual([(await jobOf(w)).workflow_superseded, await testRuns(w), await mrTexts(w)], [undefined, runs, 1]);
    } finally {
      await stop(w.served);
    }
  });

  for (const cut of ['bindResult:tests', 'completeChild:tests']) test(`a Retry killed after ${cut}, as it carries over the tests passed on the merge, and a newer commit of origin before the next one: that one runs the tests on the new merge, and their failure goes to the Implementer`, TIMEOUT, async () => {
    // The tests pass until the merge has NEWER.md, and then only with FIXED.md beside it.
    const w = await started(`prep-retry-cuts-moved-${cut.split(':')[0]}`, {
      command: 'test ! -f NEWER.md || test -f FIXED.md', e2e: SPEC_FAILS, merged: true, extra: CUTTING,
      turns: [change(1), change(2), change(3), { write: { 'FIXED.md': 'fixed\n' }, text: 'Fixed on the new merge.' }, mrTurn(T)], reviews: [{ ...CLEAN, startFile: 'review-started', waitFile: 'review' }, CLEAN, CLEAN, CLEAN],
    });
    try {
      await until('the review', async () => (await count(w.env, 'fake-review')) === 1, 60_000);
      const target = pushed(w, 'MOVED.md');
      await writeFile(join(w.env.home, 'review'), '');
      await waits(w, 'e2e_failed');
      const merged = async (): Promise<unknown> => ((await w.jobs.readTests('app', T, 3)) as { merged_into?: { commit: string } }).merged_into?.commit;
      assert.equal(await merged(), target);
      const runs = await testRuns(w);
      await guardList(w.env, 're:(unclosed\n');
      await after(w, 'accept', 'guard_terms_invalid');
      const preparation = (await checkpointOf(w)).position.attempt!;
      await guardList(w.env, 'zebra\n');
      const passed = (await w.jobs.readTests('app', T, 3))!.workflow_result!.attempt;
      await cutRetries(w, [cut]);
      const newer = pushed(w, 'NEWER.md');
      // The Tests Fix is the fourth iteration, whose e2e specs fail again.
      const stopped = await after(w, 'retry', 'e2e_failed');
      const { attempts, joins, superseded } = await checkpointOf(w);
      const bound = attempts[joins![preparation]!.childAttempts.tests!]!.adapterAttempt;
      assert.ok(bound !== undefined && bound !== passed, 'the failure is bound to its own run');
      assert.deepEqual(joins![preparation]!.completions.map(({ result }) => [result.stepId, result.status]), [['tests', 'fail'], ['e2e', 'skipped']]);
      assert.deepEqual([stopped.iteration, stopped.workflow_superseded, superseded, await merged(), await testRuns(w)], [4, undefined, undefined, newer, runs + 2]);
    } finally {
      await stop(w.served);
    }
  });

  test('tests_unavailable without a test command, after the simplification pass ran: Retry gives the same stop, and once a command is added goes on to ready, with no second pass', TIMEOUT, async () => {
    const w = await simplified('prep-retry-simplified', [], { command: null });
    try {
      await waits(w, 'tests_unavailable');
      const before = await saved(w);
      await cutRetries(w, ['completeAttempt:simplify']);
      await after(w, 'retry', 'tests_unavailable');
      const again = await checkpointOf(w);
      assert.equal(again.position.stepId, 'mr_prep', 'the same stop published again');
      assert.ok(before.checkpoint.usage.claude_usd.total > 0);
      assert.deepEqual(again.usage, before.checkpoint.usage, 'the pass charged once');
      await setWorkspace(w, {});
      await after(w, 'retry');
      await onWorkflow(w, before);
      assert.deepEqual(await ran(w), { tests: 1, reviews: 3, texts: 1 });
    } finally {
      await stop(w.served);
    }
  });

  test('a Retry in the preparation of a Skip that Clean refused, without a test command, the runner killed as the tests settle: the next Retry stops at tests_unavailable, and once a command is added goes on to ready', TIMEOUT, async () => {
    const w = await simplified('prep-retry-cuts-skip', [{ path: 'README.md', what: 'A line too many.', why: 'It says nothing.', saves_lines: 1, ledger_ids: [] }], { command: null });
    try {
      await waits(w, 'simplify_offered');
      await guardList(w.env, 're:(unclosed\n');
      await after(w, 'accept', 'guard_terms_invalid');
      const before = await saved(w);
      await guardList(w.env, 'zebra\n');
      await cutRetries(w, ['completeChild:tests']);
      await after(w, 'retry', 'tests_unavailable');
      await setWorkspace(w, {});
      await after(w, 'retry');
      await onWorkflow(w, before);
      assert.deepEqual(await ran(w), { tests: 1, reviews: 3, texts: 1 });
    } finally {
      await stop(w.served);
    }
  });

  test('a message staged at a stop of Clean, cut off there and its request then changed: Retry withdraws it and goes on to ready, and the message reaches nobody', TIMEOUT, async () => {
    const w = await started('prep-retry-staged-say', { command: null, extra: CUTTING });
    try {
      await waits(w, 'tests_unavailable');
      await writeFile(join(w.env.home, 'cut'), 'stageContinuation:mr_prep');
      await runCli(w.env, ['say', 'app', T, 'Say it louder.']);
      await until('the runner to be killed', async () => !(await readdir(w.env.home)).includes('cut'));
      const queue = join(jobDir(w.env, T), 'queue');
      const held = (await readdir(queue)).filter((name) => name.startsWith('.say-'));
      assert.equal(held.length, 1);
      await writeFile(join(queue, held[0]!), JSON.stringify({ kind: 'say', message: 'Something else.' }));
      await setWorkspace(w, {});
      await after(w, 'retry');
      assert.deepEqual([(await jobOf(w)).workflow_superseded, Object.keys((await checkpointOf(w)).continuations ?? {})], [undefined, []]);
      assert.deepEqual([(await fakeLog(w.env)).filter((run) => /louder|Something else/.test(run.prompt)).length, await ran(w)], [0, { tests: 1, reviews: 1, texts: 1 }]);
    } finally {
      await stop(w.served);
    }
  });
});

// The job at a failed check whose Accept Clean refused (the guard's list, right again since): its
// position is at the preparation that the Accept began.
async function acceptRefused(name: string, code: 'tests_failed' | 'e2e_failed', options: Options): Promise<World> {
  const w = await started(name, { turns: [change(1), change(2), change(3), mrTurn(T)], reviews: [CLEAN, CLEAN, CLEAN], ...options });
  try {
    await waits(w, code);
    await guardList(w.env, 're:(unclosed\n');
    await after(w, 'accept', 'guard_terms_invalid');
    await guardList(w.env, 'zebra\n');
  } catch (error) {
    await stop(w.served);
    throw error;
  }
  return w;
}

describe('the workspace\'s commands changed between Clean\'s refusal and the Retry', PARALLEL, () => {
  test('the test command removed: Retry stops at tests_unavailable, with no MR text; with a command again, Retry goes on to ready', TIMEOUT, async () => {
    const w = await acceptRefused('prep-retry-removed', 'tests_failed', { command: 'exit 1' });
    try {
      const [before, runs] = [await saved(w), await testRuns(w)];
      await setWorkspace(w, { command: null });
      await after(w, 'retry', 'tests_unavailable');
      assert.deepEqual([await testRuns(w), await mrTexts(w)], [runs, 0]);
      await setWorkspace(w, {});
      await after(w, 'retry');
      await onWorkflow(w, before);
      assert.deepEqual([await testRuns(w), await mrTexts(w)], [runs + 1, 1]);
    } finally {
      await stop(w.served);
    }
  });

  test('the test command removed after the tests passed and the e2e specs failed: Retry stops at tests_unavailable; with the command again, Retry runs the e2e specs once more, and no tests', TIMEOUT, async () => {
    const w = await acceptRefused('prep-retry-removed-passed', 'e2e_failed', { e2e: SPEC_FAILS });
    try {
      const [before, runs, specs] = [await saved(w), await testRuns(w), await runsOf(w, 'e2e')];
      await setWorkspace(w, { command: null, e2e: SPEC_FAILS });
      await after(w, 'retry', 'tests_unavailable');
      await setWorkspace(w, { e2e: SPEC_FAILS });
      await after(w, 'retry', 'e2e_failed');
      await onWorkflow(w, before);
      await after(w, 'accept');
      assert.deepEqual([(await jobOf(w)).workflow_superseded, await testRuns(w), await runsOf(w, 'e2e'), await mrTexts(w)], [undefined, runs, specs + 1, 1]);
    } finally {
      await stop(w.served);
    }
  });

  // Both checks passed, but the e2e specs left no evidence; the Retry there runs them again, and its fetch fails.
  const LATER = '[ "$(wc -l < "$HOME/e2e-runs")" -lt 2 ] || echo every spec passed'; // says so from its second run on
  for (const [name, removed, first, e2e, what, cuts] of [
    ['changed', false, 'true', 'echo every spec passed', 'both commands changed: Retry runs both checks', []],
    ['removed', true, 'true', 'echo every spec passed', 'the test command removed and added again, and the e2e command changed: the passed tests are carried over, and the specs run', []],
    ['same', true, LATER, LATER, 'the test command removed and added again, the e2e command as it was: the passed tests are carried over, and the specs run', []],
    ['cut', true, LATER, LATER, 'the test command removed and added again, and the runner killed as it carries the passed tests over: the next Retry carries them, and the specs run', ['bindResult:tests', 'completeChild:tests']],
  ] as const) {
    test(`at the quality floor's stop, ${what}, and the commit has its evidence`, TIMEOUT, async () => {
      const w = await started(`prep-retry-floor-${name}`, { e2e: first, extra: CUTTING, turns: [change(1), mrTurn(T), mrTurn(T)] });
      try {
        await waits(w, 'workflow_floor_unmet');
        originGone(w);
        assert.notEqual((await runCli(w.env, ['retry', 'app', T])).code, 0);
        await waits(w, 'fetch_failed');
        originBack(w);
        const before = await saved(w);
        if (removed) {
          await setWorkspace(w, { command: null, e2e });
          await after(w, 'retry', 'tests_unavailable');
        }
        await setWorkspace(w, { ...(removed ? {} : { command: 'echo another command' }), e2e });
        await cutRetries(w, [...cuts]);
        await after(w, 'retry');
        await onWorkflow(w, before);
        assert.equal((await checkpointOf(w)).results.evidence?.status, 'pass', 'the quality floor was checked');
        assert.deepEqual([await testRuns(w), await runsOf(w, 'e2e')], [removed ? 1 : 2, 2]);
      } finally {
        await stop(w.served);
      }
    });
  }

  // Both checks passed, but the output of one is gone at the floor; the Retry there asks for that check again, and its fetch fails.
  for (const [name, check, back, removed, runs, what] of [
    ['tests', 'tests', true, false, [1, 1], 'the tests\' output is back: neither check runs again'],
    ['e2e', 'e2e', true, false, [1, 1], 'the specs\' output is back: neither check runs again'],
    ['gone', 'tests', false, false, [2, 1], 'the tests\' output is still gone: the tests run once more, and no specs'],
    ['cut', 'tests', true, true, [1, 1], 'the tests\' output is back, the test command was removed and added again, and the runner is killed after each write from the checks carried over to the MR text\'s attempt: neither check runs again'],
  ] as const) {
    test(`a Retry at the quality floor whose fetch failed, given again: ${what}`, TIMEOUT, async () => {
      const go = join(temp, `prep-retry-output-${name}-go`);
      const e2e = 'echo every spec passed';
      const w = await started(`prep-retry-output-${name}`, { recorded: true, extra: CUTTING, e2e, turns: [change(1), mrTurn(T), mrTurn(T)], beforeStart: ({ env }) => heldEvidence(env, go) });
      try {
        let output = '';
        await pausedAtEvidence(w, go, async () => {
          const dir = join(jobDir(w.env, T), 'evidence', check);
          const logs = (await readdir(dir, { recursive: true })).filter((path) => path.endsWith('output.log'));
          assert.equal(logs.length, 1, logs.join(', '));
          output = join(dir, logs[0]!);
          await rename(output, `${output}.away`);
        });
        await after(w, 'resume', 'workflow_floor_unmet');
        originGone(w);
        assert.notEqual((await runCli(w.env, ['retry', 'app', T])).code, 0);
        await waits(w, 'fetch_failed');
        originBack(w);
        const before = await saved(w);
        if (removed) {
          await setWorkspace(w, { command: null, e2e });
          await after(w, 'retry', 'tests_unavailable');
          await setWorkspace(w, { e2e });
        }
        if (back) {
          await rename(`${output}.away`, output);
        }
        await cutRetries(w, removed ? ['completeChild:tests', 'completeChild:e2e', 'completeAttempt:mr_prep', 'stageDecision:mr_prep', 'applyDecision:mr_prep', 'beginAttempt:mr_text'] : []);
        await after(w, 'retry');
        await onWorkflow(w, before);
        assert.equal((await checkpointOf(w)).results.evidence?.status, 'pass', 'the quality floor was checked');
        assert.deepEqual([await testRuns(w), await runsOf(w, 'e2e')], runs);
      } finally {
        await writeFile(go, '');
        await stop(w.served);
      }
    });
  }

  test('a test command added after a Skip that Clean refused: Retry runs the tests, and the job becomes ready', TIMEOUT, async () => {
    const w = await simplified('prep-retry-added', [{ path: 'README.md', what: 'A line too many.', why: 'It says nothing.', saves_lines: 1, ledger_ids: [] }], { command: null });
    try {
      await waits(w, 'simplify_offered');
      await guardList(w.env, 're:(unclosed\n');
      await after(w, 'accept', 'guard_terms_invalid');
      const before = await saved(w);
      await guardList(w.env, 'zebra\n');
      await setWorkspace(w, {});
      await after(w, 'retry');
      await onWorkflow(w, before);
      assert.equal((await checkpointOf(w)).results.mr_prep?.attempt, before.checkpoint.position.attempt, 'the same preparation');
      assert.deepEqual(await ran(w), { tests: 1, reviews: 3, texts: 1 });
    } finally {
      await stop(w.served);
    }
  });

  test('the test command changed after the tests passed: Retry runs the new command once, and the e2e specs decide', TIMEOUT, async () => {
    const w = await acceptRefused('prep-retry-changed', 'e2e_failed', { e2e: SPEC_FAILS });
    try {
      const [before, runs, specs] = [await saved(w), await testRuns(w), await runsOf(w, 'e2e')];
      await setWorkspace(w, { command: 'echo another command', e2e: SPEC_FAILS });
      await after(w, 'retry', 'e2e_failed');
      await onWorkflow(w, before);
      assert.equal((await checkpointOf(w)).results.mr_prep?.attempt, before.checkpoint.position.attempt, 'the same preparation');
      assert.deepEqual([await testRuns(w), await runsOf(w, 'e2e')], [runs + 1, specs + 1]);
    } finally {
      await stop(w.served);
    }
  });

  test('the e2e command removed after the tests failed, and added again after the next refusal: each Retry plans the checks anew, and the job becomes ready after both', TIMEOUT, async () => {
    const w = await acceptRefused('prep-retry-e2e-added', 'tests_failed', { command: 'exit 1', e2e: 'echo every spec passed' });
    try {
      await setWorkspace(w, { command: 'exit 1' });
      await after(w, 'retry', 'tests_failed');
      await guardList(w.env, 're:(unclosed\n');
      await after(w, 'accept', 'guard_terms_invalid');
      await guardList(w.env, 'zebra\n');
      const [before, runs] = [await saved(w), await testRuns(w)];
      assert.deepEqual(before.checkpoint.joins![before.checkpoint.position.attempt!]!.plan.childIds, ['tests']);
      await setWorkspace(w, { e2e: 'echo every spec passed' });
      await after(w, 'retry');
      await onWorkflow(w, before);
      const { joins } = await checkpointOf(w);
      assert.deepEqual(joins![before.checkpoint.position.attempt!]!.completions.map(({ result }) => [result.stepId, result.status]), [['tests', 'pass'], ['e2e', 'pass']]);
      assert.deepEqual([await testRuns(w), await runsOf(w, 'e2e'), await mrTexts(w)], [runs + 1, 1, 1]);
    } finally {
      await stop(w.served);
    }
  });

  test('the e2e command removed after the e2e specs failed: Retry goes on with the passed tests, and the frozen quality floor stops it before the commit', TIMEOUT, async () => {
    const w = await acceptRefused('prep-retry-e2e-removed', 'e2e_failed', { e2e: SPEC_FAILS, extra: CUTTING });
    try {
      const [before, runs, specs] = [await saved(w), await testRuns(w), await runsOf(w, 'e2e')];
      await setWorkspace(w, {});
      // Cut once the passed tests decided the preparation: Clean begins the next one, which carries them too.
      await cutRetries(w, ['completeAttempt:mr_prep']);
      await after(w, 'retry', 'workflow_floor_unmet');
      await onWorkflow(w, before);
      assert.deepEqual([await testRuns(w), await runsOf(w, 'e2e'), await mrTexts(w)], [runs, specs, 1]);
    } finally {
      await stop(w.served);
    }
  });
});

// Every file of the job's folder with its bytes, but the runner's own and the queue's receipts.
async function filesOf(w: World): Promise<Record<string, string>> {
  const dir = jobDir(w.env, T);
  const files: Record<string, string> = {};
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile() && !/^(runner\.|queue\/)/.test(path.slice(dir.length + 1))) {
      files[path.slice(dir.length + 1)] = await readFile(path, 'latin1');
    }
  }
  return files;
}

const REFUSALS: Record<string, { because: RegExp; changeFiles(w: World, stopped: Job): Promise<unknown> }> = {
  'past the frozen budget': {
    because: /cost|budget/i,
    changeFiles: async (w) => {
      const path = join(jobDir(w.env, T), SNAPSHOT_FILE);
      const { payload } = JSON.parse(await readFile(path, 'utf8')) as { payload: WorkflowSnapshotV1 };
      payload.workflow.limits.cost_usd = 0.000001;
      const digest = workflowSnapshotDigest(payload);
      await writeFile(path, `${JSON.stringify({ digest, payload }, null, 2)}\n`);
      await writeCheckpoint(w, { ...(await checkpointOf(w)), snapshot_digest: digest });
    },
  },
  'without the worktree': { because: /worktree .* is missing/, changeFiles: (_w, stopped) => rename(stopped.worktree!, `${stopped.worktree!}.away`) },
  'after a conflict turn': { because: /conflict turn/, changeFiles: (w, stopped) => w.jobs.write({ ...stopped, mr_conflict_turn: true }) },
  'when the log names no phase': {
    because: new RegExp(HELD_PHASE_UNKNOWN.replaceAll('.', '\\.')),
    changeFiles: async (w) => {
      const path = w.jobs.eventsPath('app', T);
      await writeFile(path, (await readFile(path, 'utf8')).split('\n').filter((line) => !line.includes('"to":"needs_human"')).join('\n'));
    },
  },
};

describe('Retry refused, or the classic one', PARALLEL, () => {
  for (const [index, [when, { because, changeFiles }]] of Object.entries(REFUSALS).entries()) {
    test(`Retry is refused ${when}: the job's files stay byte for byte the same`, TIMEOUT, async () => {
      const w = await failedReview(`prep-retry-refused-${index}`);
      try {
        const stopped = await waits(w, 'last_review_failed');
        await restarted(w, async () => void (await changeFiles(w, stopped)));
        await pickup();
        const before = await filesOf(w);
        const refused = await runCli(w.env, ['retry', 'app', T]);
        assert.notEqual(refused.code, 0);
        assert.match(refused.stderr, because);
        await pickup();
        assert.deepEqual(await filesOf(w), before);
      } finally {
        await stop(w.served);
      }
    });
  }

  // The runs the new route leaves alone: the classic Retry writes the MR text again, on a run pinned to classic.
  for (const pinned of [true, false]) {
    test(`${pinned ? 'a run pinned to classic before' : 'a run whose position is at the commit'} keeps the classic Retry: the whole preparation again, pinned`, TIMEOUT, async () => {
      const w = await started(`prep-retry-classic-${pinned ? 'pinned' : 'commit'}`, { lastReview: true, turns: [change(1), mrTurn(T), mrTurn(T)], reviews: [CLEAN, BROKE, BROKE, lastReview('Fine.')] });
      try {
        const stopped = await waits(w, 'last_review_failed');
        await restarted(w, async () => {
          if (pinned) {
            await writeCheckpoint(w, { ...(await checkpointOf(w)), superseded: 'command' });
            await w.jobs.write({ ...stopped, workflow_superseded: 'command' });
          } else {
            await putBack(w, 'commit');
            await rm(join(w.jobs.iterationDir('app', T, 1), 'last-review.json')); // no failed last review at this stop
            await w.jobs.write({ ...stopped, error: { code: 'mr_commit_failed', message: 'The commit failed.' } });
          }
        });
        await after(w, 'retry');
        assert.deepEqual([(await jobOf(w)).workflow_superseded, (await checkpointOf(w)).superseded, await mrTexts(w)], ['command', 'command', 2]);
      } finally {
        await stop(w.served);
      }
    });
  }
});
