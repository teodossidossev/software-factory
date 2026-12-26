// The guarded Retry (src/execution/workflow-guarded-retry.ts) on Core's ports: its state checks, the
// check whose guarded run stopped the iteration, one fresh redispatch of that check on the workflow
// (a second Retry finds no stop to retry), MR preparation again for a builtin's stop, and the
// refusals of a stale or pinned stop, before anything changes.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Config } from '../src/config.js';
import { FactoryError } from '../src/errors.js';
import { Core } from '../src/execution/core.js';
import { checkpointStore, WorkflowRecovery, type WorkflowPorts } from '../src/execution/workflow-dispatch-recovery.js';
import { WorkflowDispatch } from '../src/execution/workflow-dispatch.js';
import {
  BUILTIN_UNAVAILABLE, guardedHold, guardedProof, type GuardedRefusal, guardedStopMessage, recordGuardedRefusal, WORKFLOW_BUILTIN_STOP, WORKFLOW_COMMAND_SANDBOX_STOP,
} from '../src/execution/workflow-guarded-decisions.js';
import { gatherFacts } from '../src/execution/workflow-arbiter.js';
import { rerunHeldRound } from '../src/execution/agent-holds.js';
import { DECISION_REQUESTED, listDecisions, resolveDecision } from '../src/execution/workflow-decisions.js';
import { checkGuardedRetry, guardedRetry, guardedRetryAt, heldCheck, HELD_HOOK_REFUSAL, heldHook, refuseHeldHook } from '../src/execution/workflow-guarded-retry.js';
import type { WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { stageResult } from '../src/workflow-hook-checkpoint.js';
import type { Job } from '../src/jobs.js';
import { positionOf } from '../src/workflow-checkpoint.js';
import { MR_RETRY_CODES } from '../src/execution.js';
import { type HeldLock, tryLock } from '../src/pid-lock.js';
import type { Workspace } from '../src/registry.js';
import { lockPath } from '../src/runner.js';
import type { TestsRecord } from '../src/test-command.js';
import { workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { buildWorkflow } from '../src/workflow.js';

const roots: string[] = [];
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

const STARTED = '2026-12-14T10:00:00.000Z';
type World = { core: Core; job: Job; dir: string; ports: WorkflowPorts };

// The mini workflow: Clean, the tests and e2e checks, the evidence check, the commit and the hand-over, in sequence.
const MINI_FLOW = {
  id: 'root', kind: 'sequential', children: [
    { id: 'clean', executor: 'builtin', action: 'clean' }, { id: 'run_tests', executor: 'command', action: 'tests', command: 'tests', lock: null, ports: [] },
    { id: 'run_e2e', executor: 'command', action: 'e2e', command: 'e2e', lock: null, ports: [] }, { id: 'evidence', executor: 'builtin', action: 'evidence' },
    { id: 'commit', executor: 'builtin', action: 'commit' }, { id: 'handover', executor: 'builtin', action: 'handover' },
  ],
};

// The delivery's shape, as the classic workflow has it: the Implementer's turn, Clean, MR preparation's
// parallel checks (tests, e2e), the MR text, the evidence check, the commit and the hand-over.
const DELIVERY_FLOW = {
  id: 'root', kind: 'sequential', children: [
    { id: 'implement', executor: 'claude', action: 'implement', model: null, session: 'fresh' }, { id: 'clean', executor: 'builtin', action: 'clean' },
    { id: 'mr_prep', kind: 'parallel', join: 'all_pass', children: [
      { id: 'tests', executor: 'command', action: 'tests', command: 'tests', lock: null, ports: [] }, { id: 'e2e', executor: 'command', action: 'e2e', command: 'e2e', lock: null, ports: [] },
    ] },
    { id: 'mr_text', executor: 'claude', action: 'mr_text', model: null, session: 'fresh' }, { id: 'evidence', executor: 'builtin', action: 'evidence' },
    { id: 'commit', executor: 'builtin', action: 'commit' }, { id: 'handover', executor: 'builtin', action: 'handover' },
  ],
};

// A workflow job stopped at error, with its snapshot (Clean, the tests and e2e checks, the evidence
// check, the commit and the hand-over) and its checkpoint at the step given (the tests by default), at its prelaunch position.
async function world(error: { code: string; message: string }, extra: Partial<Job> = {}, at = 'run_tests', decisions?: Record<string, unknown>, flow: Record<string, unknown> = MINI_FLOW, transitions?: unknown[]): Promise<World> {
  const root = await mkdtemp(join(tmpdir(), 'sf-guarded-retry-'));
  roots.push(root);
  const config = { stateDir: root, worktreeRoot: join(root, 'worktrees'), checkAfterStartMin: 15, checkAfterFixMin: 5, review: true, gate: { on: true }, maxIterations: 3, gateMaxRounds: 5 } as Config;
  const resolve = async (): Promise<Workspace> => {
    throw new Error('not resolved here');
  };
  const core = new Core(config, resolve, () => undefined, '', {});
  const job = {
    workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: '/wt',
    prepared_commit: null, mr_attempts: 1, mr_conflict_turn: false, state: 'needs_human', error, iteration: 2, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
    created_at: STARTED, updated_at: STARTED, mr: null, engine: 'workflow', ...extra,
  } as unknown as Job;
  await core.jobs.write(job);
  const dir = core.jobs.dir('app', 'T-1');
  const template = {
    schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: {
      executors: { command: { kind: 'command', handler: 'command' }, builtin: { kind: 'builtin', handler: 'builtin' }, claude: { kind: 'agent', handler: 'claude' } },
      actions: {
        tests: { executor: 'command', handler: 'tests' }, e2e: { executor: 'command', handler: 'e2e' }, clean: { executor: 'builtin', handler: 'clean' }, commit: { executor: 'builtin', handler: 'commit' },
        handover: { executor: 'builtin', handler: 'handover' }, evidence: { executor: 'builtin', handler: 'evidence' },
        implement: { executor: 'claude', handler: 'implement' }, mr_text: { executor: 'claude', handler: 'mr_text' },
      },
      commands: { tests: { setting: 'test_command' }, e2e: { setting: 'e2e_command' } },
      ...(decisions === undefined ? {} : { decisions }),
    },
    flow,
    ...(transitions === undefined ? {} : { facts: ['command_say'], transitions }),
  };
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow: buildWorkflow('mini', JSON.stringify(template)).workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: { tests: null, e2e: null } };
  await writeWorkflowSnapshot(dir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
  const ports = { store: core, locks: core, settings: core };
  await asRunner(dir, async () => {
    const store = await checkpointStore(ports, job);
    await store.initialize({ stepId: at, attempt: null, iterations: 2, edgeUses: {} }, { facts: {}, results: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, now: 0, edgeCapSettings: {} });
  });
  return { core, job, dir, ports };
}

async function asRunner<T>(dir: string, work: () => Promise<T>): Promise<T> {
  const taken = await tryLock(lockPath(dir));
  assert.ok('held' in taken);
  const held: HeldLock = taken.held;
  try {
    return await work();
  } finally {
    await held.release();
  }
}

// A guarded record of a check that stopped with code.
const stopped = (code: TestsRecord['stop_code']): TestsRecord => ({
  command: 'npm test', started_at: STARTED, ended_at: STARTED, duration_ms: 0, exit_code: null, timed_out: false, outcome: 'unavailable', reason: code, output: '', output_truncated: false, stop_code: code,
});

const COMMAND_STOP = { code: 'sandbox_unavailable', message: WORKFLOW_COMMAND_SANDBOX_STOP };
const BUILTIN_STOP = { code: 'builtin_unavailable', message: WORKFLOW_BUILTIN_STOP };
const invalid = (error: unknown): boolean => error instanceof FactoryError && error.code === 'invalid_state';
// No hand-over expected.
const noHandover = async (): Promise<never> => assert.fail('no hand-over');

// The refusal record a builtin's guarded launch left for the world's run.
async function refusedBuiltin(current: World, handler: string, stepId: string, attempt: string | null, launchId = 'd'.repeat(32)): Promise<void> {
  const snapshot = (await (await checkpointStore(current.ports, current.job)).snapshot())!;
  await recordGuardedRefusal(current.dir, {
    reason: 'capability_missing', launch_id: launchId, refused_at: new Date().toISOString(),
    context: { workspace: 'app', ticket: 'T-1', created_at: STARTED, snapshot_digest: snapshot.digest, step_id: stepId, attempt, iterations: 2, executor: { kind: 'builtin', handler } },
  });
}

test('checkGuardedRetry and guardedRetryAt: a workflow run at a guarded stop, no conflict turn, its worktree and no prepared commit; the classic Retry never takes these stops', async () => {
  const at = (await world(COMMAND_STOP)).job;
  assert.doesNotThrow(() => checkGuardedRetry(at));
  assert.equal(guardedRetryAt(at, { kind: 'retry' }), true);
  assert.equal(guardedRetryAt(at, { kind: 'say' }), false);
  for (const [name, job] of [
    ['agent refusal', { ...at, error: { code: 'sandbox_unavailable', message: 'The workflow agent sandbox could not start: x.' } }],
    ['classic', { ...at, engine: 'classic' }], ['conflict turn', { ...at, mr_conflict_turn: true }],
    ['no worktree', { ...at, worktree: null }], ['prepared commit', { ...at, prepared_commit: 'a'.repeat(40) }], ['running', { ...at, state: 'preparing_mr' }],
  ] as Array<[string, Job]>) {
    assert.throws(() => checkGuardedRetry(job), invalid, name);
  }
  for (const code of ['sandbox_unavailable', 'sandbox_integrity_changed', 'command_unavailable', 'builtin_unavailable']) {
    assert.ok(!MR_RETRY_CODES.includes(code), code);
  }
});

test('heldCheck: the e2e run\'s typed stop first (it runs after the tests), else the tests\'; none without one', async () => {
  const current = await world(COMMAND_STOP);
  assert.equal(await heldCheck(current.ports, current.job), undefined);
  await current.core.jobs.writeTests('app', 'T-1', 2, stopped('sandbox_unavailable'));
  assert.equal(await heldCheck(current.ports, current.job), 'tests');
  await current.core.jobs.writeTests('app', 'T-1', 2, { ...stopped('command_unavailable'), ports: [], failed_tests: [] } as TestsRecord, 'e2e');
  assert.equal(await heldCheck(current.ports, current.job), 'e2e');
  // A classic unavailable record (no typed stop) is not the guarded Retry's.
  const classic = await world(COMMAND_STOP);
  await classic.core.jobs.writeTests('app', 'T-1', 2, { ...stopped('sandbox_unavailable'), stop_code: undefined } as unknown as TestsRecord);
  assert.equal(await heldCheck(classic.ports, classic.job), undefined);
});

test('guardedRetry of a command\'s stop: one transition into MR preparation and the held check redispatched fresh, once; a second Retry finds no stop', async () => {
  const current = await world(COMMAND_STOP);
  await current.core.jobs.writeTests('app', 'T-1', 2, stopped('sandbox_unavailable'));
  const replayed: Array<[string, string]> = [];
  const ports = { ...current.ports, handover: noHandover, replay: async (job: Job, check: 'tests' | 'e2e' | undefined) => void replayed.push([job.state, check ?? '']) };
  let prepared = 0;
  const prepare = async () => (prepared += 1, { state: 'preparing_mr' as const, iteration: 2, branch: 'T-1-x' });
  const result = await asRunner(current.dir, async () => guardedRetry(ports, await current.core.job('app', 'T-1'), prepare));
  assert.deepEqual(result, { state: 'preparing_mr', iteration: 2, branch: 'T-1-x' });
  assert.deepEqual(replayed, [['preparing_mr', 'tests']]);
  assert.equal(prepared, 0);
  const now = await current.core.job('app', 'T-1');
  assert.deepEqual([now.state, now.error ?? null], ['preparing_mr', null]);
  await assert.rejects(asRunner(current.dir, async () => guardedRetry(ports, await current.core.job('app', 'T-1'), prepare)), invalid);
  assert.equal(replayed.length, 1, 'replayed once');
});

test('guardedRetry opens a new attempt of the held step in place of the one that stopped (its result binds there), once; a held attempt that already has a result is no longer the stop\'s', async () => {
  const current = await world(COMMAND_STOP);
  await current.core.jobs.writeTests('app', 'T-1', 2, stopped('sandbox_unavailable'));
  // The tests step's own attempt is the cursor's, active, without a result.
  const before = await asRunner(current.dir, async () => (await checkpointStore(current.ports, current.job)).beginAttempt({ stepId: 'run_tests', attempt: null, iterations: 2, edgeUses: {} }, STARTED, []));
  const held = before.position.attempt!;
  const seen: Array<string | null> = [];
  const ports = { ...current.ports, handover: noHandover, replay: async () => void seen.push((await (await checkpointStore(current.ports, current.job)).load())!.position.attempt) };
  await asRunner(current.dir, async () => guardedRetry(ports, await current.core.job('app', 'T-1'), async () => assert.fail('no MR preparation')));
  const after = (await (await checkpointStore(current.ports, current.job)).load())!;
  assert.notEqual(after.position.attempt, held, 'a new attempt');
  assert.deepEqual(seen, [after.position.attempt], 'the check reruns in the new attempt');
  assert.equal(after.attempts[held]!.disposition, 'interrupted');
  assert.deepEqual([after.attempts[after.position.attempt!]!.disposition, after.attempts[after.position.attempt!]!.stepId], ['active', 'run_tests']);
  await assert.rejects(asRunner(current.dir, async () => guardedRetry(ports, await current.core.job('app', 'T-1'), async () => assert.fail('no MR preparation'))), invalid);
  assert.equal(seen.length, 1, 'a single Retry');
});

test('guardedRetry of a run pinned to classic since: its guarded stop is retryable, the check runs again fresh, and the archived checkpoint is left as it is', async () => {
  const current = await world(COMMAND_STOP, { workflow_superseded: 'command' } as unknown as Partial<Job>);
  await current.core.jobs.writeTests('app', 'T-1', 2, stopped('sandbox_unavailable'));
  const bytes = await readFile(join(current.dir, 'workflow.checkpoint.json'));
  const replayed: Array<string | undefined> = [];
  const ports = { ...current.ports, handover: noHandover, replay: async (_job: Job, check: 'tests' | 'e2e' | undefined) => void replayed.push(check) };
  await asRunner(current.dir, async () => guardedRetry(ports, await current.core.job('app', 'T-1'), async () => assert.fail('no MR preparation')));
  assert.deepEqual(replayed, ['tests']);
  assert.ok(bytes.equals(await readFile(join(current.dir, 'workflow.checkpoint.json'))), 'the checkpoint unchanged');
  assert.equal((await current.core.job('app', 'T-1')).state, 'preparing_mr');
});

test('guardedRetry after a cancelled run that changed a protected file (no record left): MR preparation\'s unsettled checks run again', async () => {
  const current = await world({ code: 'sandbox_integrity_changed', message: 'A workflow command changed a protected file.' });
  const replayed: Array<string | undefined> = [];
  const ports = { ...current.ports, handover: noHandover, replay: async (_job: Job, check: 'tests' | 'e2e' | undefined) => void replayed.push(check) };
  const prepare = async () => assert.fail('no MR preparation from the stop');
  await asRunner(current.dir, async () => guardedRetry(ports, await current.core.job('app', 'T-1'), prepare));
  assert.deepEqual(replayed, [undefined]);
  assert.equal((await current.core.job('app', 'T-1')).state, 'preparing_mr');
});

test('a builtin\'s Retry redispatches the held builtin only: Clean through MR preparation; the commit from the MR text step (Clean not run again) in a new attempt of it; the hand-over again', async () => {
  let prepared = 0;
  const prepare = async () => (prepared += 1, { state: 'preparing_mr' as const, iteration: 2, branch: 'T-1-x' });
  // Clean held at its prelaunch position: MR preparation again, from Clean.
  const clean = await world(BUILTIN_STOP, {}, 'clean');
  await refusedBuiltin(clean, 'clean', 'clean', null);
  await asRunner(clean.dir, async () => guardedRetry({ ...clean.ports, handover: noHandover, replay: async () => assert.fail('Clean is not replayed from the MR text') }, await clean.core.job('app', 'T-1'), prepare));
  assert.equal(prepared, 1);
  // The commit held in its own attempt: a new commit attempt, and the MR text step again (no Clean).
  const commit = await world(BUILTIN_STOP, {}, 'commit');
  const begun = await asRunner(commit.dir, async () => (await checkpointStore(commit.ports, commit.job)).beginAttempt({ stepId: 'commit', attempt: null, iterations: 2, edgeUses: {} }, STARTED, []));
  const held = begun.position.attempt!;
  await refusedBuiltin(commit, 'commit', 'commit', held);
  const replayed: Array<string | undefined> = [];
  await asRunner(commit.dir, async () => guardedRetry({ ...commit.ports, handover: noHandover, replay: async (_job, check) => void replayed.push(check) }, await commit.core.job('app', 'T-1'), prepare));
  const after = (await (await checkpointStore(commit.ports, commit.job)).load())!;
  assert.deepEqual([replayed, prepared, after.position.stepId, after.attempts[held]!.disposition], [[undefined], 1, 'commit', 'interrupted']);
  assert.notEqual(after.position.attempt, held);
  assert.equal((await commit.core.job('app', 'T-1')).state, 'preparing_mr');
  // The hand-over refused with its commit prepared: handed over again.
  const handover = await world(BUILTIN_STOP, { prepared_commit: 'c'.repeat(40) } as Partial<Job>, 'handover');
  await refusedBuiltin(handover, 'handover', 'handover', null);
  const handedOver: string[] = [];
  await asRunner(handover.dir, async () => guardedRetry({ ...handover.ports, handover: async (job) => (handedOver.push(job.ticket), { state: 'handed_over' as const, iteration: 2, branch: 'T-1-x' }), replay: async () => assert.fail('no MR text') }, await handover.core.job('app', 'T-1'), prepare));
  assert.deepEqual(handedOver, ['T-1']);
});

test('the native builtin_unavailable stop (no refusal record) is retryable: the one builtin step the checkpoint holds exactly is redispatched, after the run, the snapshot and that position are verified again', async () => {
  let prepared = 0;
  const prepare = async () => (prepared += 1, { state: 'preparing_mr' as const, iteration: 2, branch: 'T-1-x' });
  // The commit at its prelaunch position: the MR text step again (no Clean).
  const prelaunch = await world(BUILTIN_STOP, {}, 'commit');
  const replayed: Array<string | undefined> = [];
  await asRunner(prelaunch.dir, async () => guardedRetry({ ...prelaunch.ports, handover: noHandover, replay: async (_job, check) => void replayed.push(check) }, await prelaunch.core.job('app', 'T-1'), prepare));
  assert.deepEqual([replayed, prepared, (await prelaunch.core.job('app', 'T-1')).state], [[undefined], 0, 'preparing_mr']);
  // The commit in its own active attempt: a new attempt of it, once; a second Retry finds no stop.
  const active = await world(BUILTIN_STOP, {}, 'commit');
  const held = (await asRunner(active.dir, async () => (await checkpointStore(active.ports, active.job)).beginAttempt({ stepId: 'commit', attempt: null, iterations: 2, edgeUses: {} }, STARTED, []))).position.attempt!;
  const again: Array<string | undefined> = [];
  const activePorts = { ...active.ports, handover: noHandover, replay: async (_job: Job, check: 'tests' | 'e2e' | undefined) => void again.push(check) };
  await asRunner(active.dir, async () => guardedRetry(activePorts, await active.core.job('app', 'T-1'), prepare));
  const after = (await (await checkpointStore(active.ports, active.job)).load())!;
  assert.deepEqual([again, after.position.stepId, after.attempts[held]!.disposition], [[undefined], 'commit', 'interrupted']);
  assert.notEqual(after.position.attempt, held);
  await assert.rejects(asRunner(active.dir, async () => guardedRetry(activePorts, await active.core.job('app', 'T-1'), prepare)), invalid);
  assert.equal(again.length, 1, 'a single Retry');
  // Clean held: MR preparation again; the hand-over held with its commit prepared: handed over again.
  const clean = await world(BUILTIN_STOP, {}, 'clean');
  await asRunner(clean.dir, async () => guardedRetry({ ...clean.ports, handover: noHandover, replay: async () => assert.fail('Clean is not replayed from the MR text') }, await clean.core.job('app', 'T-1'), prepare));
  assert.equal(prepared, 1);
  const handover = await world(BUILTIN_STOP, { prepared_commit: 'c'.repeat(40) } as Partial<Job>, 'handover');
  const handedOver: string[] = [];
  await asRunner(handover.dir, async () => guardedRetry({ ...handover.ports, handover: async (job) => (handedOver.push(job.ticket), { state: 'handed_over' as const, iteration: 2, branch: 'T-1-x' }), replay: async () => assert.fail('no MR text') }, await handover.core.job('app', 'T-1'), prepare));
  assert.deepEqual(handedOver, ['T-1']);

  // Refused before any change: no builtin step held (the checkpoint at the tests), a run that is not the
  // checkpoint's, a snapshot changed since, a run pinned to classic (no position to find it at).
  const refusals: Array<[string, World, Job]> = [];
  const notHeld = await world(BUILTIN_STOP, {}, 'run_tests');
  refusals.push(['no builtin held', notHeld, await notHeld.core.job('app', 'T-1')]);
  const otherRun = await world(BUILTIN_STOP, {}, 'commit');
  refusals.push(['another run', otherRun, { ...(await otherRun.core.job('app', 'T-1')), created_at: '2026-12-14T11:00:00.000Z' }]);
  const changed = await world(BUILTIN_STOP, {}, 'commit');
  const snapshotFile = join(changed.dir, 'workflow.snapshot.json');
  await writeFile(snapshotFile, (await readFile(snapshotFile, 'utf8')).replace('"mini"', '"mini2"'));
  refusals.push(['a changed snapshot', changed, await changed.core.job('app', 'T-1')]);
  const pinned = await world(BUILTIN_STOP, { workflow_superseded: 'command' } as unknown as Partial<Job>, 'commit');
  refusals.push(['pinned to classic', pinned, await pinned.core.job('app', 'T-1')]);
  for (const [name, current, job] of refusals) {
    const checkpointBytes = await readFile(join(current.dir, 'workflow.checkpoint.json'));
    await assert.rejects(asRunner(current.dir, async () => guardedRetry({ ...current.ports, handover: noHandover, replay: async () => assert.fail('nothing to replay') }, job, async () => assert.fail('nothing runs'))), (error: unknown) => error instanceof FactoryError, name);
    const kept = await current.core.job('app', 'T-1');
    assert.deepEqual([kept.state, kept.error?.code], ['needs_human', 'builtin_unavailable'], name);
    assert.ok(checkpointBytes.equals(await readFile(join(current.dir, 'workflow.checkpoint.json'))), `${name}: the checkpoint unchanged`);
  }
});

test('a builtin\'s Retry is refused before any change: a record whose step or attempt is not the checkpoint\'s held position; a command stop with no guarded run left; recovery data that does not verify', async () => {
  const prepare = async () => assert.fail('nothing runs');
  const ports = (current: World) => ({ ...current.ports, handover: noHandover, replay: async () => assert.fail('nothing to replay') });
  // The record names the commit, but the checkpoint holds the tests step.
  const moved = await world(BUILTIN_STOP, {}, 'run_tests');
  await refusedBuiltin(moved, 'commit', 'commit', null);
  await assert.rejects(asRunner(moved.dir, async () => guardedRetry(ports(moved), await moved.core.job('app', 'T-1'), prepare)), invalid);
  // The record names another attempt of the commit than the checkpoint's.
  const other = await world(BUILTIN_STOP, {}, 'commit');
  await asRunner(other.dir, async () => (await checkpointStore(other.ports, other.job)).beginAttempt({ stepId: 'commit', attempt: null, iterations: 2, edgeUses: {} }, STARTED, []));
  await refusedBuiltin(other, 'commit', 'commit', null);
  await assert.rejects(asRunner(other.dir, async () => guardedRetry(ports(other), await other.core.job('app', 'T-1'), prepare)), invalid);
  assert.deepEqual([(await other.core.job('app', 'T-1')).state, (await (await checkpointStore(other.ports, other.job)).load())!.attempts[(await (await checkpointStore(other.ports, other.job)).load())!.position.attempt!]!.disposition], ['needs_human', 'active']);
  const stale = await world({ code: 'command_unavailable', message: 'x' });
  await assert.rejects(asRunner(stale.dir, async () => guardedRetry(ports(stale), await stale.core.job('app', 'T-1'), prepare)), invalid);
  const kept = await stale.core.job('app', 'T-1');
  assert.deepEqual([kept.state, kept.error?.code], ['needs_human', 'command_unavailable']);
  // Recovery data that does not verify refuses with its own code.
  const broken = await world(COMMAND_STOP);
  await broken.core.jobs.writeTests('app', 'T-1', 2, stopped('sandbox_unavailable'));
  await rm(join(broken.dir, 'workflow.snapshot.json'));
  await assert.rejects(asRunner(broken.dir, async () => guardedRetry(ports(broken), await broken.core.job('app', 'T-1'), prepare)), (error: unknown) => error instanceof FactoryError);
  assert.equal((await broken.core.job('app', 'T-1')).state, 'needs_human');
});

// The evidence check stopped as its gate stops it on the builtin's refusal: its attempt begun, completed
// with needs_human, and the needs_human decision of that position applied. The attempt's id.
async function evidenceStopped(current: World): Promise<string> {
  return asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, current.job);
    const begun = await store.beginAttempt({ stepId: 'evidence', attempt: null, iterations: 2, edgeUses: {} }, STARTED, []);
    const attempt = begun.position.attempt!;
    const done = await store.completeAttempt({ stepId: 'evidence', attempt, status: 'needs_human', findings: [] }, {});
    await store.stageDecision(`result:${attempt}`, { source: positionOf(done), findings: [], iterationDelta: 0, kind: 'needs_human', at: 'evidence', reason: { code: 'result_needs_human' } });
    await store.applyDecision(`result:${attempt}`);
    return attempt;
  });
}

