// sf pause and sf resume of a job that prepares its merge request, end to end with the real sf serve,
// CLI and runner, the fake Claude Code and Codex, and the harness's bubblewrap. On the workflow engine
// (the workspace's settings file, as a recorded switch writes it) the job is paused while its test
// command runs on the merge, while it waits for the test lane, while the MR text turn runs, while the
// last review runs and while the evidence check runs: nothing of it runs on, the cut step has no result,
// and Resume goes on at that step, but is refused while the worktree is on another branch, holds a
// rebase in progress or unmerged files. The Pause is refused while the commit is made, on the classic engine and for a pinned run; a commit begun as the runner
// stops hands the job to the user. A Resume whose recovery stops the job answers with that stop.
import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Config } from '../src/config.js';
import { Execution } from '../src/execution.js';
import { ControlPart } from '../src/execution/control.js';
import { Core } from '../src/execution/core.js';
import { type Job, JobStore } from '../src/jobs.js';
import { resolveWorkspace, saveRegistry } from '../src/registry.js';
import { jobReviewResults } from '../src/review-result-store.js';
import { lockPath, runnerLauncher } from '../src/runner.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { mrTurn } from './support/handoff.js';
import { call, codexScript, type Env, FAKE, fakeCodex, fakeLog, git, newEnv, newRepo, processEnv, putTask, reviewScript, runCli, script, serve, type Served, stop, temp, turnsStarted, waitFor } from './support/harness.js';
import { count, eventsOf, exists, factoryProcesses, GATE_CLEAN, jobDir, until } from './support/pause.js';

const T = 'T-1';
const BRANCH = 'T-1-prepared';
const REFUSED = 'sf: The job is preparing the MR (the MR text, the commit and the rebase); it cannot be paused now. Wait until it waits for you, or abort it.';
const LANE_SKIP = spawnSync('flock', ['--no-fork', '--nonblock', '/dev/null', 'true']).status === 0 ? false : 'flock --no-fork is not supported (util-linux before 2.38)';

interface World {
  env: Env;
  repo: string;
  jobs: JobStore;
  served: Served;
  // The test command writes a line here as it starts, and ends once GO exists.
  runs: string;
  go: string;
}

// A served workspace whose test command runs on the change merged into origin/main (test_merged; main
// moved after the job started), its job T-1 past the first iteration and into MR preparation. blocked:
// the command waits for go(). turns: the Claude Code turns after the first. lastReview: the workspace
// has a last_review_skill.
async function preparing(name: string, options: { engine?: 'workflow' | 'classic'; blocked?: boolean; lastReview?: boolean;turns?: unknown[]; extra?: Record<string, string>; beforeStart?: (env: Env) => Promise<void> } = {}): Promise<World> {
  const env = await newEnv(name, { SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'auto', SF_CODEX: fakeCodex, SF_CLAUDE_REVIEW: 'ticket', ...options.extra });
  const repo = await newRepo(env, `${name}-repo`, true);
  const runs = join(temp, `${name}-runs`);
  const go = join(temp, `${name}-go`);
  if (options.blocked !== true) {
    await writeFile(go, '');
  }
  const command = `echo run >> '${runs}'; until [ -e '${go}' ]; do sleep 0.1; done`;
  const skill = join(env.home, 'last-review');
  if (options.lastReview === true) {
    await mkdir(skill);
    await writeFile(join(skill, 'SKILL.md'), '---\nname: last-review\ndescription: Reads a change.\n---\nRead every changed line.\n');
  }
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: command, test_merged: true, ...(options.lastReview === true ? { last_review_skill: skill } : {}) } } }, env.config);
  if (options.engine !== 'classic') {
    const engines = join(env.state, 'workspace-engines');
    await mkdir(engines, { recursive: true, mode: 0o700 });
    const history = [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }];
    await writeFile(join(engines, 'app.json'), JSON.stringify({ schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1, history }), { mode: 0o600 });
  }
  await putTask(env, repo, T, 'Prepared');
  await script(env, [{ waitFile: 'moved', write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, ...(options.turns ?? [mrTurn(T)])]);
  await codexScript(env, [{ output: GATE_CLEAN }]);
  await options.beforeStart?.(env);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: T });
    await turnsStarted(env, 1);
    // Main moves while the first turn waits: the test command runs on the merge.
    const pusher = join(temp, `${name}-pusher`);
    execFileSync('git', ['clone', '-q', git(repo, 'remote', 'get-url', 'origin').trim(), pusher]);
    await writeFile(join(pusher, 'MOVED.md'), 'moved\n');
    git(pusher, 'add', 'MOVED.md');
    git(pusher, 'commit', '-q', '-m', 'chore: moved');
    git(pusher, 'push', '-q', 'origin', 'main');
    await writeFile(join(env.home, 'moved'), '');
    assert.equal((await jobs.read('app', T))!.engine ?? 'classic', options.engine ?? 'workflow');
    return { env, repo, jobs, served, runs, go };
  } catch (error) {
    await stop(served);
    throw error;
  }
}

