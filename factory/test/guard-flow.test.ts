// End-to-end tests of the guard (SF-122) with the real sf serve and CLI: the change check at Clean
// and its Guard fixes, the MR text check and its turns, the factory's lines of the MR text cleaned,
// the push and merge request refusals, the secrets of an unguarded workspace, and sf guard.
// Every secret-looking fixture is built at run time.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { ownedImplementerSession } from '../src/agent-scratch.js';
import { JobStore } from '../src/jobs.js';
import { mrMessage, pushBranch } from '../src/mr.js';
import { mrNotes } from '../src/mr-notes.js';
import { SNAPSHOT_FILE } from '../src/workflow-snapshot.js';
import { act, fetchRaw } from './support/dashboard-client.js';
import { startFakeForge } from './support/fake-forge.js';
import { killGroup } from './support/children.js';
import { call, codexScript, type Env, fakeCodex, fakeLog, git, newEnv, newRepo, putTask, reviewLog, reviewScript, runCli, script, serve, stop, temp, waitFor, wholeFlow } from './support/harness.js';

wholeFlow();

const TITLE = 'feat(T-1): Change the README';
const NOTE_LINE = 11;

// A valid MR text; note is the line of "## Special things to note" (line NOTE_LINE + 1).
function mrText(header: string, note = '- None.'): string {
  return [
    header, '',
    '## What', 'Changes the README.', '## Why', 'The ticket asks for it.', '## How', 'One line.', '## Why the change', 'Readers need it.',
    '## Special things to note', note, '## Change outline', '- README.md', '## Testing', 'npm test: passed', '## Screenshots', 'N/A',
    '## Checklist', '- [x] Branch name', '- [x] Target branch', '',
  ].join('\n');
}

// Workspace app (guarded or not; settings: more of its settings) with an origin, and a second
// workspace product-frontend with a Task file ABC-1.md, set in workspaces.json by hand.
async function guardEnv(name: string, guard: boolean, extra: Record<string, string> = {}, settings: Record<string, unknown> = {}): Promise<{ env: Env; repo: string; origin: string }> {
  const env = await newEnv(name, extra);
  const repo = await newRepo(env, `${name}-repo`, true);
  const pf = join(temp, `${name}-pf`);
  await mkdir(join(pf, '.software-factory'), { recursive: true });
  git(pf, 'init', '-q', '-b', 'main');
  // A public address: the global one of the test's home would be a domain term.
  git(pf, 'config', 'user.email', 'me@users.noreply.github.com');
  await writeFile(join(pf, '.software-factory', 'ABC-1.md'), '# ABC-1\n');
  git(pf, 'add', '.');
  git(pf, 'commit', '-q', '-m', 'task');
  await writeApp(env, repo, guard, settings);
  return { env, repo, origin: join(temp, `${name}-repo-origin.git`) };
}

// guardEnv's workspaces.json, written again with app's settings; its test command passes unless they give another, or undefined for none.
async function writeApp(env: Env, repo: string, guard: boolean, settings: Record<string, unknown> = {}): Promise<void> {
  const pf = join(temp, `${basename(dirname(env.config))}-pf`);
  await writeFile(join(env.config, 'workspaces.json'), `${JSON.stringify({ workspaces: { app: { read_checkout: repo, test_command: 'echo all tests passed', ...(guard ? { guard: true } : {}), ...settings }, 'product-frontend': { read_checkout: pf } } }, null, 2)}\n`);
}

const taskText = (repo: string, ticket: string): Promise<string> => readFile(join(repo, '.software-factory', `${ticket}.md`), 'utf8');
const jobJson = (env: Env, ticket: string): Promise<string> => readFile(join(env.state, 'jobs', 'app', ticket, 'job.json'), 'utf8');

// T-1's state changes in an iteration, from its review on, in order: from>to.
async function moves(env: Env, iteration: number): Promise<string[]> {
  const rows = (await readFile(join(env.state, 'jobs', 'app', 'T-1', 'events.jsonl'), 'utf8')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as { iteration?: number; state?: { from: string | null; to: string } });
  const all = rows.filter((row) => row.iteration === iteration && row.state?.to !== undefined).map((row) => `${row.state!.from}>${row.state!.to}`);
  const from = all.findIndex((move) => move.startsWith('awaiting_review>'));
  assert.notEqual(from, -1, `no move out of the review in iteration ${iteration}: ${all.join(', ')}`);
  return all.slice(from);
}

// The MR text as the job keeps it: the text given, with the factory's line of the test command's run
// under its ## Testing. How long the run took is N in both texts that are compared.
const withTestRun = (text: string): string => text.replace('npm test: passed\n', 'npm test: passed\n\n### Checks\n- Tests: passed in N s.\n\n');
const secondsAway = (text: string): string => text.replace(/passed in \d+ s\./, 'passed in N s.');

function onOrigin(origin: string, branch: string): boolean {
  try {
    execFileSync('git', ['--git-dir', origin, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// Every file under dir, as text.
async function allText(dir: string): Promise<string> {
  let text = '';
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      text += await readFile(join(entry.parentPath, entry.name), 'utf8').catch(() => '');
    }
  }
  return text;
}

test('Clean: a ticket key of another workspace is a Guard fix naming its place; the next iteration removes it and MR preparation goes on to ready', async () => {
  const { env, repo } = await guardEnv('guard-fix', true);
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [
    { write: { 'src/a.txt': 'one\nsee ABC-123 here\n' }, text: 'iteration 1' },
    { write: { 'src/a.txt': 'one\nsee the other ticket here\n' }, text: 'iteration 2' },
    { write: { '.software-factory/T-1.mr.md': mrText(TITLE) }, text: 'prepared' },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 2);
    assert.deepEqual(await moves(env, 1), ['awaiting_review>working']);
    const task = await taskText(repo, 'T-1');
    assert.ok(task.includes([
      '## Fix 1: Guard', '',
      "The guard of this workspace found text that must not be published in this repository: a name, Git host, ticket key or email domain of the user's other workspaces, or a term of the user's private list. Remove or reword each place below (its line, column and length mark the text); do not move the text to another file, comment or test fixture.",
      '',
      '- G1: src/a.txt:2:5 (7 characters, ticket key of another workspace)',
    ].join('\n')), task);
    assert.equal(task.includes('ABC-123'), false);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'ready_for_human_review', 2);
    assert.deepEqual(await moves(env, 2), ['awaiting_review>preparing_mr', 'preparing_mr>ready_for_human_review']);
    await guardedOnWorkflow(env, [1], 1);
  } finally {
    await stop(served);
  }
});

test('Clean: a term never removed stops the job after two Guard fixes, each reviewed; a "!" line and sf retry go on to the MR text turn and ready', async () => {
  const { env, repo } = await guardEnv('guard-stop', true, { SF_REVIEW: 'on' });
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [
    { write: { 'src/a.txt': 'one\nsee ABC-123 here\n' }, text: 'iteration 1' },
    { write: { 'b.txt': 'b\n' }, text: 'iteration 2' },
    { write: { 'c.txt': 'c\n' }, text: 'iteration 3' },
    { write: { '.software-factory/T-1.mr.md': mrText(TITLE) }, text: 'prepared' },
  ]);
  const clean = { output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } };
  await reviewScript(env, [clean, clean, clean]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    const stopped = await waitFor(served, 'T-1', 'needs_human', 3);
    assert.equal((await reviewLog(env)).length, 3);
    assert.equal(stopped.error.code, 'guard_hit');
    assert.equal(stopped.error.message, 'The guard found text that must not be published in this repository, after 2 Guard fixes: src/a.txt:2:5 (7 characters, ticket key of another workspace). Remove it (sf say, or by hand and sf say), or drop a false positive with a "!" line in guard-terms.txt and sf retry. See the matches with: sf guard app --worktree T-1');
    // The first Guard Fix is a pointer line now, still counted by its original heading.
    assert.equal((await taskText(repo, 'T-1')).match(/^## Fix \d+: Guard(?=$| \(full text: )/gmu)?.length, 2);
    assert.match(await readFile(join(env.state, 'jobs', 'app', 'T-1', 'iterations', '001', 'fix.md'), 'utf8'), /^## Fix 1: Guard\n\nThe guard of this workspace found text/u);

    await writeFile(join(env.config, 'guard-terms.txt'), '!ABC\n');
    const retried = await runCli(env, ['retry', 'app', 'T-1']);
    assert.equal(retried.code, 0, retried.stdout + retried.stderr);
    await waitFor(served, 'T-1', 'ready_for_human_review', 3);
  } finally {
    await stop(served);
  }
});

// Workflow jobs (the stock workflow; the Codex gate in full where the round needs it) with a ticket
// key of another workspace in their change: a Guard Fix found by MR preparation enters the Fix step of
// the run's frozen workflow, from every way into Clean (a Retry no edge takes too), and its turn, review
// and MR preparation go on there to ready; an already-started MR preparation replays without a second
// scan; the guard's own stop needs no pin and keeps its Say and Retry, which runs again what the guard
// stopped, at Clean, after the last review or at the MR text.
const CLEAN_REVIEW = { output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } };
const GATE_FIX_ITEM = { path: 'README.md', problem: 'It greets the world.', expected: 'It greets the reader.', severity: 'major' };
const HIT = { 'src/a.txt': 'one\nsee ABC-123 here\n' };
const REMOVED = { write: { 'src/a.txt': 'one\nsee the other ticket here\n' }, text: 'Guard fixed.' };
const PREPARED = (ticket = 'T-1'): Record<string, unknown> => ({ write: { [`.software-factory/${ticket}.mr.md`]: mrText(TITLE.replace('T-1', ticket)) }, text: 'prepared' });
const jobOf = async (env: Env, ticket = 'T-1'): Promise<Record<string, any>> => JSON.parse(await jobJson(env, ticket)) as Record<string, any>;
const checkpointOf = async (env: Env, ticket = 'T-1'): Promise<Record<string, any>> => JSON.parse(await readFile(join(env.state, 'jobs', 'app', ticket, 'workflow.checkpoint.json'), 'utf8')) as Record<string, any>;
const guardHeadings = async (repo: string, ticket = 'T-1'): Promise<number> => (await taskText(repo, ticket)).match(/^## Fix \d+: Guard(?=$| \(full text: )/gmu)?.length ?? 0;

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}