test('a refused evidence check is retryable, native and staged: a new attempt of the evidence step at its position (the completed one kept), and the MR text step again, once; a completed evidence attempt that is not the stop\'s is not', async () => {
  const prepare = async () => assert.fail('no MR preparation from Clean');
  for (const staged of [false, true]) {
    const current = await world(BUILTIN_STOP, {}, 'evidence');
    const stopped = await evidenceStopped(current);
    if (staged) {
      await refusedBuiltin(current, 'evidence', 'evidence', stopped);
    }
    const replayed: Array<string | undefined> = [];
    const ports = { ...current.ports, handover: noHandover, replay: async (_job: Job, check: 'tests' | 'e2e' | undefined) => void replayed.push(check) };
    await asRunner(current.dir, async () => guardedRetry(ports, await current.core.job('app', 'T-1'), prepare));
    const after = (await (await checkpointStore(current.ports, current.job)).load())!;
    const name = staged ? 'staged' : 'native';
    assert.deepEqual([replayed, after.position.stepId, after.attempts[stopped]!.disposition], [[undefined], 'evidence', 'completed'], name);
    assert.notEqual(after.position.attempt, stopped, name);
    assert.equal(after.attempts[after.position.attempt!]!.disposition, 'active', name);
    assert.equal((await current.core.job('app', 'T-1')).state, 'preparing_mr', name);
    await assert.rejects(asRunner(current.dir, async () => guardedRetry(ports, await current.core.job('app', 'T-1'), prepare)), invalid, `${name}: once`);
    assert.equal(replayed.length, 1, `${name}: a single Retry`);
  }
  // An evidence attempt that passed is no stop of the evidence check's.
  const passed = await world(BUILTIN_STOP, {}, 'evidence');
  await asRunner(passed.dir, async () => {
    const store = await checkpointStore(passed.ports, passed.job);
    const begun = await store.beginAttempt({ stepId: 'evidence', attempt: null, iterations: 2, edgeUses: {} }, STARTED, []);
    await store.completeAttempt({ stepId: 'evidence', attempt: begun.position.attempt!, status: 'pass', findings: [] }, {});
  });
  const bytes = await readFile(join(passed.dir, 'workflow.checkpoint.json'));
  await assert.rejects(asRunner(passed.dir, async () => guardedRetry({ ...passed.ports, handover: noHandover, replay: async () => assert.fail('nothing to replay') }, await passed.core.job('app', 'T-1'), prepare)), invalid);
  assert.ok(bytes.equals(await readFile(join(passed.dir, 'workflow.checkpoint.json'))), 'the checkpoint unchanged');
});

