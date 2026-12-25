// End-to-end tests of the last review after a clean round with the real sf serve, the fake Claude
// (its --json-schema runs are the Claude reviews and the last reviews, in order) and a skill folder
// under the test's home: none without last_review_skill; one read-only session per clean iteration
// that reads the skill's copy, the Task file and the Patch, and whose comments are stored with the
// iteration and go into no MR text; MR preparation's commit waits for it; a failure runs once more,
// and a second one (an error, a skill folder without SKILL.md) stops the job on last_review_failed
// before the commit, whose Retry runs it again or, with last_review_skill removed, prepares the MR
// without it; an Accept over a stop runs it before the commit, a quick fix none, and the end of a
// move's conflict turn is not stopped for one; Abort leaves no record; a Tests Fix's new iteration replaces the earlier iteration's run with its own;
// what the user told the job is in the prompt of the iteration that followed it, not in an earlier one's.
// Each session leaves one unified result in its run's iteration with what it measured: a failed one
// and its retry, one whose stream failed after its result, and one cancelled by Abort, by a newer
// iteration's run or by a reset (in the archived job, not the ticket's next one) as cancelled. On the
// workflow engine, Retry at a failed capture or last review runs that step again and stays on it. On
// both engines a list at the step in a workflow file decides before last_review_skill: its skills are
// the method, an empty one or one switched off runs none, and the job keeps the list it recorded.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { verifiedScreenshots } from '../src/dashboard-screenshots.js';
import { lastReviewNotStarted, lastReviewRecord, lastReviewStop } from '../src/execution/last-review-step.js';
import { type Job, JobStore } from '../src/jobs.js';
import { skillSha256 } from '../src/last-review.js';
import { saveRegistry, type Workspace } from '../src/registry.js';
import { REVIEW_DENIED_TOOLS } from '../src/review.js';
import { parseResult, type ReviewResult } from '../src/review-results.js';
import { writeTask } from '../src/task-file.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { SNAPSHOT_FILE } from '../src/workflow-snapshot.js';
import { type FakeChromeMode, ONE_PIXEL_PNG, seedFixturePackage, writeFakeChrome } from './support/fake-chrome.js';
import { gateEnv } from './support/gate.js';
import { assertPathDenials, call, codexScript, type Env, FAKE_SKILLS, fakeLog, git, newEnv, newRepo, putTask, reviewLog, reviewScript, runCli, script, serve, stop, task, temp, waitFor } from './support/harness.js';

const ENV = { SF_REVIEW: 'on', SF_GATE: 'off', SF_SIMPLIFY: 'off' };
const CLEAN = { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] };
const FIX = { verdict: 'fix', summary: 'Unchecked.', items: [{ path: 'README.md', problem: 'It greets anyone.', expected: 'Check the reader first.', severity: 'blocker' }], accepted_sensitive: [] };
const COMMENT_TEXT = 'Say which reader the greeting is for.';
const ANSWER = { summary: 'One naming question.', comments: [{ path: './README.md', line: 1, text: COMMENT_TEXT, kind: 'question' }] };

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
  } catch {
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

async function events(env: Env, ticket: string): Promise<Array<Record<string, any>>> {
  return (await readFile(new JobStore(env.state).eventsPath('app', ticket), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, any>);
}

const lastReviewEvents = async (env: Env, ticket: string): Promise<Array<Record<string, any>>> => (await events(env, ticket)).filter((event) => event.type === 'last_review');
// The Implementer turns that ended: their result messages (a review's messages are review_message events).
const turnsEnded = async (env: Env, ticket: string): Promise<number> => (await events(env, ticket)).filter((event) => event.type === undefined && event.message?.type === 'result').length;
const lastReviewPath = (env: Env, ticket: string, iteration: number): string => join(new JobStore(env.state).iterationDir('app', ticket, iteration), 'last-review.json');
// The last review's unified results in a job directory's iteration (name: the job's directory, an
// archived one's too), in attempt order; every one must parse.
async function lastReviewResults(env: Env, name: string, iteration: number): Promise<ReviewResult[]> {
  const dir = new JobStore(env.state).iterationDir('app', name, iteration);
  const names = (await readdir(dir)).filter((file) => file.startsWith('last-review.result-')).sort();
  return Promise.all(names.map(async (file) => {
    const result = parseResult(JSON.parse(await readFile(join(dir, file), 'utf8')));
    assert.ok(result !== undefined, file);
    return result;
  }));
}
// A result's status, reason, findings count and measurements.
const shapeOf = (result: ReviewResult): unknown[] => [result.status, result.reason, result.findings.length, result.metrics.tokens, result.metrics.cost_usd];
// The counters of a measured session, as usage and as modelUsage give them, and what a result keeps of them.
const USAGE = { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 800, cache_creation_input_tokens: 50 };
const USAGE_TOKENS = { input: 970, cached_input: 800, output: 30 };
const MODEL_USAGE = { 'fake-model': { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 100, cacheCreationInputTokens: 0, costUSD: 0.03 } };
const MODEL_TOKENS = { input: 110, cached_input: 100, output: 5 };
const jobOf = async (env: Env, ticket: string): Promise<Record<string, any>> => (await new JobStore(env.state).read('app', ticket)) as unknown as Record<string, any>;

// A skill folder under the test's home: SKILL.md (front matter, then its body) and CHECKLIST.md;
// without SKILL.md when skill is false.
async function skillFolder(env: Env, name: string, skill = true): Promise<string> {
  const dir = join(env.home, name);
  await mkdir(dir, { recursive: true });
  if (skill) {
    await writeFile(join(dir, 'SKILL.md'), '---\nname: team-review\ndescription: How the team reads a change.\n---\n# Team review\n\nRead every changed line as its next reader would.\n');
  }
  await writeFile(join(dir, 'CHECKLIST.md'), '- Names say what they hold.\n');
  return dir;
}

// Workspace app (no origin) with last_review_skill set to skill and, given, its test_command; the
// factory's settings are ENV unless given.
async function lastReviewEnv(name: string, options: { skill?: boolean; command?: string; settings?: Record<string, string> } = {}): Promise<{ env: Env; repo: string; skill: string }> {
  const env = await newEnv(name, options.settings ?? ENV);
  const repo = await newRepo(env, `${name}-repo`, false);
  const skill = await skillFolder(env, 'team-review', options.skill ?? true);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, last_review_skill: skill, ...(options.command !== undefined ? { test_command: options.command } : {}) } } }, env.config);
  return { env, repo, skill };
}

