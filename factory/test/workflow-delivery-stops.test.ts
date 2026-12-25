// A commit or a hand-over of a run on the workflow engine that did not succeed, end to end with the real
// sf serve, CLI and runner on a workflow claim: its attempt ends, the job stops as on classic, and Retry or
// a message goes on from there on the frozen workflow. A commit that failed, a change to ready that failed,
// a runner killed around them; a change that no reviewer has seen, found by the commit, with the runner
// killed at each step of its way back to the review; a rebase conflict without the stock Say routes, and a
// runner killed in it, with Retry and with a message after it; the messages of a cut's stops; and a delivery
// whose result cannot be bound. A change asked for after a hand-over that did not succeed is
// test/workflow-change-request.test.ts's.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { cutPreparation } from '../src/execution/errors.js';
import { type Job, JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { lockPath } from '../src/runner.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1 } from '../src/workflow-snapshot.js';
import { mrTurn } from './support/handoff.js';
import { call, type Env, fakeLog, git, newEnv, newRepo, putTask, reviewScript, runCli, script, serve, type Served, stop } from './support/harness.js';
import { count, exists, jobDir, until, worktreeOf } from './support/pause.js';

const T = 'T-1';
const TIMEOUT = { timeout: 240_000 };
// Cases that share nothing (each its own environment and repository), some at a time.
const PARALLEL = { concurrency: 4 };
const CLEAN = { output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } };
const NOTHING = { output: { summary: 'Nothing to say.', comments: [] } };
const FIRST = { write: { 'a.txt': '1\n' }, text: 'Report' };
const TEXT = mrTurn(T);
// An MR text turn that also writes a file, which no reviewer has seen.
const textAnd = (extra: string): Record<string, unknown> => ({ ...TEXT, write: { ...(TEXT.write as Record<string, string>), 'extra.txt': extra } });

interface World { env: Env; repo: string; jobs: JobStore; served: Served }
interface Options {
  // Default: one turn and its MR text.
  turns?: unknown[];
  // The reviews and the last reviews, in their order (default: clean reviews).
  reviews?: unknown[];
  lastReview?: boolean;
  origin?: boolean;
  overlay?: string;
  // More environment of every sf process.
  extra?: Record<string, string>;
  beforeStart?: (env: Env, repo: string) => Promise<void>;
}

// The job T-1 of workspace app started by a workflow claim, then the test's work; sf serve stopped after it.
async function run(name: string, options: Options, work: (w: World) => Promise<void>): Promise<void> {
  const env = await newEnv(name, { SF_REVIEW: 'on', ...options.extra });
  const repo = await newRepo(env, `${name}-repo`, options.origin === true);
  const skill = join(env.home, 'last-review');
  await mkdir(skill);
  await writeFile(join(skill, 'SKILL.md'), '---\nname: last-review\ndescription: Reads a change.\n---\nRead every changed line.\n');
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: `echo run >> '${join(env.home, 'test-runs')}'`, ...(options.lastReview === true ? { last_review_skill: skill } : {}) } } }, env.config);
  const engines = join(env.state, 'workspace-engines');
  await mkdir(engines, { recursive: true, mode: 0o700 });
  const history = [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }];
  await writeFile(join(engines, 'app.json'), JSON.stringify({ schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1, history }), { mode: 0o600 });
  if (options.overlay !== undefined) {
    await mkdir(join(env.config, 'workflows'), { recursive: true });
    await writeFile(join(env.config, 'workflows', 'app.yaml'), options.overlay);
  }
  await putTask(env, repo, T, 'Delivered');
  await script(env, options.turns ?? [FIRST, TEXT]);
  await reviewScript(env, options.reviews ?? [CLEAN, CLEAN, CLEAN]);
  await options.beforeStart?.(env, repo);
  const w: World = { env, repo, jobs: new JobStore(env.state), served: await serve(env) };
  try {
    await call(w.served, 'start', { workspace: 'app', ticket: T });
    await work(w);
  } finally {
    await stop(w.served);
  }
}

const jobOf = async (w: World): Promise<Job> => (await w.jobs.read('app', T))!;
const checkpointText = (w: World): Promise<string> => readFile(join(jobDir(w.env, T), CHECKPOINT_FILE), 'utf8');
const checkpointOf = async (w: World): Promise<WorkflowCheckpointV1> => JSON.parse(await checkpointText(w)) as WorkflowCheckpointV1;
const attemptsOf = (checkpoint: WorkflowCheckpointV1, stepId: string): string[] =>
  Object.keys(checkpoint.attempts).sort().map((id) => checkpoint.attempts[id]!).filter((attempt) => attempt.stepId === stepId).map((attempt) => attempt.disposition);