test('a staged evidence refusal: its request is staged while the attempt runs, stays proved once the gate completed the attempt with the stop, is admitted and settled by the user\'s Retry, and that Retry runs the evidence step again in a new attempt', async () => {
  const INFRA = { infra: { category_handler: 'infrastructure_error', mode: 'human', rule_version: 'v1', actions: { retry: 'retry', stop: 'stop' } } };
  const current = await world(BUILTIN_STOP, {}, 'evidence', INFRA);
  // The evidence step begun; the builtin refused inside it: its request staged (guardedHold, as builtinStop does).
  const begun = await asRunner(current.dir, async () => (await checkpointStore(current.ports, current.job)).beginAttempt({ stepId: 'evidence', attempt: null, iterations: 2, edgeUses: {} }, STARTED, []));
  const attempt = begun.position.attempt!;
  const snapshot = (await (await checkpointStore(current.ports, current.job)).snapshot())!;
  const refusal: GuardedRefusal = {
    reason: 'capability_missing', launch_id: 'e'.repeat(32), refused_at: new Date().toISOString(),
    context: { workspace: 'app', ticket: 'T-1', created_at: STARTED, snapshot_digest: snapshot.digest, step_id: 'evidence', attempt, iterations: 2, executor: { kind: 'builtin', handler: 'evidence' } },
  };
  const published = await asRunner(current.dir, () => guardedHold(current.ports, current.job, BUILTIN_UNAVAILABLE, refusal));
  assert.equal(published?.code, DECISION_REQUESTED);
  // The gate then completes the evidence attempt with needs_human and applies that stop (as WorkflowSteps does), and publishes the hold.
  await asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, current.job);
    const done = await store.completeAttempt({ stepId: 'evidence', attempt, status: 'needs_human', findings: [] }, {});
    await store.stageDecision(`result:${attempt}`, { source: positionOf(done), findings: [], iterationDelta: 0, kind: 'needs_human', at: 'evidence', reason: { code: 'result_needs_human' } });
    await store.applyDecision(`result:${attempt}`);
  });
  await current.core.jobs.write({ ...(await current.core.job('app', 'T-1')), state: 'needs_human', error: published! });
  const held = await current.core.job('app', 'T-1');
  // Admission: still proved (the record and the evidence attempt held at its stop); gatherFacts does not hold on the evidence.
  const checkpoint = (await (await checkpointStore(current.ports, current.job)).load())!;
  const [pending] = await listDecisions(current.ports, held);
  const entry = checkpoint.decision_requests![pending!.id]!;
  assert.equal(await guardedProof(current.dir, entry.request, checkpoint), true);
  assert.notDeepEqual(await gatherFacts(current.ports, held, checkpoint, snapshot.payload, entry), { hold: 'The evidence the request was made on has changed.' });
  // Settlement: the user's Retry is rechecked and consumed on the classic route, the job back at its builtin stop.
  const continuations = { publish: async () => assert.fail('nothing published') };
  const resolved = await asRunner(current.dir, () => resolveDecision(current.ports, continuations, held, { request: pending!.id, head: entry.head, action: 'retry', payload: null, reason: 'Retry it.', actor: 'user' }));
  assert.equal(resolved.classic?.kind, 'retry');
  const restored = await current.core.job('app', 'T-1');
  assert.deepEqual([restored.state, restored.error?.code], ['needs_human', BUILTIN_UNAVAILABLE]);
  // The Retry the dispatch runs: a new evidence attempt, the completed one kept, the MR text step again.
  const replayed: Array<string | undefined> = [];
  await asRunner(current.dir, () => guardedRetry({ ...current.ports, handover: noHandover, replay: async (_job, check) => void replayed.push(check) }, restored, async () => assert.fail('no MR preparation from Clean')));
  const after = (await (await checkpointStore(current.ports, current.job)).load())!;
  assert.deepEqual([replayed, after.position.stepId, after.attempts[attempt]!.disposition, after.attempts[after.position.attempt!]!.disposition], [[undefined], 'evidence', 'completed', 'active']);
  assert.notEqual(after.position.attempt, attempt);
});

