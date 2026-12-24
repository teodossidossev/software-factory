// End-to-end tests of a Fix turn that escalates findings, on both engines with the real sf serve and
// runner and the fake Claude: the job stops at the iteration of the turn's own Report and Patch, with
// the spend and the base that iteration published, and no review of it started; the settlement of the
// last finding goes on from there, with a new Fix that carries the user's decisions (one fix is
// enough) or with the review of the stopped Report (every finding accepted). On the workflow engine
// the settled run stays on its frozen workflow, never pinned to classic. A turn's stop at
// a route the classic continuation does not run is published at the turn's iteration too.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { type Job, JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { mrText } from './support/gate.js';
import { call, type Env, fakeLog, git, newEnv, newRepo, putTask, refused, reviewLog, reviewScript, runCli, script, serve, type Served, stop, turnsStarted, waitFor } from './support/harness.js';

type Engine = 'classic' | 'workflow';
const ENGINES: readonly Engine[] = ['classic', 'workflow'];
const TICKET = 'E-1';
const TIMEOUT = { timeout: 120_000 };

const item = (path: string, problem: string, severity: string): Record<string, string> => ({ path, problem, expected: `${path} is right.`, severity });
const FINDINGS = {
  verdict: 'fix', summary: 'Three things are wrong.', accepted_sensitive: [],
  items: [item('README.md', 'It greets in English.', 'major'), item('b.txt', 'It names no owner.', 'blocker'), item('c.txt', 'It is empty.', 'major')],
};
// The same with a blocker, R4, that the escalating turn leaves without an answer too: it stays open.
const WITH_OPEN_BLOCKER = { ...FINDINGS, summary: 'Four things are wrong.', items: [...FINDINGS.items, item('d.txt', 'It leaks a key.', 'blocker')] };
const CLEAN = { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] };
const FIRST = { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' };
// R1 and R2 escalated; R3 has no answer, so it stays open.
const ESCALATING = { write: { 'README.md': 'hello reader\n' }, text: 'The escalating Report.\n\n| R1 | escalated | Which language? |\n| R2 | escalated | Which owner? |' };
const PREPARED = { write: { [`.software-factory/${TICKET}.mr.md`]: mrText(`feat(${TICKET}): Greet the reader`) }, text: 'prepared' };

interface Flow {
  env: Env;
  repo: string;
  jobs: JobStore;
}

async function flow(name: string, engine: Engine, turns: unknown[], reviews: unknown[], options: { extra?: Record<string, string>; origin?: boolean } = {}): Promise<Flow> {
  const env = await newEnv(name, { SF_REVIEW: 'on', ...(engine === 'workflow' ? { SF_TEST_ENGINE: 'workflow' } : {}), ...options.extra });
  const repo = await newRepo(env, `${name}-repo`, options.origin === true);
  await register(env, repo);
  await putTask(env, repo, TICKET, 'Greet the reader');
  await script(env, turns);
  await reviewScript(env, reviews);
  return { env, repo, jobs: new JobStore(env.state) };
}

// The workspace with a test command, which the workflow engine needs, and an e2e command when given.
const register = (env: Env, repo: string, e2e?: string): Promise<unknown> => saveRegistry({
  workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed', ...(e2e !== undefined ? { e2e_command: e2e } : {}) } },
}, env.config);

const jobOf = async (jobs: JobStore): Promise<Job> => (await jobs.read('app', TICKET))!;
const taskIn = (root: string): Promise<string> => readFile(join(root, '.software-factory', `${TICKET}.md`), 'utf8');
const checkpointOf = async (jobs: JobStore): Promise<WorkflowCheckpointV1 | undefined> => {
  const text = await readFile(join(jobs.dir('app', TICKET), CHECKPOINT_FILE), 'utf8').catch(() => undefined);
  return text === undefined ? undefined : JSON.parse(text) as WorkflowCheckpointV1;
};
// A file the fake waits for or writes under its home.
const signal = (env: Env, name: string): Promise<void> => writeFile(join(env.home, name), '');

// Waits (polling) until the first review runs, waiting for its signal: the runner writes nothing to
// job.json meanwhile. Fails after 60 s.
async function firstReviewWaits(env: Env): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!existsSync(join(env.home, 'review-1'))) {
    assert.ok(Date.now() < deadline, 'timed out waiting for the first review');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function settle(env: Env, ...answer: string[]): Promise<void> {
  const settled = await runCli(env, ['settle', 'app', TICKET, ...answer]);
  assert.equal(settled.code, 0, settled.stderr);
}

// The stop of an escalating Fix 1 turn, before any settlement: at iteration 2, where the turn's
// Report and Patch are, the run not pinned and iteration 2 not reviewed.
async function escalatedStop({ env, jobs }: Flow, served: Served, engine: Engine): Promise<Job> {
  await call(served, 'start', { workspace: 'app', ticket: TICKET });
  const checked = await waitFor(served, TICKET, 'needs_human');
  const job = await jobOf(jobs);
  assert.deepEqual([checked.iteration, job.iteration, job.error?.code, job.workflow_superseded], [2, 2, 'escalated', undefined]);
  const published = await jobs.readIteration('app', TICKET, 2);
  assert.match(published.report, /The escalating Report\./);
  assert.match(published.patch.toString('utf8'), /\+hello reader/);
  assert.equal((await reviewLog(env)).length, 1);
  const checkpoint = await checkpointOf(jobs);
  if (engine === 'classic') {
    assert.deepEqual([job.workflow_decision, checkpoint], [undefined, undefined]);
    return job;
  }
  // The workflow run made this stop, its checkpoint not pinned: the decision on the job is the run's
  // last one, that of the Fix turn's own attempt (the only one yet).
  const last = checkpoint!.decisions.last!;
  const fixes = Object.entries(checkpoint!.attempts).filter(([, attempt]) => attempt.stepId === 'fix').map(([id]) => id);
  assert.deepEqual([job.workflow_decision, checkpoint!.superseded, last.decision.kind], [last.id, undefined, 'needs_human']);
  assert.deepEqual([last.decision.source.stepId, [last.decision.source.attempt]], ['fix', fixes]);
  return job;
}

for (const engine of ENGINES) {
  test(`${engine}: an escalating Fix turn stops at its own iteration; one finding settled fix and the last accept run a new Fix with the decision, its note and the open blocker and major, before any review`, TIMEOUT, async () => {
    const f = await flow(`escalate-fix-${engine}`, engine, [
      FIRST, ESCALATING,
      { waitFile: 'fix-2-go', write: { 'README.md': 'hallo Leser\n', 'c.txt': 'full\n', 'd.txt': 'no key\n' }, text: '| R1 | fixed | German now. |\n| R3 | fixed | Filled. |\n| R4 | fixed | Removed. |' },
      PREPARED,
    ], [{ output: WITH_OPEN_BLOCKER }, { output: CLEAN }]);
    const { env, repo, jobs } = f;
    const served = await serve(env);
    try {
      await escalatedStop(f, served, engine);
      await settle(env, 'R1', 'fix', 'Greet in German.');
      // R2 is still the user's to settle: the job waits.
      assert.deepEqual([(await jobOf(jobs)).state, (await jobOf(jobs)).iteration], ['needs_human', 2]);
      await settle(env, 'R2', 'accept', 'No owner yet.');
      await turnsStarted(env, 3);

      // Fix 2 runs, with no review of iteration 2 before it.
      const running = await jobOf(jobs);
      assert.deepEqual([running.state, running.iteration, running.last_applied_fix?.n, running.workflow_superseded], ['working', 2, 2, undefined]);
      assert.equal((await reviewLog(env)).length, 1);
      const section = [
        '## Fix 2', '', 'Review by the user: The user settled the stop (escalated): R1 to fix.', '',
        '1. [R1, major] `README.md`: It greets in English. Expected: README.md is right. The user decided: fix. Greet in German.',
        '2. [R3, major] `c.txt`: It is empty. Expected: c.txt is right.',
        '3. [R4, blocker] `d.txt`: It leaks a key. Expected: d.txt is right.', '',
      ].join('\n');
      // The Implementer's own copy of the Task has the section its prompt names.
      const given = await taskIn(running.worktree!);
      assert.ok(given.endsWith(section), given);
      // Every entry the Fix carries is asked in it; the accepted one keeps the Fix that asked it.
      assert.deepEqual((await jobs.readLedger('app', TICKET)).map((entry) => [entry.id, entry.status, entry.asked]), [['R1', 'user_fix', 2], ['R2', 'accepted_risk', 1], ['R3', 'open', 2], ['R4', 'open', 2]]);

      await signal(env, 'fix-2-go');
      await waitFor(served, TICKET, 'ready_for_human_review', 3);
      assert.match((await fakeLog(env))[2]!.prompt, /Fix 2/);
      const reviews = await reviewLog(env);
      assert.equal(reviews.length, 2);
      assert.match(reviews[1]!.prompt, new RegExp(`^Code review of iteration 3 of ticket ${TICKET}\\. `));
      assert.deepEqual((await jobs.readLedger('app', TICKET)).map((entry) => [entry.id, entry.status, entry.asked]), [['R1', 'fixed', 2], ['R2', 'accepted_risk', 1], ['R3', 'fixed', 2], ['R4', 'fixed', 2]]);
      // One new section, and none after it.
      assert.deepEqual((await taskIn(repo)).match(/^## Fix \d+$/gm), ['## Fix 2']);
      const checkpoint = await checkpointOf(jobs);
      assert.equal(checkpoint?.superseded, undefined);

      // A job whose iteration already had its Fix applied, as a stop at an older iteration leaves
      // it: another Fix of that iteration is refused, with nothing written.
      const done = await jobOf(jobs);
      await jobs.write({ ...done, last_applied_fix: { ...done.last_applied_fix!, n: done.iteration } });
      const text = await taskIn(repo);
      const again = await refused(served, 'request_fix', { workspace: 'app', ticket: TICKET, content: '1. README.md: again.' });
      assert.deepEqual([again.code, again.message], ['invalid_state', engine === 'workflow'
        ? 'The workflow engine has no route for a requested Fix here. Nothing was changed. Send a message that says what to change.' : 'The Fix of iteration 3 was applied already; another needs the next iteration.']);
      assert.deepEqual([await taskIn(repo), (await jobOf(jobs)).state], [text, 'ready_for_human_review']);
    } finally {
      await stop(served);
    }
  });

  test(`${engine}: every escalated finding accepted: the first review after the settlement is of the stopped Report, the accepted risks recorded, with no new Fix`, TIMEOUT, async () => {
    const f = await flow(`escalate-accept-${engine}`, engine, [FIRST, ESCALATING, PREPARED], [{ output: FINDINGS }, { waitFile: 'review-2-go', output: CLEAN }]);
    const { env, repo, jobs } = f;
    const served = await serve(env);
    try {
      const stopped = await escalatedStop(f, served, engine);
      await settle(env, 'R1', 'accept', 'English is fine.');
      await settle(env, 'R2', 'accept', 'No owner yet.');
      const reviewing = await jobOf(jobs);
      assert.deepEqual([reviewing.state, reviewing.iteration, reviewing.fixes, reviewing.workflow_superseded], ['awaiting_review', 2, stopped.fixes, undefined]);
      // Recorded before the review ends.
      assert.deepEqual((await jobs.readLedger('app', TICKET)).map((entry) => [entry.id, entry.status, entry.settled?.note]), [
        ['R1', 'accepted_risk', 'English is fine.'], ['R2', 'accepted_risk', 'No owner yet.'], ['R3', 'open', undefined],
      ]);
      await signal(env, 'review-2-go');
      await waitFor(served, TICKET, 'ready_for_human_review', 2);
      const reviews = await reviewLog(env);
      assert.equal(reviews.length, 2);
      assert.match(reviews[1]!.prompt, new RegExp(`^Code review of iteration 2 of ticket ${TICKET}\\. `));
      assert.match(reviews[1]!.prompt, /The escalating Report\./);
      assert.match(reviews[1]!.prompt, /English is fine\./);
      // The first turn, the escalating one and the MR text: no Implementer turn for a Fix 2.
      assert.equal((await fakeLog(env)).length, 3);
      assert.deepEqual((await taskIn(repo)).match(/^## Fix \d+$/gm), ['## Fix 1']);
      assert.equal((await checkpointOf(jobs))?.superseded, undefined);
    } finally {
      await stop(served);
    }
  });

  test(`${engine}: a fresh Fix session that carried spend and rebased: the escalation stop has the carried spend reset and the new base, and no later iteration counts that spend again`, TIMEOUT, async () => {
    const f = await flow(`escalate-spend-${engine}`, engine, [
      { ...FIRST, costTotal: 0.25 },
      { ...ESCALATING, run: [['git', 'rebase', '-q', '--autostash', 'origin/main']], costTotal: 0.2 },
      { write: { 'README.md': 'hallo Leser\n' }, text: '| R1 | fixed | German now. |\n| R2 | fixed | Named. |\n| R3 | fixed | Filled. |', costTotal: 0.1 },
      { ...PREPARED, costTotal: 0.1 },
    ], [{ waitFile: 'review-1-go', startFile: 'review-1', output: FINDINGS }, { output: CLEAN }], { extra: { SF_FIX_SESSION: 'fresh' }, origin: true });
    const { env, repo, jobs } = f;
    const served = await serve(env);
    try {
      await call(served, 'start', { workspace: 'app', ticket: TICKET });
      await firstReviewWaits(env);
      // While the first review waits: the target moves on origin, and the first session spent 0.15
      // after its published iteration, as job.json records it.
      await writeFile(join(repo, 'upstream.txt'), 'up\n');
      git(repo, 'add', 'upstream.txt');
      git(repo, 'commit', '-q', '-m', 'upstream');
      git(repo, 'push', '-q', 'origin', 'main');
      const upstream = git(repo, 'rev-parse', 'HEAD').trim();
      const first = await jobOf(jobs);
      assert.notEqual(first.base_commit, upstream);
      await jobs.write({ ...first, session_cost_usd: { session_id: first.session_id!, usd: 0.4 } });
      await signal(env, 'review-1-go');

      await waitFor(served, TICKET, 'needs_human');
      const stopped = await jobOf(jobs);
      assert.deepEqual([stopped.iteration, stopped.error?.code, stopped.unpublished_cost_usd, stopped.base_commit, stopped.mr_conflict_turn ?? false], [2, 'escalated', 0, upstream, false]);
      assert.equal((await jobs.readMeta('app', TICKET, 2)).base_commit, upstream);

      await settle(env, 'R1', 'fix', 'Greet in German.');
      await settle(env, 'R2', 'fix', 'Name one.');
      await waitFor(served, TICKET, 'ready_for_human_review', 3);
      const metas = await Promise.all([1, 2, 3].map((n) => jobs.readMeta('app', TICKET, n)));
      // The escalating iteration's own 0.2 and the carried 0.15; the next one its own 0.1 alone.
      assert.deepEqual(metas.map((meta) => meta.cost_usd), [0.25, 0.35, 0.1]);
    } finally {
      await stop(served);
    }
  });
}

test('workflow: a Fix turn whose next step is not the classic continuation\'s stops (workflow_route_unsupported) at its own iteration, its carried spend reset', TIMEOUT, async () => {
  const f = await flow('escalate-route', 'workflow', [
    { ...FIRST, costTotal: 0.25 },
    { write: { 'README.md': 'hello reader\n' }, text: '| R1 | fixed | Done. |\n| R2 | fixed | Done. |\n| R3 | fixed | Done. |', costTotal: 0.2 },
  ], [{ waitFile: 'review-1-go', startFile: 'review-1', output: FINDINGS }], { extra: { SF_FIX_SESSION: 'fresh' } });
  const { env, repo, jobs } = f;
  // A step after the Fix that runs only with an e2e command, which the workspace gets later.
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  await writeFile(join(env.config, 'workflows', 'app.yaml'), [
    'schema_version: 1', 'extends: classic', 'insert_after:', '  - after: fix',
    '    step: {id: early_clean, executor: builtin, action: clean, when: {fact: e2e_configured, equals: true}}', '',
  ].join('\n'));
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: TICKET });
    await firstReviewWaits(env);
    const first = await jobOf(jobs);
    await jobs.write({ ...first, session_cost_usd: { session_id: first.session_id!, usd: 0.4 } });
    await register(env, repo, 'echo e2e passed');
    await signal(env, 'review-1-go');
    await waitFor(served, TICKET, 'needs_human');
    const stopped = await jobOf(jobs);
    assert.deepEqual([stopped.iteration, stopped.error?.code, stopped.unpublished_cost_usd, stopped.workflow_superseded], [2, 'workflow_route_unsupported', 0, undefined], JSON.stringify(stopped.error));
    assert.match(stopped.error!.message, /selects the step early_clean/);
    assert.match((await jobs.readIteration('app', TICKET, 2)).patch.toString('utf8'), /\+hello reader/);
    assert.equal((await reviewLog(env)).length, 1);
  } finally {
    await stop(served);
  }
});