// What was run and paid for: the test runs, the reviews (the last reviews too) and the MR text turns.
const ran = async (w: World): Promise<{ tests: number; reviews: number; texts: number }> => ({
  tests: (await readFile(join(w.env.home, 'test-runs'), 'utf8')).split('\n').length - 1,
  reviews: await count(w.env, 'fake-review'),
  texts: (await fakeLog(w.env)).filter((turn) => turn.prompt.includes(`${T}.mr.md`)).length,
});

// The job at the stop given, or delivered (ready, or handed over), its runner ended: its run is never pinned, and
// a ready job's branch is at the prepared commit.
async function settled(w: World, stop?: string): Promise<{ job: Job; checkpoint: WorkflowCheckpointV1 }> {
  await until(stop ?? 'the job delivered', async () => {
    const { state, error } = await jobOf(w);
    return (stop === undefined ? ['ready_for_human_review', 'handed_over', 'needs_human'].includes(state) : error?.code === stop) && !(await exists(lockPath(jobDir(w.env, T))));
  }, 60_000);
  const [job, checkpoint] = [await jobOf(w), await checkpointOf(w)];
  assert.deepEqual([job.state === 'needs_human', job.error?.code], [stop !== undefined, stop], JSON.stringify(job.error));
  assert.deepEqual([job.engine, job.workflow_superseded, checkpoint.superseded], ['workflow', undefined, undefined], 'on the workflow');
  if (job.state === 'ready_for_human_review') {
    assert.equal(git(w.repo, 'rev-parse', job.branch).trim(), job.prepared_commit);
    assert.deepEqual([checkpoint.results.commit?.status, checkpoint.decisions.pending], ['pass', null]);
  }
  return { job, checkpoint };
}

async function sf(w: World, ...args: string[]): Promise<void> {
  const answered = await runCli(w.env, args);
  assert.equal(answered.code, 0, answered.stdout + answered.stderr);
}
const retry = (w: World): Promise<void> => sf(w, 'retry', 'app', T);
const say = (w: World, message: string): Promise<void> => sf(w, 'say', 'app', T, message);

// A program that Git calls to sign each commit: it fails until unlock.
async function locked(env: Env, repo: string): Promise<void> {
  const program = join(env.home, 'sign.sh');
  await writeFile(program, `#!/bin/sh
cat > /dev/null
[ -e '${join(env.home, 'unlocked')}' ] || { echo 'the key is locked' >&2; exit 1; }
printf '\\n[GNUPG:] SIG_CREATED D 1 8 00 1 A\\n' >&2
printf -- '-----BEGIN PGP SIGNATURE-----\\n\\nx\\n-----END PGP SIGNATURE-----\\n'
`);
  await chmod(program, 0o755);
  git(repo, 'config', 'commit.gpgsign', 'true');
  git(repo, 'config', 'gpg.program', program);
}
const unlock = (w: World): Promise<void> => writeFile(join(w.env.home, 'unlocked'), '');

// The sf processes started from now on run with a preload; fault: support/fault.ts, its cuts or faults one line each in home/fired.
const preload = (env: Env, file: URL, more: Record<string, string> = {}): void => void (env.extra = { ...env.extra, NODE_OPTIONS: `--import=${file.href}`, ...more });
const fault = (env: Env, spec: string, mode?: 'kill'): void =>
  preload(env, new URL('./support/fault.js', import.meta.url), { SF_TEST_FAULT: spec, SF_TEST_FAULT_MARK: join(env.home, 'fired'), ...(mode === undefined ? {} : { SF_TEST_FAULT_MODE: mode }) });
const killed = (w: World, times: number): Promise<void> =>
  until(`cut ${times}`, async () => (await readFile(join(w.env.home, 'fired'), 'utf8').catch(() => '')).split('\n').length > times, 60_000);
async function restart(w: World): Promise<void> {
  await stop(w.served);
  w.served = await serve(w.env);
}

