// End-to-end tests of the unified review results with the real sf serve and the fake Claude (its
// --json-schema runs are the Claude reviews, the last reviews and the Task checks, in order): a
// failed review and its retry on the same iteration are two results while review.json is rewritten;
// the last review's first, failed session and its second are two; two checks of the same Task
// version (sf check-task) are two beside the one rewritten record; sf serve's automatic check (its
// Codex part too), its follow-up and a manual check one each, a cancelled one none; an aborted review leaves none,
// and no round capture; a review completing after a Reset leaves nothing in the new job; each record names its
// attempt and each round's capture its own, earlier attempts unchanged; a taken name is never replaced;
// joint rounds with the gate and the simplification pass's offer each give theirs, and its Skip,
// which rewrites simplify.json, none; and a sidecar that cannot be written (its directory a symbolic link) leaves the classic files
// and verdicts as they are without it, and stops the run, which needs the step's result. A Task check's result keeps its Claude session's
// tokens and USD (its Codex part tokens only): a manual check's ordinary failure (an invalid output, a
// stream that fails after its result) beside its record and text; an automatic check cancelled after
// its result, a classic write that throws and a checkout not removed, each a fail with its reason and
// no findings; none for a cancel before the session launched, an early failure's too (sf check-task
// still stores its record); a cancel while the checkout is removed, a cancelled one; and sf serve's
// shutdown waits for the checks under way, one still in its setup too, logging a gap for one past its limit.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rename, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { gapLine } from '../src/decision-records.js';
import { jobReviewResults, publishFresh, publishOnce, resultGapLine } from '../src/review-result-store.js';
import type { ReviewRoundInputV1 } from '../src/workflow-review-input.js';
import { parseResult, type ReviewResult } from '../src/review-results.js';
import { type CheckRecord, CheckStore, checkSettings, commitCheck, drainCheckAttempts, recordVerdict, runTaskCheck, TaskChecks } from '../src/task-check.js';
import { removedAfter } from '../src/task-check-attempt.js';
import { writeTask } from '../src/task-file.js';
import { call, codexScript, type Env, fakeCodex, git, newEnv, newRepo, processEnv, putTask, reviewScript, runCli, script, serve, stop, waitFor, wholeFlow } from './support/harness.js';

wholeFlow();

const ENV = { SF_REVIEW: 'on', SF_GATE: 'off', SF_SIMPLIFY: 'off' };
const CLEAN = { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] };
const ANSWER = { summary: 'One naming question.', comments: [{ path: './README.md', line: 1, text: 'Say which reader.', kind: 'question' }] };
const READY = { paraphrase: 'The Task greets the reader in the README.', findings: [], files: [{ path: 'README.md', action: 'modify' }], verdict: 'ready' };
const GAP = /review results: app\/[A-Z]-\d: [a-z_]+: an attempt's result could not be recorded; the classic outcome stands/;
// The counters of a measured check session, as the SDK's usage and modelUsage give them, and the
// tokens a result keeps of them (input with the cache reads and writes; the reads again as cached_input).
const USAGE = { input_tokens: 200, output_tokens: 40, cache_read_input_tokens: 1000, cache_creation_input_tokens: 100 };
const TOKENS = { input: 1300, cached_input: 1000, output: 40 };
const MODEL_USAGE = { 'fake-checker': { inputTokens: 50, outputTokens: 20, cacheReadInputTokens: 500, cacheCreationInputTokens: 30, costUSD: 0.02 } };
const MODEL_TOKENS = { input: 580, cached_input: 500, output: 20 };

function mrText(ticket: string): string {
  return [
    `feat(${ticket}): Greet the reader`, '',
    '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
    '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
  ].join('\n');
}

// The turns of a job whose first iteration is clean, then its MR text turn.
const cleanTurns = (ticket: string): unknown[] => [
  { write: { 'README.md': 'hello reader\n' }, text: 'Report of iteration 1' },
  { write: { [`.software-factory/${ticket}.mr.md`]: mrText(ticket) }, text: 'prepared' },
];

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch { // missing: the test waits on
    return false;
  }
}