test('a refusal record of an earlier stop, retried since, is not the native stop\'s after it: the held builtin is found in the checkpoint; a record of the held attempt itself still decides', async () => {
  const prepare = async () => assert.fail('no MR preparation from Clean');
  // The commit refused and retried before (its record), then held again in an attempt begun after it.
  const current = await world(BUILTIN_STOP, {}, 'commit');
  await refusedBuiltin(current, 'commit', 'commit', 'a'.repeat(32));
  const later = new Date(Date.now() + 60_000).toISOString();
  const held = (await asRunner(current.dir, async () => (await checkpointStore(current.ports, current.job)).beginAttempt({ stepId: 'commit', attempt: null, iterations: 2, edgeUses: {} }, later, []))).position.attempt!;
  const replayed: Array<string | undefined> = [];
  await asRunner(current.dir, async () => guardedRetry({ ...current.ports, handover: noHandover, replay: async (_job, check) => void replayed.push(check) }, await current.core.job('app', 'T-1'), prepare));
  const after = (await (await checkpointStore(current.ports, current.job)).load())!;
  assert.deepEqual([replayed, after.attempts[held]!.disposition], [[undefined], 'interrupted']);
});

// The typed stops an after hook's hold publishes: its sandbox did not start, or it changed a protected path.
const HOOK_STOPS = [COMMAND_STOP, { code: 'sandbox_integrity_changed', message: guardedStopMessage('sandbox_integrity_changed') }] as const;
type HookStep = 'tests' | 'e2e' | 'mr_text' | 'clean' | 'implement';
type HookWorld = World & { held: string; group: string | null };