// Waits (polling) for a file; fails after 60 s naming what.
async function until(path: string, what: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!(await exists(path))) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// sf serve and T-1's runner die as in a crash (the runner's process group, its sessions and commands with it).
async function crash(env: Env, served: Awaited<ReturnType<typeof serve>>): Promise<void> {
  const pid = Number((await readFile(join(env.state, 'jobs', 'app', 'T-1', 'runner.pid'), 'utf8')).trim().split(' ')[0]);
  await stop(served, 'SIGKILL');
  assert.ok(await killGroup(pid), 'the runner to die');
}

// The session a run of the fake Claude was given to resume; undefined: it started a new one.
const resumed = (run: { argv: string[] }): string | undefined => run.argv.find((arg) => arg.startsWith('--resume='))?.slice('--resume='.length) ?? (run.argv.includes('--resume') ? run.argv[run.argv.indexOf('--resume') + 1] : undefined);

// The run on its frozen workflow after its Guard Fixes (the iterations they fixed): pinned on neither
// record, one decision of each, applied, and the step named fix completed fixSteps times (or its attempts
// ended as given).
async function guardedOnWorkflow(env: Env, fixed: number[], fixSteps: number | string[], ticket = 'T-1'): Promise<void> {
  const checkpoint = await checkpointOf(env, ticket);
  assert.deepEqual([(await jobOf(env, ticket)).workflow_superseded, checkpoint.superseded], [undefined, undefined]);
  assert.deepEqual((checkpoint.decisions.applied as string[]).filter((id) => id.startsWith('guard-fix:')), fixed.map((iteration) => `guard-fix:${iteration}`));
  const attempts = Object.values(checkpoint.attempts as Record<string, { stepId: string; disposition: string }>);
  assert.deepEqual(attempts.filter((attempt) => attempt.stepId === 'fix').map((attempt) => attempt.disposition), typeof fixSteps === 'number' ? Array(fixSteps).fill('completed') : fixSteps);
}

test('a workflow job accepted at review_churn: the Guard Fix MR preparation finds enters the run\'s Fix step; the next iteration removes the hit, is reviewed and reaches ready', async () => {
  const { env, repo } = await guardEnv('guard-churn', true, { SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex }, { test_command: 'true' });
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [
    { write: { 'README.md': 'hello world\n', ...HIT }, text: 'iteration 1' },
    { write: { 'README.md': 'hello reader\n' }, text: '| R1 | fixed | Done. |' },
    REMOVED, PREPARED(),
  ]);
  const caused = { verdict: 'fix', summary: 'The fix broke b.', items: [{ path: 'b.txt', problem: 'The fix broke b.', expected: 'b works.', severity: 'major', caused_by: 'R1' }], accepted_sensitive: [] };
  await reviewScript(env, [CLEAN_REVIEW, CLEAN_REVIEW, CLEAN_REVIEW]);
  await codexScript(env, [{ output: { verdict: 'fix', summary: 'Wrong.', items: [GATE_FIX_ITEM], accepted_sensitive: [] } }, { output: caused }, CLEAN_REVIEW]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    assert.equal((await waitFor(served, 'T-1', 'needs_human', 2)).error.code, 'review_churn');
    const accepted = await runCli(env, ['accept', 'app', 'T-1']);
    assert.equal(accepted.code, 0, accepted.stdout + accepted.stderr);
    await waitFor(served, 'T-1', 'ready_for_human_review', 3);
    assert.equal(await guardHeadings(repo), 1);
    await guardedOnWorkflow(env, [2], 2);
    // The Accept's journal is finalized.
    const accept = Object.values((await checkpointOf(env)).continuations as Record<string, any>).find((record) => record.action === 'accept');
    assert.equal(typeof accept.continued_at, 'string');
    // The Guard Fix's iteration reviewed as usual, by Claude and the gate.
    const events = (await readFile(join(env.state, 'jobs', 'app', 'T-1', 'events.jsonl'), 'utf8')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(events.filter((event) => event.type === 'review' && event.iteration === 3).map((event) => event.reviewer).sort(), ['claude', 'codex']);
  } finally {
    await stop(served);
  }
});

test('a workflow job whose clean review reaches Clean: its Guard Fix enters the run\'s Fix step and reaches ready; a hit never removed stops it after exactly two Guard Fixes', async () => {
  const { env, repo } = await guardEnv('guard-wf-review', true, {}, { test_command: 'true' });
  await putTask(env, repo, 'T-1', 'Change README');
  await putTask(env, repo, 'T-2', 'Change README again');
  await script(env, [{ write: HIT, text: 'iteration 1' }, REMOVED, PREPARED(), { write: HIT, text: 'iteration 1' }, { write: { 'b.txt': 'b\n' }, text: 'kept' }, { write: { 'c.txt': 'c\n' }, text: 'kept' }]);
  await reviewScript(env, Array.from({ length: 5 }, () => CLEAN_REVIEW));
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'ready_for_human_review', 2);
    assert.equal(await guardHeadings(repo), 1);
    await guardedOnWorkflow(env, [1], 1);

    await call(served, 'start', { workspace: 'app', ticket: 'T-2' });
    const stopped = await waitFor(served, 'T-2', 'needs_human', 3);
    assert.equal(stopped.error.code, 'guard_hit');
    assert.match(stopped.error.message, /after 2 Guard fixes/);
    assert.equal(await guardHeadings(repo, 'T-2'), 2);
    await guardedOnWorkflow(env, [1, 2], 2, 'T-2');
  } finally {
    await stop(served);
  }
});

test('a recorded workflow claim (the production selector, fix_session fresh) whose runner goes on without a cut: the Guard Fix starts a new session, as its Fix step\'s setting says, told the Fix and the report before it; the next turn resumes the new one', async () => {
  const { env, repo } = await guardEnv('guard-wf-claim', true, { SF_REVIEW: 'on', SF_FIX_SESSION: 'fresh' }, { test_command: 'true' });
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [{ write: HIT, text: 'iteration 1' }, REMOVED, PREPARED()]);
  await reviewScript(env, [CLEAN_REVIEW, CLEAN_REVIEW]);
  const served = await serve(env);
  try {
    const started = await runCli(env, ['start', 'app', 'T-1']);
    assert.equal(started.code, 0, started.stdout + started.stderr);
    await waitFor(served, 'T-1', 'ready_for_human_review', 2);
    const job = await jobOf(env);
    assert.deepEqual([job.engine, job.fix_session], ['workflow', 'fresh']);
    await guardedOnWorkflow(env, [1], 1);
    const [first, guard, text, ...more] = await fakeLog(env);
    assert.equal(more.length, 0);
    assert.equal(resumed(guard!), undefined, guard!.argv.join(' '));
    assert.notEqual(guard!.sessionId, first!.sessionId);
    assert.match(guard!.prompt, /\.software-factory\/T-1\.md Fix 1\n[\s\S]*<previous_report iteration="1">\niteration 1\n/);
    assert.equal(resumed(text!), guard!.sessionId);
  } finally {
    await stop(served);
  }
});

