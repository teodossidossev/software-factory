// A change that does not go with its target, given to the Implementer as a Fix on it, end to end with the
// real sf serve, CLI and runner on the workflow engine: in the tests step the merge with the target
// (test_merged) conflicts, or the run on it fails; at Commit the rebase conflicts, with test_merged or
// without, for a part that builds on another ticket too. The Fix's turn starts in a worktree that stands on
// the target with the change merged in, uncommitted. Also: the runner killed at each step on the way to that
// turn, conflict markers that the turn leaves, a move that fails, and a worktree that may not move. The first
// turn is held until the target moved.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { worktreeTree } from '../src/guard.js';
import { type Job, JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { lockPath } from '../src/runner.js';
import { writeTask } from '../src/task-file.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { mrTurn } from './support/handoff.js';
import { call, type Env, git, newEnv, newRepo, processEnv, putTask, reviewScript, runCli, script, serve, type Served, stop } from './support/harness.js';
import { count, eventsOf, exists, jobDir, until, worktreeOf } from './support/pause.js';

const T = 'T-1';
const TIMEOUT = { timeout: 240_000 };
// Cases that share nothing (each its own environment and repository), some at a time.
const PARALLEL = { concurrency: 4 };
const CLEAN = { output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } };
const TEXT = mrTurn(T);
const HELD = { write: { 'README.md': 'hello mine\n' }, text: 'Report', startFile: 'started', waitFile: 'go' };
// The Fix's turn, held until the test looked at the worktree it starts in.
const MENDS = { startFile: 'fix-started', waitFile: 'fix-go' };
const RESOLVED = { ...MENDS, write: { 'README.md': 'hello both\n' }, text: 'Resolved.' };
// Each file of checks/ is a test: a script that passes or fails.
const TEST_COMMAND = (home: string): string => `echo run >> '${join(home, 'test-runs')}'; for one in checks/*.sh; do if [ -e "$one" ]; then sh "$one" || exit 1; fi; done; echo 'all passed'`;

interface World { env: Env; repo: string; jobs: JobStore; served: Served; base: string; target: string }
interface Options {
  turns: unknown[];
  // What the target gets while the first turn is held (null: the file is deleted).
  target: Record<string, string | null>;
  // The workspace's test_merged; without it every conflict is met at the commit.
  testMerged?: boolean;
  // Before sf serve starts, and once the target moved, before the first turn goes on.
  beforeStart?: (env: Env, repo: string) => Promise<void> | void;
  beforeGo?: (w: World) => Promise<void>;
}

// T-0, a ticket that T-1 builds on, prepared (again): its branch made anew from main with one commit of files,
// and its job record as its job left it, both by hand; returns the commit.
async function preparedBelow(env: Env, repo: string, files: Record<string, string>): Promise<string> {
  const branch = 'T-0-below';
  const main = git(repo, 'rev-parse', 'HEAD').trim();
  git(repo, 'checkout', '-q', '-B', branch);
  for (const [path, content] of Object.entries(files)) {
    await writeFile(join(repo, path), content);
  }
  git(repo, 'add', ...Object.keys(files));
  git(repo, 'commit', '-q', '-m', 'feat(T-0): Below');
  const prepared = git(repo, 'rev-parse', 'HEAD').trim();
  git(repo, 'checkout', '-q', 'main');
  const at = new Date().toISOString();
  await new JobStore(env.state).write({
    workspace: 'app', ticket: 'T-0', branch, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: main, target_commit: main, worktree: null, prepared_commit: prepared,
    state: 'ready_for_human_review', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, mr: null, mr_attempts: 1, mr_conflict_turn: false, created_at: at, updated_at: at,
  });
  return prepared;
}

// The job T-1 of workspace app on the workflow engine, its target moved while its first turn is held;
// then the test's work; sf serve stopped after it.
async function run(name: string, { turns, target, testMerged = true, beforeStart, beforeGo }: Options, work: (w: World) => Promise<void>): Promise<void> {
  const env = await newEnv(name, { SF_REVIEW: 'on', SF_SIMPLIFY: 'on' });
  const repo = await newRepo(env, `${name}-repo`, true);
  // The workspace's jobs are claimed for the workflow engine.
  const engines = join(env.state, 'workspace-engines');
  await mkdir(engines, { recursive: true, mode: 0o700 });
  const history = [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }];
  await writeFile(join(engines, 'app.json'), JSON.stringify({ schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1, history }), { mode: 0o600 });
  await saveRegistry({ workspaces: { app: {
    read_checkout: repo, work_checkout: repo, ...(testMerged ? { test_merged: true } : {}), test_command: TEST_COMMAND(env.home), e2e_command: `echo run >> '${join(env.home, 'e2e-runs')}'; echo '1 spec passed'`,
  } } }, env.config);
  await putTask(env, repo, T, 'Mended');
  await script(env, turns);
  await reviewScript(env, turns.map(() => CLEAN));
  await beforeStart?.(env, repo);
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  const w: World = { env, repo, jobs: new JobStore(env.state), served: await serve(env), base, target: '' };
  try {
    await call(w.served, 'start', { workspace: 'app', ticket: T });
    await until('the first turn', () => exists(join(env.home, 'started')));
    const upstream = join(env.home, 'upstream');
    execFileSync('git', ['clone', '-q', git(repo, 'remote', 'get-url', 'origin').trim(), upstream]);
    for (const [path, content] of Object.entries(target)) {
      if (content === null) {
        await rm(join(upstream, path));
        continue;
      }
      await mkdir(dirname(join(upstream, path)), { recursive: true });
      await writeFile(join(upstream, path), content);
    }
    git(upstream, 'add', '--all', '--force');
    git(upstream, 'commit', '-q', '-m', 'upstream');
    git(upstream, 'push', '-q', 'origin', 'main');
    w.target = git(upstream, 'rev-parse', 'HEAD').trim();
    await beforeGo?.(w);
    await writeFile(join(env.home, 'go'), '');
    await work(w);
  } finally {
    await stop(w.served);
  }
}

