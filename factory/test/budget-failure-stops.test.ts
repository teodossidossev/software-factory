// End-to-end tests of the budget fuse at the two stops that go to needs_human before the workflow
// gate, with the real sf serve and the fake Claude: a failed Implementer turn (src/execution/turns.ts)
// and an invalid final MR draft (src/execution/mr-steps.ts). The workspace opts in (a calibrated
// overlay) and has five landed 3-point runs of 1 USD each, so a 3-point claim freezes a Claude warning
// at 2 USD and a stop at 3. The finished session is settled before the stop is written: its usage is in
// the checkpoint, the warning's receipt and Stream event are there at the stop, and an Abort after it
// leaves them in place. A turn of the Fix, a queued Say, a Resume or a recovery's resend is stamped at
// its dequeue (src/execution/implementer-adapter.ts's stampImplementerTurn): once it ended with its
// result's publication failed (test/support/fault.ts's link), it is one unknown session keyed by its id.
// An unknown session leaves the Claude total incomplete and stops nothing: the continuation, the Say and
// the Resume after it run, and so do the message and the Accept a new runner takes at review_churn. A
// message after a failed turn keeps the run on its workflow: that turn's attempt is interrupted, its
// usage charged once or left unknown, and a new attempt of its step goes on to the review.
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { attemptStart } from '../src/goals-records.js';
import { callSocket } from '../src/ipc.js';
import { type EventRecord, type Job, JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { writeTask } from '../src/task-file.js';
import { mrText } from './support/gate.js';
import { call, codexLog, codexScript, type Env, fakeCodex, fakeLog, newEnv, newRepo, reviewLog, reviewScript, runCli, script, serve, stop, turnsStarted, waitFor } from './support/harness.js';

const DAY = 24 * 3_600_000;
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
const ENV = { SF_REVIEW: 'on', SF_GATE: 'off', SF_SIMPLIFY: 'off', SF_TEST_ENGINE: 'workflow' };
const CLEAN = { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] };

// A workspace that opts in, five landed 3-point runs of 1 USD each (none without history: no usable
// cohort, so no cap), and the 3-point Task of ticket; extra: more environment of its sf processes.
async function fusedEnv(name: string, ticket: string, extra: Record<string, string> = {}, landed = true): Promise<Env> {
  const env = await newEnv(name, { ...ENV, ...extra });
  const repo = await newRepo(env, `${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'true' } } }, env.config);
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  await writeFile(join(env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\nlimits: {calibrated_budget: true}\n');
  // The workspace switched to the workflow engine (its claims freeze the fuse).
  const engines = join(env.state, 'workspace-engines');
  await mkdir(engines, { recursive: true, mode: 0o700 });
  const history = [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }];
  await writeFile(join(engines, 'app.json'), JSON.stringify({ schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1, history }), { mode: 0o600 });
  const jobs = new JobStore(env.state);
  for (const index of landed ? [1, 2, 3, 4, 5] : []) {
    const done = `H-${index}`;
    const dir = join(jobs.root, 'app', done);
    await mkdir(dir, { recursive: true });
    const record = {
      workspace: 'app', ticket: done, branch: `${done}-x`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null, prepared_commit: null,
      mr_attempts: 0, mr_conflict_turn: false, state: 'pushed', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, created_at: ago(6 * DAY), updated_at: ago(DAY), mr: null, points: 3,
    } as unknown as Job;
    await writeFile(join(dir, 'job.json'), JSON.stringify(record));
    await jobs.writeIteration('app', done, {
      report: 'Report.', patch: Buffer.from(''),
      meta: { iteration: 1, started_at: record.created_at, ended_at: record.created_at, denials: [], changed_files: [], patch_truncated: false, submodule_changed: [], cost_usd: 1, cost_usd_total: null, duration_ms: null },
    });
    await jobs.appendEvent('app', done, { ts: ago(DAY), iteration: 1, type: 'merged_on_target', commit: null, target: 'main' } as EventRecord);
  }
  const text = `---\nticket: ${ticket}\ntitle: Greet the reader\nbase: main\npoints: 3\n---\n\n# ${ticket}: Greet the reader\n\nChange the README.\n`;
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, ticket, text, jobs);
  return env;
}

type Checkpoint = { usage: { claude_usd: { total: number; complete: boolean } }; budget_warning?: { amount: number; warning: number; provider: string } };
const checkpointOf = async (env: Env, ticket: string): Promise<Checkpoint> => JSON.parse(await readFile(join(env.state, 'jobs', 'app', ticket, 'workflow.checkpoint.json'), 'utf8')) as Checkpoint;
const warningEvents = async (env: Env, ticket: string): Promise<Array<Record<string, unknown>>> =>
  (await readFile(join(env.state, 'jobs', 'app', ticket, 'events.jsonl'), 'utf8')).split('\n').filter((line) => line.includes('"type":"budget_warning"')).map((line) => JSON.parse(line) as Record<string, unknown>);