test('a recorded workflow claim (fix_session fresh) whose runner dies once the Guard Fix\'s new session began: the restart goes on in that session, one Fix, ready', async () => {
  const { env, repo } = await guardEnv('guard-wf-session', true, { SF_REVIEW: 'on', SF_FIX_SESSION: 'fresh' }, { test_command: 'true' });
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [{ write: HIT, text: 'iteration 1' }, { hangTool: {} }, REMOVED, PREPARED()]);
  await reviewScript(env, [CLEAN_REVIEW, CLEAN_REVIEW]);
  const served = await serve(env);
  let session: string | undefined;
  try {
    const started = await runCli(env, ['start', 'app', 'T-1']);
    assert.equal(started.code, 0, started.stdout + started.stderr);
    // The Guard Fix's session saved as the job's, its scratch owned by the run; until then job.json has the turn's before, or none.
    for (const deadline = Date.now() + 60_000; session === undefined;) {
      assert.ok(Date.now() < deadline, 'timed out waiting for the Guard Fix\'s session');
      await new Promise((resolve) => setTimeout(resolve, 100));
      const job = (await new JobStore(env.state).read('app', 'T-1'))!;
      const owned = job.state === 'working' && job.iteration === 1 ? await ownedImplementerSession(join(env.state, 'jobs', 'app', 'T-1'), job) : undefined;
      session = owned === job.session_id && owned !== (await fakeLog(env))[0]!.sessionId ? owned : undefined;
    }
  } catch (error) {
    await stop(served);
    throw error;
  }
  await crash(env, served);
  // The checkpoint knows the turn before only.
  const recorded = Object.values((await checkpointOf(env)).sessions.claude as Record<string, { reference: string }>).map((saved) => saved.reference);
  assert.ok(recorded.length === 1 && recorded[0] !== session, JSON.stringify([recorded, session]));
  const restarted = await serve(env);
  try {
    await waitFor(restarted, 'T-1', 'ready_for_human_review', 2);
    assert.equal(await guardHeadings(repo), 1);
    await guardedOnWorkflow(env, [1], ['interrupted', 'completed']);
    const [first, guard, again, text, ...more] = await fakeLog(env);
    assert.equal(more.length, 0);
    assert.deepEqual([first!.sessionId, guard!.sessionId, resumed(guard!)], [recorded[0], session, undefined]);
    assert.match(guard!.prompt, /\.software-factory\/T-1\.md Fix 1\n/);
    assert.match(again!.prompt, /^Continue where you stopped\./);
    assert.deepEqual([resumed(again!), resumed(text!)], [session, session]);
  } finally {
    await stop(restarted);
  }
});

// The preload that SIGKILLs the runner once, at the cut of an Implementer turn's session given
// (support/fault.ts's session), the first skip ones passed.
const killAt = (mark: string, cut: string, skip: number): Record<string, string> => ({
  NODE_OPTIONS: `--import=${new URL('./support/fault.js', import.meta.url).href}`,
  SF_TEST_FAULT: `session:${cut}`, SF_TEST_FAULT_MARK: mark, SF_TEST_FAULT_MODE: 'kill', SF_TEST_FAULT_SKIP: String(skip),
});

// T-1 started as a recorded workflow claim, until its runner was killed there; sf serve stopped.
async function startedAndKilled(env: Env, mark: string): Promise<void> {
  const served = await serve(env);
  try {
    const started = await runCli(env, ['start', 'app', 'T-1']);
    assert.equal(started.code, 0, started.stdout + started.stderr);
    for (const deadline = Date.now() + 60_000; !/^\d/m.test(await readFile(mark, 'utf8').catch(() => ''));) {
      assert.ok(Date.now() < deadline, 'timed out waiting for the cut');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } finally {
    await stop(served);
  }
}

// The Guard Fix's new session cut before the run knows it for its own (the first turn's start passes):
// it is not taken from the log, so another one is told the whole Fix.
for (const { cut, title } of [{ cut: 'logged', title: 'its start is in the log' }, { cut: 'saved', title: 'job.json has it, its scratch\'s reference not written' }]) {
  test(`a recorded workflow claim (fix_session fresh) whose runner is SIGKILLed right after the Guard Fix's new session began and ${title}: the restart opens another new session with the whole Fix, one Fix, ready`, async () => {
    const mark = join(temp, `guard-wf-cut-${cut}-fired`);
    const { env, repo } = await guardEnv(`guard-wf-cut-${cut}`, true, { SF_REVIEW: 'on', SF_FIX_SESSION: 'fresh', ...killAt(mark, cut, 1) }, { test_command: 'true' });
    await putTask(env, repo, 'T-1', 'Change README');
    await script(env, [{ write: HIT, text: 'iteration 1' }, { text: 'cut off' }, REMOVED, PREPARED()]);
    await reviewScript(env, [CLEAN_REVIEW, CLEAN_REVIEW]);
    await startedAndKilled(env, mark);
    // The cut's window: the start logged, and job.json with that session or none, which the run's scratch does not own.
    const [first, guard] = await fakeLog(env);
    const job = (await new JobStore(env.state).read('app', 'T-1'))!;
    const rows = (await readFile(join(env.state, 'jobs', 'app', 'T-1', 'events.jsonl'), 'utf8')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, any>);
    assert.ok(rows.some((row) => row.type === undefined && row.message?.subtype === 'init' && row.message.session_id === guard!.sessionId));
    assert.deepEqual([job.state, job.iteration, job.session_id], ['working', 1, cut === 'saved' ? guard!.sessionId : null]);
    assert.notEqual(await ownedImplementerSession(join(env.state, 'jobs', 'app', 'T-1'), job), guard!.sessionId);
    const restarted = await serve(env);
    try {
      await waitFor(restarted, 'T-1', 'ready_for_human_review', 2);
      assert.equal(await guardHeadings(repo), 1);
      await guardedOnWorkflow(env, [1], ['interrupted', 'completed']);
      const [, , again, text, ...more] = await fakeLog(env);
      assert.equal(more.length, 0);
      assert.equal(new Set([first!.sessionId, guard!.sessionId, again!.sessionId]).size, 3);
      assert.deepEqual([resumed(guard!), resumed(again!), resumed(text!)], [undefined, undefined, again!.sessionId]);
      assert.match(again!.prompt, /<fix_section n="1"[^>]*>\n## Fix 1: Guard\n/);
      assert.ok(again!.prompt.includes('- G1: src/a.txt:2:'), again!.prompt);
    } finally {
      await stop(restarted);
    }
  });
}

// app's workflow with a Fix step of its own (guard_fix, its session setting) before the template's.
async function ownFixStep(env: Env, session: string, steps: string[] = []): Promise<void> {
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  await writeFile(join(env.config, 'workflows', 'app.yaml'), [
    'schema_version: 1', 'extends: classic', 'insert_after:', '  - after: implement',
    `    step: {id: guard_fix, executor: claude, action: fix, when: {fact: fix_due, equals: true}, session: ${session}}`, ...steps, '',
  ].join('\n'));
}

test('a review\'s Fix after a Guard Fix that a workspace\'s own Fix step ran in a new session, its runner SIGKILLed right after its prompt was logged: the restart goes on in that session, ready', async () => {
  const mark = join(temp, 'guard-wf-own-prompted-fired');
  const { env, repo } = await guardEnv('guard-wf-own-prompted', true, { SF_REVIEW: 'on', ...killAt(mark, 'prompted', 2) }, { test_command: 'true' });
  await ownFixStep(env, 'fresh');
  await putTask(env, repo, 'T-1', 'Change README');
  // The review after a clean one asks for a Fix of what the Guard Fix changed.
  const finding = { path: 'src/a.txt', problem: 'It names no ticket.', expected: 'It names one.', severity: 'blocker' };
  await script(env, [{ write: HIT, text: 'iteration 1' }, REMOVED, { write: { 'src/a.txt': 'one\nsee T-1 here\n' }, text: '| R1 | fixed | Done. |' }, PREPARED()]);
  await reviewScript(env, [CLEAN_REVIEW, { output: { verdict: 'fix', summary: 'Wrong.', items: [finding], accepted_sensitive: [] } }, CLEAN_REVIEW]);
  await startedAndKilled(env, mark);
  const restarted = await serve(env);
  try {
    await waitFor(restarted, 'T-1', 'ready_for_human_review', 3);
    await guardedOnWorkflow(env, [1], ['interrupted', 'completed']);
    const [first, guard, again, text, ...more] = await fakeLog(env);
    assert.equal(more.length, 0);
    assert.notEqual(guard!.sessionId, first!.sessionId);
    assert.deepEqual([resumed(again!), resumed(text!)], [guard!.sessionId, guard!.sessionId]);
    assert.match(again!.prompt, /^Continue where you stopped\./);
  } finally {
    await stop(restarted);
  }
});

// With such a step, a Guard Fix after a clean round enters it, the first in the flow, whose session
// setting differs from the other's; the MR text turn goes on in the session the Fix ran in.
for (const { own, title, steps } of [
  { own: 'fresh', title: 'starts a new session, though the step named fix resumes', steps: [] },
  { own: '{resume: implement}', title: 'resumes the Implementer\'s session, though the step named fix starts a new one', steps: ['steps:', '  fix:', '    session: fresh'] },
]) {
  test(`a Guard Fix that enters another Fix step than the one named fix takes that step's session setting to ready: it ${title}; the MR text turn resumes the Fix's session`, async () => {
    const { env, repo } = await guardEnv(`guard-wf-own-${own === 'fresh' ? 'fresh' : 'resume'}`, true, { SF_REVIEW: 'on' }, { test_command: 'true' });
    await ownFixStep(env, own, steps);
    await putTask(env, repo, 'T-1', 'Change README');
    await script(env, [{ write: HIT, text: 'iteration 1' }, REMOVED, PREPARED()]);
    await reviewScript(env, [CLEAN_REVIEW, CLEAN_REVIEW]);
    const served = await serve(env);
    try {
      const started = await runCli(env, ['start', 'app', 'T-1']);
      assert.equal(started.code, 0, started.stdout + started.stderr);
      await waitFor(served, 'T-1', 'ready_for_human_review', 2);
      await guardedOnWorkflow(env, [1], 0);
      assert.deepEqual(Object.values((await checkpointOf(env)).attempts as Record<string, { stepId: string; disposition: string }>).filter((attempt) => attempt.stepId === 'guard_fix').map((attempt) => attempt.disposition), ['completed']);
      const [first, guard, text, ...more] = await fakeLog(env);
      assert.equal(more.length, 0);
      assert.equal(resumed(guard!), own === 'fresh' ? undefined : first!.sessionId);
      assert.equal(guard!.sessionId === first!.sessionId, own !== 'fresh');
      assert.equal(resumed(text!), guard!.sessionId);
      assert.equal(guard!.prompt.includes('<previous_report iteration="1">'), own === 'fresh', guard!.prompt);
    } finally {
      await stop(served);
    }
  });
}

test('a workflow MR Retry that reruns Clean over a hit in the worktree: its Guard Fix enters the run\'s Fix step, and the run reaches ready', async () => {
  // No test command at first: MR preparation stops after Clean's scan.
  const { env, repo } = await guardEnv('guard-wf-retry', true, {}, { test_command: undefined });
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [{ write: { 'README.md': 'hello reader\n' }, text: 'iteration 1' }, REMOVED, PREPARED()]);
  await reviewScript(env, [CLEAN_REVIEW, CLEAN_REVIEW]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    assert.equal((await waitFor(served, 'T-1', 'needs_human', 1)).error.code, 'tests_unavailable');
    assert.equal((await jobOf(env)).workflow_superseded, undefined);
    // A hit in the worktree after Clean's scan passed, and a test command.
    await mkdir(join(env.state, 'worktrees', 'app', 'T-1', 'src'), { recursive: true });
    await writeFile(join(env.state, 'worktrees', 'app', 'T-1', 'src', 'a.txt'), HIT['src/a.txt']);
    await writeApp(env, repo, true, { test_command: 'echo all tests passed' });
    const retried = await runCli(env, ['retry', 'app', 'T-1']);
    assert.equal(retried.code, 0, retried.stdout + retried.stderr);
    await waitFor(served, 'T-1', 'ready_for_human_review', 2);
    assert.equal(await guardHeadings(repo), 1);
    await guardedOnWorkflow(env, [1], 1);
  } finally {
    await stop(served);
  }
});

test('a workflow review picked up after sf serve restarted reaches Clean: its Guard Fix enters the run\'s Fix step, and the run reaches ready', async () => {
  const { env, repo } = await guardEnv('guard-wf-pickup', true, {}, { test_command: 'true' });
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [{ write: HIT, text: 'iteration 1' }, REMOVED, PREPARED()]);
  await reviewScript(env, [{ ...CLEAN_REVIEW, startFile: 'review-started', waitFile: 'never-made' }, CLEAN_REVIEW, CLEAN_REVIEW]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await until(join(env.home, 'review-started'), 'the first review to start');
  } catch (error) {
    await stop(served);
    throw error;
  }
  await crash(env, served);
  const restarted = await serve(env);
  try {
    await waitFor(restarted, 'T-1', 'ready_for_human_review', 2);
    assert.equal(await guardHeadings(repo), 1);
    await guardedOnWorkflow(env, [1], 1);
  } finally {
    await stop(restarted);
  }
});

