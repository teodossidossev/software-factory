// The stops of a guarded workflow command or builtin (src/execution/workflow-guarded-decisions.ts) on
// Core's ports: a proved prelaunch refusal stages an infrastructure_error request (Retry and the
// user's Stop) bound to its run, snapshot, position and frozen executor, proved by its own refusal
// record and by the checkpoint's proof that nothing started; a stale refusal is dropped; without a
// binding, the native stop (Retry and Abort); an integrity change and a post-handshake unavailability
// always hold for the user. The proof at admission and settlement (gatherFacts, the user's recheck),
// the arbiter's Retry allowlist, and the request records' schema.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Config } from '../src/config.js';
import { Core } from '../src/execution/core.js';
import { gatherFacts } from '../src/execution/workflow-arbiter.js';
import { DECISION_REQUESTED, decisionMessage, listDecisions, refusePendingDecision } from '../src/execution/workflow-decisions.js';
import { FactoryError } from '../src/errors.js';
import { builtinStop, runLiveBuiltin } from '../src/execution/workflow-builtin-guards.js';
import { commandGuardFor, commandLaunchFor } from '../src/execution/workflow-command-launch.js';
import { attachCommandResult, recordCommandRun } from '../src/execution/test-result-hooks.js';
import { checkCommandEvidence, readCommandCheck } from '../src/execution/workflow-command-adapters.js';
import { checkAcceptable } from '../src/execution/test-step.js';
import { runTestCommand, type TestsRecord } from '../src/test-command.js';
import { questionResult, recordImplementerResult } from '../src/implementer-results.js';
import { attemptId } from '../src/review-results.js';
import { readyStep } from '../src/execution/workflow-dispatch-adapters.js';
import { execFileSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { retryAccepted } from '../src/execution/mr-guards.js';
import { checkpointStore, type WorkflowPorts } from '../src/execution/workflow-dispatch-recovery.js';
import { admitGuardedRetry, guardedRetry } from '../src/execution/workflow-guarded-retry.js';
import {
  atGuardedStop, BUILTIN_UNAVAILABLE, builtinRefusalStop, GUARDED_REFUSALS_DIR, guardedHold, guardedPrefix, guardedProof, type GuardedRefusal, guardedStopMessage, recordGuardedRefusal, isGuardedCause, WORKFLOW_BUILTIN_STOP, WORKFLOW_COMMAND_SANDBOX_STOP,
} from '../src/execution/workflow-guarded-decisions.js';
import type { Job } from '../src/jobs.js';
import { type HeldLock, tryLock } from '../src/pid-lock.js';
import type { Workspace } from '../src/registry.js';
import { lockPath } from '../src/runner.js';
import { canonicalStop, STOPS } from '../src/stops.js';
import { checkCandidate } from '../src/workflow-arbiter.js';
import { entrySchema, evidenceIntact, requestSchema, type WorkflowDecisionRequestV1 } from '../src/workflow-decision-records.js';
import { workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { buildWorkflow } from '../src/workflow.js';

const roots: string[] = [];
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

const STARTED = '2026-12-14T10:00:00.000Z';
const WAITING = 'Waiting for a decision: sf decision list app T-1';
const INFRA = { infra: { category_handler: 'infrastructure_error', mode: 'human', rule_version: 'v1', actions: { retry: 'retry', stop: 'stop' } } };

type World = { core: Core; job: Job; dir: string; ports: WorkflowPorts };

// A workflow job in MR preparation on Core's ports, its snapshot frozen with a tests command step and
// a builtin commit step (builtin: that step's handler, commit by default), the bindings given, and its
// checkpoint at the tests step's prelaunch position.
async function world(decisions: Record<string, unknown> | null = INFRA, builtin = 'commit'): Promise<World> {
  const root = await mkdtemp(join(tmpdir(), 'sf-guarded-decisions-'));
  roots.push(root);
  const config = { stateDir: root, worktreeRoot: join(root, 'worktrees'), checkAfterStartMin: 15, checkAfterFixMin: 5, review: true, gate: { on: true }, maxIterations: 3, gateMaxRounds: 5 } as Config;
  const resolve = async (): Promise<Workspace> => {
    throw new Error('not resolved here');
  };
  const core = new Core(config, resolve, () => undefined, '', {});
  const job = {
    workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: '/wt',
    prepared_commit: null, mr_attempts: 1, mr_conflict_turn: false, state: 'preparing_mr', iteration: 2, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
    created_at: STARTED, updated_at: STARTED, mr: null, engine: 'workflow',
  } as unknown as Job;
  await core.jobs.write(job);
  const dir = core.jobs.dir('app', 'T-1');
  const template = {
    schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: {
      executors: { command: { kind: 'command', handler: 'command' }, builtin: { kind: 'builtin', handler: 'builtin' } },
      actions: { tests: { executor: 'command', handler: 'tests' }, commit: { executor: 'builtin', handler: builtin } }, commands: { tests: { setting: 'test_command' } },
      ...(decisions === null ? {} : { decisions }),
    },
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'run_tests', executor: 'command', action: 'tests', command: 'tests', lock: null, ports: [] }, { id: 'commit', executor: 'builtin', action: 'commit' }] },
  };
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow: buildWorkflow('mini', JSON.stringify(template)).workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: { tests: null } };
  await writeWorkflowSnapshot(dir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
  const ports = { store: core, locks: core, settings: core };
  await asRunner(dir, async () => {
    const store = await checkpointStore(ports, job);
    await store.initialize({ stepId: 'run_tests', attempt: null, iterations: 2, edgeUses: {} }, { facts: {}, results: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, now: 0, edgeCapSettings: {} });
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

// A refusal of the tests step's (or the commit builtin's) launch at the world's prelaunch position.
async function refusal(current: World, overrides: Partial<GuardedRefusal['context']> = {}, launchId = 'b'.repeat(32), reason: GuardedRefusal['reason'] = 'bwrap_missing'): Promise<GuardedRefusal> {
  const snapshot = (await (await checkpointStore(current.ports, current.job)).snapshot())!;
  return {
    reason, launch_id: launchId, refused_at: STARTED,
    context: { workspace: 'app', ticket: 'T-1', created_at: STARTED, snapshot_digest: snapshot.digest, step_id: 'run_tests', attempt: null, iterations: 2, executor: { kind: 'command', handler: 'tests' }, ...overrides },
  };
}

// The request a proved refusal staged.
async function staged(current: World): Promise<WorkflowDecisionRequestV1> {
  const [pending] = await listDecisions(current.ports, current.job);
  assert.ok(pending !== undefined);
  return (await (await checkpointStore(current.ports, current.job)).load())!.decision_requests![pending.id]!.request;
}

test('a command\'s prelaunch refusal stages one infrastructure_error request (Retry, Stop) before decision_requested is published, its origin the refusal\'s position, proved by its refusal record', async () => {
  const current = await world();
  const published = await asRunner(current.dir, async () => guardedHold(current.ports, current.job, 'sandbox_unavailable', await refusal(current)));
  assert.deepEqual(published, { code: DECISION_REQUESTED, message: `${WORKFLOW_COMMAND_SANDBOX_STOP} ${WAITING}` });
  const request = await staged(current);
  assert.deepEqual(request.cause, { kind: 'infrastructure', code: 'command_sandbox_unavailable', phase: 'prelaunch', reason: 'bwrap_missing' });
  assert.deepEqual(request.offers.map((offer) => offer.handler), ['retry', 'stop']);
  assert.deepEqual(request.origin, { step_id: 'run_tests', attempt: null, iterations: 2 });
  assert.deepEqual([request.stop_code, request.stop_message], ['sandbox_unavailable', WORKFLOW_COMMAND_SANDBOX_STOP]);
  assert.deepEqual(request.evidence.map((item) => item.path), [`${GUARDED_REFUSALS_DIR}/${'b'.repeat(32)}.json`]);
  assert.equal(await evidenceIntact(current.dir, request.evidence), true);
  assert.equal(await guardedProof(current.dir, request, (await (await checkpointStore(current.ports, current.job)).load())!), true);
  assert.ok(requestSchema.safeParse(request).success);
  // The record holds the run, the snapshot, the position, the executor, the phase and the reason: no path, no diagnostic.
  const record = JSON.parse(await readFile(join(current.dir, request.evidence[0]!.path), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(Object.keys(record).sort(), ['attempt', 'created_at', 'executor', 'iterations', 'launch_id', 'phase', 'reason', 'refused_at', 'schema_version', 'snapshot_digest', 'step_id', 'ticket', 'workspace']);
  // The same refusal again is the same request: staged once.
  await asRunner(current.dir, async () => guardedHold(current.ports, current.job, 'sandbox_unavailable', await refusal(current)));
  assert.equal((await listDecisions(current.ports, current.job)).length, 1);
  assert.equal(decisionMessage(current.job, request), `${WORKFLOW_COMMAND_SANDBOX_STOP} ${WAITING}`);
});

test('a builtin\'s capability refusal stages its own request; its message is the builtin\'s', async () => {
  const current = await world();
  const builtin = await refusal(current, { step_id: 'commit', executor: { kind: 'builtin', handler: 'commit' } }, 'c'.repeat(32), 'capability_missing');
  // The checkpoint's cursor is the tests step: a builtin refusal of the commit step is stale here.
  assert.equal(await asRunner(current.dir, () => guardedHold(current.ports, current.job, BUILTIN_UNAVAILABLE, builtin)), undefined);
  const atCommit = await world();
  await asRunner(atCommit.dir, async () => {
    const store = await checkpointStore(atCommit.ports, atCommit.job);
    await rm(join(atCommit.dir, 'workflow.checkpoint.json'));
    await store.initialize({ stepId: 'commit', attempt: null, iterations: 2, edgeUses: {} }, { facts: {}, results: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, now: 0, edgeCapSettings: {} });
  });
  const published = await asRunner(atCommit.dir, async () => guardedHold(atCommit.ports, atCommit.job, BUILTIN_UNAVAILABLE, await refusal(atCommit, { step_id: 'commit', executor: { kind: 'builtin', handler: 'commit' } }, 'c'.repeat(32), 'capability_missing')));
  assert.deepEqual(published, { code: DECISION_REQUESTED, message: `${WORKFLOW_BUILTIN_STOP} ${WAITING}` });
  const request = await staged(atCommit);
  assert.deepEqual([request.cause, request.stop_code], [{ kind: 'infrastructure', code: 'builtin_unavailable', phase: 'prelaunch', reason: 'capability_missing' }, 'builtin_unavailable']);
  assert.equal(await guardedProof(atCommit.dir, request, (await (await checkpointStore(atCommit.ports, atCommit.job)).load())!), true);
});

test('stale refusals are dropped; without a binding, or without a refusal, the native stop (Retry and Abort); integrity changes and post-handshake unavailability always hold for the user', async () => {
  const current = await world();
  for (const stale of [{ created_at: '2026-12-14T11:00:00.000Z' }, { snapshot_digest: 'f'.repeat(64) }, { iterations: 3 }, { attempt: 'x' }, { step_id: 'commit' }, { executor: { kind: 'command' as const, handler: 'e2e' } }]) {
    assert.equal(await asRunner(current.dir, async () => guardedHold(current.ports, current.job, 'sandbox_unavailable', await refusal(current, stale))), undefined, JSON.stringify(stale));
  }
  assert.equal(await asRunner(current.dir, async () => guardedHold(current.ports, current.job, 'sandbox_unavailable', await refusal(current, {}, '../x'))), undefined);
  assert.deepEqual(await listDecisions(current.ports, current.job), []);
  const native = { code: 'sandbox_unavailable', message: WORKFLOW_COMMAND_SANDBOX_STOP };
  assert.deepEqual(await asRunner(current.dir, () => guardedHold(current.ports, current.job, 'sandbox_unavailable', undefined)), native);
  const unbound = await world(null);
  assert.deepEqual(await asRunner(unbound.dir, async () => guardedHold(unbound.ports, unbound.job, 'sandbox_unavailable', await refusal(unbound))), native);
  assert.deepEqual(STOPS[canonicalStop(native.code, native.message, new Date())].actions.map((each) => each.label), ['Retry', 'Abort…']);
  assert.deepEqual(await asRunner(current.dir, async () => guardedHold(current.ports, current.job, 'sandbox_integrity_changed', await refusal(current))), { code: 'sandbox_integrity_changed', message: guardedStopMessage('sandbox_integrity_changed') });
  // A command's own message is published as it is; without one (the paired screenshots, a hook) the reason comes first.
  const reason = 'the command was not found (exit 127)';
  const message = `${reason}.\nThe workspace's test command \`x\` could not run on iteration 2. Fix it on this machine and run sf retry.`;
  const hold = (stop: 'command_unavailable' | 'sandbox_integrity_changed' | 'sandbox_unavailable', words?: { reason?: string; message?: string }) => asRunner(current.dir, () => guardedHold(current.ports, current.job, stop, undefined, words));
  assert.deepEqual(await hold('command_unavailable', { reason, message }), { code: 'command_unavailable', message });
  assert.deepEqual(await hold('command_unavailable', { reason }), {
    code: 'command_unavailable', message: 'the command was not found (exit 127).\nA command of the workflow could not run. Fix it on this machine, then run sf retry.',
  });
  assert.deepEqual(await hold('command_unavailable'), { code: 'command_unavailable', message: 'it could not be executed.\nA command of the workflow could not run. Fix it on this machine, then run sf retry.' });
  // At no other stop does a message or a reason count.
  assert.deepEqual(await hold('sandbox_integrity_changed', { reason, message }), { code: 'sandbox_integrity_changed', message: guardedStopMessage('sandbox_integrity_changed') });
  assert.deepEqual(await hold('sandbox_unavailable', { reason, message }), native);
  assert.deepEqual(await listDecisions(current.ports, current.job), []);
  // Recovery data that proves nothing: the native stop.
  const broken = await world();
  await rm(join(broken.dir, 'workflow.checkpoint.json'));
  assert.deepEqual(await asRunner(broken.dir, async () => guardedHold(broken.ports, broken.job, 'sandbox_unavailable', await refusal(broken))), native);
});

test('the proof: exactly one intact record naming the request\'s run, snapshot, origin, phase, reason and frozen executor, and a checkpoint where the origin never started; admission holds without it', async () => {
  const current = await world();
  await asRunner(current.dir, async () => guardedHold(current.ports, current.job, 'sandbox_unavailable', await refusal(current)));
  const request = await staged(current);
  const checkpoint = (await (await checkpointStore(current.ports, current.job)).load())!;
  assert.equal(await guardedProof(current.dir, request, checkpoint), true);
  for (const stale of [{ origin: { ...request.origin, iterations: 3 } }, { snapshot_digest: 'e'.repeat(64) }, { created_at: '2026-12-14T11:00:00.000Z' }, { cause: { ...request.cause, reason: 'scratch_unsafe' } },
    { cause: { ...request.cause, code: 'builtin_unavailable' } }, { evidence: [] }, { evidence: [...request.evidence, ...request.evidence] }, { origin: { ...request.origin, step_id: 'commit' } }]) {
    assert.equal(await guardedProof(current.dir, { ...request, ...stale } as WorkflowDecisionRequestV1, checkpoint), false, JSON.stringify(stale));
  }
  // No verified checkpoint proves nothing; nor does a cursor that moved on, or an origin attempt
  // that is not the checkpoint's own, that completed or that has a result bound.
  assert.equal(await guardedProof(current.dir, request, undefined), false);
  assert.equal(await guardedProof(current.dir, request, { ...checkpoint, position: { ...checkpoint.position, stepId: 'commit' } }), false);
  assert.equal(await guardedProof(current.dir, request, { ...checkpoint, counters: { ...checkpoint.counters, iterations: 3 } }), false);
  const started = { ...request, origin: { ...request.origin, attempt: 'a1' } };
  const at = (record: Record<string, unknown>) => ({ ...checkpoint, position: { ...checkpoint.position, attempt: 'a1' }, attempts: { ...checkpoint.attempts, a1: { stepId: 'run_tests', ...record } } }) as unknown as typeof checkpoint;
  assert.equal(await guardedProof(current.dir, started, at({ disposition: 'completed', resultRef: { step: 'tests', path: 'x', sha256: 'a'.repeat(64) } })), false);
  assert.equal(await guardedProof(current.dir, started, at({ disposition: 'active', resultRef: { step: 'tests', path: 'x', sha256: 'a'.repeat(64) } })), false);
  assert.equal(await guardedProof(current.dir, started, at({ disposition: 'interrupted' })), false);
  // Another cause is proved by its evidence alone.
  assert.equal(await guardedProof(current.dir, { ...request, cause: { kind: 'infrastructure', code: 'tests_unavailable' } }, undefined), true);
  // The hold is not bypassed: while the request waits, every other mutation of the job is refused (Retry included).
  await assert.rejects(refusePendingDecision(current.ports, (await current.core.jobs.read('app', 'T-1'))!), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_state');
  // Admission: the request's proof checked (here it holds on the Implementer's provenance, after the proof).
  const entry = checkpoint.decision_requests![request.id]!;
  const snapshot = (await (await checkpointStore(current.ports, current.job)).snapshot())!;
  const admitted = await gatherFacts(current.ports, current.job, checkpoint, snapshot.payload, entry);
  assert.deepEqual(admitted, { hold: 'The Implementer\'s provenance is ambiguous, mixed, incomplete or unavailable.' });
  await writeFile(join(current.dir, request.evidence[0]!.path), '{}\n');
  assert.equal(await guardedProof(current.dir, request, checkpoint), false);
  assert.deepEqual(await gatherFacts(current.ports, current.job, checkpoint, snapshot.payload, entry), { hold: 'The evidence the request was made on has changed.' });
});

test('the live builtin dispatch: a workflow claim\'s commit step runs through its registered binding; an unbound handler is a capability refusal staged as a request; recovery data that does not verify refuses', async () => {
  const current = await world();
  // The commit step at its prelaunch position.
  await asRunner(current.dir, async () => {
    await rm(join(current.dir, 'workflow.checkpoint.json'));
    await (await checkpointStore(current.ports, current.job)).initialize({ stepId: 'commit', attempt: null, iterations: 2, edgeUses: {} }, { facts: {}, results: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, now: 0, edgeCapSettings: {} });
  });
  const inputs = { input: { cwd: '/wt', baseCommit: 'b'.repeat(40), targetCommit: 't'.repeat(40), mrText: 'feat: x', onlyOwn: false } };
  const calls: string[] = [];
  const done = await runLiveBuiltin(current.ports, current.job, 'commit', { commit: async (_job, input) => (calls.push(input.cwd), { kind: 'ready' } as never) }, inputs);
  assert.deepEqual([done.kind, calls], ['done', ['/wt']]);
  // A workflow that runs no such builtin step goes the classic way.
  assert.deepEqual(await runLiveBuiltin(current.ports, current.job, 'handover', {}, {}), { kind: 'classic' });
  const refused = await runLiveBuiltin(current.ports, current.job, 'commit', {}, inputs);
  assert.equal(refused.kind === 'refused' ? refused.refusal.reason : refused.kind, 'capability_missing');
  const published = await asRunner(current.dir, () => builtinStop(current.ports, current.job, refused as Extract<typeof refused, { kind: 'refused' }>));
  assert.deepEqual(published, { code: DECISION_REQUESTED, message: `${WORKFLOW_BUILTIN_STOP} ${WAITING}` });
  assert.deepEqual((await staged(current)).cause, { kind: 'infrastructure', code: 'builtin_unavailable', phase: 'prelaunch', reason: 'capability_missing' });
  // Recovery data that does not verify: refused before anything is entered.
  const broken = await world();
  await rm(join(broken.dir, 'workflow.snapshot.json'));
  const unverified = await runLiveBuiltin(broken.ports, broken.job, 'commit', { commit: async () => assert.fail('never entered') }, inputs);
  assert.equal(unverified.kind === 'refused' ? unverified.refusal.reason : unverified.kind, 'recovery_unverified');
});

test('a refused hand-over builtin stops the job at its own stop (needs_human, builtin_unavailable or its request), never a skipped hand-over: no gate settled, nothing pinned', async () => {
  const current = await world();
  // A checkout with the job's branch one commit on top of its target.
  const repo = join(current.dir, '..', 'repo');
  const git = (...args: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, encoding: 'utf8' }).trim();
  await mkdir(repo, { recursive: true });
  git('init', '-q', '-b', 'main');
  await writeFile(join(repo, 'a.txt'), 'a\n');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  git('checkout', '-q', '-b', 'T-1-x');
  await writeFile(join(repo, 'a.txt'), 'b\n');
  git('commit', '-q', '-am', 'change');
  const job = { ...current.job, target_commit: base, base_commit: base } as Job;
  await current.core.jobs.write(job);
  const gates: string[] = [];
  const ports = {
    store: current.core, sessions: { live: new Map() }, settings: { config: { ...current.core.config, handoff: 'checkout', sensitivePaths: [] }, resolve: async () => ({ handoff: 'checkout' }) },
    lastFiles: async () => [], handOver: async (ready: Job) => ({ ok: false as const, job: ready, error: { code: 'builtin_unavailable', message: WORKFLOW_BUILTIN_STOP } }),
    steps: { gate: async (_job: Job, boundary: string) => (gates.push(boundary), { go: true, job }) },
  } as unknown as Parameters<typeof readyStep>[0];
  await asRunner(current.dir, () => readyStep(ports, job, repo, { name: 'app', handoff: 'checkout' } as unknown as Workspace, 'feat: change\n\n## What\nx\n'));
  const stopped = (await current.core.jobs.read('app', 'T-1'))!;
  assert.deepEqual([stopped.state, stopped.error, stopped.handoff_skipped ?? null], ['needs_human', { code: 'builtin_unavailable', message: WORKFLOW_BUILTIN_STOP }, null]);
  assert.deepEqual(gates, ['commit'], 'the hand-over\'s gate is not settled');
  assert.equal(stopped.workflow_superseded, undefined, 'nothing pinned');
  assert.ok(builtinRefusalStop({ code: DECISION_REQUESTED, message: `${WORKFLOW_BUILTIN_STOP} ${WAITING}` }));
  assert.ok(!builtinRefusalStop({ code: 'checkout_dirty', message: 'dirty' }));
});

test('floor credit: a guarded run\'s typed stop is an unavailable check that earns no floor credit, counts as no failure (no Fix) and takes no Accept; its reason is the typed stop', async () => {
  const current = await world();
  for (const stop of ['sandbox_unavailable', 'sandbox_integrity_changed', 'command_unavailable'] as const) {
    const record: TestsRecord = {
      command: 'npm test', started_at: '2026-12-14T10:01:00.000Z', ended_at: '2026-12-14T10:02:00.000Z', duration_ms: 60_000, exit_code: stop === 'command_unavailable' ? 127 : null, timed_out: false,
      outcome: 'unavailable', reason: stop === 'command_unavailable' ? 'the command was not found (exit 127)' : stop, output: '', output_truncated: false, stop_code: stop,
    };
    await current.core.jobs.writeTests('app', 'T-1', 2, record);
    const attempt = await recordCommandRun(current.core.jobs, current.job, 'tests', { cwd: '/wt' }, record);
    assert.ok(attempt !== undefined, stop);
    await attachCommandResult(current.core.jobs, current.job, 'tests', { cwd: '/wt' }, record, attempt!);
    const check = await readCommandCheck(current.core.jobs, current.job, 'tests', undefined, 'npm test', 'completion', attempt);
    assert.deepEqual([check.disposition, check.floorEligible, check.reason, check.result?.status], ['unavailable', false, stop, 'needs_human'], stop);
    assert.equal(await current.core.jobs.failedTests('app', 'T-1'), 0, `${stop}: no failure counted, so no Fix`);
    const read = await current.core.jobs.readTests('app', 'T-1', 2);
    assert.throws(() => checkAcceptable(read, 'tests', 2, true), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_state', `${stop}: no Accept on the workflow engine`);
    const evidence = await checkCommandEvidence(current.core.jobs, current.job, [check]);
    assert.equal(evidence.status, 'needs_human', `${stop}: no evidence for the floor`);
  }
});

test('classic parity: a classic claim gets no guard with or without a snapshot; a run without a guard keeps the classic record (no typed stop)', async () => {
  const current = await world();
  const classic = { ...current.job, engine: 'classic' } as Job;
  assert.equal(await commandGuardFor(current.ports, classic, 'tests'), undefined, 'with a snapshot');
  const bare = await world();
  await rm(join(bare.dir, 'workflow.snapshot.json'));
  assert.equal(await commandGuardFor(bare.ports, { ...bare.job, engine: 'classic' } as Job, 'tests'), undefined, 'without a snapshot');
  // A workflow claim without a snapshot is guarded and refuses (fail closed), never classic.
  assert.equal((await commandGuardFor(bare.ports, bare.job, 'tests'))?.launch.refused, 'preparation_failed');
  // The classic sandbox's record of the same exits, through a fake bwrap that runs the command: no stop_code anywhere.
  const bin = join(current.dir, '..', 'fake-bin');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'bwrap'), '#!/bin/sh\nwhile [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
  const env = { PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: current.dir };
  for (const [command, outcome] of [['true', 'passed'], ['exit 3', 'failed'], ['exit 127', 'unavailable']] as const) {
    const ran = await runTestCommand({ command, cwd: current.dir, hidden: [], timeoutMs: 30_000, signal: new AbortController().signal, env });
    assert.ok(!ran.aborted);
    assert.deepEqual([ran.record.outcome, 'stop_code' in ran.record], [outcome, false], command);
  }
});

test('mixed provenance of the refusal records: a request citing a record of another run, of an agent, or two records, is not proved', async () => {
  const current = await world();
  await asRunner(current.dir, async () => guardedHold(current.ports, current.job, 'sandbox_unavailable', await refusal(current)));
  const request = await staged(current);
  const checkpoint = (await (await checkpointStore(current.ports, current.job)).load())!;
  // A second record of another run of the same ticket, cited beside the request's own.
  const other = await recordGuardedRefusal(current.dir, { ...(await refusal(current, { created_at: '2026-12-14T09:00:00.000Z' }, 'e'.repeat(32))) });
  assert.equal(await guardedProof(current.dir, { ...request, evidence: [...request.evidence, other] }, checkpoint), false, 'two records');
  assert.equal(await guardedProof(current.dir, { ...request, evidence: [other] }, checkpoint), false, 'another run\'s record');
  // An agent's refusal record is no command's proof.
  await mkdir(join(current.dir, 'agent-refusals'), { recursive: true });
  await writeFile(join(current.dir, 'agent-refusals', `${'f'.repeat(32)}.json`), '{}\n');
  assert.equal(await guardedProof(current.dir, { ...request, evidence: [{ path: `agent-refusals/${'f'.repeat(32)}.json`, sha256: 'a'.repeat(64) }] }, checkpoint), false, 'an agent\'s record');
  assert.equal(await guardedProof(current.dir, request, checkpoint), true, 'its own record alone');
});

// A software-factory workflow job whose infrastructure decisions the arbiter resolves: the Implementer's
// verified result bound to its implement attempt (fix on fixVendor), its cursor then at the tests step's
// prelaunch position, where a command's refusal is staged.
async function arbiterWorld(fixVendor: 'claude' | 'codex'): Promise<World> {
  const root = await mkdtemp(join(tmpdir(), 'sf-guarded-arbiter-'));
  roots.push(root);
  const config = { stateDir: root, worktreeRoot: join(root, 'worktrees'), checkAfterStartMin: 15, checkAfterFixMin: 5, review: true, gate: { on: true }, maxIterations: 3, gateMaxRounds: 5 } as Config;
  const core = new Core(config, async (): Promise<Workspace> => {
    throw new Error('not resolved here');
  }, () => undefined, '', {});
  const job = {
    workspace: 'software-factory', ticket: 'T-1', branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: '/wt',
    prepared_commit: null, mr_attempts: 1, mr_conflict_turn: false, state: 'preparing_mr', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
    created_at: STARTED, updated_at: STARTED, mr: null, engine: 'workflow',
  } as unknown as Job;
  await core.jobs.write(job);
  const dir = core.jobs.dir('software-factory', 'T-1');
  const template = {
    schema_version: 1, id: 'arb', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: {
      executors: { claude: { kind: 'agent', handler: 'claude' }, codex: { kind: 'agent', handler: 'codex' }, command: { kind: 'command', handler: 'command' } },
      actions: {
        implement: { executor: 'claude', handler: 'implement' }, fix: { executor: fixVendor, handler: 'fix' }, gate: { executor: 'codex', handler: 'codex_gate' }, tests: { executor: 'command', handler: 'tests' },
      },
      commands: { tests: { setting: 'test_command' } },
      decisions: { infra: { category_handler: 'infrastructure_error', mode: 'arbiter', rule_version: 'v1', actions: { retry: 'retry', stop: 'stop' }, arbitration: { actions: ['retry'], disputed_vendors: { claude: 'gate', codex: 'implement' } } } },
    },
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'implement', executor: 'claude', action: 'implement' }, { id: 'run_tests', executor: 'command', action: 'tests', command: 'tests', lock: null, ports: [] }] },
  };
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'arb', workflow: buildWorkflow('arb', JSON.stringify(template)).workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: { tests: null } };
  await writeWorkflowSnapshot(dir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
  const ports = { store: core, locks: core, settings: core };
  await asRunner(dir, async () => {
    const store = await checkpointStore(ports, job);
    await store.initialize({ stepId: 'implement', attempt: null, iterations: 1, edgeUses: {} }, { facts: {}, results: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, now: 0, edgeCapSettings: {} });
    const begun = (await store.beginAttempt({ stepId: 'implement', attempt: null, iterations: 1, edgeUses: {} }, STARTED, ['claude'])).position.attempt!;
    const id = attemptId(STARTED);
    const written = await recordImplementerResult(dir, questionResult(id, 1, STARTED, null));
    await store.bindResult(begun, { adapterAttempt: id, resultRef: { attempt: id, path: written.path, step: 'implementer', iteration: 1, sha256: written.sha256 } });
    // The Implementer's attempt completed and the run moved on to the tests step (its prelaunch position).
    await store.amend((next) => {
      next.attempts[begun]!.disposition = 'completed';
      next.position = { stepId: 'run_tests', attempt: null };
      return true;
    });
  });
  return { core, job, dir, ports };
}

test('the arbiter takes over a staged guarded request on proved provenance (its seat the other vendor, Retry on its allowlist); mixed provenance holds it for the user', async () => {
  const current = await arbiterWorld('claude');
  const snapshot = (await (await checkpointStore(current.ports, current.job)).snapshot())!;
  const refused: GuardedRefusal = {
    reason: 'bwrap_missing', launch_id: 'a'.repeat(32), refused_at: STARTED,
    context: { workspace: 'software-factory', ticket: 'T-1', created_at: STARTED, snapshot_digest: snapshot.digest, step_id: 'run_tests', attempt: null, iterations: 1, executor: { kind: 'command', handler: 'tests' } },
  };
  const published = await asRunner(current.dir, () => guardedHold(current.ports, current.job, 'sandbox_unavailable', refused));
  assert.equal(published?.code, DECISION_REQUESTED);
  const checkpoint = (await (await checkpointStore(current.ports, current.job)).load())!;
  const entry = Object.values(checkpoint.decision_requests ?? {})[0]!;
  assert.equal(entry.request.mode, 'arbiter');
  const admitted = await gatherFacts(current.ports, current.job, checkpoint, snapshot.payload, entry);
  assert.ok('facts' in admitted, JSON.stringify(admitted));
  assert.deepEqual([admitted.seat.vendor, admitted.facts.unrouted], ['codex', []]);
  const reply = { decision: 'resolve' as const, action: 'retry', payload: null, reason: 'The sandbox could not start; run it again.', assessments: [] };
  assert.equal(checkCandidate(snapshot.payload.workflow, admitted.facts, reply).ok, true);
  assert.equal(checkCandidate(snapshot.payload.workflow, admitted.facts, { ...reply, action: 'stop' }).ok, false, 'Stop stays the user\'s');
  // implement on Claude and fix on Codex: mixed provenance, held for the user.
  const mixed = await arbiterWorld('codex');
  const mixedSnapshot = (await (await checkpointStore(mixed.ports, mixed.job)).snapshot())!;
  await asRunner(mixed.dir, () => guardedHold(mixed.ports, mixed.job, 'sandbox_unavailable', { ...refused, context: { ...refused.context, snapshot_digest: mixedSnapshot.digest } }));
  const mixedCheckpoint = (await (await checkpointStore(mixed.ports, mixed.job)).load())!;
  const held = await gatherFacts(mixed.ports, mixed.job, mixedCheckpoint, mixedSnapshot.payload, Object.values(mixedCheckpoint.decision_requests ?? {})[0]!);
  assert.deepEqual(held, { hold: 'The Implementer\'s provenance is ambiguous, mixed, incomplete or unavailable.' });
});

test('commandLaunchFor: the frozen step, binding and position of a workflow claim; recovery data that does not verify refuses the launch instead of reading its declarations as empty', async () => {
  const current = await world();
  const launch = (await commandLaunchFor(current.ports, current.job, 'tests'))!;
  assert.deepEqual([launch.refused, launch.context.step_id, launch.context.attempt, launch.context.executor, launch.credentials, launch.lock, launch.ports], [undefined, 'run_tests', null, { kind: 'command', handler: 'tests' }, [], null, []]);
  assert.equal(await commandLaunchFor(current.ports, { ...current.job, engine: 'classic' } as Job, 'tests'), undefined);
  const broken = await world();
  await rm(join(broken.dir, 'workflow.snapshot.json'));
  assert.equal((await commandLaunchFor(broken.ports, broken.job, 'tests'))?.refused, 'preparation_failed');
  // A step the frozen workflow does not run (no e2e here): refused, never an empty declaration.
  assert.equal((await commandLaunchFor(current.ports, current.job, 'e2e'))?.refused, 'preparation_failed');
});

test('the arbiter\'s Retry allowlist: a proved guarded prelaunch refusal and an unavailable check; never a workflow agent\'s sandbox refusal; Stop is never the arbiter\'s', () => {
  const workflow = buildWorkflow('mini', JSON.stringify({
    schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: {
      executors: { claude: { kind: 'agent', handler: 'claude' }, codex: { kind: 'agent', handler: 'codex' } }, actions: { implement: { executor: 'claude', handler: 'implement' }, gate: { executor: 'codex', handler: 'codex_gate' } },
      decisions: { infra: { category_handler: 'infrastructure_error', mode: 'arbiter', rule_version: 'v1', actions: { retry: 'retry', stop: 'stop' }, arbitration: { actions: ['retry'], disputed_vendors: { claude: 'gate', codex: 'implement' } } } },
    },
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'a', executor: 'claude', action: 'implement' }] },
  })).workflow;
  const request = (cause: WorkflowDecisionRequestV1['cause']): WorkflowDecisionRequestV1 => ({
    schema_version: 1, id: 'a'.repeat(64), workspace: 'software-factory', ticket: 'T-1', created_at: STARTED, snapshot_digest: 'd'.repeat(64), category: 'infrastructure_error', binding: 'infra', mode: 'arbiter',
    origin: { step_id: 'a', attempt: null, iterations: 0 }, cause, offers: [{ action: 'retry', handler: 'retry', payload: { type: 'null' } }, { action: 'stop', handler: 'stop', payload: { type: 'null' } }], evidence: [], requested_at: STARTED, stop_code: 'sandbox_unavailable',
  });
  const facts = (cause: WorkflowDecisionRequestV1['cause']) => ({ entry: { request: request(cause), head: null, consumed: null, resolutions: [], continued: false }, waived: [], claude: 'clean' as const, tests: [], e2e: undefined, ledger: [] });
  const reply = (action: string) => ({ decision: 'resolve' as const, action, payload: null, reason: 'Retry it.', assessments: [] });
  assert.equal(checkCandidate(workflow, facts({ kind: 'infrastructure', code: 'command_sandbox_unavailable', phase: 'prelaunch', reason: 'bwrap_missing' }), reply('retry')).ok, true);
  assert.equal(checkCandidate(workflow, facts({ kind: 'infrastructure', code: 'builtin_unavailable', phase: 'prelaunch', reason: 'capability_missing' }), reply('retry')).ok, true);
  assert.equal(checkCandidate(workflow, facts({ kind: 'infrastructure', code: 'sandbox_unavailable', reason: 'bwrap_missing' }), reply('retry')).ok, false);
  assert.equal(checkCandidate(workflow, facts({ kind: 'infrastructure', code: 'command_sandbox_unavailable', phase: 'prelaunch', reason: 'bwrap_missing' }), reply('stop')).ok, false);
});

