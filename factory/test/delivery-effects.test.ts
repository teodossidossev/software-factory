// The delivery adapters (SF-378, src/execution/delivery-effects.ts) in-process: each commit,
// hand-over and push is one attempt with one unified result in the job's directory, under a supplied
// id or one opened at entry; a refusal before the send records no push; a settlement on a job that is
// no longer the one the attempt began on writes nothing and logs nothing; a failed write logs the gap
// once; the delivery results stay out of the job's result scan; recover() runs no probe and writes
// no checkpoint.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Config } from '../src/config.js';
import { FactoryError } from '../src/errors.js';
import { Execution } from '../src/execution.js';
import { Core } from '../src/execution/core.js';
import { commitEffect, type DeliveryAttempt, handoverEffect, openAttempt, pushEffect, settleDelivery } from '../src/execution/delivery-effects.js';
import { HandoverPart } from '../src/execution/handover-steps.js';
import { MrPart } from '../src/execution/mr-steps.js';
import { type IterationMeta, type Job, JobStore } from '../src/jobs.js';
import { messageText, mrMessage, rebaseInProgress, unreviewedNote } from '../src/mr.js';
import { tryLock } from '../src/pid-lock.js';
import { resolveWorkspace, saveRegistry, type Workspace } from '../src/registry.js';
import { ControlPart } from '../src/execution/control.js';
import type { ImplementerSession } from '../src/session.js';
import { deliveryResultRef, jobReviewResults, readDeliveryResult, recordDeliveryResult, resultGapLine } from '../src/review-result-store.js';
import { ATTEMPT_ID, attemptId, DELIVERY_STEPS, type DeliveryResult, deliveryResult, parseResult } from '../src/review-results.js';
import { enqueue, lockPath, runnerLauncher } from '../src/runner.js';
import { CHECKPOINT_FILE } from '../src/workflow-checkpoint-schema.js';
import { workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { buildWorkflow } from '../src/workflow.js';
import { checkpointStore, type WorkflowPorts } from '../src/execution/workflow-dispatch-recovery.js';
import { runLiveBuiltin } from '../src/execution/workflow-builtin-guards.js';
import { startFakeForge } from './support/fake-forge.js';
import { type Env, FAKE, git, newEnv, newRepo, processEnv, temp } from './support/harness.js';

const TITLE = 'feat(T-1): Change the README';
const BRANCH = 'T-1-change-readme';
const CREATED = '2026-11-04T10:00:00.000Z';
// Any value: the fake host accepts it.
const TOKEN = 'fake-host-token';

function mrText(): string {
  return [
    TITLE, '',
    '## What', 'Changes the README.', '## Why', 'The ticket asks for it.', '## How', 'One line.', '## Why the change', 'Readers need it.',
    '## Special things to note', '- None.', '## Change outline', '- README.md', '## Testing', 'npm test: passed', '## Screenshots', 'N/A',
    '## Checklist', '- [x] Branch name', '- [x] Target branch', '',
  ].join('\n');
}

const baseJob = (extra: Partial<Job> = {}): Job => ({
  workspace: 'app', ticket: 'T-1', branch: BRANCH, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null,
  prepared_commit: null, mr_attempts: 1, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state: 'ready_for_human_review', iteration: 1, session_id: null, mr: null,
  created_at: CREATED, updated_at: CREATED, ...extra,
});

const configOf = (env: Env, forge: Partial<Config['forge']> = {}): Config => ({
  stateDir: env.state, checkAfterStartMin: 15, checkAfterFixMin: 5, maxTurns: 10, turnLimitContinues: 1, maxIterations: 5, quickFixMaxLines: 30, quickFixMaxFiles: 2, claudePath: FAKE,
  sandbox: undefined, model: undefined, worktreeRoot: join(env.state, 'worktrees'), maxJobs: 3, sensitivePaths: [],
  review: false, reviewModel: undefined, reviewMaxTurns: 60, simplify: false, taskCheckMaxTurns: 30, taskCheckAuto: false, taskCheckParallel: 1, rulesMaxBytes: 49152,
  gate: { on: false, reason: 'SF_GATE=off' }, codexModel: undefined, gateMaxRounds: 3, gateMaxTokens: 5_000_000, gateTimeoutMs: 900_000, gateLevel: 'auto', gateFullPaths: [],
  forge: { githubToken: undefined, githubApi: 'https://api.github.com', gitlabToken: undefined, gitlabUrl: undefined, ...forge }, handoff: 'off', smokeProbeAllow: undefined,
});

// The delivery result files of the job's directory, by stem (mr or job), sorted.
async function delivered(jobs: JobStore, stem?: 'mr' | 'job'): Promise<DeliveryResult[]> {
  const dir = jobs.dir('app', 'T-1');
  const names = (await readdir(dir)).filter((name) => /^(mr|job)\.result-.+\.json$/.test(name) && (stem === undefined || name.startsWith(`${stem}.`))).sort();
  return Promise.all(names.map(async (name) => JSON.parse(await readFile(join(dir, name), 'utf8')) as DeliveryResult));
}
const pushes = async (jobs: JobStore): Promise<DeliveryResult[]> => (await delivered(jobs, 'job')).filter((result) => result.step === 'push');

const refusal = async (work: Promise<unknown>): Promise<string> => {
  try {
    await work;
  } catch (error) {
    if (error instanceof FactoryError) {
      return error.code;
    }
    throw error;
  }
  throw new Error('not refused');
};

interface World {
  env: Env;
  repo: string;
  origin: string;
  worktree: string;
  prepared: string;
  target: string;
  config: Config;
  jobs: JobStore;
  mr: MrPart;
  handover: HandoverPart;
  job: Job;
}

// A job ready for review as Clean leaves it (its worktree on the branch, one commit on origin/main
// whose message is the MR text, mr.md), with MrPart and HandoverPart on a Core of their own.
async function world(name: string, extra: Partial<Job> = {}, forge: Partial<Config['forge']> = {}): Promise<World> {
  const env = await newEnv(name);
  process.env.HOME = env.home;
  const repo = await newRepo(env, `${name}-repo`, true);
  const origin = join(temp, `${name}-repo-origin.git`);
  const worktree = join(env.state, 'worktrees', 'app', 'T-1');
  await mkdir(join(env.state, 'worktrees', 'app'), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, worktree, 'origin/main');
  await writeFile(join(worktree, 'README.md'), 'hello world\n');
  git(worktree, 'add', 'README.md');
  execFileSync('git', ['commit', '-q', '--cleanup=verbatim', '-F', '-'], { cwd: worktree, input: messageText(mrMessage(mrText())) });
  const prepared = git(repo, 'rev-parse', BRANCH).trim();
  const target = git(repo, 'rev-parse', 'origin/main').trim();
  const config = configOf(env, forge);
  const core = new Core(config, (workspace) => resolveWorkspace(workspace, env.config), () => {}, '', { launch: runnerLauncher(processEnv(env)) });
  const unused = (): never => {
    throw new Error('not reached in this test');
  };
  let mr: MrPart | undefined;
  const handover = new HandoverPart(core, core, core, { get mr() { return mr!; }, status: { lastFiles: async () => [] } });
  mr = new MrPart(core, core, core, core, core, core, core, {
    control: { request: async () => unused(), park: async () => unused() }, handover, reviews: { startReview: async () => undefined, unaccepted: async () => [] },
    start: { syncTask: async (_workspace, job) => job }, status: { lastFiles: async () => [] }, turns: { fix: async () => unused(), publish: async () => unused(), session: unused },
  });
  const job = baseJob({ base_commit: target, target_commit: target, worktree, prepared_commit: prepared, ...extra });
  await core.jobs.write(job);
  await core.jobs.writeMrText('app', 'T-1', mrText());
  return { env, repo, origin, worktree, prepared, target, config, jobs: core.jobs, mr, handover, job };
}

test('the delivery result store: one canonical file per attempt beside mr.json or job.json, read back by its reference with the repair details kept; mismatched or linked references, other parsers and the job result scan never read them; a write that fails returns none', async () => {
  const env = await newEnv('delivery-store');
  const jobs = new JobStore(env.state);
  await jobs.write(baseJob());
  const jobDir = jobs.dir('app', 'T-1');
  const times = { startedAt: '2026-12-12T10:00:00.000Z', endedAt: '2026-12-12T10:00:02.500Z' };
  const written: DeliveryResult[] = [];
  const failures = { mr_text: 'invalid draft', commit: 'commit failed', handover: 'handover failed', push: 'push failed' } as const;
  for (const step of DELIVERY_STEPS) {
    const result = deliveryResult(step, 1, { status: 'fail', reason: failures[step] }, times, attemptId(times.startedAt));
    const ref = await recordDeliveryResult(jobDir, result);
    assert.deepEqual(ref, deliveryResultRef(step, result.attempt));
    assert.equal(ref!.path, `${step === 'mr_text' || step === 'commit' ? 'mr' : 'job'}.result-${result.attempt}.json`);
    assert.deepEqual(await readDeliveryResult(jobDir, ref!, step, 1), result);
    written.push(result);
  }
  // The shape: schema v1, role only, seconds through the settlement, everything else empty or null.
  assert.deepEqual(written[0], {
    schema_version: 1, step: 'mr_text', attempt: written[0]!.attempt, iteration: 1, status: 'fail', reason: 'invalid draft', classic_reason: null, reused_from: null,
    findings: [], omissions: [], evidence: [], metrics: { seconds: 2.5, cost_usd: null, tokens: null, model: null, model_version: null, effort: null, role: 'only' },
  });
  // A successful repair keeps its details on readback; details anywhere else do not read back.
  const repair = deliveryResult('handover', 1, { status: 'pass', reason: null, details: 'handover undone' }, times, attemptId(times.startedAt));
  const repairRef = (await recordDeliveryResult(jobDir, repair))!;
  assert.equal((await readDeliveryResult(jobDir, repairRef, 'handover', 1))?.details, 'handover undone');
  assert.equal(parseResult({ ...repair, status: 'fail', reason: 'handover failed' }, ['handover']), undefined);
  assert.equal(parseResult({ ...repair, step: 'push' }, ['push']), undefined);
  // A pass has no reason; a fail or a needs_human one its step gives for that status; no findings status.
  const valid: Array<[DeliveryResult['step'], 'fail' | 'needs_human', string]> = [
    ['mr_text', 'fail', 'invalid draft'], ['mr_text', 'fail', 'guard refused'], ['mr_text', 'fail', 'provider failed'], ['mr_text', 'needs_human', 'guard refused'], ['mr_text', 'needs_human', 'human stop'],
    ['commit', 'fail', 'commit empty'], ['commit', 'fail', 'rebase failed'], ['commit', 'fail', 'commit failed'], ['commit', 'fail', 'unreviewed change'], ['commit', 'needs_human', 'unreviewed change'], ['commit', 'needs_human', 'rebase conflict'],
    ['handover', 'fail', 'handover undone'], ['handover', 'fail', 'handover failed'], ['handover', 'needs_human', 'handover refused'],
    ['push', 'fail', 'push failed'], ['push', 'needs_human', 'push refused'],
  ];
  for (const [step, status, reason] of valid) {
    assert.equal(parseResult({ ...written[0]!, step, status, reason }, [step])?.reason, reason, `${step} ${status} ${reason}`);
  }
  const mrTextFail = written[0]!;
  for (const wrong of [
    { status: 'pass' }, { reason: null }, { reason: 'something else' }, { reason: 'push failed' }, { status: 'needs_human', reason: 'invalid draft' }, { status: 'findings' },
    { classic_reason: 'mr_text_invalid' }, { reused_from: 1 },
    { metrics: { ...mrTextFail.metrics, cost_usd: 0.5 } }, { metrics: { ...mrTextFail.metrics, tokens: { input: 1, cached_input: 0, output: 1 } } }, { metrics: { ...mrTextFail.metrics, model: 'opus' } },
    { metrics: { ...mrTextFail.metrics, model_version: 'x' } }, { metrics: { ...mrTextFail.metrics, effort: 'high' } }, { metrics: { ...mrTextFail.metrics, role: 'joint' } },
    { metrics: { ...mrTextFail.metrics, codex: mrTextFail.metrics } }, { omissions: [{ kind: 'log', reason: 'write failed' }] },
  ]) {
    assert.equal(parseResult({ ...mrTextFail, ...wrong }, ['mr_text']), undefined, JSON.stringify(wrong));
  }
  assert.equal(parseResult({ ...written[3]!, step: 'commit' }, ['commit']), undefined);
  assert.equal(parseResult({ ...written[0]!, findings: [{ severity: 'nit', path: null, line: null, text: 'x', source: 'claude' }] }, ['mr_text']), undefined);
  // The one-argument parser keeps its own steps.
  assert.equal(parseResult(written[0]), undefined);
  // Mismatched references: another step of the same stem, another iteration, another attempt, a
  // path that is not the canonical one, an id that is not one.
  const [mrTextResult, commitResult] = written;
  const mrTextRef = deliveryResultRef('mr_text', mrTextResult!.attempt);
  assert.equal(await readDeliveryResult(jobDir, mrTextRef, 'commit', 1), undefined);
  assert.equal(await readDeliveryResult(jobDir, mrTextRef, 'mr_text', 2), undefined);
  assert.equal(await readDeliveryResult(jobDir, { attempt: commitResult!.attempt, path: mrTextRef.path }, 'mr_text', 1), undefined);
  assert.equal(await readDeliveryResult(jobDir, { attempt: mrTextResult!.attempt, path: `./${mrTextRef.path}` }, 'mr_text', 1), undefined);
  assert.equal(await readDeliveryResult(jobDir, { attempt: '../job', path: 'mr.result-../job.json' }, 'mr_text', 1), undefined);
  assert.equal(await readDeliveryResult(jobDir, mrTextRef, 'mr_text', 0), undefined);
  // A linked result file, and a job directory reached through a link, are not read.
  const linkedId = attemptId(times.startedAt);
  const outside = join(env.state, 'outside.json');
  await writeFile(outside, JSON.stringify(deliveryResult('push', 1, { status: 'pass', reason: null }, times, linkedId)));
  await symlink(outside, join(jobDir, deliveryResultRef('push', linkedId).path));
  assert.equal(await readDeliveryResult(jobDir, deliveryResultRef('push', linkedId), 'push', 1), undefined);
  const linkedDir = join(env.state, 'linked-job');
  await symlink(jobDir, linkedDir);
  assert.equal(await readDeliveryResult(linkedDir, mrTextRef, 'mr_text', 1), undefined);
  assert.equal(await recordDeliveryResult(linkedDir, deliveryResult('push', 1, { status: 'pass', reason: null }, times, attemptId(times.startedAt))), undefined);
  // A write that fails: no directory, or the attempt's name taken (the first file stays).
  assert.equal(await recordDeliveryResult(join(jobDir, 'missing'), mrTextResult!), undefined);
  assert.equal(await recordDeliveryResult(jobDir, { ...mrTextResult!, status: 'pass', reason: null }), undefined);
  assert.equal((await readDeliveryResult(jobDir, mrTextRef, 'mr_text', 1))?.status, 'fail');
  // The job's result scan (the dashboard's) leaves the delivery results out.
  assert.deepEqual(await jobReviewResults(jobs, { workspace: 'app', ticket: 'T-1', iteration: 1 }), []);
});

test('settleDelivery: the supplied id, one result per attempt; a settlement on a job that is gone or no longer the one the attempt began on writes and logs nothing, for every delivery step; a failed write logs the gap line once', async () => {
  const env = await newEnv('delivery-settle');
  const jobs = new JobStore(env.state);
  const job = baseJob();
  await jobs.write(job);
  const lines: string[] = [];
  const log = (line: string): void => void lines.push(line);
  const attempt: DeliveryAttempt = { id: attemptId('2026-12-12T10:00:00.000Z', '0123abcd'), startedAt: '2026-12-12T10:00:00.000Z' };
  for (const step of DELIVERY_STEPS) {
    // Stale: another job of the same ticket, another iteration, no job.
    assert.equal(await settleDelivery(jobs, { ...job, created_at: '2026-11-05T10:00:00.000Z' }, step, attempt, { status: 'pass', reason: null }, log), undefined);
    assert.equal(await settleDelivery(jobs, { ...job, iteration: 2 }, step, attempt, { status: 'pass', reason: null }, log), undefined);
    assert.equal(await settleDelivery(jobs, { ...job, ticket: 'T-2' }, step, attempt, { status: 'pass', reason: null }, log), undefined);
  }
  assert.deepEqual([await delivered(jobs), lines], [[], []]);
  const own: DeliveryAttempt = { id: attemptId('2026-12-12T11:00:00.000Z', '89abcdef'), startedAt: '2026-12-12T11:00:00.000Z' };
  const ref = await settleDelivery(jobs, job, 'push', own, { status: 'fail', reason: 'push failed' }, log);
  assert.deepEqual(ref, deliveryResultRef('push', own.id));
  // The same attempt settled again: its name is taken, the gap is logged once and the first stands.
  assert.equal(await settleDelivery(jobs, job, 'push', own, { status: 'pass', reason: null }, log), undefined);
  assert.deepEqual(lines, [resultGapLine(job, 'push')]);
  assert.deepEqual((await delivered(jobs)).map((result) => [result.step, result.attempt, result.status, result.reason]), [['push', own.id, 'fail', 'push failed']]);
});

test('commitEffect: ready with an id opened at entry or the supplied one; an empty commit, a first and a repeated unreviewed change and a conflict at its detection each one result; a job that is no longer the one it began on gets none', async () => {
  const w = await world('delivery-commit');
  const input = { baseCommit: w.target, targetCommit: w.target, mrText: mrText() };
  const locks = { gitLocked: <T>(_ws: string, work: () => Promise<T>) => work() };
  const before = new Date().toISOString();
  assert.deepEqual(await commitEffect(w.jobs, locks, w.job, w.worktree, input), { kind: 'ready' });
  let results = await delivered(w.jobs, 'mr');
  assert.equal(results.length, 1);
  assert.match(results[0]!.attempt, ATTEMPT_ID);
  assert.ok(results[0]!.attempt.slice(0, 18) >= attemptId(before).slice(0, 18));
  assert.deepEqual([results[0]!.step, results[0]!.status, results[0]!.reason, results[0]!.iteration], ['commit', 'pass', null, 1]);
  const supplied = openAttempt();
  await commitEffect(w.jobs, locks, w.job, w.worktree, input, supplied);
  results = await delivered(w.jobs, 'mr');
  assert.ok(results.some((result) => result.attempt === supplied.id && result.status === 'pass'));

  // Unreviewed: the staged tree is not the reviewed one; first back to review, then repeated.
  await w.jobs.writeIteration('app', 'T-1', { report: '# Report\n', patch: Buffer.from(''), meta: { iteration: 1 } as IterationMeta });
  const first = await commitEffect(w.jobs, locks, w.job, w.worktree, { ...input, reviewedTree: 'f'.repeat(40) });
  assert.deepEqual([first.kind, first.kind === 'unreviewed' && first.repeated], ['unreviewed', false]);
  await w.jobs.writeIteration('app', 'T-1', { report: `# Report\n\n${unreviewedNote(1, ['README.md'])}\n`, patch: Buffer.from(''), meta: { iteration: 1 } as IterationMeta });
  const repeated = await commitEffect(w.jobs, locks, w.job, w.worktree, { ...input, reviewedTree: 'f'.repeat(40) });
  assert.deepEqual([repeated.kind, repeated.kind === 'unreviewed' && repeated.repeated], ['unreviewed', true]);
  // Nothing to commit against the base.
  await writeFile(join(w.worktree, 'README.md'), 'hello\n');
  const empty = await commitEffect(w.jobs, locks, w.job, w.worktree, input);
  assert.deepEqual([empty.kind, empty.kind === 'failed' && empty.failure.code], ['failed', 'mr_empty']);
  // A conflict with the target: recorded at its detection, the rebase left for the conflict turn.
  await writeFile(join(w.worktree, 'README.md'), 'hello world\n');
  await writeFile(join(w.repo, 'README.md'), 'hello from main\n');
  git(w.repo, 'commit', '-q', '-am', 'main moves');
  git(w.repo, 'push', '-q', 'origin', 'main');
  const moved = git(w.repo, 'rev-parse', 'HEAD').trim();
  const conflict = await commitEffect(w.jobs, locks, w.job, w.worktree, { ...input, targetCommit: moved });
  assert.equal(conflict.kind, 'conflict');
  assert.equal(await rebaseInProgress(w.worktree), true);
  git(w.worktree, 'rebase', '--abort');
  const outcomes = (await delivered(w.jobs, 'mr')).sort((a, b) => (a.attempt < b.attempt ? -1 : 1)).map((result) => [result.status, result.reason]);
  assert.deepEqual(outcomes, [['pass', null], ['pass', null], ['fail', 'unreviewed change'], ['needs_human', 'unreviewed change'], ['fail', 'commit empty'], ['needs_human', 'rebase conflict']]);
  // Stale: the job was recreated meanwhile; the classic outcome stands, nothing is written.
  const count = (await delivered(w.jobs)).length;
  assert.deepEqual(await commitEffect(w.jobs, locks, { ...w.job, created_at: '2026-11-05T10:00:00.000Z' }, w.worktree, input), { kind: 'ready' });
  assert.equal((await delivered(w.jobs)).length, count);
});

test('commitEffect with the worktree on another branch, on none, or the job\'s branch in the user\'s checkout too: failed with the reason, no branch, index or file changed; back in place it commits', async () => {
  const w = await world('delivery-misplaced');
  const input = { baseCommit: w.target, targetCommit: w.target, mrText: mrText() };
  const locks = { gitLocked: <T>(_ws: string, work: () => Promise<T>) => work() };
  const state = (): string[] => [git(w.repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'), ...[w.repo, w.worktree].map((cwd) => git(cwd, 'status', '--porcelain', '--branch'))];
  const misplaced = [
    { away: () => git(w.worktree, 'switch', '-q', '-c', 'mine'), back: () => git(w.worktree, 'switch', '-q', BRANCH), why: `the job's worktree is on mine, not on ${BRANCH}` },
    { away: () => git(w.worktree, 'switch', '-q', '--detach'), back: () => git(w.worktree, 'switch', '-q', BRANCH), why: `the job's worktree is on no branch, not on ${BRANCH}` },
    { away: () => git(w.repo, 'checkout', '-q', '--ignore-other-worktrees', BRANCH), back: () => git(w.repo, 'switch', '-q', 'main'), why: `the branch ${BRANCH} is checked out in your checkout` },
  ];
  for (const { away, back, why } of misplaced) {
    away();
    const before = state();
    assert.deepEqual(await commitEffect(w.jobs, locks, w.job, w.worktree, input), { kind: 'failed', failure: { code: 'mr_commit_failed', message: `Nothing was committed: ${why}. Switch it back, then retry.` } });
    assert.deepEqual(state(), before);
    back();
    assert.deepEqual(await commitEffect(w.jobs, locks, w.job, w.worktree, input), { kind: 'ready' });
  }
});

test('commitEffect records how Clean brought the change onto the target (base_preparation, a rebase without a landing): current, done, failed with the conflict\'s files; nothing when nothing was committed', async () => {
  const w = await world('delivery-base');
  const locks = { gitLocked: <T>(_ws: string, work: () => Promise<T>) => work() };
  const input = { baseCommit: w.target, targetCommit: w.target, mrText: mrText() };
  const preparations = async (): Promise<unknown[]> => (await readFile(w.jobs.eventsPath('app', 'T-1'), 'utf8').catch(() => '')).split('\n').filter((line) => line.includes('"base_preparation"'))
    .map((line) => JSON.parse(line) as Record<string, unknown>).map((event) => [event.method, event.state, event.landing_id, event.conflict_files, event.iteration]);
  // The target already under the commit: current.
  assert.deepEqual(await commitEffect(w.jobs, locks, w.job, w.worktree, input), { kind: 'ready' });
  assert.deepEqual(await preparations(), [['rebase', 'current', null, [], 1]]);
  // An unreviewed change commits nothing and records nothing.
  await w.jobs.writeIteration('app', 'T-1', { report: '# Report\n', patch: Buffer.from(''), meta: { iteration: 1 } as IterationMeta });
  assert.equal((await commitEffect(w.jobs, locks, w.job, w.worktree, { ...input, reviewedTree: 'f'.repeat(40) })).kind, 'unreviewed');
  assert.equal((await preparations()).length, 1);
  // The target moved without a conflict: rebased, done.
  await writeFile(join(w.repo, 'OTHER.md'), 'other\n');
  git(w.repo, 'add', 'OTHER.md');
  git(w.repo, 'commit', '-q', '-m', 'main moves');
  const other = git(w.repo, 'rev-parse', 'HEAD').trim();
  assert.deepEqual(await commitEffect(w.jobs, locks, w.job, w.worktree, { ...input, targetCommit: other }), { kind: 'ready' });
  assert.deepEqual((await preparations()).at(-1), ['rebase', 'done', null, [], 1]);
  // A conflict: failed, with its files.
  await writeFile(join(w.repo, 'README.md'), 'hello from main\n');
  git(w.repo, 'commit', '-q', '-am', 'main moves again');
  const moved = git(w.repo, 'rev-parse', 'HEAD').trim();
  assert.equal((await commitEffect(w.jobs, locks, w.job, w.worktree, { ...input, targetCommit: moved })).kind, 'conflict');
  git(w.worktree, 'rebase', '--abort');
  assert.deepEqual((await preparations()).at(-1), ['rebase', 'failed', null, ['README.md'], 1]);
  assert.equal((await preparations()).length, 3);
});

test('handOver: one result per attempt, under the supplied id or one opened at entry; a refusal for the user is needs_human handover refused; a completed hand-over passes', async () => {
  const w = await world('delivery-handover');
  const workspace = await resolveWorkspace('app', w.env.config);
  const content = mrMessage(mrText());
  // The user's checkout has an edit: checkout_dirty, the job as it was.
  await writeFile(join(w.repo, 'README.md'), 'an edit of the user\n');
  const supplied = openAttempt();
  const refused = await handoverEffect(w.handover, w.job, workspace, content, supplied);
  assert.deepEqual([refused.ok, !refused.ok && refused.error.code], [false, 'checkout_dirty']);
  assert.deepEqual((await delivered(w.jobs, 'job')).map((result) => [result.step, result.attempt, result.status, result.reason]), [['handover', supplied.id, 'needs_human', 'handover refused']]);
  git(w.repo, 'checkout', '-q', '--', 'README.md');
  const done = await w.handover.handOver(w.job, workspace, content);
  assert.equal(done.ok, true);
  const results = await delivered(w.jobs, 'job');
  assert.equal(results.length, 2);
  const own = results.find((result) => result.attempt !== supplied.id)!;
  assert.deepEqual([own.step, own.status, own.reason, own.iteration], ['handover', 'pass', null, 1]);
});

test('push: approve and combined create record nothing for each refusal before the send (origin, state, runner, branch, MR text, host, token, text missing) nor for a host-only create; a protected push is refused for the user; a supplied attempt is the one recorded', async () => {
  const w = await world('delivery-push');
  const attempt = openAttempt();
  const approve = (job: Job = w.job): Promise<unknown> => pushEffect(w.mr, job, { kind: 'approve', asIs: false }, attempt);
  const create = (job: Job = w.job): Promise<unknown> => pushEffect(w.mr, job, { kind: 'create_mr' }, attempt);
  // Another job of the same ticket, or another iteration: invalid_state.
  assert.equal(await refusal(approve({ ...w.job, created_at: '2026-11-05T10:00:00.000Z' })), 'invalid_state');
  assert.equal(await refusal(create({ ...w.job, iteration: 2 })), 'invalid_state');
  // A state approve does not take.
  await w.jobs.write({ ...w.job, state: 'awaiting_review' });
  assert.equal(await refusal(approve()), 'invalid_state');
  await w.jobs.write(w.job);
  // Queued work for the runner: runner_active.
  await enqueue(w.jobs.dir('app', 'T-1'), { kind: 'say', message: 'one more thing' });
  assert.equal(await refusal(approve()), 'runner_active');
  assert.equal(await refusal(create()), 'runner_active');
  await rm(join(w.jobs.dir('app', 'T-1'), 'queue'), { recursive: true, force: true });
  // A tip edited by hand, and an MR text that is not the prepared commit's.
  await writeFile(join(w.worktree, 'extra.txt'), 'extra\n');
  git(w.worktree, 'add', 'extra.txt');
  git(w.worktree, 'commit', '-q', '-m', 'by hand');
  assert.equal(await refusal(approve()), 'branch_changed');
  git(w.worktree, 'reset', '-q', '--hard', w.prepared);
  await w.jobs.writeMrText('app', 'T-1', `${TITLE}\n\n## What\nOnly this.\n`);
  assert.equal(await refusal(approve()), 'mr_text_invalid');
  await w.jobs.writeMrText('app', 'T-1', mrText());
  // Combined create: a host the factory cannot open merge requests on, a missing token.
  assert.match(await refusal(create()), /^mr_/);
  git(w.repo, 'remote', 'set-url', 'origin', 'https://github.com/acme/app.git');
  git(w.repo, 'remote', 'set-url', '--push', 'origin', w.origin);
  assert.equal(await refusal(create()), 'mr_token_missing');
  assert.deepEqual(await pushes(w.jobs), []);
  assert.equal(git(w.origin, 'branch', '--list', BRANCH), '');

  // With the host: no MR text, then a host-only create of a pushed job, records no push.
  const fake = await startFakeForge('github', 'acme/app');
  try {
    const hosted = await world('delivery-push-host', {}, { githubToken: TOKEN, githubApi: fake.url });
    git(hosted.repo, 'remote', 'set-url', 'origin', 'https://github.com/acme/app.git');
    git(hosted.repo, 'remote', 'set-url', '--push', 'origin', hosted.origin);
    await rm(join(hosted.jobs.dir('app', 'T-1'), 'mr.md'), { force: true });
    assert.equal(await refusal(pushEffect(hosted.mr, hosted.job, { kind: 'create_mr' }, attempt)), 'mr_text_missing');
    await hosted.jobs.writeMrText('app', 'T-1', mrText());
    await hosted.jobs.write({ ...hosted.job, state: 'pushed', worktree: null });
    const opened = await pushEffect(hosted.mr, { ...hosted.job, state: 'pushed' }, { kind: 'create_mr' }, attempt);
    assert.equal(opened.mr?.number, 1);
    assert.deepEqual(await pushes(hosted.jobs), []);
  } finally {
    await fake.close();
  }

  // A protected branch: the push is refused for the user, one needs_human result.
  const guarded = await world('delivery-push-protected', { base: BRANCH });
  const protectedOutcome = await pushEffect(guarded.mr, guarded.job, { kind: 'approve', asIs: false }, attempt);
  assert.deepEqual([protectedOutcome.state, protectedOutcome.error?.code], ['needs_human', 'mr_push_protected']);
  assert.deepEqual((await pushes(guarded.jobs)).map((result) => [result.attempt, result.status, result.reason]), [[attempt.id, 'needs_human', 'push refused']]);

  // The send: one pass under the supplied attempt, the job pushed.
  const sent = await approve();
  assert.equal((sent as { state: string }).state, 'pushed');
  assert.deepEqual((await pushes(w.jobs)).map((result) => [result.attempt, result.status, result.reason, result.iteration]), [[attempt.id, 'pass', null, 1]]);
});

test('push of a workflow claim: approve and combined create without the request\'s approval, or with a stale run or commit, are refused under the lock before any send (push_approval_required); the exact run and commit push it; a tip as it is needs its own commit', async () => {
  // On a host the factory opens merge requests on, so the combined create gets as far as its push.
  const fake = await startFakeForge('github', 'acme/app');
  after(() => fake.close());
  const w = await world('delivery-push-approval', { engine: 'workflow' } as Partial<Job>, { githubToken: TOKEN, githubApi: fake.url });
  git(w.repo, 'remote', 'set-url', 'origin', 'https://github.com/acme/app.git');
  git(w.repo, 'remote', 'set-url', '--push', 'origin', w.origin);
  // The job's frozen workflow (no push step of its own: the push goes the classic way, its approval checked).
  const template = { schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null }, bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { think: { executor: 'claude', handler: 'think' } } }, flow: { id: 'root', kind: 'sequential', children: [{ id: 'a', executor: 'claude', action: 'think' }] } };
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow: buildWorkflow('mini', JSON.stringify(template)).workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
  await writeWorkflowSnapshot(w.jobs.dir('app', 'T-1'), Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
  // Its checkpoint (the run's recovery data), written as its runner writes it.
  const taken = await tryLock(lockPath(w.jobs.dir('app', 'T-1')));
  assert.ok('held' in taken);
  try {
    const store = await checkpointStore({ store: { jobs: w.jobs }, settings: { config: w.config } } as unknown as WorkflowPorts, w.job);
    await store.initialize({ stepId: 'a', attempt: null, iterations: 1, edgeUses: {} }, { facts: {}, results: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, now: 0, edgeCapSettings: {} });
  } finally {
    await taken.held.release();
  }
  const attempt = openAttempt();
  const run = w.job.created_at;
  const cases: Array<[string, { run: string; oid: string } | undefined]> = [
    ['none', undefined], ['a stale run', { run: '2026-11-05T10:00:00.000Z', oid: w.prepared }], ['a stale commit', { run, oid: w.target }],
  ];
  for (const [name, approval] of cases) {
    assert.equal(await refusal(pushEffect(w.mr, w.job, { kind: 'approve', asIs: false }, attempt, approval)), 'push_approval_required', `approve: ${name}`);
    assert.equal(await refusal(w.mr.createMergeRequest('app', 'T-1', undefined, undefined, approval)), 'push_approval_required', `create: ${name}`);
  }
  // A tip edited by hand, pushed as it is, approved for the prepared commit: refused; the tip itself: allowed past the check.
  await writeFile(join(w.worktree, 'extra.txt'), 'extra\n');
  git(w.worktree, 'add', 'extra.txt');
  git(w.worktree, 'commit', '-q', '-m', 'by hand');
  const tip = git(w.worktree, 'rev-parse', 'HEAD').trim();
  assert.equal(await refusal(w.mr.approve('app', 'T-1', true, undefined, { run, oid: w.prepared })), 'push_approval_required', 'as-is with the prepared commit');
  git(w.worktree, 'reset', '-q', '--hard', w.prepared);
  assert.deepEqual(await pushes(w.jobs), [], 'nothing sent, nothing recorded');
  assert.equal(git(w.origin, 'branch', '--list', BRANCH), '');
  assert.notEqual(tip, w.prepared);
  // The run and the exact commit: pushed.
  const sent = await pushEffect(w.mr, w.job, { kind: 'approve', asIs: false }, attempt, { run, oid: w.prepared });
  assert.equal(sent.state, 'pushed');
});

test('push of a workflow claim whose workflow binds a push builtin, held at that step: no approval, a stale run or a stale commit is push_approval_required under the lock before any send, never builtin_unavailable; the exact run and commit push it', async () => {
  const fake = await startFakeForge('github', 'acme/app');
  after(() => fake.close());
  const w = await world('delivery-push-builtin-approval', { engine: 'workflow' } as Partial<Job>, { githubToken: TOKEN, githubApi: fake.url });
  git(w.repo, 'remote', 'set-url', 'origin', 'https://github.com/acme/app.git');
  git(w.repo, 'remote', 'set-url', '--push', 'origin', w.origin);
  // The job's frozen workflow: a push step run by the builtin push handler, the cursor on it.
  const template = {
    schema_version: 1, id: 'pusher', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' }, builtin: { kind: 'builtin', handler: 'builtin' } }, actions: { think: { executor: 'claude', handler: 'think' }, push: { executor: 'builtin', handler: 'push' } } },
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'a', executor: 'claude', action: 'think' }, { id: 'p', executor: 'builtin', action: 'push' }] },
  };
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'pusher', workflow: buildWorkflow('pusher', JSON.stringify(template)).workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
  await writeWorkflowSnapshot(w.jobs.dir('app', 'T-1'), Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
  const taken = await tryLock(lockPath(w.jobs.dir('app', 'T-1')));
  assert.ok('held' in taken);
  try {
    const store = await checkpointStore({ store: { jobs: w.jobs }, settings: { config: w.config } } as unknown as WorkflowPorts, w.job);
    await store.initialize({ stepId: 'p', attempt: null, iterations: 1, edgeUses: {} }, { facts: {}, results: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, now: 0, edgeCapSettings: {} });
  } finally {
    await taken.held.release();
  }
  const attempt = openAttempt();
  const run = w.job.created_at;
  // The push is the workflow's guarded builtin here, not the classic way: unbound, it is refused.
  const ports = { store: { jobs: w.jobs }, settings: { config: w.config } } as unknown as WorkflowPorts;
  const unbound = await runLiveBuiltin(ports, w.job, 'push', {}, { request: { kind: 'approve', asIs: false }, attempt, approval: { run, oid: w.prepared } });
  assert.deepEqual(unbound.kind === 'refused' ? unbound.refusal.reason : unbound.kind, 'capability_missing');
  const cases: Array<[string, { run: string; oid: string } | undefined]> = [
    ['none', undefined], ['a stale run', { run: '2026-11-05T10:00:00.000Z', oid: w.prepared }], ['a stale commit', { run, oid: w.target }],
    // The 12-digit prefix the page shows, and the commit in upper case: never the commit sent.
    ['a short commit', { run, oid: w.prepared.slice(0, 12) }], ['an uppercase commit', { run, oid: w.prepared.toUpperCase() }],
  ];
  for (const [name, approval] of cases) {
    assert.equal(await refusal(pushEffect(w.mr, w.job, { kind: 'approve', asIs: false }, attempt, approval)), 'push_approval_required', `approve: ${name}`);
    assert.equal(await refusal(w.mr.approve('app', 'T-1', false, undefined, approval)), 'push_approval_required', `sf approve: ${name}`);
    assert.equal(await refusal(w.mr.approve('app', 'T-1', true, undefined, approval)), 'push_approval_required', `sf approve --as-is: ${name}`);
    assert.equal(await refusal(w.mr.createMergeRequest('app', 'T-1', undefined, undefined, approval)), 'push_approval_required', `create: ${name}`);
  }
  // The refusal names the commit the push would send: the prepared one, or for a push as it is the branch's
  // tip (here a commit made by hand), compared before the push builtin: a stale full OID is refused too.
  await writeFile(join(w.worktree, 'extra.txt'), 'extra\n');
  git(w.worktree, 'add', 'extra.txt');
  git(w.worktree, 'commit', '-q', '-m', 'by hand');
  const tip = git(w.worktree, 'rev-parse', 'HEAD').trim();
  // The Merge request screen is told the commit a push as it is would send (the tip), to show and approve it.
  assert.equal((await w.mr.mergeRequestView('app', 'T-1'))?.push_commit, tip);
  const named = async (asIs: boolean, approval?: { run: string; oid: string }): Promise<string> => w.mr.approve('app', 'T-1', asIs, undefined, approval).then(() => '', (error: Error) => error.message);
  assert.match(await named(false), new RegExp(`sf approve --commit ${w.prepared}\\)`));
  assert.match(await named(true), new RegExp(`sf approve --commit ${tip}\\)`));
  assert.match(await named(true, { run, oid: w.prepared }), new RegExp(`it would send ${tip} `), 'a push as it is approved for the prepared commit');
  // With recovery data that does not verify the push builtin would refuse (builtin_unavailable): a stale
  // full OID is still push_approval_required, the exact tip gets as far as the builtin's refusal.
  const snapshotFile = join(w.jobs.dir('app', 'T-1'), 'workflow.snapshot.json');
  const kept = await readFile(snapshotFile);
  await writeFile(snapshotFile, '{}\n');
  assert.equal(await refusal(w.mr.approve('app', 'T-1', true, undefined, { run, oid: w.prepared })), 'push_approval_required', 'stale OID, builtin refusing');
  assert.equal(await refusal(w.mr.createMergeRequest('app', 'T-1', undefined, undefined, { run, oid: w.target })), 'push_approval_required', 'stale OID on create, builtin refusing');
  assert.equal(await refusal(w.mr.approve('app', 'T-1', true, undefined, { run, oid: tip })), 'builtin_unavailable', 'the exact tip reaches the builtin');
  await writeFile(snapshotFile, kept);
  git(w.worktree, 'reset', '-q', '--hard', w.prepared);
  assert.deepEqual(await pushes(w.jobs), [], 'nothing sent, nothing recorded');
  assert.equal(git(w.origin, 'branch', '--list', BRANCH), '');
  assert.equal((await w.jobs.read('app', 'T-1'))?.state, w.job.state, 'the job unchanged');
  // The run and the exact commit: pushed through the push builtin.
  const sent = await pushEffect(w.mr, w.job, { kind: 'approve', asIs: false }, attempt, { run, oid: w.prepared });
  assert.equal(sent.state, 'pushed');
  assert.notEqual(git(w.origin, 'branch', '--list', BRANCH), '');
});