test('a workflow MR preparation already started, its runner gone during the tests: the replay goes on from its saved stage, with no second scan, no Guard Fix and no pin', async () => {
  const { env, repo } = await guardEnv('guard-wf-replay', true);
  const started = join(temp, 'guard-wf-replay-tests-started');
  await writeApp(env, repo, true, { test_command: `if [ -e '${started}' ]; then echo all tests passed; else touch '${started}'; sleep 30; fi` });
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [{ write: { 'README.md': 'hello zebra\n' }, text: 'iteration 1' }, PREPARED()]);
  await reviewScript(env, [CLEAN_REVIEW]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await until(started, 'the tests to start');
  } catch (error) {
    await stop(served);
    throw error;
  }
  await crash(env, served);
  // A term of the change, private after the preparation's scan: a second scan would hit it; the replay scans nothing.
  await writeFile(join(env.config, 'guard-terms.txt'), 'zebra\n');
  const restarted = await serve(env);
  try {
    await waitFor(restarted, 'T-1', 'ready_for_human_review', 1);
    assert.equal(await guardHeadings(repo), 0);
    assert.deepEqual([(await jobOf(env)).workflow_superseded, (await checkpointOf(env)).superseded], [undefined, undefined]);
  } finally {
    await stop(restarted);
  }
});

test('a workflow sf retry no edge takes (at a guard stop) whose new scan selects a Guard Fix: the Fix enters the run\'s Fix step, and the run reaches ready on its workflow', async () => {
  const { env, repo } = await guardEnv('guard-wf-fallback', true, {}, { test_command: 'echo all tests passed' });
  await putTask(env, repo, 'T-1', 'Change README');
  await writeFile(join(env.config, 'guard-terms.txt'), 're:(unclosed\n');
  await script(env, [{ write: HIT, text: 'iteration 1' }, REMOVED, PREPARED()]);
  await reviewScript(env, [CLEAN_REVIEW, CLEAN_REVIEW]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    assert.equal((await waitFor(served, 'T-1', 'needs_human', 1)).error.code, 'guard_terms_invalid');
    await writeFile(join(env.config, 'guard-terms.txt'), 'zebra\n');
    const retried = await runCli(env, ['retry', 'app', 'T-1']);
    assert.equal(retried.code, 0, retried.stdout + retried.stderr);
    await waitFor(served, 'T-1', 'ready_for_human_review', 2);
    assert.equal(await guardHeadings(repo), 1);
    await guardedOnWorkflow(env, [1], 1);
  } finally {
    await stop(served);
  }
});

// sf retry at a guard stop, until the job waits for the user again (at the stop given, or ready): on its
// workflow still, the counters, the snapshot and the commands recorded as they were.
async function retriedOnWorkflow(env: Env, stopCode?: string): Promise<void> {
  const state = async (): Promise<unknown[]> => {
    const { counters, superseded, continuations, decisions } = await checkpointOf(env);
    const commands = [...Object.keys(continuations ?? {}), ...decisions.applied as string[]].filter((id) => id.startsWith('command:'));
    return [(await jobOf(env)).workflow_superseded, superseded, counters, commands, await readFile(join(env.state, 'jobs', 'app', 'T-1', SNAPSHOT_FILE), 'utf8')];
  };
  const before = await state();
  assert.deepEqual(before.slice(0, 2), [undefined, undefined]);
  const retried = await runCli(env, ['retry', 'app', 'T-1']);
  assert.equal(retried.code, 0, retried.stdout + retried.stderr);
  const deadline = Date.now() + 60_000;
  while (!['ready_for_human_review', 'needs_human'].includes((await jobOf(env)).state)) {
    assert.ok(Date.now() < deadline, 'timed out waiting for the job to wait for the user');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const job = await jobOf(env);
  assert.deepEqual([job.state, job.error?.code], [stopCode === undefined ? 'ready_for_human_review' : 'needs_human', stopCode], JSON.stringify(job.error));
  assert.deepEqual(await state(), before);
}

const COUNTED = 'echo run >> "$HOME/test-runs"';
// The Implementer's turns, the test runs of COUNTED and the reviews (the last reviews too) so far.
const ran = async (env: Env): Promise<number[]> => [(await fakeLog(env)).length, (await readFile(join(env.home, 'test-runs'), 'utf8').catch(() => '')).split('\n').length - 1, (await reviewLog(env)).length];

test('a workflow job whose guard list Clean cannot read: sf retry with the list still broken comes to the same stop, and with the list right goes on to ready, never pinned', async () => {
  const { env, repo } = await guardEnv('guard-wf-list', true, {}, { test_command: COUNTED });
  await putTask(env, repo, 'T-1', 'Change README');
  await writeFile(join(env.config, 'guard-terms.txt'), 're:(unclosed\n');
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, PREPARED()]);
  await reviewScript(env, [CLEAN_REVIEW]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    assert.equal((await waitFor(served, 'T-1', 'needs_human', 1)).error.code, 'guard_terms_invalid');
    await retriedOnWorkflow(env, 'guard_terms_invalid');
    await writeFile(join(env.config, 'guard-terms.txt'), 'zebra\n');
    await retriedOnWorkflow(env);
    assert.deepEqual(await ran(env), [2, 1, 1]);
  } finally {
    await stop(served);
  }
});