// A delivery world whose step's after hook was held: the step's attempt (the cursor's, or a child of MR
// preparation's join) active with its original staged, the hold published from the step's phase with
// the stop. held: that attempt; group: the join's attempt (null for a step at the cursor). transitions:
// the workflow's own, if any.
async function hookHeld(stop: { code: string; message: string }, step: HookStep, transitions?: unknown[]): Promise<HookWorld> {
  const inJoin = step === 'tests' || step === 'e2e';
  const from = step === 'implement' ? 'working' : 'preparing_mr';
  const current = await world(stop, { state: from, error: undefined } as Partial<Job>, inJoin ? 'mr_prep' : step, undefined, DELIVERY_FLOW, transitions);
  const { held, group } = await asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, current.job);
    const cursor = (await store.beginAttempt({ stepId: inJoin ? 'mr_prep' : step, attempt: null, iterations: 2, edgeUses: {} }, STARTED, [])).position.attempt!;
    const attempt = inJoin ? (await store.beginJoin({ groupId: 'mr_prep', groupAttempt: cursor, childIds: ['tests', 'e2e'] }, STARTED, () => [])).joins![cursor]!.childAttempts[step]! : cursor;
    await store.amend((next) => stageResult(next, attempt, { original: { stepId: step, attempt, status: 'pass', findings: [] }, ref: null }, store.scrub));
    return { held: attempt, group: inJoin ? cursor : null };
  });
  await current.core.transition(await current.core.job('app', 'T-1'), 'needs_human', step === 'implement' ? 'publish' : 'mr_turn_end', stop);
  return { ...current, held, group };
}