test('push: on approve and on combined create alike, the builds-on, origin, state, branch, MR text, guard, continuation and host-changed refusals record nothing', async () => {
  const attempt = openAttempt();
  const both = async (w: World, job: Job): Promise<[string, string]> => [
    await refusal(pushEffect(w.mr, job, { kind: 'approve', asIs: false }, attempt)),
    await refusal(pushEffect(w.mr, job, { kind: 'create_mr' }, attempt)),
  ];
  // Builds on a ticket not merged yet; then merged, but the change still sits on its prepared commit.
  const parts = await world('delivery-refuse-buildson', { builds_on: 'T-0' });
  assert.deepEqual(await both(parts, parts.job), ['builds_on_not_merged', 'builds_on_not_merged']);
  await parts.jobs.write(baseJob({ ticket: 'T-0', branch: 'T-0-base', state: 'pushed', mr: { host: 'github', number: 9, url: 'https://github.com/acme/app/pull/9', state: 'merged' } }));
  const onPart = { ...parts.job, builds_on_commit: 'c'.repeat(40) };
  await parts.jobs.write(onPart);
  assert.deepEqual(await both(parts, onPart), ['builds_on_not_moved', 'builds_on_not_moved']);
  assert.deepEqual(await pushes(parts.jobs), []);

  const fake = await startFakeForge('github', 'acme/app');
  const configDir = process.env.SF_CONFIG_DIR;
  try {
    const w = await world('delivery-refuse-host', {}, { githubToken: TOKEN, githubApi: fake.url });
    git(w.repo, 'remote', 'set-url', 'origin', 'https://github.com/acme/app.git');
    git(w.repo, 'remote', 'set-url', '--push', 'origin', w.origin);
    // Another job of the ticket, another iteration, a state the push does not take.
    assert.deepEqual(await both(w, { ...w.job, created_at: '2026-11-05T10:00:00.000Z' }), ['invalid_state', 'invalid_state']);
    assert.deepEqual(await both(w, { ...w.job, iteration: 2 }), ['invalid_state', 'invalid_state']);
    await w.jobs.write({ ...w.job, state: 'awaiting_review' });
    assert.deepEqual(await both(w, w.job), ['invalid_state', 'invalid_state']);
    await w.jobs.write(w.job);
    // The branch gone, a tip edited by hand, an MR text that is not the prepared commit's.
    git(w.worktree, 'branch', '-q', '-m', BRANCH, 'renamed');
    assert.deepEqual(await both(w, w.job), ['branch_missing', 'branch_missing']);
    git(w.worktree, 'branch', '-q', '-m', 'renamed', BRANCH);
    await writeFile(join(w.worktree, 'extra.txt'), 'extra\n');
    git(w.worktree, 'add', 'extra.txt');
    git(w.worktree, 'commit', '-q', '-m', 'by hand');
    assert.deepEqual(await both(w, w.job), ['branch_changed', 'branch_changed']);
    git(w.worktree, 'reset', '-q', '--hard', w.prepared);
    await w.jobs.writeMrText('app', 'T-1', `${TITLE}\n\n## What\nOnly this.\n`);
    assert.deepEqual(await both(w, w.job), ['mr_text_invalid', 'mr_text_invalid']);
    await w.jobs.writeMrText('app', 'T-1', mrText());
    // A guarded workspace whose change names another workspace ("world", in the README's new line).
    process.env.SF_CONFIG_DIR = w.env.config;
    await saveRegistry({ workspaces: { app: { read_checkout: w.repo, work_checkout: w.repo, guard: true }, world: { read_checkout: w.repo, work_checkout: w.repo } } }, w.env.config);
    assert.deepEqual(await both(w, w.job), ['guard_hit', 'guard_hit']);
    await saveRegistry({ workspaces: { app: { read_checkout: w.repo, work_checkout: w.repo } } }, w.env.config);
    // A continuing job whose merge request is not open on the host.
    const continuing = { ...w.job, continues: 'T-0-earlier' };
    await w.jobs.write(continuing);
    assert.deepEqual(await both(w, continuing), ['continues_no_open_mr', 'continues_no_open_mr']);
    // Its merge request recorded on another host than the origin is now on.
    const moved = { ...continuing, mr: { host: 'gitlab' as const, number: 3, url: 'https://gitlab.example/acme/app/-/merge_requests/3', state: 'open' as const } };
    await w.jobs.write(moved);
    assert.deepEqual(await both(w, moved), ['mr_host_changed', 'mr_host_changed']);
    assert.deepEqual(await pushes(w.jobs), []);
    assert.equal(git(w.origin, 'branch', '--list', BRANCH), '');
  } finally {
    if (configDir === undefined) {
      delete process.env.SF_CONFIG_DIR;
    } else {
      process.env.SF_CONFIG_DIR = configDir;
    }
    await fake.close();
  }
});