async function until(check: () => Promise<boolean>, what: string, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const store = (env: Env): JobStore => new JobStore(env.state);

// The review round captures of an iteration's directory, oldest first.
async function roundsIn(dir: string): Promise<ReviewRoundInputV1[]> {
  const names = (await readdir(dir)).filter((name) => /^review-round-.+\.json$/.test(name)).sort();
  return Promise.all(names.map(async (name) => JSON.parse(await readFile(join(dir, name), 'utf8')) as ReviewRoundInputV1));
}

// The results of a directory with the given stem, parsed, in attempt order; every one must parse.
async function resultsIn(dir: string, stem: string): Promise<ReviewResult[]> {
  const names = (await readdir(dir)).filter((name) => name.startsWith(`${stem}.result-`) && name.endsWith('.json')).sort();
  const results: ReviewResult[] = [];
  for (const name of names) {
    const result = parseResult(JSON.parse(await readFile(join(dir, name), 'utf8')));
    assert.ok(result !== undefined, `${name} does not parse`);
    assert.equal(name, `${stem}.result-${result.attempt}.json`);
    results.push(result);
  }
  return results;
}

test('a failed Claude review and its retry on the same iteration are two results; review.json is rewritten, the first result stays', async () => {
  const env = await newEnv('results-retry', ENV);
  const repo = await newRepo(env, 'results-retry-repo', false);
  await putTask(env, repo, 'R-1', 'Greet the reader');
  await script(env, cleanTurns('R-1'));
  await reviewScript(env, [{ noOutput: true }, { output: CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'R-1' });
    assert.equal((await waitFor(served, 'R-1', 'needs_human', 1)).error.code, 'review_failed');
    const dir = store(env).iterationDir('app', 'R-1', 1);
    assert.deepEqual((await resultsIn(dir, 'review')).map((result) => result.status), ['fail']);
    const failedRecord = await store(env).readReview('app', 'R-1', 1);
    const failedPath = failedRecord?.result_attempt?.path;
    const failedBytes = await readFile(join(store(env).dir('app', 'R-1'), failedPath!));
    const retried = await runCli(env, ['review', 'app', 'R-1']);
    assert.equal(retried.code, 0, retried.stderr);
    await waitFor(served, 'R-1', 'ready_for_human_review', 1);
    const results = await resultsIn(dir, 'review');
    assert.deepEqual(results.map((result) => [result.step, result.iteration, result.status]), [['claude_review', 1, 'fail'], ['claude_review', 1, 'pass']]);
    assert.notEqual(results[0]!.attempt, results[1]!.attempt);
    // Immutable history: the failed record named the first attempt, the rewritten one names the
    // second; each round's capture names its own; the first attempt's file is as it was.
    assert.equal(failedPath, `iterations/001/review.result-${results[0]!.attempt}.json`);
    assert.equal((await store(env).readReview('app', 'R-1', 1))?.result_attempt?.path, `iterations/001/review.result-${results[1]!.attempt}.json`);
    const rounds = await roundsIn(dir);
    assert.deepEqual(rounds.map((round) => [round.classic.kind, round.classic.code, round.children.claude_review.result_attempt?.id, round.children.claude_review.status]), [
      ['stop', 'review_failed', results[0]!.attempt, 'fail'], ['clean', null, results[1]!.attempt, 'pass'],
    ]);
    assert.deepEqual(await readFile(join(store(env).dir('app', 'R-1'), failedPath!)), failedBytes);
    // The attempt's own measurements: its reported model, the clean session's cost, the round's role (no gate: only).
    assert.deepEqual([results[1]!.metrics.model_version, results[1]!.metrics.cost_usd, results[1]!.metrics.role, results[1]!.metrics.tokens], ['fake-model', 0.0456, 'only', null]);
    assert.equal(results[0]!.metrics.cost_usd, null);
    assert.equal(JSON.stringify(results[0]).includes('error'), false);
    // The classic record is the retry's verdict alone.
    const review = await store(env).readReview('app', 'R-1', 1);
    assert.ok(review !== undefined && 'verdict' in review && review.verdict === 'clean');
    // The page reads the same two, then the tests step's own.
    const job = (await store(env).read('app', 'R-1'))!;
    const [tests] = await resultsIn(store(env).dir('app', 'R-1'), 'tests-1');
    assert.deepEqual((await jobReviewResults(store(env), job)).map((result) => [result.step, result.attempt]), [...results.map((result) => ['claude_review', result.attempt]), ['tests', tests!.attempt]]);
  } finally {
    await stop(served);
  }
});

test('the last review: its first session, failed, and the second are two results, fail then pass with the comment as advice', async () => {
  const env = await newEnv('results-last-review', ENV);
  const repo = await newRepo(env, 'results-last-review-repo', false);
  const skill = join(env.home, 'team-review');
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, 'SKILL.md'), '---\nname: team-review\ndescription: How the team reads a change.\n---\n# Team review\n\nRead every changed line.\n');
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed', last_review_skill: skill } } }, env.config);
  await putTask(env, repo, 'L-1', 'Greet the reader');
  await script(env, cleanTurns('L-1'));
  await reviewScript(env, [{ output: CLEAN }, { noOutput: true }, { output: ANSWER }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-1' });
    await waitFor(served, 'L-1', 'ready_for_human_review', 1);
    const dir = store(env).iterationDir('app', 'L-1', 1);
    const results = await resultsIn(dir, 'last-review');
    assert.deepEqual(results.map((result) => [result.step, result.iteration, result.status, result.metrics.role]), [['last_review', 1, 'fail', 'advisory'], ['last_review', 1, 'pass', 'advisory']]);
    assert.deepEqual(results[1]!.findings, [{ severity: 'advice', path: './README.md', line: 1, text: '[question] Say which reader.', source: 'last_review' }]);
    assert.ok(results[0]!.attempt < results[1]!.attempt);
    // The classic record is the last session's.
    const record = JSON.parse(await readFile(join(dir, 'last-review.json'), 'utf8')) as { comments?: unknown[] };
    assert.equal(record.comments?.length, 1);
    assert.deepEqual((await resultsIn(dir, 'review')).map((result) => result.status), ['pass']);
  } finally {
    await stop(served);
  }
});

test('a finding keeps the reviewer\'s text as the classic file does: a review item quoting a Patch line or the Task\'s prose, and a Task check finding quoting the Task, are stored as written', async () => {
  const env = await newEnv('results-quote', ENV);
  const repo = await newRepo(env, 'results-quote-repo', false);
  const prose = 'Every greeting names the reader by the name their account holds today.';
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, 'E-1', `---\nticket: E-1\ntitle: Greet the reader\nbase: main\n---\n\n# E-1: Greet the reader\n\n${prose}\n`, store(env));
  await script(env, [
    { write: { 'README.md': 'const greeting = welcomeTheReader(name, options);\n' }, text: 'Report of iteration 1' },
    { write: { '.software-factory/E-1.mr.md': mrText('E-1') }, text: 'prepared' },
  ]);
  const items = [
    { path: 'README.md:1', problem: 'The line const greeting = welcomeTheReader(name, options); reads oddly.', expected: 'Keep it.', severity: 'nit' },
    { path: 'README.md', problem: 'It says greeting names the reader by the name their account holds.', expected: 'Keep it.', severity: 'nit' },
    { path: 'README.md', problem: 'Say hello first.', expected: 'A greeting.', severity: 'nit' },
  ];
  const finding = (problem: string) => ({ kind: 'missing', severity: 'major', where: 'Goal', problem, expected: 'Say which.' });
  await reviewScript(env, [
    { output: { ...CLEAN, items } },
    { output: { ...READY, findings: [finding('Names the reader by the name their account holds, but which account?'), finding('Which reader?')], verdict: 'not_ready' } },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'E-1' });
    await waitFor(served, 'E-1', 'ready_for_human_review', 1);
    const iteration = store(env).iterationDir('app', 'E-1', 1);
    const [review] = await resultsIn(iteration, 'review');
    assert.deepEqual(review!.findings.map((found) => [found.path, found.line, found.text]), items.map((item) => [item.path.replace(/:1$/, ''), item.path.endsWith(':1') ? 1 : null, `${item.problem} Expected: ${item.expected}`]));
    // The same words as review.json keeps them.
    const classic = JSON.parse(await readFile(join(iteration, 'review.json'), 'utf8')) as { items: Array<{ problem: string }> };
    assert.deepEqual(classic.items.map((item) => item.problem), items.map((item) => item.problem));
  } finally {
    await stop(served);
  }
  const checked = await runCli(env, ['check-task', 'app', 'E-1']);
  assert.equal(checked.code, 0, checked.stderr);
  const dir = join(env.state, 'checks', 'app', 'E-1');
  const stem = (await readdir(dir)).find((name) => /^[0-9a-f]{16}\.json$/.test(name))!.replace(/\.json$/, '');
  const [check] = await resultsIn(dir, stem);
  assert.deepEqual(check!.findings.map((found) => found.text), [
    '[missing] Goal: Names the reader by the name their account holds, but which account? Expected: Say which.', '[missing] Goal: Which reader? Expected: Say which.',
  ]);
});