test('LR2-1: without last_review_skill a job reaches ready_for_human_review with no last review', async () => {
  const env = await newEnv('last-review-none', ENV);
  const repo = await newRepo(env, 'last-review-none-repo', false);
  await putTask(env, repo, 'L-1', 'Greet the reader');
  await script(env, cleanTurns('L-1'));
  await reviewScript(env, [{ output: CLEAN }, { output: ANSWER }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-1' });
    await waitFor(served, 'L-1', 'ready_for_human_review', 1);
    assert.equal((await reviewLog(env)).length, 1);
    assert.equal(await exists(lastReviewPath(env, 'L-1', 1)), false);
    assert.deepEqual(await lastReviewEvents(env, 'L-1'), []);
  } finally {
    await stop(served);
  }
});

test('LR2-2, LR2-3: one read-only session after the clean round holds the commit until it ends; its comments are stored, never in the MR text', async () => {
  const { env, repo, skill } = await lastReviewEnv('last-review-run');
  await putTask(env, repo, 'L-2', 'Greet the reader');
  await script(env, cleanTurns('L-2'));
  await reviewScript(env, [{ output: CLEAN }, { output: ANSWER, startFile: 'lr-started', waitFile: 'lr' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-2' });
    await until(() => exists(join(env.home, 'lr-started')), 'the last review to start');
    // LR2-3: the MR text turn ends while the last review waits; MR preparation holds before its commit.
    await until(async () => (await turnsEnded(env, 'L-2')) === 2, 'the MR text turn to end');
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const held = await jobOf(env, 'L-2');
    assert.deepEqual([held.state, held.prepared_commit], ['preparing_mr', null]);
    await writeFile(join(env.home, 'lr'), '');
    await waitFor(served, 'L-2', 'ready_for_human_review', 1);
    assert.notEqual((await jobOf(env, 'L-2')).prepared_commit, null);

    // LR2-2: the session, its prompt and its record.
    const log = await reviewLog(env);
    assert.equal(log.length, 2);
    const run = log[1]!;
    const worktree = join(env.state, 'worktrees', 'app', 'L-2');
    assert.equal(run.cwd, worktree);
    assert.ok(run.argv.join(' ').includes('Read,Grep,Glob'), run.argv.join(' '));
    assertPathDenials(run.argv, env, worktree, REVIEW_DENIED_TOOLS);
    assert.match(run.prompt, /^Last review of ticket L-2, iteration 1: /);
    assert.ok(run.prompt.includes('Read every changed line as its next reader would.'), run.prompt);
    assert.ok(!run.prompt.includes('name: team-review'), run.prompt);
    assert.ok(run.prompt.includes('<skill_file path="CHECKLIST.md">\n- Names say what they hold.\n</skill_file>'), run.prompt);
    assert.ok(run.prompt.includes('<task_file path=".software-factory/L-2.md">'), run.prompt);
    assert.match(run.prompt, /<patch>[\s\S]*\+hello reader[\s\S]*<\/patch>/);

    const jobs = new JobStore(env.state);
    const record = await jobs.readLastReview('app', 'L-2', 1);
    assert.ok(record !== undefined && 'comments' in record, JSON.stringify(record));
    assert.equal(record.reviewer, 'last_review');
    assert.equal(record.summary, ANSWER.summary);
    assert.deepEqual(record.comments, [{ id: 'C1', path: 'README.md', line: 1, text: COMMENT_TEXT, kind: 'question' }]);
    assert.deepEqual(record.skill, { path: skill, sha256: await skillSha256(skill), files: 2 });
    assert.ok(await exists(jobs.lastReviewSkillDir('app', 'L-2')));
    assert.deepEqual(await jobs.readLastReviewSkill('app', 'L-2'), record.skill);
    const ended = await lastReviewEvents(env, 'L-2');
    assert.deepEqual(ended.map((event) => ({ ...event, ts: undefined })), [{ ts: undefined, iteration: 1, type: 'last_review', comments: 1 }]);
    assert.ok(!(await jobs.readMrText('app', 'L-2'))!.includes(COMMENT_TEXT));
  } finally {
    await stop(served);
  }
});

// The message of last_review_failed after two failed runs whose last error is error.
const failedTwice = (iteration: number, error: string): string =>
  `The last review of iteration ${iteration} failed after one retry: ${error} The MR was not prepared. Retry runs it again with the MR preparation; to go on without it, remove last_review_skill from the workspace in workspaces.json, then Retry.`;

// The job stopped on last_review_failed before its commit: no prepared commit, nothing handed
// over, its branch still at its base. Returns the stop.
async function stoppedBeforeCommit(env: Env, served: Awaited<ReturnType<typeof serve>>, repo: string, ticket: string): Promise<{ code: string; message: string }> {
  const stopped = await waitFor(served, ticket, 'needs_human', 1);
  assert.equal(stopped.error.code, 'last_review_failed', JSON.stringify(stopped.error));
  const job = await jobOf(env, ticket);
  assert.deepEqual([job.prepared_commit, job.handover], [null, undefined]);
  assert.equal(git(repo, 'rev-parse', `refs/heads/${job.branch}`).trim(), job.base_commit);
  return stopped.error;
}

const BROKE = { subtype: 'error_during_execution', errors: ['The last review broke.'] };
const BROKE_AGAIN = { subtype: 'error_during_execution', errors: ['The last review broke again.'] };

test('LF-1 (LR2-4): a last review that fails twice stops the job on last_review_failed before the commit; nothing is handed over; a timed-out outcome names the time limit', async () => {
  const { env, repo } = await lastReviewEnv('last-review-failed');
  await putTask(env, repo, 'L-3', 'Greet the reader');
  await script(env, cleanTurns('L-3'));
  // The second run fails only once the MR text turn has ended: the held preparation stops at its end.
  await reviewScript(env, [{ output: CLEAN }, BROKE, { ...BROKE_AGAIN, startFile: 'lr-again-started', waitFile: 'lr-again' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-3' });
    await until(() => exists(join(env.home, 'lr-again-started')), 'the second run to start');
    await until(async () => (await turnsEnded(env, 'L-3')) === 2, 'the MR text turn to end');
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal((await jobOf(env, 'L-3')).state, 'preparing_mr');
    await writeFile(join(env.home, 'lr-again'), '');
    const error = await stoppedBeforeCommit(env, served, repo, 'L-3');
    assert.equal((await reviewLog(env)).length, 3);
    const record = await new JobStore(env.state).readLastReview('app', 'L-3', 1);
    assert.ok(record !== undefined && 'error' in record, JSON.stringify(record));
    assert.match(record.error, /The last review broke again\./);
    assert.equal(record.timed_out, false);
    assert.equal(error.message, failedTwice(1, record.error));
    const [ended, ...more] = await lastReviewEvents(env, 'L-3');
    assert.deepEqual(more, []);
    assert.equal(ended!.comments, 0);
    assert.equal(ended!.error, record.error);
    assert.equal('timed_out' in ended!, false);
  } finally {
    await stop(served);
  }

  const at = '2026-11-21T10:00:00.000Z';
  const timedOut = lastReviewRecord({ ok: false, message: 'The last review was aborted.', model: null, startedAt: at, endedAt: at, timedOut: true }, null);
  assert.deepEqual(timedOut, { reviewer: 'last_review', error: 'The last review timed out after 10 minutes.', timed_out: true, skill: null, started_at: at, ended_at: at });
});

test('lastReviewStop: with a skill, no successful record stops the commit; no skill, a quick fix and the end of a conflict turn (the move of a part) pass', async () => {
  const jobs = new JobStore(join(temp, 'last-review-stop-state'));
  const at = '2026-11-21T10:00:00.000Z';
  const job = {
    workspace: 'app', ticket: 'L-11', branch: 'L-11-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null, prepared_commit: null,
    mr_attempts: 1, mr_conflict_turn: false, state: 'preparing_mr', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, mr: null, created_at: at, updated_at: at,
  } as Job;
  const didNotRun = 'The last review of iteration 1 did not run. The MR was not prepared. Retry runs it with the MR preparation.';
  const KEY = { key: '/skills/team-review' };
  assert.equal(await lastReviewStop(jobs, job, KEY), didNotRun);
  assert.equal(await lastReviewStop(jobs, job, undefined), undefined);
  assert.equal(await lastReviewStop(jobs, { ...job, quick_fix: {} as Job['quick_fix'] }, KEY), undefined);
  // The conflict turn of a move (or of a preparation whose commit passed the check) ends with no last review.
  assert.equal(await lastReviewStop(jobs, { ...job, mr_conflict_turn: true }, KEY), undefined);

  await mkdir(jobs.iterationDir('app', 'L-11', 1), { recursive: true });
  const failed = lastReviewRecord({ ok: false, message: 'The last review broke.', model: null, startedAt: at, endedAt: at, timedOut: false }, null);
  await jobs.writeLastReview('app', 'L-11', 1, failed);
  assert.equal(await lastReviewStop(jobs, job, KEY), failedTwice(1, 'The last review broke.'));
  assert.equal(await lastReviewStop(jobs, { ...job, mr_conflict_turn: true }, KEY), undefined);
  // A list's text names the workflow file and makes the error a sentence.
  const list = { folder: '/skills', skills: ['tdd'] };
  const listed = 'The last review of iteration 1 failed after one retry: The last review broke. The MR was not prepared. Retry runs it again with the MR preparation; to go on without it, turn the step last_review off in the workflow file, then restart the job and keep its files.';
  assert.equal(await lastReviewStop(jobs, job, list), listed);
  await jobs.writeLastReview('app', 'L-11', 1, { ...failed, error: 'The last review broke' } as typeof failed);
  assert.equal(await lastReviewStop(jobs, job, list), listed);
  // A record that cannot be read is no run.
  await writeFile(join(jobs.iterationDir('app', 'L-11', 1), 'last-review.json'), '{ not json');
  assert.equal(await lastReviewStop(jobs, job, KEY), didNotRun);
  assert.equal(await lastReviewStop(jobs, job, list), didNotRun);
  await jobs.writeLastReview('app', 'L-11', 1, { reviewer: 'last_review', summary: 'Fine.', comments: [], dropped: 0, skill: { path: '/skills/team-review', sha256: 'a'.repeat(64), files: 1 }, cost_usd: null, model: null, started_at: at, ended_at: at });
  assert.equal(await lastReviewStop(jobs, job, KEY), undefined);
});

test('LF-2: a last review that fails once runs again; its comments are stored and the job is ready', async () => {
  const { env, repo } = await lastReviewEnv('last-review-again');
  await putTask(env, repo, 'L-8', 'Greet the reader');
  await script(env, cleanTurns('L-8'));
  await reviewScript(env, [{ output: CLEAN }, { ...BROKE, usage: USAGE, costTotal: 0.02 }, { output: ANSWER, modelUsage: MODEL_USAGE, costTotal: 0.03 }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-8' });
    await waitFor(served, 'L-8', 'ready_for_human_review', 1);
    const log = await reviewLog(env);
    assert.equal(log.length, 3);
    // The second run had the same input.
    assert.equal(log[2]!.prompt, log[1]!.prompt);
    const record = await new JobStore(env.state).readLastReview('app', 'L-8', 1);
    assert.ok(record !== undefined && 'comments' in record, JSON.stringify(record));
    assert.deepEqual(record.comments.map((comment) => comment.text), [COMMENT_TEXT]);
    // The first failure is in the runner's log only.
    assert.deepEqual((await lastReviewEvents(env, 'L-8')).map((event) => ({ ...event, ts: undefined })), [{ ts: undefined, iteration: 1, type: 'last_review', comments: 1 }]);
    assert.notEqual((await jobOf(env, 'L-8')).prepared_commit, null);
    // One result per session, each with what it measured: the failed one too.
    assert.deepEqual((await lastReviewResults(env, 'L-8', 1)).map(shapeOf), [['fail', null, 0, USAGE_TOKENS, 0.02], ['pass', null, 1, MODEL_TOKENS, 0.03]]);
  } finally {
    await stop(served);
  }
});

test('a last review whose stream fails after its result runs again; the failed session keeps what its result measured', async () => {
  const { env, repo } = await lastReviewEnv('last-review-stream');
  await putTask(env, repo, 'L-10', 'Greet the reader');
  await script(env, cleanTurns('L-10'));
  await reviewScript(env, [{ output: CLEAN }, { output: ANSWER, usage: USAGE, costTotal: 0.02, exitAfterResult: 1 }, { output: ANSWER, usage: USAGE, costTotal: 0.04 }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-10' });
    await waitFor(served, 'L-10', 'ready_for_human_review', 1);
    assert.equal((await reviewLog(env)).length, 3);
    assert.deepEqual((await lastReviewResults(env, 'L-10', 1)).map(shapeOf), [['fail', null, 0, USAGE_TOKENS, 0.02], ['pass', null, 1, USAGE_TOKENS, 0.04]]);
    const record = await new JobStore(env.state).readLastReview('app', 'L-10', 1);
    assert.ok(record !== undefined && 'comments' in record && record.cost_usd === 0.04, JSON.stringify(record));
    assert.deepEqual((await lastReviewEvents(env, 'L-10')).map((event) => [event.iteration, event.comments]), [[1, 1]]);
  } finally {
    await stop(served);
  }
});

test('LR2-5: a job fixed once runs one last review, of its clean iteration 2', async () => {
  const { env, repo } = await lastReviewEnv('last-review-fixed');
  await putTask(env, repo, 'L-4', 'Greet the reader');
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' },
    { write: { 'README.md': 'hello reader\n' }, text: '| R1 | fixed | Checked now. |' },
    { write: { '.software-factory/L-4.mr.md': mrText('L-4') }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: FIX }, { output: CLEAN }, { output: ANSWER }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-4' });
    await waitFor(served, 'L-4', 'ready_for_human_review', 2);
    const log = await reviewLog(env);
    assert.equal(log.length, 3);
    assert.match(log[2]!.prompt, /^Last review of ticket L-4, iteration 2: /);
    assert.equal(await exists(lastReviewPath(env, 'L-4', 1)), false);
    assert.ok(await exists(lastReviewPath(env, 'L-4', 2)));
    assert.deepEqual((await lastReviewEvents(env, 'L-4')).map((event) => event.iteration), [2]);
  } finally {
    await stop(served);
  }
});

test('a message to the ready job: the last review of the next iteration has it in its prompt; the one before had none', async () => {
  const { env, repo } = await lastReviewEnv('last-review-told');
  await putTask(env, repo, 'L-12', 'Greet the reader');
  await script(env, [
    ...cleanTurns('L-12'),
    { write: { 'README.md': 'No people yet\n' }, text: 'Report of iteration 2' },
    { write: { '.software-factory/L-12.mr.md': mrText('L-12') }, text: 'prepared again' },
  ]);
  await reviewScript(env, [{ output: CLEAN }, { output: ANSWER }, { output: CLEAN }, { output: ANSWER }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-12' });
    await waitFor(served, 'L-12', 'ready_for_human_review', 1);
    const said = await runCli(env, ['say', 'app', 'L-12', 'Write', 'No people yet.']);
    assert.equal(said.code, 0, said.stdout + said.stderr);
    await waitFor(served, 'L-12', 'ready_for_human_review', 2);
    const prompts = (await reviewLog(env)).map((run) => run.prompt).filter((prompt) => prompt.startsWith('Last review of ticket L-12, '));
    assert.deepEqual(prompts.map((prompt) => /iteration (\d+):/.exec(prompt)![1]), ['1', '2']);
    assert.ok(!prompts[0]!.includes('user_decisions'), prompts[0]);
    assert.match(prompts[1]!, /\n<\/task_file>\n\n<user_decisions>\n<user_message iteration="2" at="[^"]+">\nWrite No people yet\.\n<\/user_message>\n<\/user_decisions>\n\n<patch>\n/);
    assert.match(prompts[1]!, /\n- The user's messages to the job [^\n]* Never ask to undo what a message asked for\. [^\n]*\n- Do not spawn sub-agents/);
  } finally {
    await stop(served);
  }
});

test('LF-3 (LR2-6): a skill folder without SKILL.md fails twice and stops the job; with last_review_skill removed from the registry, Retry prepares the MR', async () => {
  const { env, repo, skill } = await lastReviewEnv('last-review-noskill', { skill: false });
  await putTask(env, repo, 'L-5', 'Greet the reader');
  await script(env, [...cleanTurns('L-5'), { write: { '.software-factory/L-5.mr.md': mrText('L-5') }, text: 'prepared again' }]);
  await reviewScript(env, [{ output: CLEAN }, { output: ANSWER }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-5' });
    const error = await stoppedBeforeCommit(env, served, repo, 'L-5');
    // No session ran: both runs failed before it.
    assert.equal((await reviewLog(env)).length, 1);
    const record = await new JobStore(env.state).readLastReview('app', 'L-5', 1);
    assert.ok(record !== undefined && 'error' in record, JSON.stringify(record));
    assert.equal(record.error, `The last review's skill folder ${skill} has no SKILL.md.`);
    assert.deepEqual([record.timed_out, record.skill], [false, null]);
    assert.equal(error.message, failedTwice(1, record.error));
    assert.deepEqual((await lastReviewEvents(env, 'L-5')).map((event) => event.error), [record.error]);

    await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo } } }, env.config);
    const retried = await runCli(env, ['retry', 'app', 'L-5']);
    assert.equal(retried.code, 0, retried.stdout + retried.stderr);
    await waitFor(served, 'L-5', 'ready_for_human_review', 1);
    assert.notEqual((await jobOf(env, 'L-5')).prepared_commit, null);
    assert.equal((await reviewLog(env)).length, 1);
    assert.equal((await lastReviewEvents(env, 'L-5')).length, 1);
  } finally {
    await stop(served);
  }
});

// The workflow engine (SF_TEST_ENGINE: the runner's dispatch runs the job's frozen workflow), the review on, a test command.
const WORKFLOW_ENV = { ...ENV, SF_TEST_ENGINE: 'workflow' };
const checkpointOf = async (env: Env, ticket: string): Promise<{ position: { stepId: string }; results: Record<string, { status: string }> }> =>
  JSON.parse(await readFile(join(env.state, 'jobs', 'app', ticket, 'workflow.checkpoint.json'), 'utf8')) as never;

// A test command that passes and counts its runs.
const COUNTED = 'echo run >> "$HOME/test-runs"';
const testRuns = async (env: Env): Promise<number> => (await readFile(join(env.home, 'test-runs'), 'utf8').catch(() => '')).split('\n').length - 1;

// What a Retry of a failed step leaves as it is on the workflow: no pin on either record, the counters, the commands recorded and the snapshot.
async function stateOf(env: Env, ws: string, ticket: string): Promise<unknown> {
  const jobs = new JobStore(env.state);
  const dir = jobs.dir(ws, ticket);
  const checkpoint = JSON.parse(await readFile(join(dir, CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
  return {
    pins: [(await jobs.read(ws, ticket))!.workflow_superseded, checkpoint.superseded], counters: checkpoint.counters,
    commands: [...Object.keys(checkpoint.continuations ?? {}), ...checkpoint.decisions.applied].filter((id) => id.startsWith('command:')), snapshot: await readFile(join(dir, SNAPSHOT_FILE), 'utf8'),
  };
}

// sf retry of the stopped job, whose state was before: ready, on the workflow still.
async function retriedToReady(env: Env, ws: string, ticket: string, before: unknown): Promise<void> {
  assert.deepEqual((before as { pins: unknown[] }).pins, [undefined, undefined]);
  const retried = await runCli(env, ['retry', ws, ticket]);
  assert.equal(retried.code, 0, retried.stdout + retried.stderr);
  const jobs = new JobStore(env.state);
  await until(async () => ['ready_for_human_review', 'needs_human'].includes((await jobs.read(ws, ticket))!.state), `${ticket} to wait for the user`, 60_000);
  const job = (await jobs.read(ws, ticket))!;
  assert.equal(job.state, 'ready_for_human_review', JSON.stringify(job.error));
  assert.deepEqual(await stateOf(env, ws, ticket), before);
}

test('the workflow engine: the last review launches once, when dispatch reaches its eligible step after the MR text; MR preparation waits for it, and its pass lets dispatch go on to the commit', async () => {
  const { env, repo } = await lastReviewEnv('last-review-workflow', { command: 'true', settings: WORKFLOW_ENV });
  await putTask(env, repo, 'L-20', 'Greet the reader');
  await script(env, cleanTurns('L-20'));
  await reviewScript(env, [{ output: CLEAN }, { output: ANSWER, startFile: 'lr-started', waitFile: 'lr' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-20' });
    await until(() => exists(join(env.home, 'lr-started')), 'the last review to start');
    // Launched by dispatch: only once the MR text turn ended, dispatch's cursor at the last review, the commit waiting.
    assert.equal(await turnsEnded(env, 'L-20'), 2, 'no early launch beside MR preparation');
    assert.equal((await checkpointOf(env, 'L-20')).position.stepId, 'last_review');
    const held = await jobOf(env, 'L-20');
    assert.deepEqual([held.state, held.prepared_commit], ['preparing_mr', null]);
    await writeFile(join(env.home, 'lr'), '');
    await waitFor(served, 'L-20', 'ready_for_human_review', 1);
    assert.equal((await reviewLog(env)).length, 2, 'the Claude review and one last review');
    assert.equal((await checkpointOf(env, 'L-20')).results.last_review?.status, 'pass');
    assert.notEqual((await jobOf(env, 'L-20')).prepared_commit, null);
  } finally {
    await stop(served);
  }
});

test('the workflow engine and the budget: a simplification pass that offers nothing and a passing last review each settle their bound result\'s cost; the Claude total stays complete through ready', async () => {
  const { env, repo } = await lastReviewEnv('last-review-workflow-budget', { command: 'true', settings: { ...WORKFLOW_ENV, SF_SIMPLIFY: 'on' } });
  await putTask(env, repo, 'L-21', 'Greet the reader');
  // A Fix round first: the simplification pass runs only after review fixes.
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' },
    { write: { 'README.md': 'hello reader\n' }, text: '| R1 | fixed | Checked now. |' },
    { write: { '.software-factory/L-21.mr.md': mrText('L-21') }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: FIX }, { output: CLEAN }, { output: { summary: 'Nothing to simplify.', suggestions: [] } }, { output: ANSWER }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-21' });
    await waitFor(served, 'L-21', 'ready_for_human_review', 2);
    const checkpoint = await checkpointOf(env, 'L-21') as unknown as { attempts: Record<string, { stepId: string; disposition: string; resultRef?: { path: string } }>; usage: { claude_usd: { total: number; complete: boolean } } };
    const dir = join(env.state, 'jobs', 'app', 'L-21');
    for (const stepId of ['simplify', 'last_review']) {
      const record = Object.values(checkpoint.attempts).find((each) => each.stepId === stepId)!;
      assert.equal(record.disposition, 'completed', stepId);
      const bound = JSON.parse(await readFile(join(dir, record.resultRef!.path), 'utf8')) as { metrics: { cost_usd: number | null } };
      assert.equal(typeof bound.metrics.cost_usd, 'number', `${stepId} measured`);
    }
    assert.equal(checkpoint.usage.claude_usd.complete, true, JSON.stringify(checkpoint.usage));
  } finally {
    await stop(served);
  }
});

// The message of mr_failed at a last review the job has no skill for.
const NO_SKILL = 'The last review of iteration 1 could not start: the job has no skill for it. Name one in steps.last_review.skills of the workflow file, then restart the job and keep its files.';

test('lastReviewNotStarted: a job with a skill for its last review only retries; one without is told where to name it', () => {
  assert.equal(lastReviewNotStarted(2, true), 'The last review of iteration 2 could not start. Retry prepares the MR again.');
  assert.equal(lastReviewNotStarted(1, false), NO_SKILL);
});

test('the workflow engine: a last review dispatch reaches on a job without a list, pinned skills or last_review_skill cannot start: MR preparation stops (mr_failed) naming the list, never last_review_failed; once last_review_skill is set, Retry starts it on the workflow', async () => {
  const env = await newEnv('last-review-workflow-unset', WORKFLOW_ENV);
  const repo = await newRepo(env, 'last-review-workflow-unset-repo', false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'true' } } }, env.config);
  // An overlay that makes the last review eligible without the setting.
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  await writeFile(join(env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\nsteps:\n  last_review: {when: {fact: review_enabled, equals: true}}\n');
  await putTask(env, repo, 'L-21', 'Greet the reader');
  await script(env, cleanTurns('L-21'));
  await reviewScript(env, [{ output: CLEAN }, { output: ANSWER }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-21' });
    const stopped = await waitFor(served, 'L-21', 'needs_human', 1);
    assert.equal(stopped.error.code, 'mr_failed', JSON.stringify(stopped.error));
    assert.equal(stopped.error.message, NO_SKILL);
    assert.equal((await reviewLog(env)).length, 1, 'no last review ran');
    // With the setting, Retry starts it: no text turn again.
    const before = await stateOf(env, 'app', 'L-21');
    await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'true', last_review_skill: await skillFolder(env, 'team-review') } } }, env.config);
    await retriedToReady(env, 'app', 'L-21', before);
    assert.deepEqual([(await reviewLog(env)).length, (await fakeLog(env)).length], [2, 2]);
  } finally {
    await stop(served);
  }
});

// ---------- The step's own list (steps.last_review.skills of a workflow file) ----------

const ENGINES = [['classic', ENV], ['workflow', WORKFLOW_ENV]] as const;
// The workspace's workflow file with these fields of the step last_review; none: the step as the template has it.
async function stepFile(env: Env, fields?: string): Promise<void> {
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  await writeFile(join(env.config, 'workflows', 'app.yaml'), `schema_version: 1\nextends: classic\n${fields === undefined ? '' : `steps:\n  last_review: ${fields}\n`}`);
}
// Workspace app with that file and, with key, a last_review_skill beside it; its test command passes.
async function listedEnv(name: string, settings: Record<string, string>, fields: string, key = false): Promise<{ env: Env; repo: string }> {
  const { env, repo, skill } = await lastReviewEnv(name, { command: 'true', settings });
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'true', ...(key ? { last_review_skill: skill } : {}) } } }, env.config);
  await stepFile(env, fields);
  return { env, repo };
}
// The method of the prompt: these installed skills in order, each whole and without its front matter.
const methodOf = (...skills: string[]): string => `<review_method>\n${skills.map((name) => `<skill name="${name}">\n${FAKE_SKILLS[name]}\n</skill>`).join('\n\n')}\n</review_method>\n`;
// The folder of the job's copies its skills event recorded.
const copiesOf = async (env: Env, ticket: string): Promise<string> => join(env.state, (await events(env, ticket)).find((event) => event.type === 'skills')!.folder as string);

for (const [engine, settings] of ENGINES) {
  test(`a list at last_review, ${engine} engine: two skills and no key give one last review before the commit, by both texts in order; no copy of last_review_skill, skill: null, and the list in the skills event`, async () => {
    const { env, repo } = await listedEnv(`last-review-list-${engine}`, settings, '{skills: [prototype, tdd]}');
    await putTask(env, repo, 'L-30', 'Greet the reader');
    await script(env, cleanTurns('L-30'));
    await reviewScript(env, [{ output: CLEAN }, { output: ANSWER, startFile: 'lr-started', waitFile: 'lr' }]);
    const served = await serve(env);
    try {
      await call(served, 'start', { workspace: 'app', ticket: 'L-30' });
      await until(() => exists(join(env.home, 'lr-started')), 'the last review to start');
      await until(async () => (await turnsEnded(env, 'L-30')) === 2, 'the MR text turn to end');
      const held = await jobOf(env, 'L-30');
      assert.deepEqual([held.state, held.prepared_commit], ['preparing_mr', null]);
      await writeFile(join(env.home, 'lr'), '');
      await waitFor(served, 'L-30', 'ready_for_human_review', 1);
      const log = await reviewLog(env);
      assert.equal(log.length, 2);
      assert.match(log[1]!.prompt, /^Last review of ticket L-30, iteration 1: /);
      assert.ok(log[1]!.prompt.includes(methodOf('prototype', 'tdd')), log[1]!.prompt);
      const jobs = new JobStore(env.state);
      const record = await jobs.readLastReview('app', 'L-30', 1);
      assert.ok(record !== undefined && 'comments' in record, JSON.stringify(record));
      assert.deepEqual([record.skill, record.comments.map((comment) => comment.text)], [null, [COMMENT_TEXT]]);
      assert.deepEqual([await exists(jobs.lastReviewSkillDir('app', 'L-30')), await jobs.readLastReviewSkill('app', 'L-30')], [false, undefined]);
      assert.deepEqual((await events(env, 'L-30')).filter((event) => event.type === 'skills').map((event) => (event.steps as Record<string, string[]>).last_review), [['prototype', 'tdd']]);
    } finally {
      await stop(served);
    }
  });

  test(`a list at last_review beside last_review_skill, ${engine} engine: the last review follows the list, not the key`, async () => {
    const { env, repo } = await listedEnv(`last-review-both-${engine}`, settings, '{skills: [tdd]}', true);
    await putTask(env, repo, 'L-31', 'Greet the reader');
    await script(env, cleanTurns('L-31'));
    await reviewScript(env, [{ output: CLEAN }, { output: ANSWER }]);
    const served = await serve(env);
    try {
      await call(served, 'start', { workspace: 'app', ticket: 'L-31' });
      await waitFor(served, 'L-31', 'ready_for_human_review', 1);
      const log = await reviewLog(env);
      assert.equal(log.length, 2);
      assert.ok(log[1]!.prompt.includes(methodOf('tdd')) && !log[1]!.prompt.includes('as its next reader would'), log[1]!.prompt);
    } finally {
      await stop(served);
    }
  });

  for (const [name, fields] of [['a list with enabled: false', '{skills: [tdd], enabled: false}'], ['an empty list', '{skills: []}']] as const) {
    test(`${name} at last_review beside last_review_skill, ${engine} engine: no last review, and the job is ready`, async () => {
      const { env, repo } = await listedEnv(`last-review-${name === 'an empty list' ? 'empty' : 'off'}-${engine}`, settings, fields, true);
      await putTask(env, repo, 'L-32', 'Greet the reader');
      await script(env, cleanTurns('L-32'));
      await reviewScript(env, [{ output: CLEAN }, { output: ANSWER }]);
      const served = await serve(env);
      try {
        await call(served, 'start', { workspace: 'app', ticket: 'L-32' });
        await waitFor(served, 'L-32', 'ready_for_human_review', 1);
        assert.notEqual((await jobOf(env, 'L-32')).prepared_commit, null);
        assert.equal((await reviewLog(env)).length, 1);
        assert.deepEqual([await exists(lastReviewPath(env, 'L-32', 1)), await lastReviewEvents(env, 'L-32')], [false, []]);
      } finally {
        await stop(served);
      }
    });
  }
}

// A job with the list [prototype] whose copy of that skill is taken away (moved to aside) while its
// Claude review runs: both runs of the last review fail, and it stops on last_review_failed.
async function stoppedWithoutCopy(name: string, settings: Record<string, string>, ticket: string, more: { turns: unknown[]; reviews: unknown[] }): Promise<{ env: Env; repo: string; served: Awaited<ReturnType<typeof serve>>; copy: string; aside: string; message: string }> {
  const { env, repo } = await listedEnv(name, settings, '{skills: [prototype]}');
  await putTask(env, repo, ticket, 'Greet the reader');
  await script(env, [...cleanTurns(ticket), ...more.turns]);
  await reviewScript(env, [{ output: CLEAN, startFile: 'review-started', waitFile: 'review' }, ...more.reviews]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket });
    await until(() => exists(join(env.home, 'review-started')), 'the Claude review to start');
    const copy = join(await copiesOf(env, ticket), 'prototype');
    const aside = join(env.home, 'prototype-aside');
    await rename(copy, aside);
    await writeFile(join(env.home, 'review'), '');
    const { message } = await stoppedBeforeCommit(env, served, repo, ticket);
    const record = await new JobStore(env.state).readLastReview('app', ticket, 1);
    assert.ok(record !== undefined && 'error' in record, JSON.stringify(record));
    assert.deepEqual([record.error, record.skill], [NO_COPY, null]);
    assert.equal((await lastReviewResults(env, ticket, 1)).length, 2, 'it ran once more');
    return { env, repo, served, copy, aside, message };
  } catch (error) {
    await stop(served);
    throw error;
  }
}
const NO_COPY = 'The last review could not start: the job has no copy of the skill prototype';
// The classic stop of a job whose last review follows a list: the error as a sentence, and the way out in the workflow file.
const LISTED_FAILED = `The last review of iteration 1 failed after one retry: ${NO_COPY}. The MR was not prepared. Retry runs it again with the MR preparation; to go on without it, turn the step last_review off in the workflow file, then restart the job and keep its files.`;