const load = async (current: World): Promise<WorkflowCheckpointV1> => (await (await checkpointStore(current.ports, current.job)).load())!;
const attemptsOf = (checkpoint: WorkflowCheckpointV1, step: string): string[] => Object.keys(checkpoint.attempts).filter((id) => checkpoint.attempts[id]!.stepId === step);
// The step's attempt now: the cursor's, or its child of the join.
const nowOf = (checkpoint: WorkflowCheckpointV1, current: HookWorld, step: HookStep): string => (current.group === null ? checkpoint.position.attempt! : checkpoint.joins![current.group]!.childAttempts[step]!);
const noPreparation = async (): Promise<never> => assert.fail('no MR preparation from Clean');
// A Retry's ports that keep each replay's job state and check.
const replaying = (current: World, replayed: Array<[string, string]>) => ({ ...current.ports, handover: noHandover, replay: async (job: Job, check: 'tests' | 'e2e' | undefined) => void replayed.push([job.state, check ?? '']) });

test('an after hook held at a check (tests, e2e) or the MR text, by each stop code: Retry replaces the held attempt once (no usage settled) and runs the step again in the new one: a check fresh, the MR text\'s turn again; a message is not refused there', async () => {
  for (const stop of HOOK_STOPS) {
    for (const step of ['tests', 'e2e', 'mr_text'] as const) {
      const name = `${stop.code} ${step}`;
      const current = await hookHeld(stop, step);
      const before = await load(current);
      assert.deepEqual(heldHook(before, (await (await checkpointStore(current.ports, current.job)).snapshot())!.payload.workflow), { stepId: step, attempt: current.held, handler: step, kind: 'held' }, name);
      // Say (Go on included) keeps its route at such a hold: nothing refused.
      await refuseHeldHook(current.ports, await current.core.job('app', 'T-1'));
      const replayed: Array<[string, string]> = [];
      await asRunner(current.dir, async () => guardedRetry(replaying(current, replayed), await current.core.job('app', 'T-1'), noPreparation));
      assert.deepEqual(replayed, [['preparing_mr', step === 'mr_text' ? '' : step]], name);
      const after = await load(current);
      const now = nowOf(after, current, step);
      assert.notEqual(now, current.held, `${name}: a new attempt`);
      assert.deepEqual([after.attempts[current.held]!.disposition, after.attempts[now]!.disposition, after.attempts[now]!.stepId, after.hook_results?.[now]], ['interrupted', 'active', step, undefined], name);
      assert.equal(attemptsOf(after, step).length, 2, `${name}: one new attempt`);
      assert.deepEqual(after.usage, before.usage, `${name}: no usage settled`);
      // Once: the job left its stop.
      await assert.rejects(asRunner(current.dir, async () => guardedRetry(replaying(current, replayed), await current.core.job('app', 'T-1'), noPreparation)), invalid, name);
      assert.equal(replayed.length, 1, `${name}: a single Retry`);
    }
  }
});

