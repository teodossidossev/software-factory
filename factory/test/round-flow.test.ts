// End-to-end tests of the joint round (src/round.ts) with the real sf serve, the fake Claude (its
// --json-schema runs are the Claude reviews) and the fake Codex, each job with both reviewers: both
// say fix (one Fix section with both lead lines and both lists, a shared item once with one ledger
// entry); Claude fix and gate clean, then Claude clean and gate fix (one Fix section each,
// gate_fixes 0, then 1), then both clean (MR preparation); a failed Claude review beside a clean gate
// verdict (review_failed, gate.json kept, sf review runs Claude alone, then both apply); both
// reviewers started before either ended; on the classic and on the workflow engine, a fix of one
// reviewer beside the other one's failure (its Fix section alone, no stop, the Stream says a failed
// gate runs again, and the next round runs both), one whose fix is only an earlier finding still
// open, and one stored while the round waited for the other's usage limit. Each round's capture
// (execution/review-round.ts) names its reviewers' attempts: fresh ones, and on a retry and after a
// runner's recovery the stored verdict's exact attempt.
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { JobStore } from '../src/jobs.js';
import { lineEntries, streamContext } from '../src/job-stream.js';
import { saveRegistry } from '../src/registry.js';
import { codexCheckDue } from '../src/task-check-codex.js';
import { taskSha256 } from '../src/task-file.js';
import { TicketHistory } from '../src/ticket-history.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import type { ReviewRoundInputV1 } from '../src/workflow-review-input.js';
import { call, codexLog, codexScript, type Env, fakeCodex, fakeLog, newEnv, newRepo, putTask, reviewLog, reviewScript, runCli, script, serve, stop, turnsStarted, waitFor } from './support/harness.js';

const ITEM = { path: 'README.md', problem: 'It greets the world.', expected: 'It greets the reader.', severity: 'major' };
const CLAUDE_FIX = { verdict: 'fix', summary: 'The greeting is wrong.', items: [ITEM], accepted_sensitive: [] };
const CLAUDE_CLEAN = { verdict: 'clean', summary: 'Claude found it right.', items: [], accepted_sensitive: [] };
const GATE_ITEM = { path: 'a.txt', problem: 'It is empty.', expected: 'A line.', severity: 'major' };
const GATE_FIX = { verdict: 'fix', summary: 'a.txt is empty.', items: [GATE_ITEM], accepted_sensitive: [] };
const GATE_CLEAN = { verdict: 'clean', summary: 'Codex found it right.', items: [], accepted_sensitive: [] };

const roundEnv = (): Record<string, string> => ({ SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex });

function mrText(header: string): string {
  return [
    header, '',
    '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
    '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
  ].join('\n');
}

const taskFile = (repo: string, ticket: string): Promise<string> => readFile(join(repo, '.software-factory', `${ticket}.md`), 'utf8');

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function until(what: string, condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await condition())) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const codexRuns = async (env: Env): Promise<number> => ((await exists(join(env.home, 'fake-codex.log'))) ? (await codexLog(env)).length : 0);

// The review round captures of the ticket's iteration, oldest first.
async function roundsIn(jobs: JobStore, ticket: string, iteration: number): Promise<ReviewRoundInputV1[]> {
  const dir = jobs.iterationDir('app', ticket, iteration);
  const names = (await readdir(dir)).filter((name) => /^review-round-.+\.json$/.test(name)).sort();
  return Promise.all(names.map(async (name) => JSON.parse(await readFile(join(dir, name), 'utf8')) as ReviewRoundInputV1));
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('recovery: a runner killed during the gate leaves Claude\'s verdict stored; the next sf serve runs the gate alone and its round reuses the stored attempt exactly', async () => {
  const env = await newEnv('round-recovery', roundEnv());
  const repo = await newRepo(env, 'round-recovery-repo', false);
  await putTask(env, repo, 'J-6', 'Greet the reader');
  await script(env, [
    { write: { 'README.md': 'hello reader\n' }, text: 'Report of iteration 1' },
    { write: { '.software-factory/J-6.mr.md': mrText('feat(J-6): Greet the reader') }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: CLAUDE_CLEAN }]);
  await codexScript(env, [{ delayMs: 30_000 }, { output: GATE_CLEAN }]);
  const jobs = new JobStore(env.state);
  let served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'J-6' });
    await until('the gate to run', async () => (await codexRuns(env)) === 1);
    await until('the Claude verdict', async () => {
      const review = await jobs.readReview('app', 'J-6', 1);
      return review !== undefined && 'verdict' in review;
    });
  } finally {
    await stop(served);
  }
  const runner = Number((await readFile(join(jobs.dir('app', 'J-6'), 'runner.pid'), 'utf8')).trim().split(' ')[0]);
  process.kill(runner, 'SIGKILL');
  await until('the runner to end', async () => !alive(runner));
  const stored = (await jobs.readReview('app', 'J-6', 1))?.result_attempt;
  assert.ok(stored !== undefined);
  served = await serve(env);
  try {
    await waitFor(served, 'J-6', 'ready_for_human_review', 1);
    assert.deepEqual([(await reviewLog(env)).length, await codexRuns(env)], [1, 2]);
    const rounds = await roundsIn(jobs, 'J-6', 1);
    assert.deepEqual(rounds.map((round) => [round.children.claude_review.origin, round.children.claude_review.result_attempt, round.children.codex_gate.origin, round.classic.kind]), [
      ['stored', stored, 'fresh', 'clean'],
    ]);
  } finally {
    await stop(served);
  }
});