test('the guarded words and the schema: the stop messages, the request prefix, the cause, and the stops whose Retry is the guarded one', () => {
  assert.equal(guardedStopMessage('sandbox_unavailable'), 'The workflow command sandbox could not start.');
  assert.equal(guardedStopMessage('builtin_unavailable'), 'The workflow builtin lacks the required capability.');
  assert.equal(guardedPrefix({ cause: { kind: 'infrastructure', code: 'tests_unavailable' } }), '');
  assert.equal(guardedPrefix(undefined), '');
  assert.ok(isGuardedCause({ kind: 'infrastructure', code: 'command_sandbox_unavailable', phase: 'prelaunch', reason: 'startup_failed' }));
  assert.ok(!isGuardedCause({ kind: 'infrastructure', code: 'sandbox_unavailable', reason: 'startup_failed' }));
  // A cause of another phase or an unknown reason is not a record.
  const base = { kind: 'infrastructure', code: 'command_sandbox_unavailable', phase: 'prelaunch', reason: 'startup_failed' };
  const cause = (value: unknown) => entrySchema.shape.request.shape.cause.safeParse(value).success;
  assert.equal(cause(base), true);
  assert.equal(cause({ ...base, phase: 'running' }), false);
  assert.equal(cause({ ...base, reason: 'whatever' }), false);
  assert.equal(cause({ ...base, code: 'sandbox_unavailable' }), false);
  const job = (code: string, message: string, extra: Partial<Job> = {}): Job => ({ state: 'needs_human', error: { code, message }, engine: 'workflow', ...extra }) as unknown as Job;
  assert.equal(atGuardedStop(job('sandbox_unavailable', WORKFLOW_COMMAND_SANDBOX_STOP)), true);
  assert.equal(atGuardedStop(job('sandbox_unavailable', 'The workflow agent sandbox could not start: x.')), false);
  for (const code of ['sandbox_integrity_changed', 'command_unavailable', 'builtin_unavailable']) {
    assert.equal(atGuardedStop(job(code, 'x')), true, code);
    assert.equal(atGuardedStop(job(code, 'x', { engine: 'classic' } as Partial<Job>)), false, `${code} classic`);
    // A run pinned to classic since still runs its commands guarded: its guarded stops take the guarded Retry.
    assert.equal(atGuardedStop(job(code, 'x', { workflow_superseded: {} } as unknown as Partial<Job>)), true, `${code} pinned`);
  }
});