const usd = (total: number): number => Math.round(total * 10_000) / 10_000;

// At the stop: the session's usage in the checkpoint, the warning's receipt and one event; after an Abort, all still there.
async function assertSettledAtStop(env: Env, served: Awaited<ReturnType<typeof serve>>, ticket: string, total: number, code: string): Promise<void> {
  const stopped = await waitFor(served, ticket, 'needs_human');
  assert.equal((stopped.error as { code: string }).code, code);
  const at = await checkpointOf(env, ticket);
  assert.deepEqual([usd(at.usage.claude_usd.total), at.usage.claude_usd.complete], [total, true]);
  assert.deepEqual([at.budget_warning?.provider, at.budget_warning?.warning, usd(at.budget_warning?.amount ?? 0)], ['claude', 2, total]);
  assert.equal((await warningEvents(env, ticket)).length, 1);
  assert.equal((await runCli(env, ['abort', 'app', ticket])).code, 0);
  await waitFor(served, ticket, 'aborted');
  const after = await checkpointOf(env, ticket);
  assert.deepEqual([after.usage, after.budget_warning], [at.usage, at.budget_warning]);
  assert.equal((await warningEvents(env, ticket)).length, 1);
}

test('budget fuse: a failed Implementer turn that measured 2.5 USD is settled before its stop: the usage, the 2× warning receipt and its event are there at needs_human, and stay after Abort', async () => {
  const env = await fusedEnv('budget-failed-turn', 'B-1');
  await script(env, [{ subtype: 'error_during_execution', errors: ['The turn broke.'], costTotal: 2.5 }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'B-1' });
    await assertSettledAtStop(env, served, 'B-1', 2.5, 'turn_failed');
  } finally {
    await stop(served);
  }
});

// A turn's command that makes its result's write fail, as a full disk or a stray entry would: it reads
// the turn's attempt from its receipt and puts a folder where the record is to be written.
const failResultWrite = (ticket: string): string[] => ['node', '-e',
  `const fs = require('fs'); const d = '../../../jobs/app/${ticket}'; const r = JSON.parse(fs.readFileSync(d + '/implementer.active.json', 'utf8')); fs.mkdirSync(d + '/implementer.result-' + r.attempt + '.json');`];
const limited = { write: { 'a.txt': 'a\n' }, calls: [{ name: 'Bash', input: { command: 'make' } }], maxTurns: true };
// The checkpoint's attempts in the order they began, with their stamps and settled sessions.
type Attempt = { stepId: string; disposition: string; admitted_at?: string; admitted_turn?: string; settled_sessions?: string[] };
const attemptsOf = async (env: Env, ticket: string): Promise<Attempt[]> =>
  Object.values((JSON.parse(await readFile(join(env.state, 'jobs', 'app', ticket, 'workflow.checkpoint.json'), 'utf8')) as { attempts: Record<string, Attempt> }).attempts);

test('budget fuse: a turn at the turn limit that took the run past the 3 USD stop is not continued: the continuation\'s admission settles it and publishes the budget stop (the stock workflow binds no request: workflow_cost_cap); Abort keeps the usage', async () => {
  const env = await fusedEnv('budget-continuation', 'B-3');
  await script(env, [{ ...limited, costTotal: 3.5 }, { text: 'Report: done' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'B-3' });
    const stopped = await waitFor(served, 'B-3', 'needs_human');
    assert.equal((stopped.error as { code: string }).code, 'workflow_cost_cap');
    assert.equal((await fakeLog(env)).length, 1, 'no continuation was sent');
    const at = await checkpointOf(env, 'B-3');
    assert.deepEqual([usd(at.usage.claude_usd.total), at.usage.claude_usd.complete], [3.5, true]);
    assert.deepEqual((await attemptsOf(env, 'B-3')).map((each) => [each.stepId, each.disposition]), [['implement', 'interrupted']]);
    assert.equal((await runCli(env, ['abort', 'app', 'B-3'])).code, 0);
    await waitFor(served, 'B-3', 'aborted');
    assert.deepEqual((await checkpointOf(env, 'B-3')).usage, at.usage);
  } finally {
    await stop(served);
  }
});