test('a workflow job whose guard list breaks while the last review runs: once the list is right, sf retry goes on to ready with no second review and no MR text turn', async () => {
  const { env, repo } = await guardEnv('guard-wf-late', true);
  const skill = join(env.home, 'team-review');
  await mkdir(skill);
  await writeFile(join(skill, 'SKILL.md'), '---\nname: team-review\ndescription: How the team reads a change.\n---\nRead every changed line.\n');
  await writeApp(env, repo, true, { test_command: COUNTED, last_review_skill: skill });
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, PREPARED()]);
  await reviewScript(env, [CLEAN_REVIEW, { output: { summary: 'Fine.', comments: [] }, startFile: 'lr-started', waitFile: 'lr' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await until(join(env.home, 'lr-started'), 'the last review to start');
    await writeFile(join(env.config, 'guard-terms.txt'), 're:(unclosed\n');
    await writeFile(join(env.home, 'lr'), '');
    assert.equal((await waitFor(served, 'T-1', 'needs_human', 1)).error.code, 'guard_terms_invalid');
    await writeFile(join(env.config, 'guard-terms.txt'), 'zebra\n');
    await retriedOnWorkflow(env);
    assert.deepEqual(await ran(env), [2, 1, 2]);
  } finally {
    await stop(served);
  }
});

test('a workflow job stopped after three MR texts with a guarded name: sf retry has the text written once more, with no test run, to ready', async () => {
  const { env, repo } = await guardEnv('guard-wf-text', true, {}, { test_command: COUNTED });
  await putTask(env, repo, 'T-1', 'Change README');
  const named = { write: { '.software-factory/T-1.mr.md': mrText(TITLE, '- Shared with product-frontend.') }, text: 'prepared' };
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, named, named, named, PREPARED()]);
  await reviewScript(env, [CLEAN_REVIEW]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    assert.equal((await waitFor(served, 'T-1', 'needs_human', 1)).error.code, 'guard_hit');
    await retriedOnWorkflow(env);
    assert.deepEqual(await ran(env), [5, 1, 1]);
  } finally {
    await stop(served);
  }
});

test('a workflow guard stop (an invalid guard list) is no pin: its code and message survive sf serve\'s pickup, and once the list is right sf retry and sf say each reach ready', async () => {
  // sf say keeps its run on the workflow, whose tests check is required: the workspace has one that passes.
  const { env, repo } = await guardEnv('guard-wf-stop', true, {}, { test_command: 'true' });
  await putTask(env, repo, 'T-1', 'Change README');
  await putTask(env, repo, 'T-2', 'Change README again');
  await writeFile(join(env.config, 'guard-terms.txt'), 're:(unclosed\n');
  await script(env, [{ write: { 'a.txt': '1\n' }, text: 'iteration 1' }, { write: { 'b.txt': '1\n' }, text: 'iteration 1' }, PREPARED(), { write: { 'b.txt': '2\n' }, text: 'told' }, PREPARED('T-2')]);
  await reviewScript(env, [CLEAN_REVIEW, CLEAN_REVIEW, CLEAN_REVIEW]);
  const stops: Record<string, unknown> = {};
  const served = await serve(env);
  try {
    for (const ticket of ['T-1', 'T-2']) {
      await call(served, 'start', { workspace: 'app', ticket });
      stops[ticket] = (await waitFor(served, ticket, 'needs_human', 1)).error;
      assert.equal((stops[ticket] as { code: string }).code, 'guard_terms_invalid');
      assert.deepEqual([(await jobOf(env, ticket)).workflow_superseded, (await checkpointOf(env, ticket)).superseded], [undefined, undefined]);
    }
  } finally {
    await stop(served);
  }
  const restarted = await serve(env);
  try {
    for (const ticket of ['T-1', 'T-2']) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const held = await call(restarted, 'check', { workspace: 'app', ticket });
      assert.deepEqual([held.state, held.error], ['needs_human', stops[ticket]]);
    }
    await writeFile(join(env.config, 'guard-terms.txt'), 'zebra\n');
    const retried = await runCli(env, ['retry', 'app', 'T-1']);
    assert.equal(retried.code, 0, retried.stdout + retried.stderr);
    await waitFor(restarted, 'T-1', 'ready_for_human_review', 1);
    const said = await runCli(env, ['say', 'app', 'T-2', 'Go on.']);
    assert.equal(said.code, 0, said.stdout + said.stderr);
    await waitFor(restarted, 'T-2', 'ready_for_human_review', 2);
    assert.deepEqual([await guardHeadings(repo), await guardHeadings(repo, 'T-2')], [0, 0]);
  } finally {
    await stop(restarted);
  }
});

test('a Tests Fix saved and not applied goes before the guard: sf retry with a hit in the worktree starts the saved Fix\'s turn, no Guard Fix uses its iteration, and the guard reads the next one', { skip: process.getuid?.() === 0 ? 'root ignores the folder permissions' : false }, async () => {
  const { env, repo } = await guardEnv('guard-staged', true);
  // The first test run fails and leaves the Task's folder read-only: its Tests Fix is saved, and stops before its Task text is written.
  const folder = join(repo, '.software-factory');
  const failed = join(temp, 'guard-staged-failed');
  await writeApp(env, repo, true, { test_command: `if [ -e '${failed}' ]; then echo all tests passed; else touch '${failed}'; chmod 555 '${folder}'; echo not ok 1; exit 1; fi` });
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [
    { write: { 'src/a.txt': 'one\n' }, text: 'iteration 1' },
    { write: { 'src/a.txt': 'one\ntwo\n' }, text: 'Fixed as saved.' },
    { write: { '.software-factory/T-1.mr.md': mrText(TITLE) }, text: 'prepared' },
  ]);
  const clean = { output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } };
  await reviewScript(env, [clean, clean]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    assert.equal((await waitFor(served, 'T-1', 'needs_human', 1)).error.code, 'mr_failed');
    const saved = (await new JobStore(env.state).readFix('app', 'T-1', { kind: 'iteration', n: 1 }))!;
    assert.match(saved, /^## Fix 1: Tests\n/);
    assert.doesNotMatch(await taskText(repo, 'T-1'), /^## Fix/mu);
    // A hit in the worktree, and the folder as it was.
    await writeFile(join(env.state, 'worktrees', 'app', 'T-1', 'src', 'a.txt'), 'see ABC-123 here\n');
    await chmod(folder, 0o755);
    const retried = await runCli(env, ['retry', 'app', 'T-1']);
    assert.equal(retried.code, 0, retried.stdout + retried.stderr);
    assert.match(retried.stdout, /^state: working$/m);
    await waitFor(served, 'T-1', 'ready_for_human_review', 2);
    const text = await taskText(repo, 'T-1');
    assert.ok(text.endsWith(`\n\n${saved}`), text);
    assert.doesNotMatch(text, /: Guard/u);
    const job = JSON.parse(await jobJson(env, 'T-1')) as Record<string, unknown>;
    assert.deepEqual([job.fixes, job.last_applied_fix], [0, { n: 1, visibility: 'full' }]);
  } finally {
    await chmod(folder, 0o755); // so the test's folder can go
    await stop(served);
  }
});

test('the MR text: a name of another workspace gets a second MR text turn told the place; three turns that keep it stop the job', async () => {
  const { env, repo } = await guardEnv('guard-mr', true);
  const named = mrText(TITLE, '- Shared with product-frontend.');
  const named2 = mrText('feat(T-2): Change the README', '- Shared with product-frontend.');
  await putTask(env, repo, 'T-1', 'Change README');
  await putTask(env, repo, 'T-2', 'Change README again');
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'iteration 1' },
    { write: { '.software-factory/T-1.mr.md': named }, text: 'prepared' },
    { write: { '.software-factory/T-1.mr.md': mrText(TITLE) }, text: 'prepared again' },
    { write: { 'README.md': 'hello again\n' }, text: 'iteration 1' },
    { write: { '.software-factory/T-2.mr.md': named2 }, text: 'prepared' },
    { write: { '.software-factory/T-2.mr.md': named2 }, text: 'prepared' },
    { write: { '.software-factory/T-2.mr.md': named2 }, text: 'prepared' },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    const ready = await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    assert.equal(secondsAway(ready.mr), withTestRun(mrText(TITLE)));
    const place = `MR text:${NOTE_LINE + 1}:15 (16 characters, name of another workspace)`;
    const log = await fakeLog(env);
    assert.equal(log.length, 3);
    assert.ok(log[2]!.prompt.includes(`This is attempt 2. The previous attempt failed: The guard found text that must not be published in this repository in your MR text: ${place}. Write the MR text again without it.`), log[2]!.prompt);
    assert.equal((await new JobStore(env.state).read('app', 'T-1'))!.mr_attempts, 2);

    await call(served, 'start', { workspace: 'app', ticket: 'T-2' });
    await waitFor(served, 'T-2', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-2' });
    const stopped = await waitFor(served, 'T-2', 'needs_human', 1);
    assert.equal(stopped.error.code, 'guard_hit');
    assert.equal(stopped.error.message, `The guard found text that must not be published in this repository in the MR text, after 3 MR text turns: ${place}. Tell the Implementer how to word it (sf say; its iteration is reviewed again), or run sf retry for new MR text turns.`);
    assert.equal((await fakeLog(env)).length, 7);
  } finally {
    await stop(served);
  }
});