// The settings of the parts of the factory a test runs in its own process.
const configOf = (env: Env): Config => ({
  stateDir: env.state, worktreeRoot: join(env.state, 'worktrees'), claudePath: FAKE, maxJobs: 3, maxIterations: 5, sensitivePaths: [], review: true, simplify: false, rulesMaxBytes: 49152,
  gate: { on: false, reason: 'SF_GATE=off' }, forge: { githubToken: undefined, githubApi: 'https://api.github.com', gitlabToken: undefined, gitlabUrl: undefined }, handoff: 'off',
} as unknown as Config);

const job = async (w: World): Promise<Job> => (await w.jobs.read('app', T))!;
const runCount = async (w: World): Promise<number> => (await readFile(w.runs, 'utf8').catch(() => '')).split('\n').length - 1;
const ofType = async (w: World, type: string): Promise<Array<Record<string, any>>> => (await eventsOf(w.env, T)).filter((event) => event.type === type);
const testsResults = async (w: World): Promise<unknown[]> => (await jobReviewResults(w.jobs, await job(w))).filter((result) => result.step === 'tests');
const mrTextPrompts = async (env: Env): Promise<number> => (await fakeLog(env)).filter((run) => run.prompt.includes(`${T}.mr.md`)).length;

const checkpointOf = async (w: World): Promise<WorkflowCheckpointV1 | undefined> => {
  const text = await readFile(join(jobDir(w.env, T), CHECKPOINT_FILE), 'utf8').catch(() => undefined);
  return text === undefined ? undefined : (JSON.parse(text) as WorkflowCheckpointV1);
};