// The turn after one whose result was lost: it fails at once, having measured nothing more in its session
// (costTotal: the preceding turn's running total).
const nextTurn = (costTotal: number): Record<string, unknown> => ({ subtype: 'error_during_execution', errors: ['The next turn broke.'], costTotal });
// The job at nextTurn's own stop, its prompt the last of prompts: the turn ran under the cap though the total is incomplete.
async function assertNextTurnRan(env: Env, served: Awaited<ReturnType<typeof serve>>, ticket: string, prompts: number): Promise<void> {
  await until(`prompt ${prompts} of ${ticket}`, async () => (await promptTurns(env, ticket)).length === prompts);
  await until(`${ticket} to stop at its next turn's failure`, async () => {
    const { state, error } = await call(served, 'check', { workspace: 'app', ticket }) as { state: string; error?: { code: string; message: string } };
    return state === 'needs_human' && error?.code === 'turn_failed' && error.message.includes('The next turn broke.');
  });
  assert.deepEqual([(await promptTurns(env, ticket)).length, (await fakeLog(env)).length], [prompts, prompts]);
}

test('budget fuse: a turn at the turn limit whose result could not be written is an unknown session: its continuation runs under the enabled cap, the total incomplete; Abort keeps it so', async () => {
  const env = await fusedEnv('budget-continuation-unrecorded', 'B-4');
  await script(env, [{ ...limited, run: [failResultWrite('B-4')], costTotal: 0.5 }, nextTurn(0.5)]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'B-4' });
    await assertNextTurnRan(env, served, 'B-4', 2);
    const at = await checkpointOf(env, 'B-4');
    assert.deepEqual([usd(at.usage.claude_usd.total), at.usage.claude_usd.complete], [0, false]);
    await assertAbortKeeps(env, served, 'B-4', at);
  } finally {
    await stop(served);
  }
});

test('budget fuse: a failed first turn whose result could not be written is settled as an unknown session before its stop: the Claude total is incomplete at needs_human and stays so after Abort', async () => {
  const env = await fusedEnv('budget-failed-unrecorded', 'B-5');
  await script(env, [{ subtype: 'error_during_execution', errors: ['The turn broke.'], run: [failResultWrite('B-5')], costTotal: 2.5 }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'B-5' });
    const stopped = await waitFor(served, 'B-5', 'needs_human');
    assert.equal((stopped.error as { code: string }).code, 'turn_failed');
    const at = await checkpointOf(env, 'B-5');
    assert.deepEqual([usd(at.usage.claude_usd.total), at.usage.claude_usd.complete, at.budget_warning], [0, false, undefined]);
    assert.equal((await runCli(env, ['abort', 'app', 'B-5'])).code, 0);
    await waitFor(served, 'B-5', 'aborted');
    assert.deepEqual((await checkpointOf(env, 'B-5')).usage, at.usage);
  } finally {
    await stop(served);
  }
});

test('budget fuse: an invalid final MR draft whose turn took the run past 2 USD is settled before its stop: the usage, the 2× warning receipt and its event are there at needs_human, and stay after Abort', async () => {
  const env = await fusedEnv('budget-invalid-draft', 'B-2');
  // The implementation turn 0.5 USD; the MR text turn 1.6 more in the same session (its running total 2.1), writing no draft.
  await script(env, [{ write: { 'README.md': 'hello reader\n' }, text: 'Report of iteration 1', costTotal: 0.5 }, { text: 'prepared', costTotal: 2.1 }]);
  await reviewScript(env, [{ output: CLEAN, costTotal: 0 }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'B-2' });
    await assertSettledAtStop(env, served, 'B-2', 2.1, 'mr_text_missing');
  } finally {
    await stop(served);
  }
});

// The fault preload (test/support/fault.ts's link) for the sf processes: the publication of an
// Implementer result in ticket's job folder fails, once, after the skip first ones pass.
// Each marker's folder, removed once the file's tests ended.
const markerFolders: string[] = [];
after(() => Promise.all(markerFolders.map((folder) => rm(folder, { recursive: true, force: true }))));
async function linkFault(ticket: string, skip: number): Promise<Record<string, string>> {
  const folder = await mkdtemp(join(tmpdir(), 'sf-fault-'));
  markerFolders.push(folder);
  const mark = join(folder, 'fired');
  const preload = new URL('./support/fault.js', import.meta.url).href;
  return { NODE_OPTIONS: `--import=${preload}`, SF_TEST_FAULT: `link:${ticket}`, SF_TEST_FAULT_MARK: mark, SF_TEST_FAULT_SKIP: String(skip) };
}
// The turns' ids in the order their prompts went (each prompt's record carries its turn's attempt).
const promptTurns = async (env: Env, ticket: string): Promise<string[]> =>
  (await readFile(join(env.state, 'jobs', 'app', ticket, 'events.jsonl'), 'utf8')).split('\n').filter((line) => line.includes('"prompt"'))
    .map((line) => JSON.parse(line) as { prompt?: unknown; attempt?: string }).filter((record) => typeof record.prompt === 'string').map((record) => record.attempt!);
