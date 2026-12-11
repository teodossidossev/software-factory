// End-to-end tests of the unified review results with the real sf serve and the fake Claude (its
// --json-schema runs are the Claude reviews, the last reviews and the Task checks, in order): a
// failed review and its retry on the same iteration are two results while review.json is rewritten;
// the last review's first, failed session and its second are two; two checks of the same Task
// version (sf check-task) are two beside the one rewritten record; sf serve's automatic check (its
// Codex part too), its follow-up and a manual check one each, a cancelled one none; an aborted review leaves none;
// joint rounds with the gate and the simplification pass's offer each give theirs, and its Skip,
// which rewrites simplify.json, none; and a sidecar that cannot be written (its directory a symbolic link) leaves the classic files,
// verdicts and outcomes as they are without it.
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rename, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { jobReviewResults } from '../src/review-result-store.js';
import { parseResult, type ReviewResult } from '../src/review-results.js';
import { type CheckRecord, checkSettings, recordVerdict, TaskChecks } from '../src/task-check.js';
import { writeTask } from '../src/task-file.js';
import { call, codexScript, type Env, fakeCodex, newEnv, newRepo, processEnv, putTask, reviewScript, runCli, script, serve, stop, waitFor } from './support/harness.js';

const ENV = { SF_REVIEW: 'on', SF_GATE: 'off', SF_SIMPLIFY: 'off' };
const CLEAN = { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] };
const ANSWER = { summary: 'One naming question.', comments: [{ path: './README.md', line: 1, text: 'Say which reader.', kind: 'question' }] };
const READY = { paraphrase: 'The Task greets the reader in the README.', findings: [], files: [{ path: 'README.md', action: 'modify' }], verdict: 'ready' };
const GAP = /review results: app\/[A-Z]-\d: [a-z_]+: an attempt's result could not be recorded; the classic outcome stands/;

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
    const retried = await runCli(env, ['review', 'app', 'R-1']);
    assert.equal(retried.code, 0, retried.stderr);
    await waitFor(served, 'R-1', 'ready_for_human_review', 1);
    const results = await resultsIn(dir, 'review');
    assert.deepEqual(results.map((result) => [result.step, result.iteration, result.status]), [['claude_review', 1, 'fail'], ['claude_review', 1, 'pass']]);
    assert.notEqual(results[0]!.attempt, results[1]!.attempt);
    // The attempt's own measurements: its reported model, the clean session's cost, the round's role (no gate: only).
    assert.deepEqual([results[1]!.metrics.model_version, results[1]!.metrics.cost_usd, results[1]!.metrics.role, results[1]!.metrics.tokens], ['fake-model', 0.0456, 'only', null]);
    assert.equal(results[0]!.metrics.cost_usd, null);
    assert.equal(JSON.stringify(results[0]).includes('error'), false);
    // The classic record is the retry's verdict alone.
    const review = await store(env).readReview('app', 'R-1', 1);
    assert.ok(review !== undefined && 'verdict' in review && review.verdict === 'clean');
    // The page reads the same two.
    const job = (await store(env).read('app', 'R-1'))!;
    assert.deepEqual((await jobReviewResults(store(env), job)).map((result) => result.attempt), results.map((result) => result.attempt));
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
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, last_review_skill: skill } } }, env.config);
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
  } finally {
    await stop(served);
  }
});

test('a sidecar that cannot be written changes no classic file, verdict or outcome: the same review.json, events and state as a job whose result was written', async () => {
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
    await waitFor(served, 'S-2', 'ready_for_human_review', 1);
    // The job's runner logs the gap: one fixed line, nothing of the failure itself.
    const log = await readFile(join(store(env).dir('app', 'S-2'), 'runner.log'), 'utf8');
    assert.deepEqual(log.split('\n').filter((line) => GAP.test(line)), ['review results: app/S-2: claude_review: an attempt\'s result could not be recorded; the classic outcome stands']);
    assert.deepEqual((await readdir(`${dir}.real`)).filter((name) => name.includes('.result-')), []);
    assert.equal((await resultsIn(store(env).iterationDir('app', 'S-1', 1), 'review')).length, 1);
    // The same classic outcome as S-1's: review.json (but its times), the event types and the states.
    const strip = (record: unknown): unknown => ({ ...(record as Record<string, unknown>), started_at: undefined, ended_at: undefined });
    assert.deepEqual(strip(await store(env).readReview('app', 'S-2', 1)), strip(await store(env).readReview('app', 'S-1', 1)));
    const kinds = async (ticket: string): Promise<string[]> => (await readFile(store(env).eventsPath('app', ticket), 'utf8')).trim().split('\n')
      .map((line) => JSON.parse(line) as { type?: string; state?: { to: string } })
      .filter((event) => event.type === 'review' || event.state !== undefined).map((event) => event.state?.to ?? `review:${(event as { verdict?: string }).verdict}`);
    assert.deepEqual(await kinds('S-2'), await kinds('S-1'));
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
  // An automatic check, not ready by Claude; Codex ready.
  await reviewScript(env, [{ output: { ...ready, findings: [gap], verdict: 'not_ready' } }]);
  const first = (await auto())!;
  // Its follow-up on a revision: Claude resolves the gap (ready), Codex not ready, which blocks.
  await writeTask(workspace, 'C-5', hundredLines('C-5', [1]), jobs);
  await reviewScript(env, [{ output: { paraphrase: 'p2', previous: [{ id: 'F1', status: 'resolved', note: 'Named.' }], findings: [], files: ready.files, verdict: 'ready' } }]);
  const second = (await auto())!;
  assert.deepEqual([first.mode, second.mode, recordVerdict(second)], ['full', 'follow_up', 'not_ready']);
  // A cancelled automatic check: nothing stored, no result.
  await writeTask(workspace, 'C-5', hundredLines('C-5', [1, 2]), jobs);
  const cancelled = new AbortController();
  cancelled.abort();
  assert.equal(await auto(cancelled.signal), undefined);
  // A manual check of the same version as the cancelled one: full, Claude ready, Codex ready.
  await reviewScript(env, [{ output: ready }]);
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
});

test('sf check-task twice on the same Task version: two results beside the one rewritten record; a checks directory that is a link stores the record without one', async () => {
  const env = await newEnv('results-check', ENV);
  const repo = await newRepo(env, 'results-check-repo', false);
  await putTask(env, repo, 'C-1', 'Greet the reader');
  await putTask(env, repo, 'C-2', 'Greet the reader');
  await reviewScript(env, [{ output: READY }, { output: READY }, { output: READY }]);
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