for (const [engine, settings] of ENGINES) {
  test(`a listed skill the job has no copy of, ${engine} engine: both runs fail and the job stops on last_review_failed; with the copy back and the list gone from the file, Retry runs the last review by the recorded list`, async () => {
    const again = engine === 'classic' ? [{ write: { '.software-factory/L-33.mr.md': mrText('L-33') }, text: 'prepared again' }] : [];
    const { env, served, copy, aside, message } = await stoppedWithoutCopy(`last-review-copy-${engine}`, settings, 'L-33', { turns: again, reviews: [{ output: ANSWER }] });
    try {
      assert.equal(message, engine === 'classic' ? LISTED_FAILED : 'The last review of iteration 1 did not pass. The MR was not prepared. Retry runs it again with the MR preparation.');
      await rename(aside, copy);
      await stepFile(env);
      const retried = await runCli(env, ['retry', 'app', 'L-33']);
      assert.equal(retried.code, 0, retried.stdout + retried.stderr);
      await waitFor(served, 'L-33', 'ready_for_human_review', 1);
      const log = await reviewLog(env);
      assert.equal(log.length, 2);
      assert.ok(log[1]!.prompt.includes(methodOf('prototype')), log[1]!.prompt);
    } finally {
      await stop(served);
    }
  });
}