const resultOf = (env: Env, ticket: string, turn: string): string => join(env.state, 'jobs', 'app', ticket, `implementer.result-${turn}.json`);
const absent = async (path: string): Promise<boolean> => access(path).then(() => false, () => true);
// The usage, and the turn's one unknown charge: no result of it, its id settled once on the attempt of step.
async function assertUnknownTurn(env: Env, ticket: string, turn: string, step: string, total: number): Promise<Checkpoint> {
  const at = await checkpointOf(env, ticket);
  assert.deepEqual([usd(at.usage.claude_usd.total), at.usage.claude_usd.complete], [total, false]);
  assert.equal(await absent(resultOf(env, ticket, turn)), true, 'the failed result is not there');
  const settled = (await attemptsOf(env, ticket)).filter((each) => each.stepId === step).flatMap((each) => each.settled_sessions ?? []);
  assert.equal(settled.filter((id) => id === turn).length, 1, settled.join(', '));
  return at;
}
// Abort, then the usage as it was.
async function assertAbortKeeps(env: Env, served: Awaited<ReturnType<typeof serve>>, ticket: string, at: Checkpoint): Promise<void> {
  assert.equal((await runCli(env, ['abort', 'app', ticket])).code, 0);
  await waitFor(served, ticket, 'aborted');
  assert.deepEqual((await checkpointOf(env, ticket)).usage, at.usage);
}
const MAJOR = { verdict: 'fix', summary: 'Unchecked.', items: [{ path: 'README.md', problem: 'It greets anyone.', expected: 'Check the reader first.', severity: 'major' }], accepted_sensitive: [] };
const IMPLEMENTED = { write: { 'README.md': 'hello reader\n' }, text: 'Report of iteration 1', costTotal: 0.5 };

test('budget fuse: a Fix turn at the turn limit whose result could not be published is an unknown session keyed by its id: its continuation runs under the cap, the total incomplete; Abort keeps the usage', async () => {
  const env = await fusedEnv('budget-fix-limit', 'B-7', await linkFault('B-7', 1));
  await script(env, [IMPLEMENTED, { ...limited, costTotal: 1 }, nextTurn(1)]);
  await reviewScript(env, [{ output: MAJOR, costTotal: 0 }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'B-7' });
    await assertNextTurnRan(env, served, 'B-7', 3);
    const at = await assertUnknownTurn(env, 'B-7', (await promptTurns(env, 'B-7'))[1]!, 'fix', 0.5);
    await assertAbortKeeps(env, served, 'B-7', at);
  } finally {
    await stop(served);
  }
});

test('budget fuse: a failed Fix turn whose result could not be published is settled as an unknown session keyed by its id before its stop: the measured spend kept, the total incomplete; a Say then runs its turn under the cap; Abort keeps the usage', async () => {
  const env = await fusedEnv('budget-failed-fix', 'B-6', await linkFault('B-6', 1));
  await script(env, [IMPLEMENTED, { subtype: 'error_during_execution', errors: ['The fix broke.'], costTotal: 1 }, nextTurn(1)]);
  await reviewScript(env, [{ output: MAJOR, costTotal: 0 }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'B-6' });
    const stopped = await waitFor(served, 'B-6', 'needs_human');
    assert.equal((stopped.error as { code: string }).code, 'turn_failed');
    const turns = await promptTurns(env, 'B-6');
    assert.equal(turns.length, 2);
    await assertUnknownTurn(env, 'B-6', turns[1]!, 'fix', 0.5);
    const said = await callSocket(env.state, { command: 'say', args: ['app', 'B-6', 'Go', 'on'] });
    assert.equal(said.ok, true, JSON.stringify(said));
    await assertNextTurnRan(env, served, 'B-6', 3);
    const at = await checkpointOf(env, 'B-6');
    assert.deepEqual([usd(at.usage.claude_usd.total), at.usage.claude_usd.complete], [0.5, false]);
    await assertAbortKeeps(env, served, 'B-6', at);
  } finally {
    await stop(served);
  }
});

// The run after a message at a failed turn took it to review again: unpinned, its iteration, and the
// attempts of implement and fix in their order, each its disposition and the turns settled on it.
async function assertEntered(env: Env, ticket: string, iteration: number, expected: Array<[string, string, string[]]>): Promise<void> {
  const job = (await new JobStore(env.state).read('app', ticket))!;
  const checkpoint = JSON.parse(await readFile(join(env.state, 'jobs', 'app', ticket, 'workflow.checkpoint.json'), 'utf8')) as { superseded?: string };
  assert.deepEqual([job.workflow_superseded, checkpoint.superseded, job.iteration], [undefined, undefined, iteration]);
  const turns = (await attemptsOf(env, ticket)).filter((each) => each.stepId === 'implement' || each.stepId === 'fix');
  assert.deepEqual(turns.map((each) => [each.stepId, each.disposition, each.settled_sessions ?? []]), expected);
}