test('a workspace setting this runner does not know, added to the registry during the MR text turn: the same runner checks the MR text, reaches ready and logs the key in runner.log', async () => {
  const { env, repo } = await guardEnv('guard-new-key', true);
  await putTask(env, repo, 'T-1', 'Change README');
  // The MR text turn is held once its session is live, until the registry has the new key.
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'iteration 1' },
    { write: { '.software-factory/T-1.mr.md': mrText(TITLE) }, text: 'prepared', startFile: 'k-started', waitFile: 'k-release' },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    const started = join(env.home, 'k-started');
    for (const deadline = Date.now() + 60_000; !(await stat(started).then(() => true, () => false));) {
      assert.ok(Date.now() < deadline, 'timed out waiting for the MR text turn to start');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal((await jobOf(env)).state, 'preparing_mr');
    const registryFile = join(env.config, 'workspaces.json');
    const registry = JSON.parse(await readFile(registryFile, 'utf8'));
    registry.workspaces.app.future_setting = true;
    await writeFile(registryFile, `${JSON.stringify(registry, null, 2)}\n`);
    const runnerLog = join(env.state, 'jobs', 'app', 'T-1', 'runner.log');
    const before = await readFile(runnerLog, 'utf8');
    await writeFile(join(env.home, 'k-release'), '');
    const ready = await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    assert.equal(secondsAway(ready.mr), withTestRun(mrText(TITLE)));
    assert.equal((await new JobStore(env.state).read('app', 'T-1'))!.mr_attempts, 1);
    const added = (await readFile(runnerLog, 'utf8')).slice(before.length);
    assert.doesNotMatch(before, /future_setting/);
    // The runner of the held turn, started before the key was added, read it: no other runner started.
    const pid = [...before.matchAll(/runner (\d+) for app\/T-1 started/g)].at(-1)?.[1];
    assert.ok(pid !== undefined, before);
    assert.doesNotMatch(added, / started\n/);
    assert.match(added, new RegExp(`runner ${pid}: workspaces\\.json: this runner ignores settings it does not know \\(added after it started\\): workspaces\\.app\\.future_setting\\n`));
  } finally {
    await stop(served);
  }
});

test('the MR text: a review nit holding a private term stays off it and is listed on the Merge request screen, with no extra MR text turn', async () => {
  const { env, repo } = await guardEnv('guard-nit', true, { SF_REVIEW: 'on' });
  await writeFile(join(env.config, 'guard-terms.txt'), 'ACME\n');
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'iteration 1' },
    { write: { '.software-factory/T-1.mr.md': mrText(TITLE) }, text: 'prepared' },
  ]);
  await reviewScript(env, [
    { output: { verdict: 'clean', summary: 'Right.', items: [{ path: 'README.md', problem: 'ACME style is off.', expected: 'Nicer.', severity: 'nit' }], accepted_sensitive: [] } },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    const ready = await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    assert.ok(!ready.mr.includes('style is off') && !ready.mr.includes('[removed by the guard]') && !ready.mr.includes('ACME'), ready.mr);
    const jobs = new JobStore(env.state);
    assert.ok((await mrNotes(jobs, (await jobs.read('app', 'T-1'))!)).includes('- [nit] `README.md`: ACME style is off. Expected: Nicer.'));
    assert.equal((await fakeLog(env)).length, 2);
  } finally {
    await stop(served);
  }
});

test('a workspace without guard: the same change goes to ready with no Guard fix', async () => {
  const { env, repo } = await guardEnv('guard-off', false);
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [
    { write: { 'src/a.txt': 'one\nsee ABC-123 here\n' }, text: 'iteration 1' },
    { write: { '.software-factory/T-1.mr.md': mrText(TITLE, '- Shared with product-frontend.') }, text: 'prepared' },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    assert.deepEqual(await moves(env, 1), ['awaiting_review>preparing_mr', 'preparing_mr>ready_for_human_review']);
    assert.equal((await taskText(repo, 'T-1')).includes('## Fix'), false);
  } finally {
    await stop(served);
  }
});

test('the push: a term in the branch name refuses sf approve (--as-is too) and sf mr create before anything is pushed; then the merge request of the pushed job', async () => {
  const fake = await startFakeForge('github', 'owner/app');
  const { env, repo, origin } = await guardEnv('guard-push', true);
  await writeFile(join(env.config, 'secrets.env'), `SF_GITHUB_TOKEN=tok${'e'.repeat(20)}\nSF_GITHUB_API=${fake.url}\n`);
  await putTask(env, repo, 'T-1', 'Change zebra docs');
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'iteration 1' },
    { write: { '.software-factory/T-1.mr.md': mrText(TITLE) }, text: 'prepared' },
  ]);
  const branch = 'T-1-change-zebra-docs';
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    git(repo, 'remote', 'set-url', 'origin', 'https://github.com/owner/app.git');
    git(repo, 'remote', 'set-url', '--push', 'origin', origin);
    await writeFile(join(env.config, 'guard-terms.txt'), 'zebra\n');
    const before = await jobJson(env, 'T-1');
    const refusal = /^sf: The guard refused the push of app\/T-1: branch name:12 \(5 characters, private list line 1\)\. See the matches with: sf guard app [0-9a-f]{12} --mr T-1$/m;
    // A push needs the approval of the commit it sends: the prepared one, or the branch's as it is.
    const { prepared_commit: prepared, worktree } = JSON.parse(before) as { prepared_commit: string; worktree: string };
    const commit = ['--commit', prepared];
    for (const args of [['approve', 'app', 'T-1', ...commit], ['approve', 'app', 'T-1', '--as-is', '--commit', git(worktree, 'rev-parse', 'HEAD').trim()], ['mr', 'create', 'app', 'T-1', ...commit]]) {
      const refused = await runCli(env, args);
      assert.equal(refused.code, 1, args.join(' '));
      assert.match(refused.stderr, refusal);
      assert.equal(`${refused.stdout}${refused.stderr}`.includes('zebra'), false);
      assert.equal(onOrigin(origin, branch), false);
      assert.equal(await jobJson(env, 'T-1'), before);
    }
    assert.deepEqual(fake.requests, []);

    await writeFile(join(env.config, 'guard-terms.txt'), '');
    const unapproved = await runCli(env, ['approve', 'app', 'T-1']);
    assert.equal(unapproved.code, 1);
    assert.match(unapproved.stderr, /^sf: The push of app\/T-1 needs your approval of this run and of the commit it sends/m);
    assert.equal(onOrigin(origin, branch), false);
    const pushed = await runCli(env, ['approve', 'app', 'T-1', ...commit]);
    assert.equal(pushed.code, 0, pushed.stdout + pushed.stderr);
    assert.equal(onOrigin(origin, branch), true);

    await writeFile(join(env.config, 'guard-terms.txt'), 'zebra\n');
    const mr = await runCli(env, ['mr', 'create', 'app', 'T-1']);
    assert.equal(mr.code, 1);
    assert.match(mr.stderr, /^sf: The guard refused the merge request of app\/T-1: branch name:12 \(5 characters, private list line 1\)\. See the matches with: sf guard app --mr T-1$/m);
    assert.deepEqual(fake.requests, []);
    const job = (await new JobStore(env.state).read('app', 'T-1'))!;
    assert.deepEqual([job.state, job.mr], ['pushed', null]);
  } finally {
    await stop(served);
    await fake.close();
  }
});