test('a held after hook\'s Retry cut short: half replaced (the MR text\'s attempt interrupted, none begun) only gets its new attempt; replaced (the new attempt begun) is left as it is; both replay the step; a replaced check whose own run stopped since takes its typed stop\'s route (a new attempt)', async () => {
  for (const stop of HOOK_STOPS) {
    // Half replaced: the MR text's held attempt interrupted, no new one begun.
    const half = await hookHeld(stop, 'mr_text');
    await asRunner(half.dir, async () => (await checkpointStore(half.ports, half.job)).interruptAttempt(half.held, {}));
    assert.equal(heldHook(await load(half), (await (await checkpointStore(half.ports, half.job)).snapshot())!.payload.workflow)?.kind, 'half_replaced');
    const halfReplayed: Array<[string, string]> = [];
    await asRunner(half.dir, async () => guardedRetry(replaying(half, halfReplayed), await half.core.job('app', 'T-1'), noPreparation));
    const halfAfter = await load(half);
    assert.deepEqual([halfReplayed, attemptsOf(halfAfter, 'mr_text').length, halfAfter.attempts[halfAfter.position.attempt!]!.disposition], [[['preparing_mr', '']], 2, 'active'], `${stop.code}: half replaced`);
    assert.notEqual(halfAfter.position.attempt, half.held);

    // Replaced: the MR text's new attempt begun, and a check's new child begun.
    for (const step of ['mr_text', 'tests'] as const) {
      const name = `${stop.code}: replaced ${step}`;
      const current = await hookHeld(stop, step);
      await asRunner(current.dir, async () => {
        const store = await checkpointStore(current.ports, current.job);
        const later = new Date(Date.parse(STARTED) + 1000).toISOString();
        if (current.group === null) {
          await store.beginAttempt(positionOf(await store.interruptAttempt(current.held, {})), later, []);
        } else {
          await store.replaceChild(current.group, step, later, {}, []);
        }
      });
      const begun = nowOf(await load(current), current, step);
      assert.deepEqual(heldHook(await load(current), (await (await checkpointStore(current.ports, current.job)).snapshot())!.payload.workflow), { stepId: step, attempt: begun, handler: step, kind: 'replaced' }, name);
      const bytes = await readFile(join(current.dir, 'workflow.checkpoint.json'));
      const replayed: Array<[string, string]> = [];
      await asRunner(current.dir, async () => guardedRetry(replaying(current, replayed), await current.core.job('app', 'T-1'), noPreparation));
      assert.deepEqual(replayed, [['preparing_mr', step === 'tests' ? 'tests' : '']], name);
      assert.ok(bytes.equals(await readFile(join(current.dir, 'workflow.checkpoint.json'))), `${name}: nothing replaced again`);
    }

    // Replaced, then the check's own run stopped (its record's typed stop): that stop's Retry, a new attempt.
    const typed = await hookHeld(stop, 'tests');
    await asRunner(typed.dir, async () => (await checkpointStore(typed.ports, typed.job)).replaceChild(typed.group!, 'tests', new Date(Date.parse(STARTED) + 1000).toISOString(), {}, []));
    const begun = nowOf(await load(typed), typed, 'tests');
    await typed.core.jobs.writeTests('app', 'T-1', 2, stopped('sandbox_unavailable'));
    const replayed: Array<[string, string]> = [];
    await asRunner(typed.dir, async () => guardedRetry(replaying(typed, replayed), await typed.core.job('app', 'T-1'), noPreparation));
    const after = await load(typed);
    assert.deepEqual([replayed, after.attempts[begun]!.disposition, attemptsOf(after, 'tests').length], [[['preparing_mr', 'tests']], 'interrupted', 3], `${stop.code}: a typed stop since`);
  }
});