test('both say fix: one Fix 1 with both lead lines and the items of both, each named; an item both raise is one item and one ledger entry with the higher severity', async () => {
  const env = await newEnv('round-both-fix', roundEnv());
  const repo = await newRepo(env, 'round-both-fix-repo', false);
  await putTask(env, repo, 'J-1', 'Greet the reader');
  await script(env, [
    { write: { 'README.md': 'hello world\n', 'a.txt': '\n' }, text: 'Report of iteration 1' },
    { write: { 'README.md': 'hello reader\n', 'a.txt': 'a line\n' }, text: '| R1 | fixed | Done. |\n| R2 | fixed | Done. |' },
    { write: { '.software-factory/J-1.mr.md': mrText('feat(J-1): Greet the reader') }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: CLAUDE_FIX }, { output: CLAUDE_CLEAN }]);
  // The gate raises Claude's item again (other spacing) as a blocker, and one of its own.
  await codexScript(env, [{ output: { ...GATE_FIX, items: [{ ...ITEM, problem: 'It greets  the world.', severity: 'blocker' }, GATE_ITEM] } }, { output: GATE_CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'J-1' });
    await waitFor(served, 'J-1', 'ready_for_human_review', 2);
    assert.ok((await taskFile(repo, 'J-1')).endsWith([
      '## Fix 1', '', 'Review by Claude: The greeting is wrong.', 'Review by Codex: a.txt is empty.', '',
      '1. [R1, blocker] `README.md`: It greets the world. Expected: It greets the reader. (raised by Claude and Codex)',
      '2. [R2, major] `a.txt`: It is empty. Expected: A line. (raised by Codex)', '',
    ].join('\n')));
    const jobs = new JobStore(env.state);
    assert.deepEqual((await jobs.readLedger('app', 'J-1')).map((entry) => [entry.id, entry.reviewer, entry.severity, entry.problem, entry.status]), [
      ['R1', 'claude', 'blocker', 'It greets the world.', 'fixed'], ['R2', 'codex', 'major', 'It is empty.', 'fixed'],
    ]);
    const job = (await jobs.read('app', 'J-1'))!;
    assert.deepEqual([job.fixes, job.gate_fixes], [1, 1]);
    assert.deepEqual([(await reviewLog(env)).length, await codexRuns(env)], [2, 2]);
    // The capture of round 1: each reviewer's own items before the merge, the one Fix and its ledger.
    const [round] = await roundsIn(jobs, 'J-1', 1);
    assert.deepEqual([round!.place, round!.classic], ['joint', { kind: 'fix', code: null, step: null }]);
    assert.deepEqual(round!.children.claude_review.findings.map((finding) => [finding.severity, finding.path, finding.source]), [['major', 'README.md', 'claude']]);
    assert.deepEqual(round!.children.codex_gate.findings.map((finding) => [finding.severity, finding.path, finding.source]), [['blocker', 'README.md', 'codex'], ['major', 'a.txt', 'codex']]);
    assert.deepEqual(round!.ledger.proposed!.map((entry) => [entry.id, entry.finding.severity, entry.status]), [['R1', 'blocker', 'open'], ['R2', 'major', 'open']]);
    assert.deepEqual([round!.children.claude_review.result_attempt, round!.children.codex_gate.result_attempt], [(await jobs.readReview('app', 'J-1', 1))?.result_attempt, (await jobs.readGate('app', 'J-1', 1))?.result_attempt]);
  } finally {
    await stop(served);
  }
});