const jobOf = async (w: World): Promise<Job> => (await w.jobs.read('app', T))!;
const checkpointOf = async (w: World): Promise<WorkflowCheckpointV1> => JSON.parse(await readFile(join(jobDir(w.env, T), CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
const taskOf = (w: World): Promise<string> => readFile(join(w.repo, '.software-factory', `${T}.md`), 'utf8');
const lines = async (w: World, file: string): Promise<number> => (await readFile(join(w.env.home, file), 'utf8').catch(() => '')).split('\n').length - 1;
const ofType = async (w: World, ...types: string[]): Promise<Array<Record<string, any>>> => (await eventsOf(w.env, T)).filter((event) => types.includes(event.type));
const inWorktree = (w: World, ...args: string[]): string => git(worktreeOf(w.env, T), ...args).trimEnd();
const headings = (task: string): string[] => task.split('\n').filter((line) => line.startsWith('## Fix '));

// The job at the stop given, or ready, its runner ended: its run is on the workflow engine still.
async function settled(w: World, stopCode?: string): Promise<{ job: Job; checkpoint: WorkflowCheckpointV1 }> {
  await until(stopCode ?? 'the job ready', async () => {
    const { state, error } = await jobOf(w);
    return (stopCode === undefined ? ['ready_for_human_review', 'needs_human'].includes(state) : error?.code === stopCode) && !(await exists(lockPath(jobDir(w.env, T))));
  }, 90_000);
  const [job, checkpoint] = [await jobOf(w), await checkpointOf(w)];
  assert.deepEqual([job.state, job.error?.code], [stopCode === undefined ? 'ready_for_human_review' : 'needs_human', stopCode], JSON.stringify(job.error));
  assert.deepEqual([job.engine, job.workflow_superseded, checkpoint.superseded], ['workflow', undefined, undefined], 'on the workflow');
  return { job, checkpoint };
}

async function sf(w: World, ...args: string[]): Promise<void> {
  const answered = await runCli(w.env, args);
  assert.equal(answered.code, 0, answered.stdout + answered.stderr);
}

// The sf processes started from now on run with support/fault.ts: the runner is killed right after the write
// given, once, its first skip matching writes passed; its marker is home/fired.
const cutAt = (spec: string, skip = 0) => (env: Env): void => void (env.extra = {
  ...env.extra, NODE_OPTIONS: `--import=${new URL('./support/fault.js', import.meta.url).href}`,
  SF_TEST_FAULT: spec, SF_TEST_FAULT_MARK: join(env.home, 'fired'), SF_TEST_FAULT_MODE: 'kill', SF_TEST_FAULT_SKIP: String(skip),
});
// The writes of job.json in preparing_mr before the one with the new base: the change to that state.
const BASE_WRITE = 1;
// A git in front on the PATH of the sf processes that kills its caller, the runner, at the merge Commit asks
// for (conflictAt's), once: by then the change is back on its base. Its marker is cutAt's.
async function killsAtMerge(env: Env): Promise<void> {
  const [bin, fired] = [join(env.home, 'bin'), join(env.home, 'fired')];
  await mkdir(bin);
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  await writeFile(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *' merge-tree --write-tree --name-only '*) if [ ! -e '${fired}' ]; then echo "$PPID" > '${fired}'; kill -9 "$PPID"; exit 1; fi;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
  env.extra = { ...env.extra, PATH: `${bin}:${processEnv(env).PATH!}` };
}
const killed = (w: World): Promise<void> =>
  until('the cut', async () => (await readFile(join(w.env.home, 'fired'), 'utf8').catch(() => '')).split('\n').some((line) => /^\d+$/u.test(line)), 90_000);
async function restart(w: World): Promise<void> {
  await stop(w.served);
  w.served = await serve(w.env);
}

const CONFLICTS = { 'README.md': 'hello upstream\n', 'target.txt': 'target\n' };
const MARKED = (w: World): RegExp => new RegExp(`^<<<<<<< ${w.target}\nhello upstream\n=======\nhello mine\n>>>>>>> [0-9a-f]{40}\n$`, 'u');

// The Fix's turn has started and waits: the worktree is on the job's branch at the target with the merge's
// files, nothing staged, and the job has the target as its base; then the turn goes on.
async function onTarget(w: World, status: string, look: () => Promise<void>, iteration = 1): Promise<void> {
  await until('the turn of the Fix', () => exists(join(w.env.home, 'fix-started')), 90_000);
  const job = await jobOf(w);
  assert.deepEqual([job.state, job.iteration, job.base_commit], ['working', iteration, w.target]);
  assert.deepEqual([inWorktree(w, 'symbolic-ref', '--short', 'HEAD'), inWorktree(w, 'rev-parse', 'HEAD'), inWorktree(w, 'status', '--porcelain')], [job.branch, w.target, status]);
  assert.equal(await readFile(join(worktreeOf(w.env, T), 'target.txt'), 'utf8'), 'target\n');
  // The Fix is told once (as "Continue where you stopped." after a cut in the state working), and its prompt
  // names the new base. The MR text turn before it counts for the same iteration.
  const prompts = (await eventsOf(w.env, T)).filter((event) => typeof event.prompt === 'string' && event.iteration === iteration + 1 && !event.prompt.startsWith('MR preparation for '));
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0]!.prompt.includes(w.target), prompts[0]!.prompt);
  await look();
  await writeFile(join(w.env.home, 'fix-go'), '');
}

// The case of the conflict from the Fix's turn on: no test ran for iteration 1, one Fix, iteration 2 is
// reviewed whole and tested once, and nothing was counted for the Fix.
async function resolvedOnTarget(w: World): Promise<void> {
  await onTarget(w, ' M README.md', async () => {
    assert.match(await readFile(join(worktreeOf(w.env, T), 'README.md'), 'utf8'), MARKED(w));
    const started = await ofType(w, 'tests_merge', 'tests_waiting', 'tests_started', 'tests', 'e2e_waiting', 'e2e_started', 'e2e');
    assert.deepEqual(started.map(({ type, iteration, commit, outcome, files }) => ({ type, iteration, commit, outcome, files })), [{ type: 'tests_merge', iteration: 1, commit: w.target, outcome: 'conflict', files: ['README.md'] }]);
    assert.deepEqual([await w.jobs.readTests('app', T, 1), await lines(w, 'test-runs'), await lines(w, 'e2e-runs')], [undefined, 0, 0]);
  });
  const { job, checkpoint } = await settled(w);
  const task = await taskOf(w);
  assert.deepEqual(headings(task), ['## Fix 1: Conflict']);
  assert.ok(task.includes(`Your worktree now stands on origin/main (${w.target.slice(0, 12)}) with your change merged in, uncommitted. Git says:\n\n- CONFLICT (content): Merge conflict in README.md\n`), task);
  // Reviewed whole, tested once, on the worktree.
  const meta = await w.jobs.readMeta('app', T, 2);
  assert.deepEqual([job.iteration, meta.base_commit, meta.delta], [2, w.target, { from: 1, skipped: 'the base changed since iteration 1' }]);
  assert.deepEqual((await ofType(w, 'tests_merge', 'tests_started', 'tests')).filter((event) => event.iteration === 2).map((event) => [event.type, event.outcome]), [['tests_started', undefined], ['tests', 'passed']]);
  assert.deepEqual([await lines(w, 'test-runs'), await lines(w, 'e2e-runs'), await count(w.env, 'fake-review')], [1, 1, 2]);
  // Nothing counted, so no simplification pass.
  assert.deepEqual([job.fixes, await w.jobs.failedTests('app', T), checkpoint.counters.iterations, checkpoint.decisions.applied.filter((id) => id.startsWith('guard-fix:'))], [0, 0, 0, ['guard-fix:1']]);
  assert.deepEqual(Object.values(checkpoint.counters.edgeUses).filter((uses) => uses! > 0), []);
  assert.deepEqual(await ofType(w, 'simplify'), []);
  assert.deepEqual([git(w.repo, 'rev-parse', `${job.branch}^`).trim(), git(w.repo, 'show', `${job.branch}:README.md`)], [w.target, 'hello both\n']);
}

const CONFLICT: Options = { turns: [HELD, RESOLVED, TEXT], target: CONFLICTS };

describe('the merge conflicts', PARALLEL, () => {
  test('no test runs on the old base: the Fix\'s turn starts on the target with the markers, its iteration is reviewed whole and tested once, and the job gets ready with nothing counted', TIMEOUT, async () => {
    await run('merge-conflict', CONFLICT, resolvedOnTarget);
  });

  // moved: whether the base was saved before the cut; published: the change to working was.
  const cuts = [
    { cut: 'guard:staged' },
    { cut: 'guard:begun' },
    { cut: 'write:preparing_mr', skip: BASE_WRITE, moved: true },
    { cut: 'state:preparing_mr>working', moved: true, published: true },
  ];
  cuts.forEach(({ cut, skip, moved, published }, index) => {
    test(`the runner killed right after ${cut}${moved === true && published !== true ? ' with the new base' : ''}: the next start makes or finishes the move and sends the one Fix, and the job gets ready by itself`, TIMEOUT, async () => {
      await run(`merge-conflict-cut-${index}`, { ...CONFLICT, beforeStart: cutAt(cut, skip) }, async (w) => {
        await killed(w);
        const job = await jobOf(w);
        assert.deepEqual([job.state, job.base_commit, job.iteration], [published === true ? 'working' : 'preparing_mr', moved === true ? w.target : w.base, 1]);
        assert.equal(inWorktree(w, 'rev-parse', 'HEAD'), published === true ? w.target : w.base, 'the branch moves after the base is saved');
        assert.equal((await w.jobs.readFixLedger('app', T, 1))?.onto?.target, w.target);
        await restart(w);
        await resolvedOnTarget(w);
      });
    });
  });

  test('the turn leaves a marker: the job stops with nothing published and no review, after a message that leaves it again too, until a message resolves it', TIMEOUT, async () => {
    const turns = [HELD, { text: 'Could not resolve it.' }, { write: { 'b.txt': 'b\n' }, text: 'Still not.' }, { write: { 'README.md': 'hello both\n' }, text: 'As told.' }, TEXT];
    await run('merge-conflict-left', { turns, target: CONFLICTS }, async (w) => {
      const left = { code: 'mr_conflict', message: 'The change conflicts with origin/main: the merge had conflicts in README.md; conflict markers are left in README.md.' };
      for (const message of ['Look at it again.', 'Keep both lines.']) {
        const { job } = await settled(w, 'mr_conflict');
        assert.deepEqual([job.error, job.iteration, job.base_commit], [left, 1, w.target]);
        assert.deepEqual([await exists(w.jobs.iterationDir('app', T, 2)), await count(w.env, 'fake-review'), await lines(w, 'test-runs')], [false, 1, 0]);
        const before = (await eventsOf(w.env, T)).length;
        await sf(w, 'say', 'app', T, message);
        // The next stop is another one, not this one still.
        await until('the message\'s turn', async () => (await eventsOf(w.env, T)).slice(before).some((event) => event.state?.to === 'working'));
      }
      const { job } = await settled(w);
      assert.deepEqual([job.iteration, job.fixes, git(w.repo, 'show', `${job.branch}:README.md`), git(w.repo, 'show', `${job.branch}:b.txt`)], [2, 0, 'hello both\n', 'b\n']);
      assert.deepEqual([headings(await taskOf(w)), await count(w.env, 'fake-review'), await lines(w, 'test-runs')], [['## Fix 1: Conflict'], 2, 1]);
    });
  });

  test('Git\'s markers have another length (conflict-marker-size): one that is left stops the job the same way; a link in the file\'s place is published as a link, and what it leads to is not read', TIMEOUT, async () => {
    const turns = [HELD, { text: 'Could not resolve it.' }, { run: [['ln', '-sf', '../outside.txt', 'README.md']], text: 'A link now.' }, TEXT];
    await run('merge-conflict-size', { turns, target: CONFLICTS, beforeGo: async (w) => {
      await writeFile(join(w.repo, '.git', 'info', 'attributes'), '*.md conflict-marker-size=9\n');
      await writeFile(join(dirname(worktreeOf(w.env, T)), 'outside.txt'), '<<<<<<<<< outside\n');
    } }, async (w) => {
      const { job } = await settled(w, 'mr_conflict');
      assert.ok((await readFile(join(worktreeOf(w.env, T), 'README.md'), 'utf8')).startsWith(`<<<<<<<<< ${w.target}\n`));
      assert.deepEqual([job.error?.message, await exists(w.jobs.iterationDir('app', T, 2)), await count(w.env, 'fake-review'), await lines(w, 'test-runs')], [
        'The change conflicts with origin/main: the merge had conflicts in README.md; conflict markers are left in README.md.', false, 1, 0,
      ]);
      await sf(w, 'say', 'app', T, 'Make it a link.');
      await until('iteration 2', async () => (await jobOf(w)).iteration === 2);
      assert.equal(git(w.repo, 'show', `${(await w.jobs.readMeta('app', T, 2)).commit_tree}:README.md`), '../outside.txt');
    });
  });

  test('the move fails, on an index.lock left behind: mr_failed with Git\'s words, the base as it was; its Retry goes on with the saved Fix', TIMEOUT, async () => {
    let lock = '';
    await run('merge-conflict-move-failed', { ...CONFLICT, beforeGo: async (w) => {
      lock = inWorktree(w, 'rev-parse', '--git-path', 'index.lock');
      await writeFile(lock, '');
    } }, async (w) => {
      const { job } = await settled(w, 'mr_failed');
      assert.match(job.error!.message, /^MR preparation failed inside the factory: git read-tree failed: .*index\.lock/u);
      assert.deepEqual([job.base_commit, inWorktree(w, 'rev-parse', 'HEAD'), headings(await taskOf(w))], [w.base, w.base, ['## Fix 1: Conflict']]);
      await rm(lock);
      await sf(w, 'retry', 'app', T);
      await resolvedOnTarget(w);
    });
  });

  test('an ignored file stands where the target brings one: the worktree does not move, the tests run on it, and Commit sends the Fix, its rebase over that file and its abort without it', TIMEOUT, async () => {
    const held = { ...HELD, write: { ...HELD.write, 'data.log': 'mine\n' } };
    await run('merge-conflict-refused', { turns: [held, TEXT, RESOLVED, TEXT], target: { ...CONFLICTS, 'data.log': 'theirs\n' } }, async (w) => {
      await resolvedAtCommit(w);
      const [merge, ...more] = await ofType(w, 'tests_merge');
      assert.deepEqual([merge!.outcome, merge!.commit, 'files' in merge!, more.length], ['conflict', w.target, false, 0]);
      assert.equal((await w.jobs.readTests('app', T, 1))?.merged_into, undefined);
      assert.equal(await readFile(join(worktreeOf(w.env, T), 'data.log'), 'utf8'), 'theirs\n');
    });
  });
});

// How each of Commit's attempts ended, in their order.
const commitAttempts = async (w: World): Promise<string[]> =>
  Object.entries((await checkpointOf(w)).attempts).sort(([a], [b]) => (a < b ? -1 : 1)).filter(([, { stepId }]) => stepId === 'commit').map(([, { disposition }]) => disposition);

// The case of the conflict that Commit's rebase met, from the Fix's turn on. status: what the turn finds
// changed; iteration: the one that was to be committed; attempts: Commit's.
async function resolvedAtCommit(w: World, { status = ' M README.md', iteration = 1, attempts = ['interrupted', 'completed'], ref = 'origin/main' }: { status?: string; iteration?: number; attempts?: string[]; ref?: string } = {}): Promise<void> {
  const titles = [`## Fix ${iteration}: Conflict`];
  await onTarget(w, status, async () => {
    assert.match(await readFile(join(worktreeOf(w.env, T), 'README.md'), 'utf8'), MARKED(w));
    assert.equal((await w.jobs.readTests('app', T, iteration))?.outcome, 'passed');
    const task = await taskOf(w);
    assert.deepEqual(headings(task), titles);
    const target = `${ref} (${w.target.slice(0, 12)})`;
    assert.ok(task.includes(`\n\nThe factory was about to commit your change onto ${target}, and the two conflict. Nothing was committed. Your worktree now stands on ${target} with your change merged in, uncommitted. Git says:\n\n- CONFLICT (content): Merge conflict in README.md\n\n`), task);
  }, iteration);
  const { job, checkpoint } = await settled(w);
  assert.deepEqual(headings(await taskOf(w)), titles);
  // Reviewed whole and tested again; the old turn's record and flag are never written.
  const meta = await w.jobs.readMeta('app', T, iteration + 1);
  assert.deepEqual([job.iteration, meta.base_commit, meta.delta], [iteration + 1, w.target, { from: iteration, skipped: `the base changed since iteration ${iteration}` }]);
  assert.deepEqual((await ofType(w, 'tests')).map((event) => [event.iteration, event.outcome]), Array.from({ length: iteration + 1 }, (_, index) => [index + 1, 'passed']));
  assert.deepEqual([await count(w.env, 'fake-review'), await exists(join(jobDir(w.env, T), 'commit-conflict.json')), job.mr_conflict_turn], [iteration + 1, false, false]);
  // Nothing counted, so no simplification pass.
  assert.deepEqual([job.fixes, job.mr_attempts, checkpoint.counters.iterations, checkpoint.decisions.applied.filter((id) => id.startsWith('guard-fix:'))], [0, iteration + 1, 0, [`guard-fix:${iteration}`]]);
  assert.deepEqual([await ofType(w, 'simplify'), await commitAttempts(w)], [[], attempts]);
  assert.deepEqual([git(w.repo, 'rev-parse', `${job.branch}^`).trim(), git(w.repo, 'show', `${job.branch}:README.md`)], [w.target, 'hello both\n']);
}

const AT_COMMIT: Options = { turns: [HELD, TEXT, RESOLVED, TEXT], target: CONFLICTS, testMerged: false };

// The worktree as the reviewers saw iteration n of the change on its base, and nothing more: no rebase, no commit.
async function onItsBase(w: World, n: number): Promise<void> {
  const job = await jobOf(w);
  const { commit_tree: reviewed, base_commit: base } = await w.jobs.readMeta('app', T, n);
  assert.deepEqual([job.base_commit, base, git(w.repo, 'rev-parse', job.branch).trim(), inWorktree(w, 'symbolic-ref', '--short', 'HEAD')], [w.base, w.base, w.base, job.branch]);
  assert.deepEqual([await worktreeTree(worktreeOf(w.env, T), w.base), inWorktree(w, 'diff', '--cached', '--name-only')], [reviewed, '']);
}

describe('the commit conflicts, in a workspace without test_merged', PARALLEL, () => {
  test('the Fix\'s turn starts on the target with the markers, its iteration is reviewed whole, and the job gets ready with nothing counted', TIMEOUT, async () => {
    await run('commit-conflict', AT_COMMIT, (w) => resolvedAtCommit(w));
  });

  const RESTARTED = `sf serve restarted and the runner of the job had ended during MR preparation; go on with sf retry app ${T} (the MR is prepared again, without a new review) or with sf say (its iteration is reviewed again and a clean verdict prepares the branch again), or abort or reset the job.`;

  test('the runner killed once the change is back on its base, before the Fix is saved: the job stops, and its Retry commits again and sends the one Fix', TIMEOUT, async () => {
    await run('commit-conflict-cut-merge', { ...AT_COMMIT, beforeStart: killsAtMerge }, async (w) => {
      await killed(w);
      await restart(w);
      const { job } = await settled(w, 'mr_serve_restarted');
      assert.deepEqual([job.error!.message, headings(await taskOf(w)), await w.jobs.readFixLedger('app', T, 1)], [RESTARTED, [], undefined]);
      await onItsBase(w, 1);
      await sf(w, 'retry', 'app', T);
      // The session of the first runner knew the target's ref; after a restart it is the job's base.
      await resolvedAtCommit(w, { ref: 'main', attempts: ['interrupted', 'interrupted', 'completed'] });
    });
  });

  test('the runner killed once the Fix\'s entry is staged: the job stops, a message is refused, and its Retry goes on with the saved Fix, without another commit', TIMEOUT, async () => {
    await run('commit-conflict-cut-staged', { ...AT_COMMIT, beforeStart: cutAt('guard:staged') }, async (w) => {
      await killed(w);
      await restart(w);
      const { job } = await settled(w, 'mr_serve_restarted');
      assert.deepEqual([job.error!.message, headings(await taskOf(w)), (await w.jobs.readFixLedger('app', T, 1))?.onto?.target], [RESTARTED, ['## Fix 1: Conflict'], w.target]);
      await onItsBase(w, 1);
      const said = await runCli(w.env, ['say', 'app', T, 'Go on.']);
      assert.deepEqual([said.code, said.stderr.includes('The checkpoint has changed.')], [1, true], said.stdout + said.stderr);
      await sf(w, 'retry', 'app', T);
      await resolvedAtCommit(w);
    });
  });

  // The stop of a move that would lose what was changed in the worktree by hand.
  const KEPT = (w: World, why: string, how: string): string => `The worktree was not moved onto ${w.target.slice(0, 12)}, because ${why}. Nothing of it was changed. ${how} Then run sf retry app ${T}.`;
  const EDITED = async (w: World): Promise<string> => KEPT(w, 'README.md is not as the reviewers saw it',
    `Keep your change elsewhere: move a new file away, and take a reviewed one back with "git restore --source=${(await w.jobs.readMeta('app', T, 1)).commit_tree!.slice(0, 12)} -- <file>" in the worktree.`);
  const edit = (w: World): Promise<void> => writeFile(join(worktreeOf(w.env, T), 'README.md'), 'hello by hand\n');
  const takenBack = async (w: World): Promise<void> => void inWorktree(w, 'restore', `--source=${(await w.jobs.readMeta('app', T, 1)).commit_tree!}`, '--', 'README.md');

  test('the same cut, then a file edited and then a commit made by hand in the worktree: each Retry stops with what to do, and both stay; without them it goes on with the saved Fix', TIMEOUT, async () => {
    await run('commit-conflict-cut-by-hand', { ...AT_COMMIT, beforeStart: cutAt('guard:staged') }, async (w) => {
      await killed(w);
      await restart(w);
      await settled(w, 'mr_serve_restarted');
      const readme = (): Promise<string> => readFile(join(worktreeOf(w.env, T), 'README.md'), 'utf8');
      await edit(w);
      await runCli(w.env, ['retry', 'app', T]);
      const { job } = await settled(w, 'mr_failed');
      assert.deepEqual([job.error!.message, job.base_commit, await readme(), git(w.repo, 'rev-parse', job.branch).trim()], [await EDITED(w), w.base, 'hello by hand\n', w.base]);
      inWorktree(w, 'commit', '-q', '-a', '-m', 'by hand');
      const theirs = inWorktree(w, 'rev-parse', 'HEAD');
      await runCli(w.env, ['retry', 'app', T]);
      await until('the stop for the commit', async () => (await jobOf(w)).error?.message.includes(theirs.slice(0, 12)) === true);
      const again = (await settled(w, 'mr_failed')).job;
      assert.deepEqual([again.error!.message, again.base_commit, git(w.repo, 'rev-parse', job.branch).trim(), await readme()], [
        KEPT(w, `${job.branch} holds ${theirs.slice(0, 12)}, a commit made since the Fix was saved`, `Keep it on a branch of its own and take ${job.branch} back with "git reset ${w.base.slice(0, 12)}" in the worktree, which leaves the files.`),
        w.base, theirs, 'hello by hand\n',
      ]);
      inWorktree(w, 'reset', '-q', w.base);
      await takenBack(w);
      await sf(w, 'retry', 'app', T);
      await resolvedAtCommit(w);
    });
  });

  test('the runner killed right after guard:begun, and a file edited by hand before the next start: the job stops with what to do and the edit stays; without it Retry goes on with the saved Fix', TIMEOUT, async () => {
    await run('commit-conflict-begun-by-hand', { ...AT_COMMIT, beforeStart: cutAt('guard:begun') }, async (w) => {
      await killed(w);
      await edit(w);
      await restart(w);
      const { job } = await settled(w, 'mr_failed');
      assert.deepEqual([job.error!.message, await readFile(join(worktreeOf(w.env, T), 'README.md'), 'utf8')], [await EDITED(w), 'hello by hand\n']);
      await takenBack(w);
      await sf(w, 'retry', 'app', T);
      await resolvedAtCommit(w);
    });
  });

  for (const { cut, skip, moved } of [
    { cut: 'guard:begun', moved: false },
    { cut: 'write:preparing_mr', skip: BASE_WRITE, moved: true },
  ]) {
    test(`the runner killed right after ${cut}${moved ? ' with the new base' : ''}: the job goes on by itself with the saved Fix`, TIMEOUT, async () => {
      await run(`commit-conflict-cut-${moved ? 'base' : 'begun'}`, { ...AT_COMMIT, beforeStart: cutAt(cut, skip) }, async (w) => {
        await killed(w);
        const job = await jobOf(w);
        assert.deepEqual([job.state, job.base_commit, inWorktree(w, 'rev-parse', 'HEAD'), (await w.jobs.readFixLedger('app', T, 1))?.onto?.target], ['preparing_mr', moved ? w.target : w.base, w.base, w.target]);
        await restart(w);
        await resolvedAtCommit(w);
      });
    });
  }

  test('a worktree that may not move, with core.ignoreCase on: the job stops with the reason and nothing committed, its Retry is refused, and once the setting is off "Go on." leads to the Fix of the next iteration', TIMEOUT, async () => {
    const turns = [HELD, TEXT, { write: { 'b.txt': 'b\n' }, text: 'Went on.' }, TEXT, RESOLVED, TEXT];
    await run('commit-conflict-stays', { ...AT_COMMIT, turns, beforeGo: async (w) => void git(w.repo, 'config', 'core.ignoreCase', 'true') }, async (w) => {
      const { job } = await settled(w, 'mr_conflict');
      assert.equal(job.error!.message, `The change conflicts with origin/main (${w.target.slice(0, 12)}) in README.md. The Implementer did not get the conflict, because its worktree may not move onto origin/main: core.ignoreCase is on, so Git could leave out a file of the merge there. `
        + `Nothing was committed; the worktree is on its base again. Take the reason away and send "Go on.", or start again with the files: sf restart app ${T} --keep-files.`);
      assert.deepEqual([job.iteration, job.mr_conflict_turn, headings(await taskOf(w)), await commitAttempts(w)], [1, false, [], ['completed']]);
      await onItsBase(w, 1);
      const retried = await runCli(w.env, ['retry', 'app', T]);
      assert.deepEqual([retried.code, (await jobOf(w)).error?.code], [1, 'mr_conflict'], retried.stdout + retried.stderr);
      git(w.repo, 'config', '--unset', 'core.ignoreCase');
      await sf(w, 'say', 'app', T, 'Go on.');
      await resolvedAtCommit(w, { status: ' M README.md\n?? b.txt', iteration: 2, attempts: ['completed', 'interrupted', 'completed'] });
    });
  });

  test('a part, whose ticket below was prepared again: the Fix names that ticket as the target and the job\'s file alone, and the job is delivered on its new commit', TIMEOUT, async () => {
    // T-0's one commit on main: a file of its own, and in its second version a change in the job's line too.
    let older = '';
    await run('commit-conflict-part', {
      ...AT_COMMIT, target: { 'main.txt': 'main\n' },
      beforeStart: async (env, repo) => {
        older = await preparedBelow(env, repo, { 'target.txt': 'old\n' });
        await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, T, `---\nticket: ${T}\ntitle: Mended\nbase: main\nbuilds_on: T-0\n---\n\n# ${T}: Mended\n\nChange the README.\n`, new JobStore(env.state));
      },
      beforeGo: async (w) => {
        w.base = older;
        w.target = await preparedBelow(w.env, w.repo, CONFLICTS);
      },
    }, async (w) => {
      await resolvedAtCommit(w, { ref: 'T-0' });
      const job = await jobOf(w);
      assert.deepEqual([job.builds_on_commit, git(w.repo, 'diff', '--name-only', w.target, job.branch).trim()], [w.target, 'README.md']);
    });
  });
});