test('the way out of that stop on the classic engine: the step off in the workflow file and sf restart --keep-files make the job ready without a last review, with the change from before', async () => {
  const { env, repo, served } = await stoppedWithoutCopy('last-review-way-out', ENV, 'L-34', {
    turns: [{ text: 'The kept files are the change.' }, { write: { '.software-factory/L-34.mr.md': mrText('L-34') }, text: 'prepared again' }], reviews: [{ output: CLEAN }, { output: ANSWER }],
  });
  try {
    await stepFile(env, '{skills: [prototype], enabled: false}');
    const restarted = await runCli(env, ['restart', 'app', 'L-34', '--keep-files']);
    assert.equal(restarted.code, 0, restarted.stdout + restarted.stderr);
    await waitFor(served, 'L-34', 'ready_for_human_review', 1);
    assert.equal((await reviewLog(env)).length, 2, 'a Claude review of each job, no last review');
    assert.equal(await exists(lastReviewPath(env, 'L-34', 1)), false);
    assert.equal(git(repo, 'show', `${(await jobOf(env, 'L-34')).prepared_commit}:README.md`), 'hello reader\n');
  } finally {
    await stop(served);
  }
});

test('the workflow engine: an empty list at a last review the workspace\'s own condition reaches, beside last_review_skill: MR preparation stops (mr_failed) and says where to name a skill; none runs', async () => {
  const { env, repo } = await listedEnv('last-review-empty-reached', WORKFLOW_ENV, '{skills: [], when: {fact: review_enabled, equals: true}}', true);
  await putTask(env, repo, 'L-35', 'Greet the reader');
  await script(env, cleanTurns('L-35'));
  await reviewScript(env, [{ output: CLEAN }, { output: ANSWER }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-35' });
    const stopped = await waitFor(served, 'L-35', 'needs_human', 1);
    assert.deepEqual([stopped.error.code, stopped.error.message], ['mr_failed', NO_SKILL]);
    assert.equal((await reviewLog(env)).length, 1);
  } finally {
    await stop(served);
  }
});

test('the workflow engine: Retry after last_review_failed runs the last review alone again, on the workflow: no Implementer turn and no test run', async () => {
  const { env, repo } = await lastReviewEnv('last-review-workflow-retry', { command: COUNTED, settings: WORKFLOW_ENV });
  await putTask(env, repo, 'L-22', 'Greet the reader');
  await script(env, cleanTurns('L-22'));
  await reviewScript(env, [{ output: CLEAN }, BROKE, BROKE_AGAIN, { output: ANSWER }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-22' });
    await stoppedBeforeCommit(env, served, repo, 'L-22');
    await retriedToReady(env, 'app', 'L-22', await stateOf(env, 'app', 'L-22'));
    assert.deepEqual([(await reviewLog(env)).length, (await fakeLog(env)).length, await testRuns(env)], [4, 2, 1]);
    const record = await new JobStore(env.state).readLastReview('app', 'L-22', 1);
    assert.ok(record !== undefined && 'comments' in record, JSON.stringify(record));
    assert.deepEqual(record.comments.map((comment) => comment.text), [COMMENT_TEXT]);
  } finally {
    await stop(served);
  }
});

test('LF-4: Retry after last_review_failed runs the last review again with the MR preparation; its success makes the job ready', async () => {
  const { env, repo } = await lastReviewEnv('last-review-retry');
  await putTask(env, repo, 'L-9', 'Greet the reader');
  await script(env, [...cleanTurns('L-9'), { write: { '.software-factory/L-9.mr.md': mrText('L-9') }, text: 'prepared again' }]);
  await reviewScript(env, [{ output: CLEAN }, BROKE, BROKE_AGAIN, { output: ANSWER }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-9' });
    await stoppedBeforeCommit(env, served, repo, 'L-9');
    const retried = await runCli(env, ['retry', 'app', 'L-9']);
    assert.equal(retried.code, 0, retried.stdout + retried.stderr);
    await waitFor(served, 'L-9', 'ready_for_human_review', 1);
    assert.notEqual((await jobOf(env, 'L-9')).prepared_commit, null);
    assert.equal((await reviewLog(env)).length, 4);
    const record = await new JobStore(env.state).readLastReview('app', 'L-9', 1);
    assert.ok(record !== undefined && 'comments' in record, JSON.stringify(record));
    assert.deepEqual(record.comments.map((comment) => comment.text), [COMMENT_TEXT]);
    assert.deepEqual((await lastReviewEvents(env, 'L-9')).map((event) => event.comments), [0, 1]);
    // The Retry's MR text turn is not told the stop as its previous error.
    const prompts = (await fakeLog(env)).map((run) => run.prompt);
    assert.equal(prompts.length, 3);
    assert.match(prompts[2]!, /^MR preparation for L-9 /);
    assert.ok(!prompts[2]!.includes('The previous attempt failed'), prompts[2]);
  } finally {
    await stop(served);
  }
});

test('LF-5: an Accept over a stop runs the last review before the commit; a quick fix runs none', async () => {
  const { env, repo } = await lastReviewEnv('last-review-accept', { settings: { ...gateEnv(), SF_SIMPLIFY: 'off' } });
  await putTask(env, repo, 'L-10', 'Greet the reader');
  await script(env, [...cleanTurns('L-10'), { write: { 'README.md': 'hello dear reader\n' }, text: 'the quick fix' }, { write: { '.software-factory/L-10.mr.md': mrText('L-10') }, text: 'prepared again' }]);
  await reviewScript(env, [{ output: CLEAN }, { output: ANSWER }]);
  await codexScript(env, [{ exitCode: 3 }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-10' });
    assert.equal((await waitFor(served, 'L-10', 'needs_human', 1)).error.code, 'gate_failed');
    // The clean Claude review started no last review: the gate stopped the round.
    assert.equal((await reviewLog(env)).length, 1);
    const accepted = await runCli(env, ['accept', 'app', 'L-10']);
    assert.equal(accepted.code, 0, accepted.stdout + accepted.stderr);
    const ready = await waitFor(served, 'L-10', 'ready_for_human_review', 1);
    assert.equal((await reviewLog(env)).length, 2);
    const record = await new JobStore(env.state).readLastReview('app', 'L-10', 1);
    assert.ok(record !== undefined && 'comments' in record, JSON.stringify(record));
    // The last review ended before the job was ready.
    const all = await events(env, 'L-10');
    const ended = all.findIndex((event) => event.type === 'last_review');
    const readyAt = all.findIndex((event) => event.state?.to === 'ready_for_human_review');
    assert.ok(ended !== -1 && ended < readyAt, JSON.stringify(all.map((event) => event.type ?? event.state)));

    const asked = await runCli(env, ['quickfix', 'app', 'L-10', 'Greet', 'the', 'reader', 'kindly']);
    assert.equal(asked.code, 0, asked.stdout + asked.stderr);
    await waitFor(served, 'L-10', 'ready_for_human_review', 2);
    const fixed = await jobOf(env, 'L-10');
    assert.notEqual(fixed.prepared_commit, ready.prepared_commit);
    assert.equal(git(repo, 'show', `${fixed.prepared_commit}:README.md`), 'hello dear reader\n');
    assert.equal((await reviewLog(env)).length, 2);
    assert.equal(await exists(lastReviewPath(env, 'L-10', 2)), false);
    assert.equal((await lastReviewEvents(env, 'L-10')).length, 1);
  } finally {
    await stop(served);
  }
});

test('LR2-7: Abort while the last review runs ends the job aborted with no last-review.json; its session, cancelled after its result, leaves one result: cancelled, no findings, its measurements', async () => {
  const { env, repo } = await lastReviewEnv('last-review-abort');
  await putTask(env, repo, 'L-6', 'Greet the reader');
  await script(env, cleanTurns('L-6'));
  await reviewScript(env, [{ output: CLEAN }, { output: ANSWER, usage: USAGE, costTotal: 0.02, holdAfterResult: 'lr-held' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-6' });
    await until(() => exists(join(env.home, 'lr-held')), 'the last review to give its result');
    const aborted = await runCli(env, ['abort', 'app', 'L-6']);
    assert.equal(aborted.code, 0, aborted.stdout + aborted.stderr);
    assert.equal((await jobOf(env, 'L-6')).state, 'aborted');
    // The runner wrote the result before it ended, which the abort waited for.
    assert.deepEqual((await lastReviewResults(env, 'L-6', 1)).map(shapeOf), [['fail', 'cancelled', 0, USAGE_TOKENS, 0.02]]);
    // The cancelled run is not run again: no third review session started.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal((await readFile(join(env.home, 'fake-review.count'), 'utf8')).trim(), '2');
    assert.equal(await exists(lastReviewPath(env, 'L-6', 1)), false);
    assert.deepEqual(await lastReviewEvents(env, 'L-6'), []);
    assert.equal((await lastReviewResults(env, 'L-6', 1)).length, 1);
  } finally {
    await stop(served);
  }
});

test('reset while the last review runs: its cancelled session\'s result goes with the archived job; a new job of the ticket has its own last review and result only', async () => {
  const { env, repo } = await lastReviewEnv('last-review-reset');
  await putTask(env, repo, 'L-9', 'Greet the reader');
  await script(env, [...cleanTurns('L-9'), ...cleanTurns('L-9')]);
  await reviewScript(env, [{ output: CLEAN }, { output: ANSWER, startFile: 'lr-started', waitFile: 'lr-never' }, { output: CLEAN }, { output: ANSWER }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-9' });
    await until(() => exists(join(env.home, 'lr-started')), 'the last review to start');
    const reset = await runCli(env, ['reset', 'app', 'L-9']);
    assert.equal(reset.code, 0, reset.stdout + reset.stderr);
    const [archived, ...others] = (await readdir(join(env.state, 'jobs', 'app'))).filter((name) => name.startsWith('L-9.'));
    assert.deepEqual(others, []);
    // Launched, with no result yet: cancelled, nothing measured, in the archived job's iteration.
    assert.deepEqual((await lastReviewResults(env, archived!, 1)).map(shapeOf), [['fail', 'cancelled', 0, null, null]]);
    assert.equal(await exists(join(new JobStore(env.state).iterationDir('app', archived!, 1), 'last-review.json')), false);

    // A reset leaves the branch: it goes before the ticket starts again.
    git(repo, 'branch', '-D', (JSON.parse(await readFile(join(new JobStore(env.state).dir('app', archived!), 'job.json'), 'utf8')) as Job).branch);
    await call(served, 'start', { workspace: 'app', ticket: 'L-9' });
    await waitFor(served, 'L-9', 'ready_for_human_review', 1);
    assert.notEqual((await jobOf(env, 'L-9')).prepared_commit, null);
    assert.deepEqual((await lastReviewResults(env, 'L-9', 1)).map((result) => [result.status, result.reason]), [['pass', null]]);
    assert.deepEqual((await lastReviewResults(env, archived!, 1)).map((result) => result.reason), ['cancelled']);
    assert.deepEqual((await lastReviewEvents(env, 'L-9')).map((event) => event.comments), [1]);
  } finally {
    await stop(served);
  }
});

test("LR2-8: after a Tests Fix, iteration 2's clean round replaces iteration 1's last review with its own, which holds iteration 2's MR text turn", async () => {
  // Fails on iteration 1 (README.md says one), passes on iteration 2.
  const { env, repo } = await lastReviewEnv('last-review-tests', { command: 'grep -q two README.md' });
  await putTask(env, repo, 'L-7', 'Greet the reader');
  await script(env, [
    { write: { 'README.md': 'one\n' }, text: 'Report of iteration 1' },
    // The Tests Fix turn runs once iteration 1's last review has started, so the reviews keep their order.
    { write: { 'README.md': 'two\n' }, text: 'Tests pass now.', waitFile: 'lr-1-started' },
    { write: { '.software-factory/L-7.mr.md': mrText('L-7') }, text: 'prepared' },
  ]);
  await reviewScript(env, [
    { output: CLEAN },
    { output: ANSWER, startFile: 'lr-1-started', waitFile: 'lr-1' },
    { output: CLEAN },
    { output: ANSWER, startFile: 'lr-2-started', waitFile: 'lr-2' },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-7' });
    await until(() => exists(join(env.home, 'lr-2-started')), "iteration 2's last review to start");
    // Iteration 1's run was cancelled when iteration 2's started: it leaves no classic trace.
    await writeFile(join(env.home, 'lr-1'), '');
    await until(async () => (await turnsEnded(env, 'L-7')) === 3, "iteration 2's MR text turn to end");
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal(await exists(lastReviewPath(env, 'L-7', 1)), false);
    const held = await jobOf(env, 'L-7');
    assert.deepEqual([held.state, held.iteration, held.prepared_commit], ['preparing_mr', 2, null]);
    assert.equal((await new JobStore(env.state).readTests('app', 'L-7', 1))?.outcome, 'failed');
    await writeFile(join(env.home, 'lr-2'), '');
    await waitFor(served, 'L-7', 'ready_for_human_review', 2);
    assert.equal(await exists(lastReviewPath(env, 'L-7', 1)), false);
    assert.ok(await exists(lastReviewPath(env, 'L-7', 2)));
    assert.deepEqual((await lastReviewEvents(env, 'L-7')).map((event) => event.iteration), [2]);
    assert.equal((await reviewLog(env)).length, 4);
    // One result per session, each in its own iteration: the replaced one's cancelled, before any result.
    assert.deepEqual((await lastReviewResults(env, 'L-7', 1)).map(shapeOf), [['fail', 'cancelled', 0, null, null]]);
    assert.deepEqual((await lastReviewResults(env, 'L-7', 2)).map((result) => [result.iteration, result.status, result.reason]), [[2, 'pass', null]]);
  } finally {
    await stop(served);
  }
});

// ---------- A dashboard change of the factory's own workspace: its screenshots, then the MR text and the last review ----------

const FACTORY_WS = 'software-factory';
const WEB_TSCONFIG = JSON.stringify({ compilerOptions: { target: 'es2023', strict: true, types: [], lib: ['es2023', 'dom'], rootDir: 'web' }, include: ['web'] });
// The turns of a dashboard change: iteration 1 changes factory/web/board.ts (with the tsconfig the
// capture compiles), then the MR text turn.
const dashboardTurns = (ticket: string): unknown[] => [
  { write: { 'factory/tsconfig.web.json': WEB_TSCONFIG, 'factory/web/board.ts': '"use strict";\nconst board: number = 1;\nvoid board;\n' }, text: 'Report of iteration 1' },
  { write: { [`.software-factory/${ticket}.mr.md`]: mrText(ticket) }, text: 'prepared' },
];
const BOARD_LABELS = ['#board [light]', '#board [dark]'];

// Workspace software-factory (no origin, no e2e command; its test_command when given) with a fake Chrome
// of mode, and a last review when skill; its repository holds the capture's fixture package on main,
// before any job checks it out. The factory's settings are ENV unless given.
async function dashboardEnv(name: string, options: { skill?: boolean; mode?: FakeChromeMode; command?: string; settings?: Record<string, string> } = {}): Promise<{ env: Env; repo: string; chrome: Awaited<ReturnType<typeof writeFakeChrome>> }> {
  const chrome = await writeFakeChrome(join(temp, name), options.mode ?? 'ok');
  const env = await newEnv(name, { ...(options.settings ?? ENV), SF_DASHBOARD_CHROME: chrome.path });
  const repo = await newRepo(env, `${name}-repo`, false);
  await seedFixturePackage(repo);
  git(repo, 'add', 'factory');
  git(repo, 'commit', '-q', '-m', 'the fixture package');
  const skill = options.skill === true ? await skillFolder(env, 'team-review') : undefined;
  await saveRegistry({ workspaces: { [FACTORY_WS]: { read_checkout: repo, work_checkout: repo, ...(skill !== undefined ? { last_review_skill: skill } : {}), ...(options.command !== undefined ? { test_command: options.command } : {}) } } }, env.config);
  return { env, repo, chrome };
}

async function startDashboardJob(env: Env, repo: string, ticket: string): Promise<Awaited<ReturnType<typeof serve>>> {
  await writeTask({ name: FACTORY_WS, readCheckout: repo, workCheckout: repo } as Workspace, ticket, task(ticket, 'Draw the board'), new JobStore(env.state));
  const served = await serve(env);
  await call(served, 'start', { workspace: FACTORY_WS, ticket });
  return served;
}

// The job once it waits for the user (ready or stopped), within a minute.
async function waitingJob(env: Env, ticket: string): Promise<Job> {
  const jobs = new JobStore(env.state);
  await until(async () => ['ready_for_human_review', 'needs_human'].includes((await jobs.read(FACTORY_WS, ticket))?.state ?? ''), `${ticket} to wait for the user`, 60_000);
  return (await jobs.read(FACTORY_WS, ticket))!;
}

const factoryEvents = async (env: Env, ticket: string): Promise<Array<Record<string, any>>> =>
  (await readFile(new JobStore(env.state).eventsPath(FACTORY_WS, ticket), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, any>);
const screenshotCalls = async (log: string): Promise<number> => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter((line) => line === 'Page.captureScreenshot').length;

test('a dashboard change of the factory\'s own workspace, without e2e specs and without a last review: its screenshots are published after the checks and before the MR text turn, and the job is ready', async () => {
  const { env, repo, chrome } = await dashboardEnv('shots-plain');
  await script(env, dashboardTurns('D-1'));
  await reviewScript(env, [{ output: CLEAN }]);
  const served = await startDashboardJob(env, repo, 'D-1');
  try {
    const job = await waitingJob(env, 'D-1');
    assert.equal(job.state, 'ready_for_human_review', JSON.stringify(job.error));
    const jobs = new JobStore(env.state);
    const capture = await verifiedScreenshots(jobs, job);
    assert.deepEqual(capture?.shots.map((shot) => [shot.label, shot.png.equals(ONE_PIXEL_PNG)]), BOARD_LABELS.map((label) => [label, true]));
    assert.deepEqual(capture?.result.dashboard_expected_labels, BOARD_LABELS);
    assert.equal(await screenshotCalls(chrome.log), 2);
    const events = await factoryEvents(env, 'D-1');
    const shot = events.findIndex((event) => event.type === 'dashboard_screenshots');
    const mrPrompt = events.findIndex((event) => typeof event.prompt === 'string' && event.prompt.includes('merge request'));
    assert.deepEqual(events[shot], { ts: events[shot]!.ts, iteration: 1, type: 'dashboard_screenshots', attempt: capture!.result.attempt, shots: 2 });
    assert.ok(shot >= 0 && mrPrompt > shot, `${shot} ${mrPrompt}`);
    // No last review was asked for: only the review round's session.
    assert.equal((await reviewLog(env)).length, 1);
    assert.equal(await exists(join(jobs.iterationDir(FACTORY_WS, 'D-1', 1), 'last-review.json')), false);
  } finally {
    await stop(served);
  }
});

test('with a last review: it waits for the screenshots, then sees each as an image labelled with its page and theme, and the commit waits for it', async () => {
  const { env, repo } = await dashboardEnv('shots-review', { skill: true });
  await script(env, dashboardTurns('D-2'));
  await reviewScript(env, [{ output: CLEAN }, { output: ANSWER }]);
  const served = await startDashboardJob(env, repo, 'D-2');
  try {
    const job = await waitingJob(env, 'D-2');
    assert.equal(job.state, 'ready_for_human_review', JSON.stringify(job.error));
    assert.notEqual(job.prepared_commit, null);
    const runs = await reviewLog(env);
    assert.equal(runs.length, 2);
    const blocks = runs[1]!.blocks ?? [];
    const sha = createHash('sha256').update(ONE_PIXEL_PNG).digest('hex');
    assert.deepEqual(blocks.slice(1).map((block) => ('text' in block ? block.text : `${(block as { media_type: string }).media_type} ${(block as { sha256: string }).sha256}`)), [
      'Image dashboard-1.png ("#board [light]"):', `image/png ${sha}`, 'Image dashboard-2.png ("#board [dark]"):', `image/png ${sha}`,
    ]);
    const events = await factoryEvents(env, 'D-2');
    const order = events.map((event) => event.type).filter((type) => type === 'dashboard_screenshots' || type === 'last_review');
    assert.deepEqual(order, ['dashboard_screenshots', 'last_review']);
  } finally {
    await stop(served);
  }
});

test('a capture that fails stops the job before its MR text (dashboard_screenshots_missing, with why and Retry); Retry captures afresh and the MR text turn is not told the stop', async () => {
  const { env, repo, chrome } = await dashboardEnv('shots-retry', { mode: 'error' });
  await script(env, dashboardTurns('D-3'));
  await reviewScript(env, [{ output: CLEAN }]);
  const served = await startDashboardJob(env, repo, 'D-3');
  try {
    const stopped = await waitingJob(env, 'D-3');
    assert.equal(stopped.error?.code, 'dashboard_screenshots_missing', JSON.stringify(stopped.error));
    assert.match(stopped.error!.message, /^The dashboard screenshots of iteration 1 are missing: the page #board \[light\] logged an error: uncaught Error: fixture boom/);
    assert.match(stopped.error!.message, /Retry captures them again/);
    assert.equal(stopped.prepared_commit, null);
    const jobs = new JobStore(env.state);
    assert.equal(await verifiedScreenshots(jobs, stopped), undefined);
    assert.equal((await fakeLog(env)).length, 1);
    const before = await screenshotCalls(chrome.log);
    await chrome.setMode('ok');
    const retried = await runCli(env, ['retry', FACTORY_WS, 'D-3']);
    assert.equal(retried.code, 0, retried.stdout + retried.stderr);
    const ready = await waitingJob(env, 'D-3');
    assert.equal(ready.state, 'ready_for_human_review', JSON.stringify(ready.error));
    // A fresh capture: both pages' themes again.
    assert.notEqual(await verifiedScreenshots(jobs, ready), undefined);
    assert.equal(await screenshotCalls(chrome.log), before + 2);
    const prompts = (await fakeLog(env)).map((run) => run.prompt);
    assert.equal(prompts.length, 2);
    assert.ok(!prompts[1]!.includes('dashboard screenshots'), prompts[1]);
  } finally {
    await stop(served);
  }
});

test('the workflow engine: a capture that fails after passing tests; Retry captures once more on the workflow, with no test run and no review again, and the MR text is written once', async () => {
  const { env, repo, chrome } = await dashboardEnv('shots-workflow', { mode: 'error', command: COUNTED, settings: WORKFLOW_ENV });
  await script(env, dashboardTurns('D-4'));
  await reviewScript(env, [{ output: CLEAN }]);
  const served = await startDashboardJob(env, repo, 'D-4');
  try {
    assert.equal((await waitingJob(env, 'D-4')).error?.code, 'dashboard_screenshots_missing');
    const calls = await screenshotCalls(chrome.log);
    await chrome.setMode('ok');
    await retriedToReady(env, FACTORY_WS, 'D-4', await stateOf(env, FACTORY_WS, 'D-4'));
    assert.deepEqual([await screenshotCalls(chrome.log), await testRuns(env), (await reviewLog(env)).length, (await fakeLog(env)).length], [calls + 2, 1, 1, 2]);
  } finally {
    await stop(served);
  }
});

test('the workflow engine: the screenshots become unreadable during the MR text turn; Retry captures again on the workflow, and the MR text is written again', async () => {
  const { env, repo, chrome } = await dashboardEnv('shots-workflow-lost', { command: COUNTED, settings: WORKFLOW_ENV });
  const [first, text] = dashboardTurns('D-5') as [unknown, Record<string, unknown>];
  await script(env, [first, { ...text, startFile: 'text-started', waitFile: 'text' }, text]);
  await reviewScript(env, [{ output: CLEAN }]);
  const served = await startDashboardJob(env, repo, 'D-5');
  try {
    await until(() => exists(join(env.home, 'text-started')), 'the MR text turn', 60_000);
    const calls = await screenshotCalls(chrome.log);
    const dir = new JobStore(env.state).dir(FACTORY_WS, 'D-5');
    const image = (await readdir(dir, { recursive: true })).find((name) => name.startsWith('evidence/') && name.endsWith('.png'));
    await writeFile(join(dir, image!), 'broken');
    await writeFile(join(env.home, 'text'), '');
    assert.equal((await waitingJob(env, 'D-5')).error?.code, 'dashboard_screenshots_missing');
    await retriedToReady(env, FACTORY_WS, 'D-5', await stateOf(env, FACTORY_WS, 'D-5'));
    assert.deepEqual([await screenshotCalls(chrome.log), await testRuns(env), (await reviewLog(env)).length, (await fakeLog(env)).length], [calls + 2, 1, 1, 3]);
  } finally {
    await stop(served);
  }
});