test('an aborted Claude review leaves no result', async () => {
  const env = await newEnv('results-abort', ENV);
  const repo = await newRepo(env, 'results-abort-repo', false);
  await putTask(env, repo, 'A-1', 'Greet the reader');
  await script(env, cleanTurns('A-1'));
  await reviewScript(env, [{ output: CLEAN, startFile: 'rv-started', waitFile: 'rv' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'A-1' });
    await until(() => exists(join(env.home, 'rv-started')), 'the review to start');
    const aborted = await runCli(env, ['abort', 'app', 'A-1']);
    assert.equal(aborted.code, 0, aborted.stdout + aborted.stderr);
    await waitFor(served, 'A-1', 'aborted');
    await writeFile(join(env.home, 'rv'), '');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.deepEqual(await resultsIn(store(env).iterationDir('app', 'A-1', 1), 'review'), []);
    // No round was captured: the cancelled round never applied.
    assert.deepEqual(await roundsIn(store(env).iterationDir('app', 'A-1', 1)), []);
  } finally {
    await stop(served);
  }
});

test('a review that completes after a Reset of its job leaves nothing in the new job: the new round names only its own attempt', async () => {
  const env = await newEnv('results-reset', ENV);
  const repo = await newRepo(env, 'results-reset-repo', false);
  await putTask(env, repo, 'Z-1', 'Greet the reader');
  // The old job's first turn, then the new job's two.
  await script(env, [cleanTurns('Z-1')[0], ...cleanTurns('Z-1')]);
  await reviewScript(env, [{ output: CLEAN, startFile: 'old-started', waitFile: 'old' }, { output: CLEAN, startFile: 'new-started', waitFile: 'new' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'Z-1' });
    await until(() => exists(join(env.home, 'old-started')), 'the first review to start');
    // Reset while the review runs: the job is archived, its branch kept (removed here for the new start).
    const reset = await runCli(env, ['reset', 'app', 'Z-1']);
    assert.equal(reset.code, 0, reset.stdout + reset.stderr);
    git(repo, 'branch', '-q', '-D', 'Z-1-greet-the-reader');
    await call(served, 'start', { workspace: 'app', ticket: 'Z-1' });
    await until(() => exists(join(env.home, 'new-started')), 'the new job\'s review to start');
    // The old review completes while the new job awaits its own.
    await writeFile(join(env.home, 'old'), '');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const dir = store(env).iterationDir('app', 'Z-1', 1);
    assert.deepEqual(await resultsIn(dir, 'review'), []);
    assert.equal(await store(env).readReview('app', 'Z-1', 1), undefined);
    await writeFile(join(env.home, 'new'), '');
    await waitFor(served, 'Z-1', 'ready_for_human_review', 1);
    const results = await resultsIn(dir, 'review');
    assert.equal(results.length, 1);
    const rounds = await roundsIn(dir);
    assert.deepEqual(rounds.map((round) => [round.job_created_at, round.children.claude_review.result_attempt?.id]), [[(await store(env).read('app', 'Z-1'))!.created_at, results[0]!.attempt]]);
  } finally {
    await stop(served);
  }
});

test('a taken name is never replaced: a write tries a fresh id up to three times, then fails with EEXIST, leaving no temp file; of two writes racing for one name exactly one wins', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sf-results-collision-'));
  await writeFile(join(dir, 'taken.json'), 'first\n');
  let tries = 0;
  const won = await publishFresh(dir, '2026-12-01T10:00:00.000Z', (id) => (tries++ === 0 ? 'taken.json' : `round-${id}.json`), (id) => ({ id }));
  assert.equal(tries, 2);
  assert.equal(won.path, join(dir, `round-${won.id}.json`));
  assert.match(won.id, /^20261201T100000000Z-[0-9a-f]{8}$/);
  assert.deepEqual(JSON.parse(await readFile(won.path, 'utf8')), { id: won.id });
  assert.equal((await stat(won.path)).mode & 0o777, 0o600);
  assert.equal(await readFile(join(dir, 'taken.json'), 'utf8'), 'first\n');
  let attempts = 0;
  await assert.rejects(publishFresh(dir, '2026-12-01T10:00:00.000Z', () => { attempts += 1; return 'taken.json'; }, (id) => ({ id })), { code: 'EEXIST' });
  assert.equal(attempts, 3);
  const raced = await Promise.allSettled([publishOnce(join(dir, 'race.json'), { by: 'a' }), publishOnce(join(dir, 'race.json'), { by: 'b' })]);
  const winner = raced.findIndex((settled) => settled.status === 'fulfilled');
  assert.deepEqual(raced.map((settled) => settled.status).sort(), ['fulfilled', 'rejected']);
  assert.equal((raced.find((settled) => settled.status === 'rejected') as PromiseRejectedResult).reason.code, 'EEXIST');
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'race.json'), 'utf8')), { by: winner === 0 ? 'a' : 'b' });
  assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith('.tmp')), []);
});