test('stop(): a pending MR text draft is settled as a human stop under the operation lock, after the operation holding it, and before its session closes', async () => {
  const env = await newEnv('delivery-stop');
  const config = configOf(env);
  const core = new Core(config, (workspace) => resolveWorkspace(workspace, env.config), () => {}, '', { launch: runnerLauncher(processEnv(env)) });
  const order: string[] = [];
  const session = { close: async () => void order.push('close'), busy: false } as unknown as ImplementerSession;
  core.live.set('app/T-1', { workspace: { name: 'app' } as Workspace, session, cwd: env.state });
  const unused = (): never => {
    throw new Error('not reached in this test');
  };
  const peers = {
    handover: {}, start: {}, turns: {},
    mr: {
      cancelMrText: async (workspace: string, ticket: string) => void order.push(`cancel ${workspace}/${ticket}`),
      // No screenshot judgement runs here: its cancellation and drain are no-ops.
      judgements: { cancelJudgement: () => undefined, cancelJudgements: () => undefined, drainJudgements: async () => undefined },
    },
    reviews: { stopLastReviews: async () => void order.push('last reviews') },
  } as unknown as ConstructorParameters<typeof ControlPart>[6];
  const control = new ControlPart(core, core, core, core, core, core, peers);
  // An operation holds the lock: the cancellation waits for it, and the session waits for both.
  let release = unused as () => void;
  const busy = core.locked(() => new Promise<void>((resolve) => {
    release = () => {
      order.push('operation ends');
      resolve();
    };
  }));
  const stopped = control.stop();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(order, ['last reviews']);
  release();
  await busy;
  await stopped;
  assert.deepEqual(order, ['last reviews', 'operation ends', 'cancel app/T-1', 'close']);
  assert.equal(core.live.size, 0);
});