test('Claude fix and gate clean, then Claude clean and gate fix: one Fix section each, gate_fixes 0 after the first and 1 after the second; both clean: MR preparation', async () => {
  const env = await newEnv('round-one-each', roundEnv());
  const repo = await newRepo(env, 'round-one-each-repo', false);
  await putTask(env, repo, 'J-2', 'Greet the reader');
  await script(env, [
    { write: { 'README.md': 'hello world\n', 'a.txt': '\n' }, text: 'Report of iteration 1' },
    { write: { 'README.md': 'hello reader\n' }, text: '| R1 | fixed | Done. |' },
    { write: { 'a.txt': 'a line\n' }, text: '| R2 | fixed | Done. |' },
    { write: { '.software-factory/J-2.mr.md': mrText('feat(J-2): Greet the reader') }, text: 'prepared' },
  ]);
  // Iteration 2's Claude review waits for the test, which reads the job between the rounds.
  await reviewScript(env, [{ output: CLAUDE_FIX }, { output: CLAUDE_CLEAN, waitFile: 'release-2' }, { output: CLAUDE_CLEAN }]);
  await codexScript(env, [{ output: GATE_CLEAN }, { output: GATE_FIX }, { output: GATE_CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'J-2' });
    await waitFor(served, 'J-2', 'awaiting_review', 2);
    const jobs = new JobStore(env.state);
    assert.deepEqual([(await jobs.read('app', 'J-2'))!.fixes, (await jobs.read('app', 'J-2'))!.gate_fixes], [1, 0]);
    // The Task text appendFix wrote is the one syncTask copied into the worktree, task.md and
    // review-task.md and recorded, and the one the ticket's history records as fix_added.
    const fixed = await taskFile(repo, 'J-2');
    const between = (await jobs.read('app', 'J-2'))!;
    assert.deepEqual(between.last_applied_fix, { n: 1, visibility: 'full' });
    assert.equal(await readFile(join(env.state, 'worktrees', 'app', 'J-2', '.software-factory', 'J-2.md'), 'utf8'), fixed);
    assert.deepEqual([await jobs.readTaskCopy('app', 'J-2'), await jobs.readReviewTask('app', 'J-2'), between.task_sha256], [fixed, fixed, taskSha256(fixed)]);
    const added = (await new TicketHistory(env.state).read('app', 'J-2')).filter((event) => event.kind === 'fix_added');
    assert.deepEqual(added.map((event) => [event.sha256, event.by]), [[taskSha256(fixed), 'factory']]);
    assert.deepEqual(await codexCheckDue(env.state, 'app', 'J-2', fixed), { due: true, reason: 'the factory added a Fix section to it' });
    await writeFile(join(env.home, 'release-2'), '');
    const ready = await waitFor(served, 'J-2', 'ready_for_human_review', 3);
    assert.deepEqual(ready.review, { status: 'done', verdict: 'clean', summary: CLAUDE_CLEAN.summary, gate: { status: 'done', verdict: 'clean', summary: GATE_CLEAN.summary } });
    const text = await taskFile(repo, 'J-2');
    // Fix 1 is a pointer line now; its body is saved whole in the job directory.
    const run = (await jobs.read('app', 'J-2'))!.created_at;
    assert.ok(text.includes(`\n\n## Fix 1 (full text: iterations/001/fix.md in job ${run})\n\n## Fix 2\n`), text);
    assert.ok(!text.includes('The greeting is wrong.'), text);
    assert.equal(await readFile(join(jobs.iterationDir('app', 'J-2', 1), 'fix.md'), 'utf8'), [
      '## Fix 1', '', 'Review by Claude: The greeting is wrong.', 'Review by Codex: Codex found it right.', '',
      '1. [R1, major] `README.md`: It greets the world. Expected: It greets the reader. (raised by Claude)', '',
    ].join('\n'));
    assert.ok(text.endsWith([
      '## Fix 2', '', 'Review by Claude: Claude found it right.', 'Review by Codex: a.txt is empty.', '',
      '1. [R2, major] `a.txt`: It is empty. Expected: A line. (raised by Codex)', '',
    ].join('\n')), text);
    const job = (await jobs.read('app', 'J-2'))!;
    assert.deepEqual([job.fixes, job.gate_fixes], [2, 1]);
    assert.deepEqual([(await reviewLog(env)).length, await codexRuns(env)], [3, 3]);
    assert.ok((await jobs.readMrText('app', 'J-2')) !== undefined);
  } finally {
    await stop(served);
  }
});

test('a failed Claude review beside a clean gate verdict: review_failed, gate.json kept; sf review runs Claude alone, then both apply', async () => {
  const env = await newEnv('round-claude-failed', roundEnv());
  const repo = await newRepo(env, 'round-claude-failed-repo', false);
  await putTask(env, repo, 'J-3', 'Greet the reader');
  await script(env, [
    { write: { 'README.md': 'hello reader\n' }, text: 'Report of iteration 1' },
    { write: { '.software-factory/J-3.mr.md': mrText('feat(J-3): Greet the reader') }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ noOutput: true }, { output: CLAUDE_CLEAN }]);
  await codexScript(env, [{ output: GATE_CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'J-3' });
    const stopped = await waitFor(served, 'J-3', 'needs_human', 1);
    assert.equal(stopped.error.code, 'review_failed');
    const jobs = new JobStore(env.state);
    const gate = await jobs.readGate('app', 'J-3', 1);
    assert.ok(gate !== undefined && 'verdict' in gate && gate.verdict === 'clean', JSON.stringify(gate));
    assert.equal(await codexRuns(env), 1);
    const storedGate = gate.result_attempt;
    const retried = await runCli(env, ['review', 'app', 'J-3']);
    assert.equal(retried.code, 0, retried.stderr);
    await waitFor(served, 'J-3', 'ready_for_human_review', 1);
    // The retry's round reuses the stored gate attempt exactly; Claude's is a fresh one.
    const [failed, retry] = await roundsIn(jobs, 'J-3', 1);
    assert.deepEqual([failed!.classic.code, failed!.children.claude_review.status, failed!.children.codex_gate.origin], ['review_failed', 'fail', 'fresh']);
    assert.deepEqual([retry!.classic.kind, retry!.children.claude_review.origin, retry!.children.codex_gate.origin], ['clean', 'fresh', 'stored']);
    assert.deepEqual([retry!.children.codex_gate.result_attempt, failed!.children.codex_gate.result_attempt], [storedGate, storedGate]);
    assert.notDeepEqual(retry!.children.claude_review.result_attempt, failed!.children.claude_review.result_attempt);
    // The retry ran Claude alone; the kept gate verdict made the round clean with it.
    assert.deepEqual([(await reviewLog(env)).length, await codexRuns(env)], [2, 1]);
    assert.ok(!(await taskFile(repo, 'J-3')).includes('## Fix'));
    assert.equal((await jobs.read('app', 'J-3'))!.gate_fixes, 0);
  } finally {
    await stop(served);
  }
});