test('budget fuse: Go on after a failed first turn whose usage could not be read interrupts its attempt and runs implement again in a new one, published as iteration 1 and reviewed; the unread usage stays unknown, never zero', async () => {
  const env = await fusedEnv('budget-entry-implement', 'B-16');
  await script(env, [{ subtype: 'error_during_execution', errors: ['The turn broke.'], run: [failResultWrite('B-16')], costTotal: 0.25 }, IMPLEMENTED, prepared('B-16', 0.75)]);
  await reviewScript(env, [{ output: CLEAN, costTotal: 0 }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'B-16' });
    const stopped = await waitFor(served, 'B-16', 'needs_human');
    assert.equal((stopped.error as { code: string }).code, 'turn_failed');
    assert.deepEqual((await attemptsOf(env, 'B-16')).map((each) => [each.stepId, each.disposition]), [['implement', 'active']]);
    assert.equal((await runCli(env, ['say', 'app', 'B-16', 'Go on.'])).code, 0);
    await waitFor(served, 'B-16', 'ready_for_human_review', 1);
    const turns = await promptTurns(env, 'B-16');
    await assertEntered(env, 'B-16', 1, [['implement', 'interrupted', [turns[0]!]], ['implement', 'completed', [turns[1]!]]]);
    assert.equal((await reviewLog(env)).length, 1);
    const { usage } = await checkpointOf(env, 'B-16');
    // The MR text turn's 0.25 alone: the failed turn's is unknown, and so is the first turn's of the message's new runner.
    assert.deepEqual([usd(usage.claude_usd.total), usage.claude_usd.complete], [0.25, false]);
  } finally {
    await stop(served);
  }
});