// The pids of the processes that name path in their command line.
async function naming(path: string): Promise<string[]> {
  const found: string[] = [];
  for (const pid of await readdir('/proc')) {
    if (/^\d+$/.test(pid) && Number(pid) !== process.pid && (await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')).includes(path)) {
      found.push(pid);
    }
  }
  return found;
}

// The worktrees of runs on the merge, on disk or registered in the checkout.
async function mergeLeftovers(w: World): Promise<string[]> {
  const onDisk = (await readdir(join(w.env.state, 'worktrees', 'app'))).filter((name) => name.startsWith('.tests-merge-'));
  return [...onDisk, ...git(w.repo, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.includes('.tests-merge-'))];
}

// sf pause takes the job, whose runner and everything it ran is gone, its merge worktree with it.
async function pauses(w: World, served = w.served): Promise<void> {
  const paused = await runCli(w.env, ['pause', 'app', T]);
  assert.equal(paused.code, 0, paused.stderr);
  assert.match(paused.stdout, new RegExp(`^state: paused\nbranch: ${BRANCH}\nstep: null$`, 'm'));
  const stored = await job(w);
  assert.deepEqual([stored.state, stored.paused?.from, stored.paused?.step, typeof stored.paused?.at, stored.error], ['paused', 'preparing_mr', null, 'string', undefined]);
  await until('the job\'s processes to end', async () => (await factoryProcesses(w.env, served)).length === 0 && (await naming(w.go)).length === 0, 3000);
  assert.equal(await exists(lockPath(jobDir(w.env, T))), false);
  assert.deepEqual(await mergeLeftovers(w), []);
}

// A cut test run published nothing.
async function noTestsRecorded(w: World): Promise<void> {
  assert.deepEqual(await ofType(w, 'tests'), []);
  assert.equal(await exists(join(jobDir(w.env, T), 'tests-1.json')), false);
  assert.deepEqual(await testsResults(w), []);
}

// sf resume, without a message, puts the job back into its MR preparation.
async function resumes(w: World, taskChanged = false): Promise<void> {
  const resumed = await runCli(w.env, ['resume', 'app', T]);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.match(resumed.stdout, new RegExp(`^state: preparing_mr\niteration: 1\nstep: null\ntask_changed: ${taskChanged}$`, 'm'));
}

// The preparation ends as an unpaused job's does: one attempt, no Fix, never pinned to the classic engine.
async function ready(w: World, served = w.served): Promise<void> {
  await waitFor(served, T, 'ready_for_human_review', 1);
  const stored = await job(w);
  assert.deepEqual([stored.mr_attempts, stored.fixes, stored.workflow_superseded, stored.paused, stored.error], [1, 0, undefined, undefined, undefined]);
  assert.equal(git(w.repo, 'log', '-1', '--format=%s', BRANCH).trim(), `feat(${T}): Hand it over`);
  assert.equal((await ofType(w, 'tests')).length, 1);
  assert.equal((await testsResults(w)).length, 1);
}

test('Pause while the test command runs on the merge: nothing of it is left and nothing recorded; the job stays paused over a restart of sf serve, and Resume runs the command again', async () => {
  const w = await preparing('pause-prep-tests', { blocked: true });
  let served = w.served;
  try {
    await until('the test command to run', async () => (await runCount(w)) === 1);
    assert.equal((await mergeLeftovers(w)).length, 2);
    await pauses(w);
    await noTestsRecorded(w);
    await stop(served);
    served = await serve(w.env);
    // The start's recovery is done once sf serve answers; past it nothing has begun either.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal((await call(served, 'check', { workspace: 'app', ticket: T })).state, 'paused');
    assert.deepEqual(await factoryProcesses(w.env, served), []);
    await resumes(w);
    await until('the test command to run again', async () => (await runCount(w)) === 2);
    await writeFile(w.go, '');
    await ready(w, served);
    assert.equal(await runCount(w), 2);
    assert.equal(await mrTextPrompts(w.env), 1);
  } finally {
    await writeFile(w.go, '');
    await stop(served);
  }
});

test('Pause while the job waits for the test lane: the lane stays with its holder and no wait of the job is left; Resume takes the lane and runs the command once', { skip: LANE_SKIP }, async () => {
  let held: ChildProcess | undefined;
  const release = async (): Promise<void> => {
    if (held !== undefined && held.exitCode === null) {
      const closed = new Promise((resolve) => held!.once('close', resolve));
      held.stdin!.end();
      await closed;
    }
  };
  const lane = (env: Env): string => join(env.state, 'test-lane.lock');
  const w = await preparing('pause-prep-lane', {
    extra: { SF_TEST_LANE: 'on' },
    beforeStart: async (env) => {
      held = spawn('flock', [lane(env), '/bin/sh', '-c', 'echo held; exec cat >/dev/null'], { stdio: ['pipe', 'pipe', 'inherit'] });
      await new Promise((resolve) => held!.stdout!.once('data', resolve));
    },
  });
  try {
    await until('the wait for the lane', async () => (await ofType(w, 'tests_waiting')).length === 1);
    assert.equal((await mergeLeftovers(w)).length, 2);
    await pauses(w);
    await noTestsRecorded(w);
    assert.equal(await runCount(w), 0);
    // Only the test's own holder names the lane.
    assert.deepEqual(await naming(lane(w.env)), [String(held!.pid)]);
    await release();
    // Let go by its holder, the lane is free: the paused job took nothing.
    execFileSync('flock', ['--nonblock', lane(w.env), 'true']);
    await resumes(w);
    await ready(w);
    assert.equal(await runCount(w), 1);
    execFileSync('flock', ['--nonblock', lane(w.env), 'true']);
  } finally {
    await release();
    await stop(w.served);
  }
});

test('Pause while the MR text turn runs: Resume takes no message, reports a changed Task file without using it, and sends the turn again; the tests that passed do not run again', async () => {
  const w = await preparing('pause-prep-text', { turns: [{ startFile: 'mr-text', waitFile: 'never', text: 'cut off' }, mrTurn(T)] });
  try {
    await until('the MR text turn', () => exists(join(w.env.home, 'mr-text')), 60_000);
    await pauses(w);
    const withMessage = await runCli(w.env, ['resume', 'app', T, 'hello']);
    assert.equal(withMessage.code, 1);
    assert.match(withMessage.stderr, /^sf: MR preparation resumes without a message\./);
    assert.equal((await job(w)).state, 'paused');
    const at = join(w.repo, '.software-factory', `${T}.md`);
    const before = await job(w);
    const copy = await w.jobs.readTaskCopy('app', T);
    await writeFile(at, `${await readFile(at, 'utf8')}\nOne more line.\n`);
    await resumes(w, true);
    assert.deepEqual((await ofType(w, 'task_changed')).map((event) => event.applied), [false]);
    await ready(w);
    assert.equal((await job(w)).task_sha256, before.task_sha256);
    assert.equal(await w.jobs.readTaskCopy('app', T), copy);
    assert.equal(await runCount(w), 1);
    // The cut turn never got to log its prompt; the fake counts each turn as it starts.
    assert.equal(await mrTextPrompts(w.env), 1);
    assert.equal(await readFile(join(w.env.home, 'fake-claude.count'), 'utf8'), '3');
  } finally {
    await stop(w.served);
  }
});

test('Pause while the MR text turn runs, then Git work in the job\'s worktree: Resume is refused over another branch, a rebase in progress and unmerged files, and changes nothing; once the worktree is right again the same Resume goes on', async () => {
  const w = await preparing('pause-prep-worktree', { turns: [{ startFile: 'mr-text', waitFile: 'never', text: 'cut off' }, mrTurn(T)] });
  const worktree = join(w.env.state, 'worktrees', 'app', T);
  const readme = join(worktree, 'README.md');
  // All a refused Resume could change: the job's record, its events, its checkpoint, and the worktree.
  const all = async (): Promise<unknown[]> => [
    ...(await Promise.all(['job.json', 'events.jsonl', CHECKPOINT_FILE].map((name) => readFile(join(jobDir(w.env, T), name), 'utf8')))),
    git(worktree, 'rev-parse', '--symbolic-full-name', 'HEAD'), git(worktree, 'rev-parse', 'HEAD', BRANCH), git(worktree, 'status', '--porcelain'), git(worktree, 'ls-files', '--stage'), await readFile(readme, 'utf8'),
    await exists(git(worktree, 'rev-parse', '--path-format=absolute', '--git-path', 'rebase-merge').trim()),
  ];
  const refused = async (message: RegExp): Promise<void> => {
    const before = await all();
    const refusal = await runCli(w.env, ['resume', 'app', T]);
    assert.equal(refusal.code, 1, refusal.stdout);
    assert.match(refusal.stderr, message);
    await until('the runner to end', async () => !(await exists(lockPath(jobDir(w.env, T)))));
    assert.deepEqual(await all(), before);
    // The first turn and the MR text's: no turn since.
    assert.equal(await count(w.env, 'fake-claude'), 2);
  };
  try {
    await until('the MR text turn', () => exists(join(w.env.home, 'mr-text')), 60_000);
    await pauses(w);
    const paused = (await job(w)).paused;
    // A Task file changed while paused: only a Resume that goes on reports it.
    const task = join(w.repo, '.software-factory', `${T}.md`);
    await writeFile(task, `${await readFile(task, 'utf8')}\nOne more line.\n`);
    const [head, clean] = [git(worktree, 'rev-parse', 'HEAD').trim(), await all()];

    git(worktree, 'checkout', '-q', '-b', `${T}-elsewhere`);
    await refused(new RegExp(`^sf: ${T}: the job's worktree is on ${T}-elsewhere, not on ${BRANCH}; `));
    git(worktree, 'checkout', '-q', BRANCH);

    git(worktree, '-c', 'sequence.editor=echo break >', 'rebase', '-q', '-i', '--autostash', 'HEAD');
    await refused(/^sf: A rebase the factory did not start is in progress in the worktree of app\/T-1; .* Finish or abort it in the worktree, then resume the job, or send it a message if it has stopped\.$/m);
    git(worktree, 'rebase', '--abort');

    // The change applied back over a commit that conflicts with it.
    const change = git(worktree, 'stash', 'create').trim();
    await writeFile(readme, 'hello elsewhere\n');
    git(worktree, 'commit', '-q', '-a', '-m', 'while paused');
    git(worktree, 'reset', '-q', '--hard');
    assert.throws(() => git(worktree, 'stash', 'apply', '-q', change));
    assert.match(git(worktree, 'ls-files', '-u'), /README\.md/);
    await refused(/^sf: The worktree of app\/T-1 has unmerged files the factory did not leave \(README\.md\): .* Resolve or reset them in the worktree, then resume the job, or send it a message if it has stopped\.$/m);
    git(worktree, 'reset', '-q', '--hard', head);
    git(worktree, 'stash', 'apply', '-q', change);

    assert.deepEqual(await all(), clean);
    assert.deepEqual((await job(w)).paused, paused);
    await resumes(w, true);
    await ready(w);
    assert.deepEqual((await ofType(w, 'task_changed')).map((event) => event.applied), [false]);
    assert.equal(await runCount(w), 1);
    assert.equal(await count(w.env, 'fake-claude'), 3);
  } finally {
    await stop(w.served);
  }
});

test('Pause while the last review runs: Resume runs the last review again on the MR text as it was written; neither the text turn nor the tests run again', async () => {
  const review = (name: string, waitFile: string): unknown => ({ output: { summary: 'Fine.', comments: [] }, startFile: name, waitFile });
  const w = await preparing('pause-prep-review', {
    lastReview: true,
    beforeStart: (env) => reviewScript(env, [review('first-review', 'never'), review('second-review', 'second-go')]),
  });
  const cursor = async (): Promise<{ step: string; attempt: string }> => {
    const { position } = (await checkpointOf(w))!;
    return { step: position.stepId, attempt: position.attempt! };
  };
  try {
    await until('the last review', () => exists(join(w.env.home, 'first-review')), 60_000);
    const cut = await cursor();
    assert.equal(cut.step, 'last_review');
    await pauses(w);
    // The cut review left nothing that counts as its result.
    assert.deepEqual(await ofType(w, 'last_review'), []);
    assert.equal(await exists(join(w.jobs.iterationDir('app', T, 1), 'last-review.json')), false);
    await resumes(w);
    await until('the last review again', () => exists(join(w.env.home, 'second-review')), 60_000);
    assert.deepEqual([await cursor(), (await job(w)).prepared_commit], [cut, null]);
    await writeFile(join(w.env.home, 'second-go'), '');
    await ready(w);
    assert.deepEqual((await ofType(w, 'last_review')).map((event) => [event.iteration, event.comments, event.error]), [[1, 0, undefined]]);
    assert.equal(await count(w.env, 'fake-review'), 2);
    assert.equal(await mrTextPrompts(w.env), 1);
    // The first turn and the MR text's: no turn since.
    assert.equal(await count(w.env, 'fake-claude'), 2);
    assert.equal(await runCount(w), 1);
  } finally {
    await writeFile(join(w.env.home, 'second-go'), '');
    await stop(w.served);
  }
});

test('Pause while the evidence check runs, in a workspace without a last review or paired screenshots: Resume runs the check again and goes on to the commit; neither the text turn nor the tests run again', async () => {
  // The evidence check is held by a before hook of its step, which ends once this file exists, or with
  // its runner: bubblewrap's --die-with-parent, which the fake one takes and does not carry out.
  const go = join(temp, 'pause-prep-evidence-hook-go');
  const w = await preparing('pause-prep-evidence', {
    beforeStart: async (env) => {
      const hook = `#!/bin/sh\nuntil [ -e '${go}' ]; do kill -0 $PPID || exit 1; sleep 0.1; done\necho '{"schema_version":1}'\n`;
      await mkdir(join(env.config, 'hooks'), { recursive: true });
      await writeFile(join(env.config, 'hooks', 'hold.sh'), hook);
      await mkdir(join(env.config, 'workflows'), { recursive: true });
      await writeFile(join(env.config, 'workflows', 'app.yaml'), `schema_version: 1\nextends: classic\nbindings:\n  hooks:\n    hold: {script: hold, sha256: ${createHash('sha256').update(hook).digest('hex')}, timeout_ms: 60000}\nsteps:\n  evidence:\n    hooks: {before: [hold]}\n`);
    },
  });
  try {
    // Its attempt begins with a write of its own, after the one that moves the cursor to the step.
    await until('the evidence check', async () => {
      const position = (await checkpointOf(w))?.position;
      return position?.stepId === 'evidence' && position.attempt !== null;
    }, 60_000);
    const cut = (await checkpointOf(w))!;
    const attempt = cut.position.attempt!;
    assert.deepEqual([cut.attempts[attempt]?.disposition, cut.decisions.last?.decision.source.stepId], ['active', 'mr_text']);
    await pauses(w);
    // The cut check left nothing that counts as its result.
    const paused = (await checkpointOf(w))!;
    assert.deepEqual([paused.position.attempt, paused.attempts[attempt]?.disposition, paused.results.evidence], [attempt, 'active', undefined]);
    await writeFile(go, '');
    // The check and the commit after it run within the recovery, which the reply waits for.
    const resumed = await runCli(w.env, ['resume', 'app', T]);
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.match(resumed.stdout, /^state: ready_for_human_review\niteration: 1\nstep: null\ntask_changed: false$/m);
    await ready(w);
    // The same attempt passed, and the commit's own attempt followed it.
    const done = (await checkpointOf(w))!;
    assert.deepEqual([done.results.evidence?.attempt, done.results.evidence?.status, done.results.commit?.status], [attempt, 'pass', 'pass']);
    assert.equal(await mrTextPrompts(w.env), 1);
    // The first turn and the MR text's: no turn since.
    assert.equal(await count(w.env, 'fake-claude'), 2);
    assert.equal(await runCount(w), 1);
  } finally {
    await writeFile(go, '');
    await stop(w.served);
  }
});

test('Pause while the commit is made is refused and changes nothing; a commit the runner begins as it stops hands the job to the user (mr_interrupted), nothing pushed', async () => {
  const w = await preparing('pause-prep-commit', { blocked: true });
  const dir = jobDir(w.env, T);
  const checkpoint = join(dir, CHECKPOINT_FILE);
  let atTests = '';
  let testing: Job;
  let atCommit = '';
  try {
    await until('the test command to run', async () => (await runCount(w)) === 1);
    atTests = await readFile(checkpoint, 'utf8');
    testing = await job(w);
    await writeFile(w.go, '');
    await waitFor(w.served, T, 'ready_for_human_review', 1);
    await until('its runner to end', async () => !(await exists(lockPath(dir))));
    // The commit under way: its attempt at the cursor, active, with no result bound.
    const done = JSON.parse(await readFile(checkpoint, 'utf8')) as WorkflowCheckpointV1;
    const commit = done.position.attempt!;
    assert.equal(done.attempts[commit]?.stepId, 'commit');
    const { adapterAttempt: _adapter, resultRef: _ref, ...open } = done.attempts[commit]!;
    const { commit: _result, ...results } = done.results;
    atCommit = JSON.stringify({ ...done, attempts: { ...done.attempts, [commit]: { ...open, disposition: 'active' } }, results, decisions: { ...done.decisions, applied: done.decisions.applied.filter((id) => !id.endsWith(commit)) } });
    await writeFile(checkpoint, atCommit, { mode: 0o600 });
    await w.jobs.write({ ...(await job(w)), state: 'preparing_mr', prepared_commit: null });
    const before = await readFile(join(dir, 'job.json'), 'utf8');
    const refusal = await runCli(w.env, ['pause', 'app', T]);
    assert.deepEqual([refusal.code, refusal.stderr.trim()], [1, REFUSED]);
    assert.equal(await readFile(join(dir, 'job.json'), 'utf8'), before);
    assert.equal(await readFile(checkpoint, 'utf8'), atCommit);
  } finally {
    await writeFile(w.go, '');
    await stop(w.served);
  }

  // The same job at its tests as Pause checks it, and at the commit once its runner stopped.
  await writeFile(checkpoint, atTests, { mode: 0o600 });
  await w.jobs.write(testing);
  const core = new Core(configOf(w.env),(workspace) => resolveWorkspace(workspace, w.env.config), () => {}, '', { launch: runnerLauncher(processEnv(w.env)) });
  // The leftover config lock is the hand-over part's, which this Core has not.
  core.afterSession = async () => undefined;
  let stops = 0;
  core.runners!.stop = async () => {
    stops += 1;
    await writeFile(checkpoint, atCommit, { mode: 0o600 });
  };
  const peers = {
    handover: {}, start: {}, turns: {}, reviews: {},
    mr: { cancelMrText: async () => undefined, judgements: { cancelJudgement: () => undefined } },
  } as unknown as ConstructorParameters<typeof ControlPart>[6];
  const control = new ControlPart(core, core, core, core, core, core, peers);
  assert.deepEqual(await control.pause('app', T), { state: 'needs_human', branch: BRANCH, step: null });
  const stopped = await job(w);
  assert.deepEqual([stops, stopped.state, stopped.error?.code, stopped.paused], [1, 'needs_human', 'mr_interrupted', undefined]);
  assert.equal(git(w.repo, 'ls-remote', 'origin', `refs/heads/${BRANCH}`), '');
});

test('Pause of an MR preparation is refused, and the job goes on, on the classic engine and for a workflow run pinned to it', async () => {
  const w = await preparing('pause-prep-classic', { engine: 'classic', blocked: true });
  const pinned = await preparing('pause-prep-pinned', { blocked: true });
  try {
    for (const each of [w, pinned]) {
      await until('the test command to run', async () => (await runCount(each)) === 1);
    }
    await pinned.jobs.write({ ...(await job(pinned)), workflow_superseded: 'command' });
    for (const each of [w, pinned]) {
      const before = await readFile(join(jobDir(each.env, T), 'job.json'), 'utf8');
      const refusal = await runCli(each.env, ['pause', 'app', T]);
      assert.deepEqual([refusal.code, refusal.stderr.trim()], [1, REFUSED]);
      assert.equal(await readFile(join(jobDir(each.env, T), 'job.json'), 'utf8'), before);
      assert.equal((await naming(each.go)).length > 0, true, 'the test command runs on');
    }
    await writeFile(w.go, '');
    await ready(w);
  } finally {
    await writeFile(w.go, '');
    await writeFile(pinned.go, '');
    await stop(w.served);
    await stop(pinned.served);
  }
});

test('A Resume whose recovery stops the job answers with that stop', async () => {
  const w = await preparing('pause-prep-stopped', { turns: [{ startFile: 'mr-text', waitFile: 'never', text: 'cut off' }] });
  try {
    await until('the MR text turn', () => exists(join(w.env.home, 'mr-text')), 60_000);
    await pauses(w);
  } finally {
    await stop(w.served);
  }
  // The runner's Resume, with the workspace unregistered between the job's change of state and the recovery.
  const execution = new Execution(configOf(w.env), async (workspace) => {
    if ((await job(w)).state === 'preparing_mr') {
      await saveRegistry({ workspaces: {} }, w.env.config);
    }
    return resolveWorkspace(workspace, w.env.config);
  }, () => {}, '', { runner: { workspace: 'app', ticket: T } });
  assert.deepEqual(await execution.apply({ kind: 'resume', message: '' }), { state: 'needs_human', iteration: 1, step: null, task_changed: false });
  const stopped = await job(w);
  assert.deepEqual([stopped.state, stopped.error?.code, stopped.paused], ['needs_human', 'workspace_not_found', undefined]);
  assert.equal(await readFile(join(w.env.home, 'fake-claude.count'), 'utf8'), '2');
});