test('the push of LFS files: a guarded workspace refuses sf approve before anything is pushed, naming at most 5 paths; without the guard flag git lfs push goes first', async (t) => {
  const { env, repo, origin } = await guardEnv('guard-lfs', true);
  // A fake git-lfs on the PATH of sf serve and the CLI: it logs its arguments.
  const bin = join(temp, 'guard-lfs-bin');
  const log = join(temp, 'guard-lfs.log');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'git-lfs'), `#!/bin/sh\necho "$*" >> '${log}'\nexit 0\n`);
  await chmod(join(bin, 'git-lfs'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${path ?? ''}`;
  t.after(() => {
    process.env.PATH = path;
  });
  const lfsCalls = async (): Promise<string[]> => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter((line) => line !== '');
  const files = Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((name) => [`${name}.bin`, `${name}\n`]));
  // The base tracks *.bin with LFS; the job adds seven of them.
  await writeFile(join(repo, '.gitattributes'), '*.bin filter=lfs\n');
  git(repo, 'add', '.gitattributes');
  git(repo, 'commit', '-q', '-m', 'lfs attributes');
  git(repo, 'push', '-q', 'origin', 'main');
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [
    { write: files, text: 'iteration 1' },
    { write: { '.software-factory/T-1.mr.md': mrText(TITLE) }, text: 'prepared' },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    const before = await jobJson(env, 'T-1');
    const { branch, prepared_commit: prepared, worktree } = JSON.parse(before) as { branch: string; prepared_commit: string; worktree: string };
    for (const args of [['approve', 'app', 'T-1', '--commit', prepared], ['approve', 'app', 'T-1', '--as-is', '--commit', git(worktree, 'rev-parse', 'HEAD').trim()]]) {
      const refused = await runCli(env, args);
      assert.equal(refused.code, 1, args.join(' '));
      assert.match(refused.stderr, /^sf: The guard cannot read LFS content; this workspace is guarded, so LFS files are not pushed: a\.bin, b\.bin, c\.bin, d\.bin, e\.bin and 2 more$/m);
      assert.equal(onOrigin(origin, branch), false);
      assert.equal(await jobJson(env, 'T-1'), before);
      assert.deepEqual(await lfsCalls(), []);
    }

    // The same push in the workspace without the guard flag.
    const registry = join(env.config, 'workspaces.json');
    const workspaces = JSON.parse(await readFile(registry, 'utf8')) as { workspaces: { app: { guard?: boolean } } };
    delete workspaces.workspaces.app.guard;
    await writeFile(registry, `${JSON.stringify(workspaces, null, 2)}\n`);
    const pushed = await runCli(env, ['approve', 'app', 'T-1', '--commit', prepared]);
    assert.equal(pushed.code, 0, pushed.stdout + pushed.stderr);
    assert.equal(onOrigin(origin, branch), true);
    assert.deepEqual(await lfsCalls(), ['version', `push origin ${prepared}`]);
  } finally {
    await stop(served);
  }
});

test('the push sends the commit the guard checked: a commit added to the branch after the check is not published', async () => {
  const env = await newEnv('guard-exact');
  const repo = await newRepo(env, 'guard-exact-repo', true);
  const origin = join(temp, 'guard-exact-repo-origin.git');
  git(repo, 'checkout', '-q', '-b', 'T-1-x');
  await writeFile(join(repo, 'a.txt'), 'checked\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'checked');
  const checked = git(repo, 'rev-parse', 'HEAD').trim();
  // The branch moves on after the check, as a commit in the user's checkout would.
  await writeFile(join(repo, 'a.txt'), 'never checked\n');
  git(repo, 'commit', '-q', '-am', 'later');
  assert.equal(await pushBranch(repo, 'T-1-x', 'main', checked), undefined);
  assert.equal(execFileSync('git', ['--git-dir', origin, 'rev-parse', 'refs/heads/T-1-x'], { encoding: 'utf8' }).trim(), checked);
  // The remote-tracking ref follows, so the next check starts after it.
  assert.equal(git(repo, 'rev-parse', 'refs/remotes/origin/T-1-x').trim(), checked);
});

test('an invalid MR text never carries a secret into its refusal, also one past the 100 characters it quotes: a saved text at the push, the Implementer\'s at MR preparation (Fix 3, Fix 4)', async () => {
  const { env, repo, origin } = await guardEnv('guard-mrtext', false);
  const secret = `tok${'V'.repeat(20)}`;
  await writeFile(join(env.config, 'secrets.env'), `SF_GITHUB_TOKEN=${secret}\n`);
  const masked = '*'.repeat(secret.length);
  // A title whose secret starts at character 98: the problem quotes its first 100 characters.
  const long = (ticket: string): string => `feat(${ticket}): ${'w'.repeat(86)} ${secret}.`;
  await putTask(env, repo, 'T-1', 'Change README');
  await putTask(env, repo, 'T-2', 'Change README again');
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'iteration 1' },
    { write: { '.software-factory/T-1.mr.md': mrText(TITLE) }, text: 'prepared' },
    { write: { 'README.md': 'hello again\n' }, text: 'iteration 1' },
    // A title with a trailing period is invalid; it holds the secret.
    { write: { '.software-factory/T-2.mr.md': mrText(long('T-2')) }, text: 'prepared' },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    // A saved MR text that fails the rules (as one saved before a rule changed).
    const jobs = new JobStore(env.state);
    await jobs.writeMrFactoryText('app', 'T-1', mrText(TITLE));
    await jobs.writeMrText('app', 'T-1', mrText(`feat(T-1): Use ${secret}.`));
    const approve = ['approve', 'app', 'T-1', '--commit', (await jobOf(env)).prepared_commit as string];
    const refused = await runCli(env, approve);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /^sf: The MR text is invalid: its first line "feat\(T-1\): Use \*+\." is not a valid title/m);
    assert.ok(refused.stderr.includes(masked), refused.stderr);
    assert.equal(`${refused.stdout}${refused.stderr}`.includes(secret), false);
    assert.equal(onOrigin(origin, 'T-1-change-readme'), false);
    // The secret past the quoted 100 characters: masked before it is cut, no part of it shown.
    await jobs.writeMrText('app', 'T-1', mrText(long('T-1')));
    const cut = await runCli(env, approve);
    assert.equal(cut.code, 1);
    assert.match(cut.stderr, /^sf: The MR text is invalid: its first line "feat\(T-1\): w{86} \*\*" is not a valid title/m);
    assert.equal(`${cut.stdout}${cut.stderr}`.includes(`${'w'.repeat(86)} to`), false);
    assert.equal(onOrigin(origin, 'T-1-change-readme'), false);

    await call(served, 'start', { workspace: 'app', ticket: 'T-2' });
    await waitFor(served, 'T-2', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-2' });
    const stopped = await waitFor(served, 'T-2', 'needs_human', 1);
    assert.equal(stopped.error.code, 'mr_text_invalid');
    assert.ok(stopped.error.message.includes(` ${'w'.repeat(86)} **"`), stopped.error.message);
    assert.equal(stopped.error.message.includes(`${'w'.repeat(86)} to`), false, stopped.error.message);
    assert.equal((await jobJson(env, 'T-2')).includes(secret), false);
  } finally {
    await stop(served);
  }
});

test('the Merge request screen never shows a secret: a Save refused for a title whose secret runs past the quoted 100 characters, the listed problems of a saved text', async () => {
  const { env, repo } = await guardEnv('guard-screen', false);
  const secret = `tok${'S'.repeat(20)}`;
  await writeFile(join(env.config, 'secrets.env'), `SF_GITHUB_TOKEN=${secret}\n`);
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'iteration 1' },
    { write: { '.software-factory/T-1.mr.md': mrText(TITLE) }, text: 'prepared' },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    const body = mrMessage(mrText(TITLE)).body;
    // The secret starts at character 98 of the title; the refusal quotes 100.
    const saved = await act(served.dashboard!, 'api/jobs/app/T-1/mr-save', { title: `feat(T-1): ${'w'.repeat(86)} ${secret}`, body });
    assert.notEqual(saved.status, 200, saved.body);
    assert.ok(saved.body.includes(`${'w'.repeat(86)} **`), saved.body);
    assert.equal(saved.body.includes(`${'w'.repeat(86)} to`), false, saved.body);
    assert.equal(saved.body.includes(secret), false);

    // A saved text whose ## Testing claim quotes 90 characters, the secret from character 89 on.
    const claim = `Manually checked ${'w'.repeat(70)} ${secret}`;
    await new JobStore(env.state).writeMrText('app', 'T-1', mrText(TITLE).replace('npm test: passed', claim));
    const view = await fetchRaw(new URL('api/jobs/app/T-1/mr-view', served.dashboard!));
    assert.equal(view.status, 200, view.body);
    const problems = (JSON.parse(view.body) as { problems: Array<{ field: string; message: string }> }).problems;
    const listed = problems.map((problem) => problem.message).join('\n');
    assert.ok(listed.includes(`${'w'.repeat(70)} **"`), listed);
    assert.equal(listed.includes(`${'w'.repeat(70)} to`), false, listed);
  } finally {
    await stop(served);
  }
});

test('secrets in a workspace without guard: the value of SF_GITHUB_TOKEN in a commit refuses sf approve and sf guard, printed nowhere; a value of 11 characters is not a secret', async () => {
  const { env, repo, origin } = await guardEnv('guard-secret', false);
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'iteration 1' },
    { write: { '.software-factory/T-1.mr.md': mrText(TITLE) }, text: 'prepared' },
  ]);
  const branch = 'T-1-change-readme';
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    // The user commits a credential on the prepared branch by hand.
    const secret = `tok${'Z'.repeat(17)}`;
    const worktree = join(env.state, 'worktrees', 'app', 'T-1');
    await writeFile(join(worktree, 'cred.txt'), `key=${secret}\n`);
    git(worktree, 'add', 'cred.txt');
    git(worktree, 'commit', '-q', '-m', 'cred');
    const tip = git(worktree, 'rev-parse', 'HEAD').trim();
    const sha = tip.slice(0, 12);
    await writeFile(join(env.config, 'secrets.env'), `SF_GITHUB_TOKEN=${secret}\n`);

    const refused = await runCli(env, ['approve', 'app', 'T-1', '--as-is', '--commit', tip]);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, new RegExp(`^sf: The guard refused the push of app/T-1: cred\\.txt:1:5 in commit ${sha} \\(20 characters, secret\\)\\. See the matches with: sf guard app ${sha} --mr T-1$`, 'm'));
    assert.equal(onOrigin(origin, branch), false);
    const guarded = await runCli(env, ['guard', 'app', branch]);
    assert.equal(guarded.code, 1);
    assert.match(guarded.stdout, new RegExp(`^cred\\.txt:1:5 in commit ${sha}: \\[secret\\] \\(secret\\)$`, 'm'));
    assert.match(guarded.stdout, /^1 hits in 2 commits\.$/m);
    for (const text of [refused.stdout, refused.stderr, guarded.stdout, guarded.stderr, await allText(join(env.state, 'jobs'))]) {
      assert.equal(text.includes(secret), false);
    }

    const short = `tok${'Z'.repeat(8)}`;
    await writeFile(join(worktree, 'cred.txt'), `key=${short}\n`);
    git(worktree, 'commit', '-q', '--amend', '-a', '-m', 'cred');
    await writeFile(join(env.config, 'secrets.env'), `SF_GITHUB_TOKEN=${short}\n`);
    const clean = await runCli(env, ['guard', 'app', branch]);
    assert.equal(clean.code, 0, clean.stdout + clean.stderr);
    assert.match(clean.stdout, /^No hits in 2 commits\.$/m);
  } finally {
    await stop(served);
  }
});