// The last review's comments wait for the user's decision (its triage).
const TRIAGE = ['schema_version: 1', 'extends: classic', 'bindings:', '  decisions:',
  '    comments: {category_handler: last_review_comments, mode: human, rule_version: v1, actions: {select_comments: select_comments, dismiss_comments: dismiss_comments}}', ''].join('\n');

describe('a commit that failed', PARALLEL, () => {
  const variants = [
    { what: 'without a last review', lastReview: false },
    { what: 'with a last review', lastReview: true },
    { what: 'with a last review whose triage had no comment to ask about', lastReview: true, overlay: TRIAGE },
  ];
  variants.forEach(({ what, lastReview, overlay }, index) => {
    test(`${what}: the job stops, the commit's attempt ended and nothing decided on it; Retry commits, and runs nothing before the commit again`, TIMEOUT, async () => {
      await run(`delivery-commit-${index}`, { lastReview, ...(overlay === undefined ? {} : { overlay }), ...(lastReview ? { reviews: [CLEAN, NOTHING] } : {}), beforeStart: locked }, async (w) => {
        const { checkpoint: stopped } = await settled(w, 'mr_commit_failed');
        assert.deepEqual([stopped.position.stepId, attemptsOf(stopped, 'commit'), stopped.results.commit?.status], ['commit', ['completed'], 'fail']);
        const { pending, last } = stopped.decisions;
        assert.ok(pending === null && last!.decision.kind === 'advance' && last!.decision.to === 'commit', 'the last decision is the one that led to the commit');
        await unlock(w);
        await retry(w);
        const { checkpoint } = await settled(w);
        assert.deepEqual(['commit', 'evidence', 'last_review', 'last_review_triage'].map((step) => attemptsOf(checkpoint, step).length), [2, 1, lastReview ? 1 : 0, overlay === undefined ? 0 : 1]);
        assert.deepEqual(await ran(w), { tests: 1, reviews: lastReview ? 2 : 1, texts: 1 });
      });
    });
  });

  test('a message at its stop: a new iteration, its review, a new MR text and the commit', TIMEOUT, async () => {
    await run('delivery-commit-say', { turns: [FIRST, TEXT, { write: { 'a.txt': '2\n' }, text: 'As told' }, TEXT], beforeStart: locked }, async (w) => {
      await settled(w, 'mr_commit_failed');
      await unlock(w);
      await say(w, 'Write 2 there.');
      const { job, checkpoint } = await settled(w);
      assert.deepEqual([job.iteration, git(w.repo, 'show', `${job.branch}:a.txt`), attemptsOf(checkpoint, 'commit').length, await ran(w)], [2, '2\n', 2, { tests: 2, reviews: 2, texts: 2 }]);
    });
  });

  test('after the user dismissed the last review\'s comment: Retry delivers, asks nothing again and writes no new MR text', TIMEOUT, async () => {
    const question = { output: { summary: 'One question.', comments: [{ path: 'a.txt', line: 1, text: 'Say which one.', kind: 'question' }] } };
    // The second MR text is the dismissal's own, before its commit.
    await run('delivery-commit-dismissed', { lastReview: true, overlay: TRIAGE, turns: [FIRST, TEXT, TEXT], reviews: [CLEAN, question], beforeStart: locked }, async (w) => {
      const { checkpoint: asked } = await settled(w, 'decision_requested');
      const [request] = Object.values(asked.decision_requests!);
      await sf(w, 'decision', 'resolve', 'app', T, request!.request.id, 'none', 'dismiss_comments', 'null', 'Not needed.');
      await settled(w, 'mr_commit_failed');
      const before = await ran(w);
      assert.deepEqual([before.reviews, before.texts], [2, 2]);
      await unlock(w);
      await retry(w);
      const { checkpoint } = await settled(w);
      assert.deepEqual([Object.keys(checkpoint.decision_requests!).length, ...['commit', 'last_review', 'last_review_triage'].map((step) => attemptsOf(checkpoint, step).length)], [1, 2, 1, 1]);
      assert.deepEqual(await ran(w), before);
    });
  });

  test('the commit made and the change to ready failed: Retry delivers', TIMEOUT, async () => {
    await run('delivery-ready-failed', { beforeStart: async (env) => fault(env, 'write:ready_for_human_review') }, async (w) => {
      const { checkpoint: stopped } = await settled(w, 'mr_failed');
      assert.equal(stopped.results.commit?.status, 'pass');
      await retry(w);
      const { checkpoint } = await settled(w);
      assert.deepEqual([attemptsOf(checkpoint, 'commit'), await ran(w)], [['completed', 'completed'], { tests: 1, reviews: 1, texts: 1 }]);
    });
  });
});