const FAILS: Options = {
  turns: [HELD, { ...MENDS, write: { 'checks/new.sh': 'grep -q mine README.md\n' }, text: 'Corrected.' }, TEXT],
  target: { 'checks/new.sh': 'grep -q "^hello$" README.md\n', 'target.txt': 'target\n' },
};

// The case of the failed run from its Fix's turn on: the failing test exists only on the target, the turn
// corrects it there, and iteration 2 is a delta round from the merge's tree.
async function correctedOnTarget(w: World): Promise<void> {
  await onTarget(w, ' M README.md', async () => {
    assert.equal(await readFile(join(worktreeOf(w.env, T), 'README.md'), 'utf8'), 'hello mine\n');
    assert.equal(await readFile(join(worktreeOf(w.env, T), 'checks', 'new.sh'), 'utf8'), 'grep -q "^hello$" README.md\n');
  });
  const failed = (await w.jobs.readTests('app', T, 1))!;
  assert.deepEqual([failed.outcome, failed.merged_into], ['failed', { ref: 'origin/main', commit: w.target, base: w.base }]);
  const { job, checkpoint } = await settled(w);
  const task = await taskOf(w);
  assert.deepEqual(headings(task), ['## Fix 1: Tests']);
  const [commit, base] = [w.target.slice(0, 12), w.base.slice(0, 12)];
  assert.ok(task.includes(`Your worktree now stands on origin/main (${commit}) with your change merged in, uncommitted: the tree that failed. \`git diff ${base} ${commit}\` shows what origin/main brought since; read a file again before you edit it.`), task);
  const { delta, base_commit: published } = await w.jobs.readMeta('app', T, 2);
  assert.ok(delta !== undefined && 'files' in delta, JSON.stringify(delta));
  assert.deepEqual([job.iteration, published, delta.from, delta.from_tree, delta.files.map((file) => file.path)], [2, w.target, 1, failed.tree, ['checks/new.sh']]);
  assert.deepEqual((await ofType(w, 'tests')).map((event) => [event.iteration, event.outcome]), [[1, 'failed'], [2, 'passed']]);
  // The edge of the Tests Fix counts its iteration, as without a move.
  assert.deepEqual([job.fixes, await w.jobs.failedTests('app', T), checkpoint.counters.iterations, await count(w.env, 'fake-review')], [0, 1, 1, 2]);
  assert.deepEqual(checkpoint.decisions.applied.filter((id) => id.startsWith('guard-fix:')), []);
  assert.deepEqual([git(w.repo, 'rev-parse', `${job.branch}^`).trim(), git(w.repo, 'show', '--name-only', '--format=', job.branch).trim()], [w.target, 'README.md\nchecks/new.sh']);
}