test('both reviewers start before either ends: each records its start and is held until the test saw both; no record of the round before', async () => {
  const env = await newEnv('round-together', roundEnv());
  const repo = await newRepo(env, 'round-together-repo', false);
  await putTask(env, repo, 'J-4', 'Greet the reader');
  await script(env, [
    { write: { 'README.md': 'hello reader\n' }, text: 'Report of iteration 1' },
    { write: { '.software-factory/J-4.mr.md': mrText('feat(J-4): Greet the reader') }, text: 'prepared' },
  ]);
  // The fake Codex is held by the fake Claude's waitFile.
  await reviewScript(env, [{ output: CLAUDE_CLEAN, startFile: 'claude.started', waitFile: 'release' }]);
  await codexScript(env, [{ output: GATE_CLEAN, startFile: 'codex.started', waitFile: 'release' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'J-4' });
    await until('both reviewers to start', async () => (await exists(join(env.home, 'claude.started'))) && (await exists(join(env.home, 'codex.started'))));
    const jobs = new JobStore(env.state);
    assert.deepEqual([await jobs.readReview('app', 'J-4', 1), await jobs.readGate('app', 'J-4', 1)], [undefined, undefined]);
    const checked = await call(served, 'check', { workspace: 'app', ticket: 'J-4' });
    assert.equal(checked.state, 'awaiting_review');
    await writeFile(join(env.home, 'release'), '');
    await waitFor(served, 'J-4', 'ready_for_human_review', 1);
    assert.deepEqual([(await reviewLog(env)).length, await codexRuns(env)], [1, 1]);
    // One capture, once both ended: both fresh, each with its own attempt.
    const rounds = await roundsIn(jobs, 'J-4', 1);
    assert.deepEqual(rounds.map((round) => [round.children.claude_review.origin, round.children.codex_gate.origin, round.classic.kind]), [['fresh', 'fresh', 'clean']]);
  } finally {
    await stop(served);
  }
});

// The workspace app on the workflow engine, as sf workflow engine writes it (src/workspace-engine.ts), with
// the test command that engine requires.
async function workflowEngine(env: Env, repo: string): Promise<void> {
  await mkdir(join(env.state, 'workspace-engines'), { recursive: true, mode: 0o700 });
  await writeFile(join(env.state, 'workspace-engines', 'app.json'), JSON.stringify({
    schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1,
    history: [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }],
  }), { mode: 0o600 });
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed' } } }, env.config);
}