describe('a Retry of the commit whose runner is killed', PARALLEL, () => {
  const cuts = [
    { what: 'right after the job left its stop: the next start commits by itself', cut: 'state:needs_human>preparing_mr', attempts: ['completed', 'completed'] },
    { what: 'right after the commit\'s attempt began: the job stops, and the next Retry commits', cut: 'begun:commit', attempts: ['completed', 'interrupted', 'completed'] },
  ];
  cuts.forEach(({ what, cut, attempts }, index) => {
    test(what, TIMEOUT, async () => {
      await run(`delivery-retry-cut-${index}`, { beforeStart: locked }, async (w) => {
        await settled(w, 'mr_commit_failed');
        await unlock(w);
        fault(w.env, cut, 'kill');
        await restart(w);
        await runCli(w.env, ['retry', 'app', T]);
        await killed(w, 1);
        await restart(w);
        if (attempts.includes('interrupted')) {
          await settled(w, 'mr_serve_restarted');
          await retry(w);
        }
        const { checkpoint } = await settled(w);
        assert.deepEqual([attemptsOf(checkpoint, 'commit'), attemptsOf(checkpoint, 'evidence').length, await ran(w)], [attempts, 1, { tests: 1, reviews: 1, texts: 1 }]);
      });
    });
  });

  // Meanwhile the user switches branches: the next start commits nothing, and neither does a Retry until the branch is back.
  const switches = [
    { what: 'the user\'s checkout holds the branch', refusal: /is checked out in your checkout/, away: (w: World, branch: string) => git(w.repo, 'checkout', '-q', '--ignore-other-worktrees', branch), back: (w: World) => git(w.repo, 'switch', '-q', 'main') },
    {
      // On a commit of its own, without the job's staged change.
      what: 'the job\'s worktree is on another branch', refusal: /the job's worktree is on mine/, back: (w: World, branch: string) => git(worktreeOf(w.env, T), 'switch', '-q', branch),
      away: (w: World) => (git(worktreeOf(w.env, T), 'switch', '-q', '-c', 'mine'), git(worktreeOf(w.env, T), '-c', 'commit.gpgsign=false', 'commit', '-q', '--only', '--allow-empty', '-m', 'mine')),
    },
  ];
  switches.forEach(({ what, refusal, away, back }, index) => {
    test(`right after the job left its stop, and then ${what}: the job stops with no branch moved, Retry is refused, and commits once the branch is back`, TIMEOUT, async () => {
      await run(`delivery-retry-switched-${index}`, { beforeStart: locked }, async (w) => {
        const { job: { branch } } = await settled(w, 'mr_commit_failed');
        await unlock(w);
        fault(w.env, 'state:needs_human>preparing_mr', 'kill');
        await restart(w);
        await runCli(w.env, ['retry', 'app', T]);
        await killed(w, 1);
        away(w, branch);
        const branches = (): string => git(w.repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads') + git(worktreeOf(w.env, T), 'status', '--porcelain', '--branch');
        const left = branches();
        await restart(w);
        const { job, checkpoint } = await settled(w, 'mr_commit_failed');
        assert.match(job.error!.message, refusal);
        assert.deepEqual([attemptsOf(checkpoint, 'commit'), branches()], [['completed', 'completed'], left]);
        const stopped = [await readFile(join(jobDir(w.env, T), 'job.json'), 'utf8'), await checkpointText(w)];
        const refused = await runCli(w.env, ['retry', 'app', T]);
        assert.deepEqual([refused.code, refusal.test(refused.stderr)], [1, true], refused.stderr);
        assert.deepEqual([await readFile(join(jobDir(w.env, T), 'job.json'), 'utf8'), await checkpointText(w), branches()], [...stopped, left]);
        back(w, branch);
        await retry(w);
        assert.deepEqual(attemptsOf((await settled(w)).checkpoint, 'commit'), ['completed', 'completed', 'completed']);
      });
    });
  });
});

describe('a change that no reviewer has seen, found by the commit', PARALLEL, () => {
  const turns = [FIRST, textAnd('extra\n'), TEXT];
  const ways = (checkpoint: WorkflowCheckpointV1): number => checkpoint.decisions.applied.filter((id) => id.startsWith('unreviewed-review:')).length;
  // Iteration 2 with both files, reviewed once and delivered.
  async function reviewedOnce(w: World, commits: string[]): Promise<void> {
    const { job, checkpoint } = await settled(w);
    assert.deepEqual([job.iteration, git(w.repo, 'show', '--name-only', '--format=', job.branch).trim()], [2, 'a.txt\nextra.txt']);
    assert.deepEqual([attemptsOf(checkpoint, 'commit'), attemptsOf(checkpoint, 'review_round').length, ways(checkpoint), checkpoint.counters.iterations], [commits, 2, 1, 0]);
    assert.deepEqual(await ran(w), { tests: 2, reviews: 2, texts: 2 });
  }

  test('one review of the new iteration, a new MR text, then the commit with both files', TIMEOUT, async () => {
    await run('delivery-unreviewed', { turns }, (w) => reviewedOnce(w, ['completed', 'completed']));
  });

  test('a second one stops the job, and a message goes on', TIMEOUT, async () => {
    await run('delivery-unreviewed-again', { turns: [FIRST, textAnd('extra\n'), textAnd('again\n'), { write: { 'a.txt': '2\n' }, text: 'As told' }, TEXT] }, async (w) => {
      const { job: stopped, checkpoint } = await settled(w, 'unreviewed_change');
      assert.deepEqual([stopped.iteration, checkpoint.position.stepId, checkpoint.results.commit?.status, ways(checkpoint)], [2, 'commit', 'needs_human', 1]);
      await say(w, 'Leave extra.txt as it is.');
      const { job } = await settled(w);
      assert.deepEqual([job.iteration, git(w.repo, 'show', `${job.branch}:a.txt`)], [3, '2\n']);
    });
  });

  const REVIEW = 'state:preparing_mr>awaiting_review';
  const cuts = [
    { what: 'after the change to awaiting_review', cut: [REVIEW] },
    { what: 'after the decision was staged', cut: ['review:staged'] },
    { what: 'after the decision was applied', cut: ['review:applied'] },
    { what: 'after the round\'s attempt began', cut: ['review:begun'] },
    { what: 'after the change to awaiting_review, then once staged, then once applied', cut: [REVIEW, 'review:staged', 'review:applied'] },
    { what: 'before the change to awaiting_review: the job stops, and Retry goes the same way', cut: ['event:unreviewed_change'], stops: true },
  ];
  cuts.forEach(({ what, cut, stops }, index) => {
    test(`the runner killed ${what}: the iteration is reviewed once and delivered, and a further start changes nothing`, TIMEOUT, async () => {
      await run(`delivery-unreviewed-cut-${index}`, { turns, beforeStart: async (env) => fault(env, cut.join(','), 'kill') }, async (w) => {
        for (const at of cut.keys()) {
          await killed(w, at + 1);
          const { state, iteration } = await jobOf(w);
          assert.deepEqual([state, iteration], stops === true ? ['preparing_mr', 1] : ['awaiting_review', 2]);
          await restart(w);
        }
        if (stops === true) {
          await settled(w, 'mr_serve_restarted');
          await retry(w);
        }
        await reviewedOnce(w, Array<string>(stops === true ? 3 : 2).fill('completed'));
        const before = await checkpointText(w);
        await restart(w);
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        assert.equal(await checkpointText(w), before);
      });
    });
  });
});

// The messages of the stops of a cut-off MR preparation, whole: [any job's, one whose conflict turn ran].
const CUT = {
  mr_interrupted: [
    `The job was paused while its MR was being prepared; go on with sf retry app ${T} (the MR is prepared again, without a new review) or with sf say (its iteration is reviewed again and a clean verdict prepares the branch again), or abort or reset the job.`,
    'The job was paused while its MR was being prepared; go on with sf say (its iteration is reviewed again and a clean verdict prepares the branch again), or abort or reset the job.',
  ],
  mr_serve_restarted: [
    `sf serve restarted and the runner of the job had ended during MR preparation; go on with sf retry app ${T} (the MR is prepared again, without a new review) or with sf say (its iteration is reviewed again and a clean verdict prepares the branch again), or abort or reset the job.`,
    'sf serve restarted and the runner of the job had ended during MR preparation; go on with sf say (its iteration is reviewed again and a clean verdict prepares the branch again), or abort or reset the job.',
  ],
};

describe('a rebase conflict at the commit', PARALLEL, () => {
  const resolved = { write: { 'README.md': 'hello both\n' }, text: 'Resolved.' };
  const HELD = { write: { 'README.md': 'hello mine\n' }, text: 'Report', startFile: 'started', waitFile: 'go' };
  // The first turn held until the target changed the same line, and meanwhile the frozen workflow without the
  // stock Say routes of a conflict, its checkpoint bound to it.
  async function conflicts(w: World): Promise<void> {
    await until('the first turn', () => exists(join(w.env.home, 'started')));
    await until('the checkpoint', () => exists(join(jobDir(w.env, T), CHECKPOINT_FILE)));
    const snapshot = join(jobDir(w.env, T), SNAPSHOT_FILE);
    const { payload } = JSON.parse(await readFile(snapshot, 'utf8')) as { payload: WorkflowSnapshotV1 };
    const transitions = payload.workflow.transitions!.filter(({ id }) => id !== 'say_mr_conflict_implement' && id !== 'say_mr_conflict_fix');
    assert.equal(transitions.length, payload.workflow.transitions!.length - 2);
    payload.workflow.transitions = transitions;
    const digest = workflowSnapshotDigest(payload);
    await writeFile(snapshot, JSON.stringify({ digest, payload }));
    await writeFile(join(jobDir(w.env, T), CHECKPOINT_FILE), JSON.stringify({ ...await checkpointOf(w), snapshot_digest: digest }), { mode: 0o600 });
    const upstream = join(w.env.home, 'upstream');
    execFileSync('git', ['clone', '-q', git(w.repo, 'remote', 'get-url', 'origin').trim(), upstream]);
    await writeFile(join(upstream, 'README.md'), 'hello upstream\n');
    git(upstream, 'commit', '-q', '-am', 'upstream');
    git(upstream, 'push', '-q', 'origin', 'main');
    await writeFile(join(w.env.home, 'go'), '');
  }

  // The runner killed while its rebase stands on the conflict, and sf serve started again: the job at its stop,
  // whose message names what takes it on. words: a command that is refused for the branch, which the user's
  // checkout has meanwhile, and leaves the rebase as it stands.
  async function cutInRebase(w: World, words: string[]): Promise<Job> {
    await conflicts(w);
    await killed(w, 1);
    await restart(w);
    const { job } = await settled(w, 'mr_serve_restarted');
    assert.equal(job.error!.message, CUT.mr_serve_restarted[0]);
    const rebase = git(worktreeOf(w.env, T), 'status');
    assert.match(rebase, /rebase in progress/);
    git(w.repo, 'checkout', '-q', '--ignore-other-worktrees', job.branch);
    assert.equal((await runCli(w.env, words)).code, 1);
    assert.equal(git(worktreeOf(w.env, T), 'status'), rebase);
    git(w.repo, 'switch', '-q', 'main');
    return job;
  }
  const CUT_IN_REBASE = async (env: Env): Promise<void> => fault(env, 'event:base_preparation', 'kill');

  test('a frozen workflow without the stock Say routes of a conflict, its runner killed while the rebase stands there: Retry commits from the base again, and the Fix resolves it', TIMEOUT, async () => {
    await run('delivery-conflict', { origin: true, turns: [HELD, TEXT, resolved, TEXT], beforeStart: CUT_IN_REBASE }, async (w) => {
      const { branch } = await cutInRebase(w, ['retry', 'app', T]);
      await retry(w);
      const { job, checkpoint } = await settled(w);
      assert.deepEqual([job.iteration, git(w.repo, 'show', `${branch}:README.md`), (await ran(w)).reviews, attemptsOf(checkpoint, 'commit')], [2, 'hello both\n', 2, ['interrupted', 'interrupted', 'completed']]);
    });
  });

  test('the same cut, then a message: the rebase is aborted before its turn starts, or the message is refused; the turn\'s iteration is reviewed, and the next commit sends the Fix', TIMEOUT, async () => {
    const goesOn = { write: { 'b.txt': 'b\n' }, text: 'Went on.', startFile: 'on-started', waitFile: 'on-go' };
    await run('delivery-conflict-said', { origin: true, turns: [HELD, TEXT, goesOn, TEXT, resolved, TEXT], beforeStart: CUT_IN_REBASE }, async (w) => {
      const go = ['say', 'app', T, 'Go on.'];
      const stopped = await cutInRebase(w, go);
      const worktree = worktreeOf(w.env, T);
      // An abort that fails, on an index.lock left behind: refused, with nothing written.
      const lock = git(worktree, 'rev-parse', '--git-path', 'index.lock').trim();
      await writeFile(lock, '');
      assert.equal((await runCli(w.env, go)).code, 1);
      await rm(lock);
      assert.deepEqual([await jobOf(w), await exists(join(w.env.home, 'on-started'))], [stopped, false]);
      await sf(w, ...go);
      await until('the message\'s turn', () => exists(join(w.env.home, 'on-started')));
      // The turn finds the reviewed change on the branch, as after the abort: no rebase, no marker.
      assert.doesNotMatch(git(worktree, 'status'), /rebase in progress/);
      assert.deepEqual([git(worktree, 'symbolic-ref', '--short', 'HEAD').trim(), await readFile(join(worktree, 'README.md'), 'utf8')], [stopped.branch, 'hello mine\n']);
      await writeFile(join(w.env.home, 'on-go'), '');
      const { job } = await settled(w);
      const task = await readFile(join(w.repo, '.software-factory', `${T}.md`), 'utf8');
      assert.deepEqual(task.split('\n').filter((line) => line.startsWith('## Fix ')), ['## Fix 2: Conflict']);
      assert.deepEqual([job.iteration, (await ran(w)).reviews, git(w.repo, 'show', `${job.branch}:README.md`), git(w.repo, 'show', `${job.branch}:b.txt`)], [3, 3, 'hello both\n', 'b\n']);
    });
  });

  test('the two stops of a cut-off MR preparation say what takes the job on, without a Retry after a conflict turn, which refuses it', () => {
    for (const code of ['mr_interrupted', 'mr_serve_restarted'] as const) {
      assert.deepEqual([false, true].map((mr_conflict_turn) => cutPreparation({ workspace: 'app', ticket: T, mr_conflict_turn }, code)), CUT[code].map((message) => ({ code, message })));
    }
  });

  test('the same workflow, and the turn leaves its markers: the job stops, and a message goes on', TIMEOUT, async () => {
    const told = { write: { 'README.md': 'hello upstream\n', 'b.txt': 'b\n' }, text: 'As told' };
    await run('delivery-conflict-left', { origin: true, turns: [HELD, TEXT, { text: 'Could not resolve it.' }, told, TEXT] }, async (w) => {
      await conflicts(w);
      assert.equal((await settled(w, 'mr_conflict')).job.iteration, 1);
      await say(w, 'Take the line of upstream.');
      const { job } = await settled(w);
      assert.deepEqual([job.iteration, git(w.repo, 'show', `${job.branch}:b.txt`)], [2, 'b\n']);
    });
  });
});

describe('a delivery that passed and whose result cannot be bound', PARALLEL, () => {
  // A preload under which the result of a commit and of a hand-over is never published.
  const unpublished = async (env: Env): Promise<void> => {
    const file = join(env.home, 'unpublished.mjs');
    await writeFile(file, `import { promises, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const { link } = promises;
promises.link = async (from, to) => {
  if (/\\/(mr|job)\\.result-[^/]+\\.json$/.test(String(to)) && ['commit', 'handover'].includes(JSON.parse(readFileSync(from, 'utf8')).step)) throw new Error('injected fault');
  return link(from, to);
};
syncBuiltinESMExports();
`);
    preload(env, pathToFileURL(file));
  };
  for (const [step, state] of [['commit', 'ready_for_human_review'], ['handover', 'handed_over']] as const) {
    test(`${step}: the job is ${state === 'handed_over' ? 'handed over' : 'ready'}, and the run stands at its end`, TIMEOUT, async () => {
      await run(`delivery-unbound-${step}`, { extra: { SF_HANDOFF: step === 'handover' ? 'checkout' : 'off' }, beforeStart: unpublished }, async (w) => {
        const { job, checkpoint } = await settled(w);
        const { position, attempts, decisions, results } = checkpoint;
        assert.deepEqual([job.state, position.stepId, attempts[position.attempt!]!.disposition, attempts[position.attempt!]!.resultRef, results[step]?.status], [state, step, 'completed', undefined, 'pass']);
        const last = decisions.last!.decision;
        assert.ok(last.kind === 'advance' && last.to === null && last.rule.kind === 'complete');
      });
    });
  }
});