describe('the run on the merge fails', PARALLEL, () => {
  test('a test that only the target has: the Tests Fix starts on the target, the next round reviews only what it changed, and the job gets ready with one failed run counted', TIMEOUT, async () => {
    await run('merge-failed', FAILS, correctedOnTarget);
  });

  test('the target renamed the file that the job edited, and the Fix takes the edit back there: the delta shows it, although the change no longer has the file', TIMEOUT, async () => {
    const turns = [{ ...HELD, write: { ...HELD.write, 'own.txt': 'own\n' } }, { write: { 'docs/renamed.md': 'hello\n' }, text: 'Taken back.' }, TEXT];
    const target = { 'README.md': null, 'docs/renamed.md': 'hello\n', 'checks/new.sh': '! grep -q mine docs/renamed.md\n' };
    await run('merge-failed-renamed', { turns, target }, async (w) => {
      await settled(w);
      const failed = (await w.jobs.readTests('app', T, 1))!;
      assert.equal(git(w.repo, 'show', `${failed.tree}:docs/renamed.md`), 'hello mine\n');
      const { delta, files, base_commit: published } = await w.jobs.readMeta('app', T, 2);
      assert.ok(delta !== undefined && 'files' in delta, JSON.stringify(delta));
      assert.deepEqual([published, delta.from_tree, files!.map((file) => file.path), delta.files.map((file) => file.path)], [w.target, failed.tree, ['own.txt'], ['docs/renamed.md']]);
    });
  });

  test('the runner killed once the new base was saved: the saved Fix wins over the record of the old base, and its turn starts on the target', TIMEOUT, async () => {
    await run('merge-failed-cut', { ...FAILS, beforeStart: cutAt('write:preparing_mr', BASE_WRITE) }, async (w) => {
      await killed(w);
      const job = await jobOf(w);
      assert.deepEqual([job.state, job.base_commit, inWorktree(w, 'rev-parse', 'HEAD')], ['preparing_mr', w.target, w.base]);
      await restart(w);
      await correctedOnTarget(w);
    });
  });
});