test('a sidecar that cannot be written changes no classic file or verdict: the same review.json and review event as a job whose result was written; the run goes no further without the step\'s result and stops at workflow_result_mismatch', async () => {
  const env = await newEnv('results-shadow-failure', ENV);
  const repo = await newRepo(env, 'results-shadow-failure-repo', false);
  await putTask(env, repo, 'S-1', 'Greet the reader');
  await putTask(env, repo, 'S-2', 'Greet the reader');
  await script(env, [...cleanTurns('S-1'), ...cleanTurns('S-2')]);
  await reviewScript(env, [{ output: CLEAN }, { output: CLEAN, startFile: 's2-started', waitFile: 's2' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'S-1' });
    await waitFor(served, 'S-1', 'ready_for_human_review', 1);
    await call(served, 'start', { workspace: 'app', ticket: 'S-2' });
    await until(() => exists(join(env.home, 's2-started')), 'the second review to start');
    // The iteration's directory becomes a link to its own copy: the classic files still go there
    // through it, the sidecar's write refuses it.
    const dir = store(env).iterationDir('app', 'S-2', 1);
    await rename(dir, `${dir}.real`);
    await symlink(`${dir}.real`, dir);
    await writeFile(join(env.home, 's2'), '');
    const { error } = await waitFor(served, 'S-2', 'needs_human', 1);
    assert.deepEqual([error.code, error.message], ['workflow_result_mismatch', 'Workflow result does not match the current attempt.']);
    // The job's runner logs the gap: one fixed line, nothing of the failure itself.
    const log = await readFile(join(store(env).dir('app', 'S-2'), 'runner.log'), 'utf8');
    assert.deepEqual(log.split('\n').filter((line) => GAP.test(line)), ['review results: app/S-2: claude_review: an attempt\'s result could not be recorded; the classic outcome stands']);
    assert.deepEqual((await readdir(`${dir}.real`)).filter((name) => name.includes('.result-')), []);
    assert.equal((await resultsIn(store(env).iterationDir('app', 'S-1', 1), 'review')).length, 1);
    // The round's capture refuses the linked directory too, and the review names no attempt: both
    // gaps are logged as the decision records' result gap; S-1's capture names its attempt.
    assert.deepEqual((await readdir(`${dir}.real`)).filter((name) => name.startsWith('review-round-')), []);
    assert.ok(log.split('\n').includes(gapLine('app', 'S-2', 'result')), log);
    assert.equal((await store(env).readReview('app', 'S-2', 1))?.result_attempt, undefined);
    const [first] = await roundsIn(store(env).iterationDir('app', 'S-1', 1));
    assert.deepEqual([first!.children.claude_review.gap, first!.children.claude_review.result_attempt], [null, (await store(env).readReview('app', 'S-1', 1))?.result_attempt]);
    // The same classic record as S-1's: review.json (but its times and its attempt's reference), and
    // the event types and the states up to the review, where S-1 goes on and S-2 stops.
    const strip = (record: unknown): unknown => ({ ...(record as Record<string, unknown>), started_at: undefined, ended_at: undefined, result_attempt: undefined });
    assert.deepEqual(strip(await store(env).readReview('app', 'S-2', 1)), strip(await store(env).readReview('app', 'S-1', 1)));
    const kinds = async (ticket: string): Promise<string[]> => (await readFile(store(env).eventsPath('app', ticket), 'utf8')).trim().split('\n')
      .map((line) => JSON.parse(line) as { type?: string; state?: { to: string } })
      .filter((event) => event.type === 'review' || event.state !== undefined).map((event) => event.state?.to ?? `review:${(event as { verdict?: string }).verdict}`);
    const written = await kinds('S-1');
    assert.deepEqual(await kinds('S-2'), [...written.slice(0, written.indexOf('review:clean') + 1), 'needs_human']);
    // The page leaves the linked directory out and still loads.
    assert.deepEqual(await jobReviewResults(store(env), (await store(env).read('app', 'S-2'))!), []);
  } finally {
    await stop(served);
  }
});

test('joint rounds with the gate and the simplification pass: one result per attempt, each with its role and measurements; the Skip adds none', async () => {
  const env = await newEnv('results-gate-simplify', { SF_REVIEW: 'on', SF_SIMPLIFY: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex });
  const repo = await newRepo(env, 'results-gate-simplify-repo', false);
  await putTask(env, repo, 'G-1', 'Greet the reader');
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' },
    { write: { 'README.md': 'hello reader\n', 'guard.txt': 'guard\nguard again\n' }, text: '| R1 | fixed | Checked now. |' },
    { write: { '.software-factory/G-1.mr.md': mrText('G-1') }, text: 'prepared' },
  ]);
  const major = { path: 'README.md:1', problem: 'It greets anyone.', expected: 'Check the reader first.', severity: 'major' };
  const suggestion = { path: 'guard.txt', what: 'The second guard.', why: 'The first one covers it.', saves_lines: 3, ledger_ids: ['R1'] };
  await reviewScript(env, [{ output: { verdict: 'fix', summary: 'Unchecked.', items: [major], accepted_sensitive: [] } }, { output: CLEAN }, { output: { summary: 'One guard too many.', suggestions: [suggestion] } }]);
  await codexScript(env, [{ output: { ...CLEAN, items: [{ path: 'README.md', problem: 'A word.', expected: 'Another.', severity: 'nit' }] } }, { output: CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'G-1' });
    assert.equal((await waitFor(served, 'G-1', 'needs_human', 2)).error.code, 'simplify_offered');
    const first = store(env).iterationDir('app', 'G-1', 1);
    const second = store(env).iterationDir('app', 'G-1', 2);
    const claude = await resultsIn(first, 'review');
    assert.deepEqual(claude.map((result) => [result.status, result.metrics.role]), [['findings', 'joint']]);
    assert.deepEqual(claude[0]!.findings, [{ severity: 'major', path: 'README.md', line: 1, text: 'It greets anyone. Expected: Check the reader first.', source: 'claude' }]);
    const gate = await resultsIn(first, 'gate');
    assert.deepEqual(gate.map((result) => [result.step, result.status, result.metrics.role, result.metrics.cost_usd, result.findings.map((item) => item.severity)]), [['codex_gate', 'pass', 'joint', null, ['nit']]]);
    assert.ok(gate[0]!.metrics.tokens !== null);
    assert.deepEqual((await resultsIn(second, 'gate')).map((result) => result.status), ['pass']);
    const offered = await resultsIn(second, 'simplify');
    assert.deepEqual(offered.map((result) => [result.step, result.status, result.metrics.role]), [['simplify', 'needs_human', 'advisory']]);
    assert.deepEqual(offered[0]!.findings, [{ severity: 'advice', path: 'guard.txt', line: null, text: 'The second guard. Why: The first one covers it.', source: 'simplify' }]);
    const before = (await readdir(second)).filter((name) => name.includes('.result-')).sort();
    const skipped = await runCli(env, ['accept', 'app', 'G-1']);
    assert.equal(skipped.code, 0, skipped.stderr);
    await waitFor(served, 'G-1', 'ready_for_human_review', 2);
    // The Skip rewrote simplify.json (skipped_at) and created no attempt.
    const record = await store(env).readSimplify('app', 'G-1', 2);
    assert.ok(record !== undefined && 'suggestions' in record && typeof record.skipped_at === 'string');
    assert.deepEqual((await readdir(second)).filter((name) => name.includes('.result-')).sort(), before);
  } finally {
    await stop(served);
  }
});