test('sf guard: unpushed commits, --branch, --mr, --worktree, --history and a range; an unguarded workspace, an unknown one, an invalid list, usage errors and install-hook', async () => {
  const { env, repo } = await guardEnv('guard-cli', true);
  const guard = (...args: string[]): ReturnType<typeof runCli> => runCli(env, ['guard', ...args]);
  const nothing = await guard('app');
  assert.deepEqual([nothing.code, nothing.stdout], [0, 'No hits in 0 commits.\n']);

  const initial = git(repo, 'rev-parse', 'HEAD').trim();
  await writeFile(join(repo, 'notes.txt'), 'see ABC-123\n');
  git(repo, 'add', 'notes.txt');
  git(repo, 'commit', '-q', '-m', 'notes');
  const sha = git(repo, 'rev-parse', 'HEAD').trim().slice(0, 12);
  const unpushed = await guard('app');
  assert.equal(unpushed.code, 1);
  assert.equal(unpushed.stdout, `notes.txt:1:5 in commit ${sha}: "ABC-123" (ticket key of another workspace)\n1 hits in 1 commits.\n`);
  git(repo, 'push', '-q', 'origin', 'main');
  assert.equal((await guard('app')).code, 0);
  const history = await guard('app', '--history');
  assert.equal(history.code, 1);
  assert.match(history.stdout, /"ABC-123"[^]*^1 hits in 2 commits\.$/m);
  const range = await guard('app', `${initial}..main`);
  assert.equal(range.code, 1);
  assert.match(range.stdout, /^1 hits in 1 commits\.$/m);
  assert.equal((await guard('app', `${initial}..main`, '--history')).code, 2);

  const branch = await guard('app', '--branch', 'fix-abc-9-now');
  assert.equal(branch.code, 1);
  assert.equal(branch.stdout, 'branch name:5: "abc-9" (ticket key of another workspace)\n1 hits in 0 commits.\n');

  const jobs = new JobStore(env.state);
  const at = '2026-11-07T10:00:00.000Z';
  const record = { workspace: 'app', branch: 'T-5-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null,base_commit: null, target_commit: null, worktree: null, prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, state: 'ready_for_human_review' as const, iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, created_at: at, updated_at: at, mr: null };
  await jobs.write({ ...record, ticket: 'T-5', branch: 'T-5-after-abc-2' });
  await jobs.writeMrText('app', 'T-5', 'feat(T-5): x\n\nproduct-frontend shares it\n');
  const mr = await guard('app', '--mr', 'T-5');
  assert.equal(mr.code, 1);
  assert.equal(mr.stdout, 'MR text:3:1: "product-frontend" (name of another workspace)\nbranch name:11: "abc-2" (ticket key of another workspace)\n2 hits in 0 commits.\n');
  const noText = await guard('app', '--mr', 'T-9');
  assert.deepEqual([noText.code, noText.stderr], [1, 'sf: No job app/T-9.\n']);

  const worktree = join(temp, 'guard-cli-worktree');
  execFileSync('git', ['clone', '-q', repo, worktree]);
  await writeFile(join(worktree, 'w.txt'), 'ABC-77\n');
  await jobs.write({ ...record, ticket: 'T-6', worktree, base_commit: git(worktree, 'rev-parse', 'HEAD').trim() });
  const changed = await guard('app', '--worktree', 'T-6');
  assert.equal(changed.code, 1);
  assert.equal(changed.stdout, 'w.txt:1:1: "ABC-77" (ticket key of another workspace)\n1 hits in 0 commits.\n');
  await jobs.write({ ...record, ticket: 'T-7', worktree: join(temp, 'no-such-worktree'), base_commit: initial });
  assert.equal((await guard('app', '--worktree', 'T-7')).stderr, 'sf: The job app/T-7 has no worktree to check.\n');

  await writeFile(join(env.config, 'guard-terms.txt'), 'fine\nre:(unclosed\n');
  const invalid = await guard('app');
  assert.deepEqual([invalid.code, invalid.stderr], [1, 'sf: guard-terms.txt line 2 is not a valid regular expression.\n']);
  await rm(join(env.config, 'guard-terms.txt'));

  // A malformed environment file: the guard's fail-closed message, never its line (Fix 1).
  const leaked = `tok${'L'.repeat(20)}`;
  await writeFile(join(env.config, 'machine.env'), `SF_GITHUB_TOKEN ${leaked}\n`);
  const badEnv = await guard('app');
  assert.deepEqual([badEnv.code, badEnv.stdout, badEnv.stderr], [1, '', 'sf: machine.env could not be read for the secret check.\n']);
  // The file that failed is named, whichever of them it is; one that says where the files are, in the words
  // that say what to do.
  await writeFile(join(env.config, 'secrets.env'), `SF_GITHUB_TOKEN ${leaked}\n`);
  const badSecrets = await guard('app');
  assert.deepEqual([badSecrets.code, badSecrets.stdout, badSecrets.stderr], [1, '', 'sf: secrets.env could not be read for the secret check.\n']);
  await writeFile(join(env.config, 'secrets.env'), `HOME=/${leaked}\n`);
  const moved = await guard('app');
  assert.deepEqual([moved.code, moved.stdout, moved.stderr], [1, '', 'sf: secrets.env: HOME says where the settings files are. Set it in the environment, not in a file.\n']);
  await rm(join(env.config, 'secrets.env'));
  await rm(join(env.config, 'machine.env'));

  const unknown = await guard('nope');
  assert.deepEqual([unknown.code, unknown.stderr], [1, 'sf: Workspace "nope" is not registered.\n']);

  // A workspace without guard: secrets only, a clean commit passes; its hook is written all the same.
  const other = await newRepo({ ...env, config: join(temp, 'guard-cli-scratch') }, 'guard-cli-other', true);
  const registry = JSON.parse(await readFile(join(env.config, 'workspaces.json'), 'utf8')) as { workspaces: Record<string, unknown> };
  registry.workspaces['other-site'] = { read_checkout: other };
  await writeFile(join(env.config, 'workspaces.json'), JSON.stringify(registry));
  await writeFile(join(other, 'fine.txt'), 'fine\n');
  git(other, 'add', 'fine.txt');
  git(other, 'commit', '-q', '-m', 'fine');
  const plain = await guard('other-site');
  assert.equal(plain.code, 0, plain.stdout + plain.stderr);
  assert.equal(plain.stdout, 'No hits in 1 commits.\n');
  assert.equal(plain.stderr, 'sf guard: workspace "other-site" is not guarded ("guard": true in workspaces.json); only secrets are checked.\n');
  const hook = await guard('install-hook', 'other-site');
  assert.equal(hook.code, 0, hook.stderr);
  assert.equal(hook.stdout, `Wrote ${join(other, '.git', 'hooks', 'pre-push')}.\n`);
  assert.equal((await stat(join(other, '.git', 'hooks', 'pre-push'))).mode & 0o777, 0o755);
});

test('sf guard: the author and committer are never checked, the own user.email on another workspace\'s domain warns nothing; a term in the message still hits (SF-135)', async () => {
  const { env, repo } = await guardEnv('guard-identity', true);
  const pf = join(temp, 'guard-identity-pf');
  git(pf, 'config', 'user.email', 'me@acme.example.com');
  git(repo, 'config', 'user.email', 'jane@acme.example.com');
  await writeFile(join(env.config, 'guard-terms.txt'), 'Jane Doe\n');
  const guard = (...args: string[]): ReturnType<typeof runCli> => runCli(env, ['guard', ...args]);
  const identity = ['-c', 'user.name=Jane Doe', '-c', 'user.email=jane@acme.example.com'];

  await writeFile(join(repo, 'notes.txt'), 'clean\n');
  git(repo, 'add', 'notes.txt');
  execFileSync('git', [...identity, 'commit', '-q', '-m', 'notes'], { cwd: repo });
  const clean = await guard('app');
  assert.deepEqual([clean.code, clean.stdout, clean.stderr], [0, 'No hits in 1 commits.\n', '']);
  const history = await guard('app', '--history');
  assert.equal(history.code, 0, history.stdout);
  assert.doesNotMatch(history.stdout, /author|committer/);

  execFileSync('git', [...identity, 'commit', '-q', '--allow-empty', '-m', 'thanks to Jane Doe'], { cwd: repo });
  const sha = git(repo, 'rev-parse', 'HEAD').trim().slice(0, 12);
  const told = await guard('app');
  assert.equal(told.code, 1);
  assert.equal(told.stdout, `commit ${sha} message:1:11: "Jane Doe" (private list line 1)\n1 hits in 2 commits.\n`);
});