test('budget fuse: a message after a failed Fix turn that measured its cost interrupts its attempt and starts a new fix attempt, reviewed again; the failed turn is charged once, the total complete as the new attempt starts', async () => {
  const env = await fusedEnv('budget-entry-fix', 'B-17');
  await script(env, [IMPLEMENTED, { subtype: 'error_during_execution', errors: ['The fix broke.'], costTotal: 0.75 }, { write: { 'README.md': 'hello checked reader\n' }, text: 'Report of iteration 2', costTotal: 1, startFile: 'entry.start', waitFile: 'entry.go' }, prepared('B-17', 1.25)]);
  await reviewScript(env, [{ output: MAJOR, costTotal: 0 }, { output: CLEAN, costTotal: 0 }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'B-17' });
    const stopped = await waitFor(served, 'B-17', 'needs_human');
    assert.equal((stopped.error as { code: string }).code, 'turn_failed');
    const at = await checkpointOf(env, 'B-17');
    assert.deepEqual([usd(at.usage.claude_usd.total), at.usage.claude_usd.complete], [0.75, true]);
    assert.equal((await runCli(env, ['say', 'app', 'B-17', 'Check', 'the', 'name.'])).code, 0);
    await until('the message\'s turn to start', async () => !(await absent(join(env.home, 'entry.start'))));
    assert.deepEqual((await checkpointOf(env, 'B-17')).usage, at.usage, 'the interruption charges the failed turn no second time');
    await writeFile(join(env.home, 'entry.go'), '');
    await waitFor(served, 'B-17', 'ready_for_human_review', 2);
    const turns = await promptTurns(env, 'B-17');
    await assertEntered(env, 'B-17', 2, [['implement', 'completed', [turns[0]!]], ['fix', 'interrupted', [turns[1]!]], ['fix', 'completed', [turns[2]!]]]);
    assert.equal((await reviewLog(env)).length, 2);
    const { usage } = await checkpointOf(env, 'B-17');
    // The MR text turn's 0.25 more; the first turn of the message's new runner has no measured cost.
    assert.deepEqual([usd(usage.claude_usd.total), usage.claude_usd.complete], [1, false]);
  } finally {
    await stop(served);
  }
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch { // no such process
    return false;
  }
};
async function until(what: string, condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!(await condition())) {
    assert.ok(Date.now() <= deadline, `timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// The process id of the job's active runner, from its lock.
const runnerPid = async (env: Env, ticket: string): Promise<number> =>
  Number((await readFile(join(env.state, 'jobs', 'app', ticket, 'runner.pid'), 'utf8')).trim().split(' ')[0]);

// The job of ticket started and its runner killed mid-turn with sf serve, as in test/runner.test.ts;
// the sf serve started again, which hands the job to a new runner (its recovery resends the turn).
async function cutMidTurn(env: Env, ticket: string): Promise<Awaited<ReturnType<typeof serve>>> {
  const served = await serve(env);
  await call(served, 'start', { workspace: 'app', ticket });
  await turnsStarted(env, 1);
  const pid = await runnerPid(env, ticket);
  await stop(served, 'SIGKILL');
  process.kill(-pid, 'SIGKILL');
  await until('the runner to die', async () => !alive(pid));
  return serve(env);
}

test('budget fuse: a recovery\'s cut-off turn whose interrupted result could not be published is settled before its attempt is replaced: its id charged unknown once on the interrupted attempt, the resent turn\'s measured spend kept', async () => {
  const env = await fusedEnv('budget-recovery-lost', 'B-13', await linkFault('B-13', 0), false);
  await script(env, [{ delayMs: 15_000, write: { 'late.txt': 'never\n' } }, { subtype: 'error_during_execution', errors: ['The resent turn broke.'], costTotal: 0.5 }]);
  const served = await cutMidTurn(env, 'B-13');
  try {
    const stopped = await waitFor(served, 'B-13', 'needs_human');
    assert.equal((stopped.error as { code: string }).code, 'turn_failed');
    const turns = await promptTurns(env, 'B-13');
    assert.equal(turns.length, 2);
    assert.equal(await absent(resultOf(env, 'B-13', turns[0]!)), true, 'the interrupted result is not there');
    assert.equal(await absent(resultOf(env, 'B-13', turns[1]!)), false, 'the resent turn\'s result is there');
    const [interrupted, replacement] = await attemptsOf(env, 'B-13');
    assert.deepEqual([interrupted!.disposition, interrupted!.admitted_turn, interrupted!.settled_sessions], ['interrupted', turns[0], [turns[0]]]);
    assert.deepEqual([replacement!.admitted_turn, replacement!.settled_sessions], [turns[1], [turns[1]]]);
    const at = await checkpointOf(env, 'B-13');
    assert.deepEqual([usd(at.usage.claude_usd.total), at.usage.claude_usd.complete], [0.5, false]);
  } finally {
    await stop(served);
  }
});

test('budget fuse: a recovery\'s resent turn (its runner died mid-turn) is stamped by the resent prompt\'s id on the replacement attempt; at the turn limit without progress, its result not published, it is an unknown session: usage incomplete, no further prompt', async () => {
  // No usable cohort and no absolute cap: the fuse frozen, no cap to refuse.
  const env = await fusedEnv('budget-recovery-resend', 'B-9', await linkFault('B-9', 1), false);
  await script(env, [{ delayMs: 15_000, write: { 'late.txt': 'never\n' } }, { calls: [{ name: 'Bash', input: { command: 'make' } }], maxTurns: true, costTotal: 0.5 }, { text: 'Report: done' }]);
  const served = await cutMidTurn(env, 'B-9');
  try {
    const stopped = await waitFor(served, 'B-9', 'needs_human');
    assert.equal((stopped.error as { code: string }).code, 'max_turns');
    // The cut-off turn's prompt and the resent one; no further prompt.
    const turns = await promptTurns(env, 'B-9');
    assert.equal(turns.length, 2);
    assert.equal((await fakeLog(env)).length, 1, 'the resent turn ran to its end, nothing after it');
    const resent = turns[1]!;
    // The cut-off attempt kept its own turn's stamp; the replacement holds the resent turn's.
    const [interrupted, replacement] = await attemptsOf(env, 'B-9');
    assert.deepEqual([interrupted!.disposition, interrupted!.admitted_turn], ['interrupted', turns[0]]);
    assert.deepEqual([replacement!.stepId, replacement!.admitted_turn, replacement!.admitted_at], ['implement', resent, attemptStart(resent)]);
    // The interrupted turn's own record was published by the recovery; the resent one's was not.
    assert.equal(await absent(resultOf(env, 'B-9', turns[0]!)), false);
    await assertUnknownTurn(env, 'B-9', resent, 'implement', 0);
  } finally {
    await stop(served);
  }
});

test('budget fuse: a Say during the first turn is taken and told in it: no pin, one step attempt, its stamp as it was, nothing settled or warned; the turn\'s spend is its last result\'s', async () => {
  const env = await fusedEnv('budget-queued-say', 'B-10');
  await script(env, [{ ...IMPLEMENTED, startFile: 'first.start', waitFile: 'first.go', costTotal: 1, messagesBeforeResult: 1, messageCost: 0.5 }, prepared('B-10', 1.75)]);
  await reviewScript(env, [{ output: CLEAN, costTotal: 0 }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'B-10' });
    await until('the first turn to start', async () => !(await absent(join(env.home, 'first.start'))));
    const said = await runCli(env, ['say', 'app', 'B-10', 'One', 'more']);
    assert.equal(said.code, 0, said.stdout + said.stderr);
    const turns = await promptTurns(env, 'B-10');
    const attempts = await attemptsOf(env, 'B-10');
    const at = JSON.parse(await readFile(join(env.state, 'jobs', 'app', 'B-10', 'workflow.checkpoint.json'), 'utf8')) as Checkpoint & { superseded?: string };
    assert.deepEqual([turns.length, attempts.length, at.superseded], [1, 1, undefined]);
    assert.deepEqual([attempts[0]!.admitted_turn, attempts[0]!.admitted_at, attempts[0]!.settled_sessions], [turns[0], attemptStart(turns[0]!), undefined]);
    assert.deepEqual([at.usage.claude_usd, at.budget_warning, (await warningEvents(env, 'B-10')).length], [{ total: 0, complete: true }, undefined, 0]);
    await writeFile(join(env.home, 'first.go'), '');
    await waitFor(served, 'B-10', 'ready_for_human_review', 1);
    const { usage } = await checkpointOf(env, 'B-10');
    assert.deepEqual([usd(usage.claude_usd.total), usage.claude_usd.complete], [1.75, true]);
    const prompts = await promptTurns(env, 'B-10');
    assert.deepEqual([prompts.length, prompts[1], prompts[2] === turns[0]], [3, turns[0], false], 'the message told in the first turn, then the MR text turn');
    const spent = JSON.parse(await readFile(resultOf(env, 'B-10', turns[0]!), 'utf8')) as { metrics: { cost_usd: number } };
    assert.equal(spent.metrics.cost_usd, 1.5);
    const after = (await attemptsOf(env, 'B-10')).filter((each) => each.stepId === attempts[0]!.stepId);
    assert.deepEqual(after.map((each) => [each.disposition, each.admitted_turn, each.admitted_at]), [['completed', turns[0], attempts[0]!.admitted_at]]);
    assert.equal(((await checkpointOf(env, 'B-10')) as { superseded?: string }).superseded, undefined);
  } finally {
    await stop(served);
  }
});

test('budget fuse: a Resume of a turn parked on the usage limit is stamped on the same attempt at its dequeue, the parked turn settled first; its result not published, it is one unknown session keyed by its id', async () => {
  const env = await fusedEnv('budget-resume', 'B-11', await linkFault('B-11', 1));
  await script(env, [
    { subtype: 'error_during_execution', errors: ["You've hit your limit · try again in 2 hours"], costTotal: 1 },
    { ...IMPLEMENTED, startFile: 'resume.start', waitFile: 'resume.go', costTotal: 1.5 },
  ]);
  await reviewScript(env, [{ output: CLEAN, costTotal: 0 }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'B-11' });
    await waitFor(served, 'B-11', 'waiting_limit');
    const resumed = await runCli(env, ['resume', 'app', 'B-11']);
    assert.equal(resumed.code, 0, resumed.stderr);
    await until('the resumed turn to start', async () => !(await absent(join(env.home, 'resume.start'))));
    const turns = await promptTurns(env, 'B-11');
    assert.equal(turns.length, 2);
    const attempts = await attemptsOf(env, 'B-11');
    assert.equal(attempts.length, 1, 'the parked turn\'s attempt goes on');
    assert.deepEqual([attempts[0]!.admitted_turn, attempts[0]!.admitted_at, attempts[0]!.settled_sessions], [turns[1], attemptStart(turns[1]!), [turns[0]]]);
    const atResume = await checkpointOf(env, 'B-11');
    assert.deepEqual([usd(atResume.usage.claude_usd.total), atResume.usage.claude_usd.complete], [1, true]);
    await writeFile(join(env.home, 'resume.go'), '');
    await until('the resumed turn to be charged', async () => (await checkpointOf(env, 'B-11')).usage.claude_usd.complete === false);
    await assertUnknownTurn(env, 'B-11', turns[1]!, 'implement', 1);
  } finally {
    await stop(served);
  }
});

test('budget fuse: a turn parked on the usage limit whose result could not be published is unknown cost, settled once before the park: Resume runs the next turn under the enabled cap, the total incomplete; Abort keeps the usage', async () => {
  const env = await fusedEnv('budget-parked-unrecorded', 'B-12', await linkFault('B-12', 0));
  await script(env, [{ subtype: 'error_during_execution', errors: ["You've hit your limit · try again in 2 hours"], costTotal: 1 }, nextTurn(1)]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'B-12' });
    await waitFor(served, 'B-12', 'waiting_limit');
    const turns = await promptTurns(env, 'B-12');
    assert.equal(turns.length, 1);
    // Settled at the turn's end, before the park; its result is not there.
    await assertUnknownTurn(env, 'B-12', turns[0]!, 'implement', 0);
    const resumed = await callSocket(env.state, { command: 'resume', args: ['app', 'B-12'] });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    await assertNextTurnRan(env, served, 'B-12', 2);
    const at = await checkpointOf(env, 'B-12');
    assert.deepEqual([usd(at.usage.claude_usd.total), at.usage.claude_usd.complete], [0, false]);
    await assertAbortKeeps(env, served, 'B-12', at);
    const settled = (await attemptsOf(env, 'B-12')).flatMap((each) => each.settled_sessions ?? []);
    assert.deepEqual(settled.filter((id) => id === turns[0]), [turns[0]]);
  } finally {
    await stop(served);
  }
});

// The job of ticket at review_churn (the gate says the Fix of its finding caused another; Claude's
// reviews are clean), 1 USD measured of the 3 USD cap, and its runner's process gone (a released lock is no
// proof: a runner that finds a request then takes it again): whatever the user does next starts a new
// runner, whose first turn continues the session without a measured cost. next: the turns after the stop.
async function churned(name: string, ticket: string, next: unknown[]): Promise<{ env: Env; served: Awaited<ReturnType<typeof serve>> }> {
  const env = await fusedEnv(name, ticket, { SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex });
  await script(env, [{ ...IMPLEMENTED, startFile: 'first.start', waitFile: 'first.go' }, { write: { 'README.md': 'hello checked reader\n' }, text: '| R1 | fixed | Done. |', costTotal: 1 }, ...next]);
  await reviewScript(env, [1, 2, 3].map(() => ({ output: CLEAN, costTotal: 0 })));
  const caused = { ...MAJOR, items: [{ path: 'b.txt', problem: 'The fix broke b.', expected: 'b works.', severity: 'major', caused_by: 'R1' }] };
  await codexScript(env, [{ output: MAJOR }, { output: caused }, { output: CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket });
    // Read while the first turn waits, so the runner is surely the one of this run.
    await until('the first turn to start', async () => !(await absent(join(env.home, 'first.start'))));
    const runner = await runnerPid(env, ticket);
    await writeFile(join(env.home, 'first.go'), '');
    const stopped = await waitFor(served, ticket, 'needs_human', 2);
    assert.equal((stopped.error as { code: string }).code, 'review_churn');
    await until('the runner to exit', async () => !alive(runner));
    const at = await checkpointOf(env, ticket);
    assert.deepEqual([usd(at.usage.claude_usd.total), at.usage.claude_usd.complete], [1, true]);
    return { env, served };
  } catch (error) {
    await stop(served);
    throw error;
  }
}
const prepared = (ticket: string, costTotal: number): Record<string, unknown> => ({ write: { [`.software-factory/${ticket}.mr.md`]: mrText(`feat(${ticket}): Greet the reader`) }, text: 'prepared', costTotal });
// The job ready for review in iteration, its Implementer's turns all of one session and its Claude total
// incomplete: total, what was measured.
async function assertReadyUnmeasured(env: Env, served: Awaited<ReturnType<typeof serve>>, ticket: string, iteration: number, turns: number, total: number): Promise<void> {
  await until(`${ticket} to leave its stop`, async () => (await call(served, 'check', { workspace: 'app', ticket })).state !== 'needs_human');
  await until(`${ticket} to end`, async () => ['ready_for_human_review', 'needs_human'].includes((await call(served, 'check', { workspace: 'app', ticket })).state as string));
  const ended = await call(served, 'check', { workspace: 'app', ticket });
  assert.deepEqual([ended.state, ended.error ?? null, ended.iteration], ['ready_for_human_review', null, iteration]);
  const sessions = (await fakeLog(env)).map((run) => run.sessionId);
  assert.deepEqual([sessions.length, new Set(sessions).size], [turns, 1]);
  assert.deepEqual([(await reviewLog(env)).length, (await codexLog(env)).length], [iteration, iteration], 'each iteration reviewed once by each reviewer');
  const at = await checkpointOf(env, ticket);
  assert.deepEqual([usd(at.usage.claude_usd.total), at.usage.claude_usd.complete], [total, false]);
}

test('budget fuse: a message at review_churn under an enabled Claude cap, its runner exited, continues the session in a new runner whose first turn has no measured cost: the job goes on to its next review and to ready for review', async () => {
  const { env, served } = await churned('budget-churn-say', 'B-14', [{ write: { 'b.txt': 'b works\n' }, text: 'Report of iteration 3', costTotal: 1.5 }, prepared('B-14', 1.6)]);
  try {
    const said = await runCli(env, ['say', 'app', 'B-14', 'Make', 'b', 'work.']);
    assert.equal(said.code, 0, said.stderr);
    // The Say's turn unmeasured; the MR text turn after it, in the same runner, 0.1 USD.
    await assertReadyUnmeasured(env, served, 'B-14', 3, 4, 1.1);
  } finally {
    await stop(served);
  }
});

test('budget fuse: an Accept at review_churn under an enabled Claude cap, its runner exited, prepares the MR in a new runner whose MR text turn has no measured cost: the job reaches ready for review', async () => {
  const { env, served } = await churned('budget-churn-accept', 'B-15', [prepared('B-15', 1.1)]);
  try {
    const accepted = await runCli(env, ['accept', 'app', 'B-15']);
    assert.equal(accepted.code, 0, accepted.stderr);
    await assertReadyUnmeasured(env, served, 'B-15', 2, 3, 1);
  } finally {
    await stop(served);
  }
});