// Runs fn with HOME, PATH and TMPDIR of env, as an sf process of env gets them: a check in this
// process runs the fake Claude and Codex of env.
async function asEnv<T>(env: Env, fn: () => Promise<T>): Promise<T> {
  const names = ['HOME', 'PATH', 'TMPDIR'] as const;
  const saved = names.map((name) => [name, process.env[name]] as const);
  const given = processEnv(env);
  for (const name of names) {
    process.env[name] = given[name];
  }
  try {
    return await fn();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}

// A Task of 100 lines; the lines in changed read "changed N" (a small revision: a follow-up's).
function hundredLines(ticket: string, changed: readonly number[] = []): string {
  const head = `---\nticket: ${ticket}\ntitle: A long Task\nbase: main\nscope: [README.md]\n---\n\n# ${ticket}: A long Task\n\n`;
  const body = Array.from({ length: 100 - (head.split('\n').length - 1) }, (_item, index) => (changed.includes(index + 1) ? `changed ${index + 1}` : `line ${index + 1}`));
  return `${head}${body.join('\n')}\n`;
}

test('sf serve\'s checks: an automatic check with its Codex part, its follow-up and a manual check each give a result by the effective verdict; a cancelled one gives none', async () => {
  const env = await newEnv('results-server-checks', { SF_TASK_CHECK_CODEX: 'auto', SF_GATE: 'codex', SF_CODEX: fakeCodex, SF_REVIEW_MODEL: 'fake-checker' });
  const repo = await newRepo(env, 'results-server-checks-repo', false);
  const workspace = { name: 'app', readCheckout: repo, workCheckout: repo };
  const jobs = store(env);
  await writeTask(workspace, 'C-5', hundredLines('C-5'), jobs);
  const checks = new TaskChecks({ ...checkSettings(loadConfig(processEnv(env)), env.config), resolve: async () => workspace });
  const auto = (signal = new AbortController().signal): Promise<CheckRecord | undefined> => asEnv(env, async () => (await checks.startAuto('app', 'C-5', signal)).ended);
  const gap = { kind: 'missing', severity: 'major', where: '## Tests', problem: 'No tests.', expected: 'Name them.' };
  const ready = { paraphrase: 'p', findings: [], files: [{ path: 'README.md', action: 'modify' }], verdict: 'ready' };
  await codexScript(env, [{ output: ready }, { output: { ...ready, findings: [{ ...gap, where: 'README.md:3' }], verdict: 'not_ready' } }, { output: ready }]);
  // An automatic check, not ready by Claude; Codex ready. Each Claude session measured its tokens.
  await reviewScript(env, [{ output: { ...ready, findings: [gap], verdict: 'not_ready' }, usage: USAGE, costTotal: 0.11 }]);
  const first = (await auto())!;
  // Its follow-up on a revision: Claude resolves the gap (ready), Codex not ready, which blocks.
  await writeTask(workspace, 'C-5', hundredLines('C-5', [1]), jobs);
  await reviewScript(env, [{ output: { paraphrase: 'p2', previous: [{ id: 'F1', status: 'resolved', note: 'Named.' }], findings: [], files: ready.files, verdict: 'ready' }, modelUsage: MODEL_USAGE, costTotal: 0.12 }]);
  const second = (await auto())!;
  assert.deepEqual([first.mode, second.mode, recordVerdict(second)], ['full', 'follow_up', 'not_ready']);
  // A cancelled automatic check, before its session was launched: nothing stored, no result.
  await writeTask(workspace, 'C-5', hundredLines('C-5', [1, 2]), jobs);
  const cancelled = new AbortController();
  cancelled.abort();
  assert.equal(await auto(cancelled.signal), undefined);
  const { sha256: version } = await checks.current('app', 'C-5');
  assert.deepEqual((await readdir(join(env.state, 'checks', 'app', 'C-5'))).filter((name) => name.startsWith(version.slice(0, 16))), []);
  // No session ran since the follow-up's (its script's first).
  assert.equal((await readFile(join(env.home, 'fake-review.count'), 'utf8')).trim(), '1');
  // A manual check of the same version as the cancelled one: full, Claude ready, Codex ready.
  await reviewScript(env, [{ output: ready, usage: USAGE, costTotal: 0 }]);
  await asEnv(env, async () => {
    await checks.start('app', 'C-5');
    const deadline = Date.now() + 60_000;
    while (checks.isRunning('app', 'C-5')) {
      assert.ok(Date.now() < deadline, 'the manual check did not end');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });
  const dir = join(env.state, 'checks', 'app', 'C-5');
  const results = (await jobReviewResults(jobs, { workspace: 'app', ticket: 'C-5', iteration: 0 }));
  assert.deepEqual(results.map((result) => [result.step, result.iteration, result.status]), [['task_check', null, 'findings'], ['task_check', null, 'findings'], ['task_check', null, 'pass']]);
  // One result per stored record, beside it; the cancelled version's only from the manual check.
  for (const record of await checks.store.records('app', 'C-5')) {
    assert.equal((await resultsIn(dir, record.sha256.slice(0, 16))).length, 1);
  }
  assert.deepEqual(results[0]!.findings.map((item) => [item.source, item.severity, item.path, item.text]), [['claude', 'major', null, '[missing] ## Tests: No tests. Expected: Name them.']]);
  assert.deepEqual(results[1]!.findings.map((item) => [item.source, item.severity, item.path, item.line]), [['codex', 'major', 'README.md', 3]]);
  const codex = results[1]!.metrics.codex!;
  assert.deepEqual([results[1]!.metrics.role, results[1]!.metrics.model, codex.role, codex.cost_usd, codex.tokens !== null], ['primary', 'fake-checker', 'supplemental', null, true]);
  // Claude's tokens and USD per attempt (a measured $0 beside its tokens); the Codex parts' tokens only.
  assert.deepEqual(results.map((result) => [result.metrics.tokens, result.metrics.cost_usd, result.reason]), [[TOKENS, 0.11, null], [MODEL_TOKENS, 0.12, null], [TOKENS, 0, null]]);
  assert.deepEqual(results.map((result) => [result.metrics.codex?.cost_usd, result.metrics.codex?.tokens !== null]), [[null, true], [null, true], [null, true]]);
});

// A manual check of the ticket from the dashboard (TaskChecks.start), run to its end.
async function manualCheck(env: Env, checks: TaskChecks, ticket: string): Promise<void> {
  await asEnv(env, async () => {
    await checks.start('app', ticket);
    const deadline = Date.now() + 60_000;
    while (checks.isRunning('app', ticket)) {
      assert.ok(Date.now() < deadline, 'the manual check did not end');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });
}

// A workspace app with the Task ticket and sf serve's checks of it, without Codex.
async function checksEnv(name: string, ticket: string): Promise<{ env: Env; checks: TaskChecks; settings: ReturnType<typeof checkSettings>; workspace: { name: string; readCheckout: string; workCheckout: string } }> {
  const env = await newEnv(name, { SF_REVIEW_MODEL: 'fake-checker' });
  const repo = await newRepo(env, `${name}-repo`, false);
  const workspace = { name: 'app', readCheckout: repo, workCheckout: repo };
  await writeTask(workspace, ticket, hundredLines(ticket), store(env));
  const settings = checkSettings(loadConfig(processEnv(env)), env.config);
  return { env, checks: new TaskChecks({ ...settings, resolve: async () => workspace }), settings, workspace };
}

// The files of a ticket's checks directory for the version stem.
const checkFiles = async (env: Env, ticket: string, stem: string): Promise<string[]> => (await readdir(join(env.state, 'checks', 'app', ticket))).filter((name) => name.startsWith(stem)).sort();

test('a manual check stores an ordinary failed outcome with its checked text and a fail result that keeps its measurements: an invalid output, a stream that fails after its result', async () => {
  const { env, checks, workspace } = await checksEnv('results-check-failed', 'C-6');
  await reviewScript(env, [{ output: { verdict: 'maybe' }, usage: USAGE, costTotal: 0.07 }, { output: READY, usage: USAGE, costTotal: 0.08, exitAfterResult: 1 }]);
  for (const [index, cost] of [0.07, 0.08].entries()) {
    if (index > 0) {
      await writeTask(workspace, 'C-6', hundredLines('C-6', [index]), store(env));
    }
    const { sha256 } = await checks.current('app', 'C-6');
    const stem = sha256.slice(0, 16);
    await manualCheck(env, checks, 'C-6');
    const record = (await checks.store.read('app', 'C-6', sha256))!;
    assert.equal(record.status, 'failed');
    assert.match(record.error!, index === 0 ? /invalid output/ : /The check session failed/);
    assert.equal((await checkFiles(env, 'C-6', stem)).filter((name) => !name.includes('.result-')).join(' '), `${stem}.json ${stem}.task.md`);
    const results = await resultsIn(join(env.state, 'checks', 'app', 'C-6'), stem);
    assert.deepEqual(results.map((result) => [result.status, result.reason, result.findings, result.metrics.tokens, result.metrics.cost_usd]), [['fail', null, [], TOKENS, cost]]);
  }
});

test('an automatic check cancelled after its result stores no record or text and one cancelled result with its measurements', async () => {
  const { env, checks } = await checksEnv('results-check-cancelled', 'C-7');
  await reviewScript(env, [{ output: READY, usage: USAGE, costTotal: 0.05, holdAfterResult: 'held' }]);
  const { sha256 } = await checks.current('app', 'C-7');
  const controller = new AbortController();
  await asEnv(env, async () => {
    const { ended } = await checks.startAuto('app', 'C-7', controller.signal);
    await until(() => exists(join(env.home, 'held')), 'the check to give its result');
    controller.abort();
    assert.equal(await ended, undefined);
  });
  const stem = sha256.slice(0, 16);
  assert.deepEqual((await checkFiles(env, 'C-7', stem)).filter((name) => !name.includes('.result-')), []);
  const results = await resultsIn(join(env.state, 'checks', 'app', 'C-7'), stem);
  assert.deepEqual(results.map((result) => [result.status, result.reason, result.findings, result.metrics.tokens, result.metrics.cost_usd]), [['fail', 'cancelled', [], TOKENS, 0.05]]);
});

test('sf check-task cancelled before its session was launched stores the failed record and its checked text, unsignalled, and no result', async () => {
  const { env, settings, workspace } = await checksEnv('results-check-prelaunch', 'C-8');
  const cancelled = new AbortController();
  cancelled.abort();
  const task = hundredLines('C-8');
  const run = await asEnv(env, () => runTaskCheck(workspace, 'C-8', task, { ...settings, followUp: false, signal: cancelled.signal }));
  assert.deepEqual([run.cancelled, 'usage' in run, run.record.status, run.record.error], [true, false, 'failed', 'The check was cancelled.']);
  // As sf check-task commits it: no signal.
  const path = await commitCheck(new CheckStore(env.state), run, { model: 'fake-checker' });
  const stem = run.record.sha256.slice(0, 16);
  assert.equal(path, join(env.state, 'checks', 'app', 'C-8', `${stem}.json`));
  assert.deepEqual(await checkFiles(env, 'C-8', stem), [`${stem}.json`, `${stem}.task.md`]);
  assert.equal(await exists(join(env.home, 'fake-review.count')), false);
});

test('sf check-task interrupted on a failure before its session (no checkout, an image not found) stores the record and text with no result; interrupted while its checkout is removed, a cancelled result with its measurements', async () => {
  const { env, settings, workspace } = await checksEnv('results-check-late-cancel', 'C-12');
  const cancelled = new AbortController();
  cancelled.abort();
  const early = [
    { ticket: 'C-13', space: { ...workspace, workCheckout: join(env.home, 'no-checkout') }, task: hundredLines('C-13') },
    { ticket: 'C-14', space: workspace, task: `${hundredLines('C-14')}\nAs in ![the mockup](C-14/missing.png).\n` },
  ];
  for (const { ticket, space, task } of early) {
    const run = await asEnv(env, () => runTaskCheck(space, ticket, task, { ...settings, followUp: false, signal: cancelled.signal }));
    assert.deepEqual([run.cancelled, 'usage' in run, run.record.status, run.record.error === 'The check was cancelled.'], [true, false, 'failed', false]);
    const stem = run.record.sha256.slice(0, 16);
    assert.equal(await commitCheck(new CheckStore(env.state), run, { model: 'fake-checker' }), join(env.state, 'checks', 'app', ticket, `${stem}.json`));
    assert.deepEqual(await checkFiles(env, ticket, stem), [`${stem}.json`, `${stem}.task.md`]);
  }
  assert.equal(await exists(join(env.home, 'fake-review.count')), false);
  // A git in front of the real one that holds the checkout's removal until told to go.
  const bin = join(env.home, 'gated-bin');
  await mkdir(bin);
  const git = (await Promise.all(processEnv(env).PATH!.split(':').map(async (dir) => ((await exists(join(dir, 'git'))) ? join(dir, 'git') : '')))).find((path) => path !== '')!;
  await writeFile(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" worktree remove "*) : > "$HOME/removing"; while [ ! -e "$HOME/remove-go" ]; do sleep 0.05; done;; esac\nexec '${git}' "$@"\n`, { mode: 0o755 });
  await reviewScript(env, [{ output: READY, usage: USAGE, costTotal: 0.04 }]);
  const controller = new AbortController();
  const run = await asEnv(env, async () => {
    process.env.PATH = `${bin}:${process.env.PATH}`;
    const running = runTaskCheck(workspace, 'C-12', hundredLines('C-12'), { ...settings, followUp: false, signal: controller.signal });
    await until(() => exists(join(env.home, 'removing')), 'the checkout\'s removal');
    controller.abort();
    await writeFile(join(env.home, 'remove-go'), '');
    return running;
  });
  assert.deepEqual([run.record.status, run.usage, run.cancelled, run.cleanupFailure], ['checked', { tokens: TOKENS, costUsd: 0.04 }, true, undefined]);
  // As sf check-task commits it: no signal, so its record is stored; its result says cancelled.
  const stem = run.record.sha256.slice(0, 16);
  assert.equal(await commitCheck(new CheckStore(env.state), run, { model: 'fake-checker' }), join(env.state, 'checks', 'app', 'C-12', `${stem}.json`));
  assert.deepEqual((await checkFiles(env, 'C-12', stem)).filter((name) => !name.includes('.result-')), [`${stem}.json`, `${stem}.task.md`]);
  const results = await resultsIn(join(env.state, 'checks', 'app', 'C-12'), stem);
  assert.deepEqual(results.map((result) => [result.status, result.reason, result.findings, result.metrics.tokens, result.metrics.cost_usd]), [['fail', 'cancelled', [], TOKENS, 0.04]]);
});

test('a classic write that throws leaves a commit failed result and throws; a checkout that could not be removed commits nothing, leaves a cleanup failed result and throws its error; removedAfter keeps the check\'s own error first', async () => {
  const { env, settings, workspace } = await checksEnv('results-check-commit', 'C-9');
  await reviewScript(env, [{ output: READY, usage: USAGE, costTotal: 0.06 }]);
  const run = await asEnv(env, () => runTaskCheck(workspace, 'C-9', hundredLines('C-9'), { ...settings, followUp: false }));
  assert.deepEqual([run.record.status, run.usage, run.cancelled, run.cleanupFailure], ['checked', { tokens: TOKENS, costUsd: 0.06 }, undefined, undefined]);
  const stem = run.record.sha256.slice(0, 16);
  const dir = join(env.state, 'checks', 'app', 'C-9');
  class FullDisk extends CheckStore {
    override async write(): Promise<string> {
      throw new Error('the disk is full');
    }
  }
  await assert.rejects(commitCheck(new FullDisk(env.state), run, { model: 'fake-checker' }), /the disk is full/);
  const cause = new Error('the checkout could not be removed');
  await assert.rejects(commitCheck(new CheckStore(env.state), { ...run, cleanupFailure: { cause } }, { model: 'fake-checker' }), (error: unknown) => error === cause);
  // No record was committed; one result for each, both with the session's measurements.
  assert.deepEqual((await checkFiles(env, 'C-9', stem)).filter((name) => !name.includes('.result-')), []);
  assert.deepEqual((await resultsIn(dir, stem)).map((result) => [result.status, result.reason, result.findings, result.metrics.tokens, result.metrics.cost_usd]).sort(), [
    ['fail', 'cleanup failed', [], TOKENS, 0.06], ['fail', 'commit failed', [], TOKENS, 0.06],
  ]);
  // sf check-task interrupted once its session was launched: no signal, so its record is stored; its result says cancelled.
  assert.equal(await commitCheck(new CheckStore(env.state), { ...run, cancelled: true }, { model: 'fake-checker' }), join(dir, `${stem}.json`));
  assert.deepEqual((await checkFiles(env, 'C-9', stem)).filter((name) => !name.includes('.result-')), [`${stem}.json`, `${stem}.task.md`]);
  assert.deepEqual((await resultsIn(dir, stem)).map((result) => [result.reason, result.findings.length, result.metrics.tokens]).sort(), [
    ['cancelled', 0, TOKENS], ['cleanup failed', 0, TOKENS], ['commit failed', 0, TOKENS],
  ]);
  // The removal of the checkout: a failure after the check is returned with its run; the check's own error goes first.
  const built = { record: run.record, usage: run.usage };
  const removal = new Error('rm failed');
  assert.deepEqual(await removedAfter(async () => built, async () => Promise.reject(removal)), { ...built, cleanupFailure: { cause: removal } });
  assert.deepEqual(await removedAfter(async () => built, async () => undefined), built);
  const own = new Error('the check broke');
  await assert.rejects(removedAfter(async () => Promise.reject(own), async () => Promise.reject(removal)), (error: unknown) => error === own);
});

test('sf serve\'s shutdown waits for the check attempts under way: a cancelled automatic check\'s result is written before the wait ends; a manual check past the limit logs one gap line', async () => {
  const { env, checks, settings, workspace } = await checksEnv('results-check-drain', 'C-10');
  await writeTask(workspace, 'C-11', hundredLines('C-11'), store(env));
  await reviewScript(env, [{ output: READY, usage: USAGE, costTotal: 0.05, holdAfterResult: 'held' }, { output: READY, startFile: 'manual-started', waitFile: 'manual-go' }]);
  const { sha256 } = await checks.current('app', 'C-10');
  const lines: string[] = [];
  await asEnv(env, async () => {
    const controller = new AbortController();
    const { ended } = await checks.startAuto('app', 'C-10', controller.signal);
    await until(() => exists(join(env.home, 'held')), 'the check to give its result');
    // As AutoChecks.close() at shutdown, then the wait.
    controller.abort();
    await drainCheckAttempts(60_000, (line) => lines.push(line));
    assert.deepEqual((await resultsIn(join(env.state, 'checks', 'app', 'C-10'), sha256.slice(0, 16))).map((result) => result.reason), ['cancelled']);
    assert.equal(lines.length, 0);
    assert.equal(await ended, undefined);
    // A manual check has no cancel: still running when the wait ends, one gap line.
    await checks.start('app', 'C-11');
    await until(() => exists(join(env.home, 'manual-started')), 'the manual check to start');
    await drainCheckAttempts(200, (line) => lines.push(line));
    assert.deepEqual(lines, [resultGapLine({ workspace: 'app', ticket: 'C-11' }, 'task_check')]);
    await writeFile(join(env.home, 'manual-go'), '');
    await drainCheckAttempts(60_000, (line) => lines.push(line));
    assert.equal(lines.length, 1);
    await until(async () => !checks.isRunning('app', 'C-11'), 'the manual check to end');
  });
  assert.equal((await checks.store.records('app', 'C-11')).length, 1);
  // A check still in its setup (its workspace being resolved) when the wait starts is waited for; a setup that fails leaves nothing to wait for.
  await writeTask(workspace, 'C-12', hundredLines('C-12'), store(env));
  await reviewScript(env, [{ output: READY, usage: USAGE, costTotal: 0.03 }]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const gated = new TaskChecks({ ...settings, resolve: async () => gate.then(() => workspace) });
  const failing = new TaskChecks({ ...settings, resolve: async () => Promise.reject(new Error('no such workspace')) });
  await asEnv(env, async () => {
    await assert.rejects(failing.start('app', 'C-12'), /no such workspace/);
    await drainCheckAttempts(200, (line) => lines.push(line));
    const started = gated.start('app', 'C-12');
    let drained = false;
    const drain = drainCheckAttempts(60_000, (line) => lines.push(line)).then(() => {
      drained = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(drained, false);
    release();
    const { sha256: version } = await started;
    await drain;
    assert.deepEqual((await resultsIn(join(env.state, 'checks', 'app', 'C-12'), version.slice(0, 16))).map((result) => [result.status, result.metrics.cost_usd]), [['pass', 0.03]]);
  });
  assert.equal(lines.length, 1);
});

test('sf check-task twice on the same Task version: two results beside the one rewritten record; a checks directory that is a link stores the record without one', async () => {
  const env = await newEnv('results-check', ENV);
  const repo = await newRepo(env, 'results-check-repo', false);
  await putTask(env, repo, 'C-1', 'Greet the reader');
  await putTask(env, repo, 'C-2', 'Greet the reader');
  await reviewScript(env, [{ output: READY, usage: USAGE, costTotal: 0.09 }, { output: READY, modelUsage: MODEL_USAGE, costTotal: 0.1 }, { output: READY }]);
  for (let run = 0; run < 2; run += 1) {
    const checked = await runCli(env, ['check-task', 'app', 'C-1']);
    assert.equal(checked.code, 0, checked.stderr);
  }
  const dir = join(env.state, 'checks', 'app', 'C-1');
  const records = (await readdir(dir)).filter((name) => /^[0-9a-f]{16}\.json$/.test(name));
  assert.equal(records.length, 1);
  const stem = records[0]!.replace(/\.json$/, '');
  const results = await resultsIn(dir, stem);
  assert.deepEqual(results.map((result) => [result.step, result.iteration, result.status, result.metrics.role]), [['task_check', null, 'pass', 'primary'], ['task_check', null, 'pass', 'primary']]);
  assert.notEqual(results[0]!.attempt, results[1]!.attempt);
  // Each attempt's own measurements; the record keeps the SDK's cost, as before.
  assert.deepEqual(results.map((result) => [result.metrics.tokens, result.metrics.cost_usd]), [[TOKENS, 0.09], [MODEL_TOKENS, 0.1]]);
  assert.equal((JSON.parse(await readFile(join(dir, records[0]!), 'utf8')) as CheckRecord).cost_usd, 0.1);
  // A checks directory that is a link: the check is stored through it, its result is not, and sf check-task still succeeds.
  const real = join(env.state, 'checks-c2');
  await mkdir(real, { recursive: true });
  await symlink(real, join(env.state, 'checks', 'app', 'C-2'));
  const linked = await runCli(env, ['check-task', 'app', 'C-2']);
  assert.equal(linked.code, 0, linked.stderr);
  assert.match(linked.stderr, /review results: app\/C-2: task_check: an attempt's result could not be recorded; the classic outcome stands/);
  assert.deepEqual((await readdir(real)).filter((name) => name.includes('.result-')), []);
  assert.equal((await readdir(real)).filter((name) => /^[0-9a-f]{16}\.json$/.test(name)).length, 1);
});