// The job's checkpoint, still on its workflow, and what each reviewer of each review round completed as.
async function joined(jobs: JobStore, ticket: string): Promise<{ checkpoint: WorkflowCheckpointV1; rounds: Array<Record<string, string>> }> {
  const job = (await jobs.read('app', ticket))!;
  const checkpoint = JSON.parse(await readFile(join(jobs.dir('app', ticket), CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
  assert.deepEqual([job.engine, 'workflow_superseded' in job, 'superseded' in checkpoint], ['workflow', false, false]);
  const rounds = Object.values(checkpoint.joins!).filter((join) => join.plan.groupId === 'review_round');
  return { checkpoint, rounds: rounds.map((join) => Object.fromEntries(join.completions.map(({ result }) => [result.stepId, result.status]))) };
}

for (const engine of ['classic', 'workflow'] as const) {
  for (const { failing, ticket, reviews, gates, fix, gateFixes, notes: expected } of [
    {
      failing: 'gate', ticket: 'J-5', reviews: [{ output: CLAUDE_FIX }, { output: CLAUDE_CLEAN }], gates: [{ exitCode: 3 }, { output: GATE_CLEAN }], gateFixes: 0,
      fix: ['Review by Claude: The greeting is wrong.', '', '1. [R1, major] `README.md`: It greets the world. Expected: It greets the reader.'],
      notes: ['The gate failed (gate_failed); it runs again in the next round, with the Claude review.'],
    },
    {
      failing: 'Claude review', ticket: 'J-9', reviews: [{ noOutput: true }, { output: CLAUDE_CLEAN }], gates: [{ output: GATE_FIX }, { output: GATE_CLEAN }], gateFixes: 1,
      fix: ['Review by Codex: a.txt is empty.', '', '1. [R1, major] `a.txt`: It is empty. Expected: A line.'], notes: [],
    },
  ]) {
    test(`${engine} engine, the ${failing} fails beside the other reviewer's fix: that Fix section alone, no stop on the way; the next round runs both reviewers, then ready`, async () => {
      const gateFailed = failing === 'gate';
      const name = `round-${engine}-${ticket}`;
      const env = await newEnv(name, roundEnv());
      const repo = await newRepo(env, `${name}-repo`, false);
      if (engine === 'workflow') {
        await workflowEngine(env, repo);
      }
      await putTask(env, repo, ticket, 'Greet the reader');
      await script(env, [
        { write: { 'README.md': 'hello world\n', 'a.txt': '\n' }, text: 'Report of iteration 1' },
        { write: { 'README.md': 'hello reader\n', 'a.txt': 'a line\n' }, text: '| R1 | fixed | Done. |' },
        { write: { [`.software-factory/${ticket}.mr.md`]: mrText(`feat(${ticket}): Greet the reader`) }, text: 'prepared' },
      ]);
      await reviewScript(env, reviews);
      await codexScript(env, gates);
      const served = await serve(env);
      try {
        await call(served, 'start', { workspace: 'app', ticket });
        await waitFor(served, ticket, 'ready_for_human_review', 2);
        // Exactly the Fix section the reviewer that finished makes alone.
        assert.ok((await taskFile(repo, ticket)).endsWith(['## Fix 1', '', ...fix, ''].join('\n')), await taskFile(repo, ticket));
        const jobs = new JobStore(env.state);
        const failed = gateFailed ? await jobs.readGate('app', ticket, 1) : await jobs.readReview('app', ticket, 1);
        assert.ok(failed !== undefined && 'error' in failed, JSON.stringify(failed));
        // The capture keeps the failed attempt beside the other's fix; the next round runs both afresh.
        const [{ classic, children }] = await roundsIn(jobs, ticket, 1) as [ReviewRoundInputV1];
        const [broken, other] = gateFailed ? [children.codex_gate, children.claude_review] : [children.claude_review, children.codex_gate];
        assert.deepEqual([classic.kind, broken.status, broken.result_attempt, other.status], ['fix', 'fail', failed.result_attempt, 'findings']);
        const [second] = await roundsIn(jobs, ticket, 2);
        assert.deepEqual([second!.children.claude_review.origin, second!.children.codex_gate.origin, second!.classic.kind], ['fresh', 'fresh', 'clean']);
        assert.deepEqual([(await reviewLog(env)).length, await codexRuns(env)], [2, 2]);
        const job = (await jobs.read('app', ticket))!;
        assert.deepEqual([job.fixes, job.gate_fixes, (await jobs.readLedger('app', ticket)).map((entry) => `${entry.id}:${entry.status}`)], [1, gateFixes, ['R1:fixed']]);
        // No stop on the way: the job never went to needs_human.
        const raw = (await readFile(jobs.eventsPath('app', ticket), 'utf8')).trim().split('\n');
        assert.ok(!raw.some((line) => line.includes('"to":"needs_human"')));
        // The Stream: a failed gate's line that it runs again.
        const ctx = streamContext(jobs, 'app', ticket);
        const notes: string[] = [];
        for (const [index, line] of raw.entries()) {
          for (const entry of await lineEntries(line, index, ctx)) {
            if (entry.t === 'note' && entry.who === 'factory' && entry.text.startsWith('The gate failed')) {
              notes.push(entry.text);
            }
          }
        }
        assert.deepEqual(notes, expected);
        if (engine === 'workflow') {
          const { checkpoint, rounds } = await joined(jobs, ticket);
          const [skipped, found] = gateFailed ? ['codex_gate', 'claude_review'] : ['claude_review', 'codex_gate'];
          assert.deepEqual(rounds, [{ [skipped]: 'skipped', [found]: 'findings' }, { claude_review: 'pass', codex_gate: 'pass' }]);
          // The skipped reviewer's own result stays bound to its attempt, and both gate runs are charged, each once.
          const attempt = Object.values(checkpoint.attempts).find((record) => record.stepId === skipped)!;
          assert.deepEqual([attempt.disposition, attempt.resultRef?.path], ['completed', failed.result_attempt!.path]);
          assert.deepEqual([checkpoint.usage.codex_tokens, job.gate_tokens], [{ total: 2200, complete: true }, 2200]);
        }
      } finally {
        await stop(served);
      }
    });
  }
}

const CODEX_LIMITED = { error: "You've hit your usage limit. Try again in 2 hours." };
// The round of iteration 3: Claude's only item is an accepted risk, R2 is still open, and the gate fails;
// parked: the gate first meets its usage limit, and fails once the user resumed the job.
const carriedRound = async (T: string, parked: boolean): Promise<void> => {
  const env = await newEnv(`round-carried-${T}`, roundEnv());
  const repo = await newRepo(env, `round-carried-${T}-repo`, false);
  await workflowEngine(env, repo);
  await putTask(env, repo, T, 'Greet the reader');
  // R1 is contested and then accepted by the user; R2 stays open until the last Fix turn answers it.
  await script(env, [
    { write: { 'README.md': 'hello world\n', 'a.txt': '\n' }, text: 'Report of iteration 1' },
    { write: { 'b.txt': 'two\n' }, text: '| R1 | contested | The reader is greeted at README.md:1 |' },
    { write: { 'b.txt': 'three\n' }, text: 'Report of iteration 3' },
    { write: { 'a.txt': 'a line\n' }, text: '| R2 | fixed | Done. |' },
    { write: { [`.software-factory/${T}.mr.md`]: mrText(`feat(${T}): Greet the reader`) }, text: 'prepared' },
  ]);
  const again = { output: { ...CLAUDE_FIX, items: [{ ...ITEM, problem: 'It still greets the world.', reopens: 'R1' }] } };
  await reviewScript(env, [{ output: { ...CLAUDE_FIX, items: [ITEM, GATE_ITEM] } }, again, again, { output: CLAUDE_CLEAN }]);
  await codexScript(env, [{ output: GATE_CLEAN }, { output: GATE_CLEAN }, ...(parked ? [CODEX_LIMITED] : []), { exitCode: 3 }, { output: GATE_CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: T });
    assert.equal((await waitFor(served, T, 'needs_human', 2)).error.code, 'review_disputed');
    const settled = await runCli(env, ['settle', 'app', T, 'R1', 'accept', 'Known.']);
    assert.equal(settled.code, 0, settled.stderr);
    if (parked) {
      await waitFor(served, T, 'waiting_limit', 3);
      const resumed = await runCli(env, ['resume', 'app', T]);
      assert.equal(resumed.code, 0, resumed.stderr);
    }
    await waitFor(served, T, 'ready_for_human_review', 4);
    const jobs = new JobStore(env.state);
    assert.match(await readFile(join(jobs.iterationDir('app', T, 3), 'fix.md'), 'utf8'), /^## Fix 3\n\nReview by Claude: The greeting is wrong\.\n\n1\. \[R2, major\] `a\.txt`: It is empty\. Expected: A line\.\n$/);
    const { checkpoint, rounds } = await joined(jobs, T);
    assert.deepEqual(rounds.at(-2), { claude_review: 'findings', codex_gate: 'skipped' });
    const bound = Object.values(checkpoint.attempts).map((record) => record.resultRef?.path);
    for (const record of [await jobs.readReview('app', T, 3), await jobs.readGate('app', T, 3)]) {
      assert.ok(bound.includes(record!.result_attempt!.path), record!.reviewer);
    }
  } finally {
    await stop(served);
  }
};
test('workflow engine, the gate fails beside a Claude fix that raises only an accepted risk while an earlier finding is still open: the round goes on with the open finding', () => carriedRound('J-10', false));
test('workflow engine, the same round when the gate first meets its usage limit and fails after Resume: it goes on with the open finding', () => carriedRound('J-14', true));

// A clean verdict that leaves the marked path package.json unaccepted, stored while the round waits for the
// other reviewer's usage limit: its Fix goes on whatever the other one's run after Resume ends with.
const UNACCEPTED = [{ write: { 'README.md': 'hello reader\n', 'package.json': '{}\n' }, text: 'Report of iteration 1' }, { write: { 'a.txt': 'a line\n' }, text: '| R1 | fixed | Done. |' }];
const acceptedPath = (output: object): object => ({ output: { ...output, accepted_sensitive: ['package.json'] } });
const CLAUDE_LIMITED = { subtype: 'error_during_execution', errors: ["You've hit your limit · try again in 2 hours"] };
for (const { ticket, what, step, reviews, gates, lead, joins, runs } of [
  {
    ticket: 'J-11', what: 'the Claude review meets its usage limit beside a clean gate and fails after Resume', step: 'review', lead: 'Review by Codex: Codex found it right.',
    reviews: [CLAUDE_LIMITED, { noOutput: true }, acceptedPath(CLAUDE_CLEAN)], gates: [{ output: GATE_CLEAN }, acceptedPath(GATE_CLEAN)], joins: { claude_review: 'skipped', codex_gate: 'findings' }, runs: [3, 2],
  },
  {
    ticket: 'J-12', what: 'the Claude review meets its usage limit beside a clean gate and is clean after Resume', step: 'review', lead: 'Review by Claude: Claude found it right.\nReview by Codex: Codex found it right.',
    reviews: [CLAUDE_LIMITED, acceptedPath(CLAUDE_CLEAN), acceptedPath(CLAUDE_CLEAN)], gates: [{ output: GATE_CLEAN }, acceptedPath(GATE_CLEAN)], joins: { claude_review: 'pass', codex_gate: 'findings' }, runs: [3, 2],
  },
  {
    ticket: 'J-13', what: 'the gate meets its usage limit beside a clean Claude review and fails after Resume', step: 'gate', lead: 'Review by Claude: Claude found it right.',
    reviews: [{ output: CLAUDE_CLEAN }, acceptedPath(CLAUDE_CLEAN)], gates: [CODEX_LIMITED, { exitCode: 3 }, acceptedPath(GATE_CLEAN)], joins: { claude_review: 'findings', codex_gate: 'skipped' }, runs: [2, 3],
  },
]) {
  test(`workflow engine, ${what}: the marked path the stored verdict does not accept is the Fix, no stop on the way, each gate run charged once`, async () => {
    const name = `round-parked-${ticket}`;
    const env = await newEnv(name, roundEnv());
    const repo = await newRepo(env, `${name}-repo`, false);
    await workflowEngine(env, repo);
    await putTask(env, repo, ticket, 'Greet the reader');
    await script(env, [...UNACCEPTED, { write: { [`.software-factory/${ticket}.mr.md`]: mrText(`feat(${ticket}): Greet the reader`) }, text: 'prepared' }]);
    await reviewScript(env, reviews);
    await codexScript(env, gates);
    const served = await serve(env);
    try {
      await call(served, 'start', { workspace: 'app', ticket });
      await waitFor(served, ticket, 'waiting_limit', 1);
      const jobs = new JobStore(env.state);
      assert.equal((await jobs.read('app', ticket))!.paused?.step, step);
      const resumed = await runCli(env, ['resume', 'app', ticket]);
      assert.equal(resumed.code, 0, resumed.stderr);
      await waitFor(served, ticket, 'ready_for_human_review', 2);
      assert.ok((await readFile(join(jobs.iterationDir('app', ticket, 1), 'fix.md'), 'utf8')).startsWith(`## Fix 1\n\n${lead}\n\n1. [R1, major] \`package.json\`: Undeclared sensitive path.`));
      assert.ok(!(await readFile(jobs.eventsPath('app', ticket), 'utf8')).includes('"to":"needs_human"'));
      const { checkpoint, rounds } = await joined(jobs, ticket);
      assert.deepEqual(rounds, [joins, { claude_review: 'pass', codex_gate: 'pass' }]);
      assert.deepEqual([(await reviewLog(env)).length, await codexRuns(env)], runs);
      assert.deepEqual(checkpoint.usage.codex_tokens, { total: 1100 * runs[1]!, complete: true });
    } finally {
      await stop(served);
    }
  });
}

test('a Fix saved and not applied (a stop between its file and its turn): the next review round starts that Fix\'s turn as saved, no review runs again for the iteration', async () => {
  const env = await newEnv('round-staged', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'round-staged-repo', false);
  await putTask(env, repo, 'J-6', 'Greet the reader');
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' },
    { write: { 'README.md': 'hello reader\n' }, text: 'Done as saved.' },
    { write: { '.software-factory/J-6.mr.md': mrText('feat(J-6): Greet the reader') }, text: 'prepared' },
  ]);
  // The first review hangs until the Pause kills it; the second is the iteration 2 round.
  await reviewScript(env, [{ delayMs: 60_000, output: CLAUDE_FIX }, { output: CLAUDE_CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'J-6' });
    await waitFor(served, 'J-6', 'awaiting_review', 1);
    const jobs = new JobStore(env.state);
    await waitForReviews(env, 1);
    assert.equal((await runCli(env, ['pause', 'app', 'J-6'])).code, 0);
    // What a stop right after fix.md leaves: the staged inputs, then fix.md; the Task file untouched.
    await jobs.writeLegacyFixIndex('app', 'J-6', []);
    // The decision's note names the workspace settings it used (a guarded workspace, as a Guard
    // decision's): the resumed Fix records those, not the registry's (no guard here).
    await jobs.writeFixLedger('app', 'J-6', 1, { ledger: null, action: 'fix', by: 'factory', counts: { stalled_fixes: 0, least_open: 0 }, note: { by: 'rule', workspace: { name: 'app', readCheckout: repo, workCheckout: repo, guard: true } } });
    await jobs.writeFix('app', 'J-6', { kind: 'iteration', n: 1 }, '## Fix 1\n\nStaged before the stop.\n');
    assert.ok(!(await taskFile(repo, 'J-6')).includes('## Fix'));
    const resumed = await runCli(env, ['resume', 'app', 'J-6']);
    assert.equal(resumed.code, 0, resumed.stderr);
    await waitFor(served, 'J-6', 'ready_for_human_review', 2);
    const text = await taskFile(repo, 'J-6');
    assert.ok(text.endsWith('\n\n## Fix 1\n\nStaged before the stop.\n'), text);
    const job = (await jobs.read('app', 'J-6'))!;
    assert.deepEqual([job.fixes, job.stalled_fixes, job.least_open, job.last_applied_fix], [1, 0, 0, { n: 1, visibility: 'full' }]);
    // Two review runs: the killed one and iteration 2's; iteration 1's round never ran again.
    assert.equal((await reviewLog(env)).length, 1);
    assert.equal(await readFile(join(env.home, 'fake-review.count'), 'utf8'), '2');
    assert.ok((await fakeLog(env))[1]!.prompt.startsWith('/implement .software-factory/J-6.md Fix 1\n'));
    // The Fix's decision row (to working, action fix) observed the saved note's workspace settings.
    const dir = jobs.dir('app', 'J-6');
    const rows = (await readFile(join(dir, 'decisions.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { action: string; to: string; settings: string });
    const fixRow = rows.find((row) => row.action === 'fix' && row.to === 'working');
    assert.ok(fixRow !== undefined, JSON.stringify(rows.map((row) => [row.action, row.to])));
    const snapshot = JSON.parse(await readFile(join(dir, 'decision-settings', `${fixRow.settings}.json`), 'utf8')) as { settings: { workspace: { guard: boolean } } };
    assert.equal(snapshot.settings.workspace.guard, true);
    // A later turn's row observes the registry's workspace again (no guard).
    const later = rows.findLast((row) => row.to === 'ready_for_human_review');
    assert.ok(later !== undefined);
    assert.equal((JSON.parse(await readFile(join(dir, 'decision-settings', `${later.settings}.json`), 'utf8')) as { settings: { workspace: { guard: boolean } } }).settings.workspace.guard, false);
  } finally {
    await stop(served);
  }
});

test('a review Fix of a Claude-only job and of a gate-only job, committed and not applied when sf serve and the runner die, is resumed from fix-ledger.json after the restart: its decision row records its result reference with no coverage gap', async () => {
  const cases: Array<{ ticket: string; env: Record<string, string>; file: string; claude: unknown[]; gate: unknown[] }> = [
    { ticket: 'J-7', env: { SF_REVIEW: 'on' }, file: 'review.json', claude: [{ output: CLAUDE_FIX }, { output: CLAUDE_CLEAN }], gate: [] },
    { ticket: 'J-8', env: { ...roundEnv(), SF_CLAUDE_REVIEW: 'ticket' }, file: 'gate.json', claude: [], gate: [{ output: GATE_FIX }, { output: GATE_CLEAN }] },
  ];
  type Row = { action: string; to: string; iteration: number; results?: Array<{ path: string }> };
  for (const { ticket, env: extra, file, claude, gate } of cases) {
    const env = await newEnv(`round-note-${ticket}`, extra);
    const repo = await newRepo(env, `round-note-${ticket}-repo`, false);
    await putTask(env, repo, ticket, 'Greet the reader');
    // The first Fix turn hangs until the crash; the resumed Fix's turn answers it.
    await script(env, [
      { write: { 'README.md': 'hello world\n', 'a.txt': '\n' }, text: 'Report of iteration 1' },
      { delayMs: 60_000 },
      { write: { 'README.md': 'hello reader\n', 'a.txt': 'a line\n' }, text: '| R1 | fixed | Done. |' },
      { write: { [`.software-factory/${ticket}.mr.md`]: mrText(`feat(${ticket}): Greet the reader`) }, text: 'prepared' },
    ]);
    await reviewScript(env, claude);
    await codexScript(env, gate);
    const jobs = new JobStore(env.state);
    const dir = jobs.dir('app', ticket);
    const rowsOf = async (): Promise<Row[]> => (await readFile(join(dir, 'decisions.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Row);
    let served = await serve(env);
    try {
      await call(served, 'start', { workspace: 'app', ticket });
      await turnsStarted(env, 2);
    } finally {
      await crash(env, served, ticket);
    }
    // The saved pair is the round's own, written by the factory; the saved note holds only the file
    // the round held, no hole for the reviewer that did not run.
    const saved = (await jobs.readFixLedger('app', ticket, 1))!;
    assert.deepEqual(saved.note?.iterationResults, [file], ticket);
    assert.ok((await readFile(join(dir, 'iterations', '001', 'fix.md'), 'utf8')).startsWith('## Fix 1\n'));
    // job.json as it was before the Fix's transition: the pair committed, not applied.
    const { last_applied_fix: _applied, stalled_fixes: _stalled, least_open: _least, ...unapplied } = (await jobs.read('app', ticket))!;
    await jobs.write({ ...unapplied, state: 'awaiting_review', fixes: 0, gate_fixes: 0 });
    const before = (await rowsOf()).length;
    served = await serve(env);
    try {
      await waitFor(served, ticket, 'ready_for_human_review', 2);
      const job = (await jobs.read('app', ticket))!;
      assert.deepEqual([job.fixes, job.last_applied_fix], [1, { n: 1, visibility: 'full' }], ticket);
      // The resumed Fix's row (after the restart), made from the note read back from fix-ledger.json.
      const fixRow = (await rowsOf()).slice(before).find((row) => row.action === 'fix' && row.to === 'working');
      assert.ok(fixRow?.results?.some((ref) => ref.path === `iterations/001/${file}`), `${ticket}: ${JSON.stringify(fixRow)}`);
      assert.doesNotMatch(await readFile(join(dir, 'runner.log'), 'utf8').catch(() => ''), /coverage gap: result/u, ticket);
    } finally {
      await stop(served);
    }
  }
});

// sf serve and the job's runner both die, as in a crash: a turn they ran never settles.
async function crash(env: Env, served: Awaited<ReturnType<typeof serve>>, ticket: string): Promise<void> {
  const pid = Number((await readFile(join(env.state, 'jobs', 'app', ticket, 'runner.pid'), 'utf8')).trim().split(' ')[0]);
  await stop(served, 'SIGKILL');
  process.kill(-pid, 'SIGKILL');
  const deadline = Date.now() + 20_000;
  for (;;) {
    let gone: boolean;
    try {
      process.kill(pid, 0);
      gone = (await readFile(`/proc/${pid}/stat`, 'utf8')).split(') ')[1]!.startsWith('Z');
    } catch { // no such process: it is gone
      gone = true;
    }
    if (gone) {
      return;
    }
    assert.ok(Date.now() < deadline, 'timed out waiting for the runner to die');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// Resolves once the fake Claude review started count runs.
async function waitForReviews(env: Env, count: number): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Number(await readFile(join(env.home, 'fake-review.count'), 'utf8').catch(() => '0')) < count) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${count} review run(s)`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