test('a guarded Retry\'s admission (a batched Yes\'s, before its receipt) runs the guarded Retry\'s own checks with no effect, in its words: a held builtin is admitted; one the checkpoint no longer holds is refused as guardedRetry refuses it; a held Clean needs the clean verdict its MR preparation reads (retryAccepted)', async () => {
  const bytes = (current: World) => readFile(join(current.dir, 'workflow.checkpoint.json'));
  for (const builtin of ['commit', 'clean']) {
    const current = await world(INFRA, builtin);
    // The checkpoint at the builtin step's prelaunch position, its capability refusal recorded there; the job at that guarded stop.
    await asRunner(current.dir, async () => {
      await rm(join(current.dir, 'workflow.checkpoint.json'));
      await (await checkpointStore(current.ports, current.job)).initialize({ stepId: 'commit', attempt: null, iterations: 2, edgeUses: {} }, { facts: {}, results: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, now: 0, edgeCapSettings: {} });
    });
    await recordGuardedRefusal(current.dir, await refusal(current, { step_id: 'commit', executor: { kind: 'builtin', handler: builtin } }, 'c'.repeat(32), 'capability_missing'));
    const atStop = { ...current.job, state: 'needs_human', error: { code: BUILTIN_UNAVAILABLE, message: WORKFLOW_BUILTIN_STOP } } as Job;
    const before = await bytes(current);
    const verdict = () => retryAccepted(current.core.jobs, atStop);
    if (builtin === 'clean') {
      // No Claude review of iteration 2: the Retry's own refusal, before the guarded Retry's new attempt.
      await assert.rejects(asRunner(current.dir, () => admitGuardedRetry(current.ports, atStop, verdict)), refusedWith('invalid_state', 'sf retry needs a clean Claude review of the last iteration (2); tell the Implementer to go on.'));
    } else {
      await asRunner(current.dir, () => admitGuardedRetry(current.ports, atStop, () => assert.fail('only a held Clean reads the verdict')));
    }
    assert.deepEqual(await bytes(current), before, builtin);
    // The checkpoint no longer holds the step (its cursor back at the tests step): refused in the guarded Retry's own words, nothing written by either.
    await asRunner(current.dir, async () => (await checkpointStore(current.ports, current.job)).amend((next) => {
      next.position = { stepId: 'run_tests', attempt: null };
      return true;
    }));
    const moved = await bytes(current);
    const gone = refusedWith('invalid_state', 'No refused builtin of app/T-1 is left to retry, or the workflow no longer holds its step there.');
    await assert.rejects(asRunner(current.dir, () => admitGuardedRetry(current.ports, atStop, verdict)), gone);
    const ports = { ...current.ports, replay: () => assert.fail('no replay'), handover: () => assert.fail('no hand-over') };
    await assert.rejects(asRunner(current.dir, () => guardedRetry(ports, atStop, () => assert.fail('no preparation'))), gone);
    assert.deepEqual(await bytes(current), moved, builtin);
  }
});

const refusedWith = (code: string, message: string) => (error: unknown): boolean => error instanceof FactoryError && error.code === code && error.message === message;
