// End-to-end tests of the budget fuse at the two stops that go to needs_human before the workflow
// gate, with the real sf serve and the fake Claude: a failed Implementer turn (src/execution/turns.ts)
// and an invalid final MR draft (src/execution/mr-steps.ts). The workspace opts in (a calibrated
// overlay) and has five landed 3-point runs of 1 USD each, so a 3-point claim freezes a Claude warning
// at 2 USD and a stop at 3. The finished session is settled before the stop is written: its usage is in
// the checkpoint, the warning's receipt and Stream event are there at the stop, and an Abort after it
// leaves them in place.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { type EventRecord, type Job, JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { writeTask } from '../src/task-file.js';
import { call, type Env, fakeLog, newEnv, newRepo, reviewScript, runCli, script, serve, stop, waitFor } from './support/harness.js';

const DAY = 24 * 3_600_000;
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
const ENV = { SF_REVIEW: 'on', SF_GATE: 'off', SF_SIMPLIFY: 'off', SF_TEST_ENGINE: 'workflow' };
const CLEAN = { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] };

// A workspace that opts in, five landed 3-point runs of 1 USD each, and the 3-point Task of ticket.
async function fusedEnv(name: string, ticket: string): Promise<Env> {
  const env = await newEnv(name, ENV);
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
  for (const index of [1, 2, 3, 4, 5]) {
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
const attemptsOf = async (env: Env, ticket: string): Promise<Array<{ stepId: string; disposition: string }>> =>
  Object.values((JSON.parse(await readFile(join(env.state, 'jobs', 'app', ticket, 'workflow.checkpoint.json'), 'utf8')) as { attempts: Record<string, { stepId: string; disposition: string }> }).attempts);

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

test('budget fuse: a turn at the turn limit whose result could not be written is an unknown session: the continuation is refused (usage incomplete under the enabled cap), never sent; Abort keeps the total incomplete', async () => {
  const env = await fusedEnv('budget-continuation-unrecorded', 'B-4');
  await script(env, [{ ...limited, run: [failResultWrite('B-4')], costTotal: 0.5 }, { text: 'Report: done' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'B-4' });
    await waitFor(served, 'B-4', 'needs_human');
    assert.equal((await fakeLog(env)).length, 1, 'no continuation was sent');
    const at = await checkpointOf(env, 'B-4');
    assert.deepEqual([usd(at.usage.claude_usd.total), at.usage.claude_usd.complete], [0, false]);
    assert.equal((await runCli(env, ['abort', 'app', 'B-4'])).code, 0);
    await waitFor(served, 'B-4', 'aborted');
    assert.deepEqual((await checkpointOf(env, 'B-4')).usage, at.usage);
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