test('an after hook held at a step that cannot run again (Clean, the Implementer\'s turn), by each stop code: Retry, refuseHeldHook and every message (Go on included) are refused with HELD_HOOK_REFUSAL before any change', async () => {
  const refused = (error: unknown): boolean => error instanceof FactoryError && error.code === 'invalid_state' && error.message === HELD_HOOK_REFUSAL;
  for (const stop of HOOK_STOPS) {
    for (const step of ['clean', 'implement'] as const) {
      const name = `${stop.code} ${step}`;
      const current = await hookHeld(stop, step);
      const job = await current.core.job('app', 'T-1');
      const bytes = await readFile(join(current.dir, 'workflow.checkpoint.json'));
      const ports = { ...current.ports, handover: noHandover, replay: async () => assert.fail('nothing to replay') };
      await assert.rejects(asRunner(current.dir, async () => guardedRetry(ports, job, async () => assert.fail('nothing runs'))), refused, `${name}: Retry`);
      await assert.rejects(refuseHeldHook(current.ports, job), refused, `${name}: refuseHeldHook`);
      for (const message of ['Go on.', 'Tell me more.']) {
        await assert.rejects(asRunner(current.dir, async () => rerunHeldRound(current.ports, async () => assert.fail('no review'), job, message)), refused, `${name}: ${message}`);
      }
      assert.ok(bytes.equals(await readFile(join(current.dir, 'workflow.checkpoint.json'))), `${name}: the checkpoint unchanged`);
      assert.deepEqual(await current.core.job('app', 'T-1'), job, `${name}: the job unchanged`);
    }
  }
});

test('a Say through the dispatcher at an after hook\'s hold of a step that cannot run again is refused by the workflow\'s side before its declared Say transition is evaluated: nothing staged, applied or pinned, the classic Say never reached; at the MR text\'s hold, whose Retry runs it again, no route takes it either', async () => {
  const NO_ROUTE = 'The workflow engine has no route for a message here. Nothing was changed. Use Retry if the stop offers it, or start again with the files: sf restart app T-1 --keep-files.';
  for (const stop of HOOK_STOPS) {
    for (const step of ['clean', 'implement', 'mr_text'] as const) {
      const name = `${stop.code} ${step}`;
      const refused = (error: unknown): boolean => error instanceof FactoryError && error.code === 'invalid_state' && error.message === (step === 'mr_text' ? NO_ROUTE : HELD_HOOK_REFUSAL);
      // A Say transition from the held step, declared: the workflow's side would evaluate it.
      const say = { id: `say_${step}`, from: { node: step, status: 'needs_human' }, to: 'implement', when: { fact: 'command_say', equals: true }, cap: null };
      const current = await hookHeld(stop, step, [say]);
      const job = await current.core.job('app', 'T-1');
      const bytes = await readFile(join(current.dir, 'workflow.checkpoint.json'));
      const side = new WorkflowRecovery(current.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined);
      const reached: string[] = [];
      const classic = { idle: true, apply: async () => (reached.push('classic'), 'classic'), resume: async () => undefined, stop: async () => undefined, recover: async () => undefined };
      const dispatch = new WorkflowDispatch(classic as never, side, () => 'workflow', async () => current.core.job('app', 'T-1'), async (_job, key, work) => (reached.push(`continue ${key}`), work()));
      const routed = asRunner(current.dir, () => dispatch.apply({ kind: 'say', message: 'Tell me more.' } as never));
      await assert.rejects(routed, refused, name);
      assert.deepEqual(reached, [], `${name}: no classic Say, nothing continued`);
      assert.equal(job.workflow_superseded, undefined, `${name}: no pin`);
      assert.ok(bytes.equals(await readFile(join(current.dir, 'workflow.checkpoint.json'))), `${name}: the checkpoint unchanged`);
      assert.deepEqual(await current.core.job('app', 'T-1'), job, `${name}: the job unchanged`);
    }
  }
});