test('a live runner owning the job: approve is refused with runner_active and records nothing; recover() leaves its job alone, and without an owner stops the MR preparation (mr_serve_restarted) with no probe, no delivery result and no checkpoint', async () => {
  const w = await world('delivery-owner');
  const jobDir = w.jobs.dir('app', 'T-1');
  const lock = await tryLock(lockPath(jobDir));
  assert.ok('held' in lock);
  try {
    assert.equal(await refusal(w.mr.approve('app', 'T-1')), 'runner_active');
    await w.jobs.write({ ...w.job, state: 'preparing_mr', prepared_commit: null });
    const execution = new Execution(w.config, (workspace) => resolveWorkspace(workspace, w.env.config), () => {}, '', { launch: runnerLauncher(processEnv(w.env)) });
    await execution.recover({ startRunners: false });
    assert.equal((await w.jobs.read('app', 'T-1'))!.state, 'preparing_mr');
    await lock.held.release();
    await execution.recover({ startRunners: false });
    const stopped = (await w.jobs.read('app', 'T-1'))!;
    assert.deepEqual([stopped.state, stopped.error?.code], ['needs_human', 'mr_serve_restarted']);
  } finally {
    if ('held' in lock) {
      await lock.held.release();
    }
  }
  assert.deepEqual(await delivered(w.jobs), []);
  assert.equal((await readdir(jobDir)).includes(CHECKPOINT_FILE), false);
});
