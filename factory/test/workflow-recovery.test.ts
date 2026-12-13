// The recovery of a frozen workflow (src/workflow-recovery.ts) on real checkpoints held by this
// process as the job's runner: interruption before completion, completion before staging, a
// restart before and after a decision's application, a completed failure, usage settled once and
// incomplete usage, an advance, terminal and human stops, timed and manual resets, the budget on
// wake and before a replacement, a relocated worktree's session outcomes and a pending session
// that becomes ready; then the effects: commit and push receipts, exact proof, absence, ambiguity
// and its explicit resolution.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { type HeldLock, tryLock } from '../src/pid-lock.js';
import { Redactor } from '../src/redact.js';
import { lockPath } from '../src/runner.js';
import { buildWorkflow, type EffectiveWorkflow } from '../src/workflow.js';
import { positionOf, WorkflowCheckpointStore } from '../src/workflow-checkpoint.js';
import { CHECKPOINT_FILE, effectKey, type EffectIntent, type EffectProof, type SessionReference, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import type { ProviderLimit } from '../src/workflow-evaluator.js';
import { recoverWorkflow, type RecoveryOptions, type RecoveryOutcome } from '../src/workflow-recovery.js';
import { workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';

const root = await mkdtemp(join(tmpdir(), 'sf-recovery-'));
after(() => rm(root, { recursive: true, force: true }));

const BINDINGS = {
  executors: { claude: { kind: 'agent', handler: 'claude' }, codex: { kind: 'agent', handler: 'codex' }, human: { kind: 'human', handler: 'human' } },
  actions: { think: { executor: 'claude', handler: 'think' }, gate: { executor: 'codex', handler: 'gate' }, ask: { executor: 'human', handler: 'ask' } },
};
type Limits = { iterations: number | null; cost_usd: number | null; codex_tokens: number | null };
const OPEN: Limits = { iterations: null, cost_usd: null, codex_tokens: null };

// a (Claude, retried on a failure up to 3 times), b (Claude, resuming a's session), c (Codex);
// with human, a human step h between a and b.
function flow(limits: Limits = OPEN, human = false): EffectiveWorkflow {
  const children = [
    { id: 'a', executor: 'claude', action: 'think' },
    ...(human ? [{ id: 'h', executor: 'human', action: 'ask' }] : []),
    { id: 'b', executor: 'claude', action: 'think', session: { resume: 'a' } },
    { id: 'c', executor: 'codex', action: 'gate' },
  ];
  const template = {
    schema_version: 1, id: 'mini', bindings: BINDINGS, limits, flow: { id: 'root', kind: 'sequential', children },
    transitions: [{ id: 'a_retry', from: { node: 'a', status: 'fail' }, to: 'a', cap: 3 }],
  };
  return buildWorkflow('mini', JSON.stringify(template)).workflow;
}

const JOB = { workspace: 'app', ticket: 'R-1', created_at: '2026-12-12T09:00:00.000Z' };
const ZERO = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
const NOW = Date.parse('2026-12-12T12:00:00.000Z');
const WORKTREE = join(root, 'relocated', 'worktree');
const locks: HeldLock[] = [];
after(async () => {
  for (const lock of locks) {
    await lock.release();
  }
});

let jobs = 0;
// A job held by this process as its runner, its checkpoint initialized at a.
async function job(workflow: EffectiveWorkflow = flow()): Promise<WorkflowCheckpointStore> {
  jobs += 1;
  const dir = join(root, `job-${jobs}`);
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: workflow.id, workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
  await writeWorkflowSnapshot(dir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
  const taken = await tryLock(lockPath(dir));
  assert.ok('held' in taken);
  locks.push(taken.held);
  const store = new WorkflowCheckpointStore(dir, JOB, new Redactor({ cwd: WORKTREE, env: {}, secrets: [] }));
  await store.initialize({ stepId: 'a', attempt: null, iterations: 0, edgeUses: {} }, { facts: {}, results: {}, usage: ZERO, now: NOW, edgeCapSettings: {} });
  return store;
}

// The probes' calls, and the options of a recovery with them.
type Calls = { sessions: Array<[string, SessionReference]>; effects: Array<[string, EffectIntent]> };
function recovery(extra: Partial<RecoveryOptions> = {}, session: 'usable' | 'unavailable' | 'inconclusive' = 'usable', effect: EffectProof = { kind: 'absent' }): { options: RecoveryOptions; calls: Calls } {
  const calls: Calls = { sessions: [], effects: [] };
  const options: RecoveryOptions = {
    now: NOW, worktree: WORKTREE,
    usageKeys: (stepId) => (stepId === 'c' ? ['codex'] : ['claude']),
    probeSession: async (worktree, reference) => {
      calls.sessions.push([worktree, reference]);
      return session;
    },
    probeEffect: async (worktree, intent) => {
      calls.effects.push([worktree, intent]);
      return effect;
    },
    ...extra,
  };
  return { options, calls };
}

const recover = (store: WorkflowCheckpointStore, extra: Partial<RecoveryOptions> = {}): Promise<RecoveryOutcome> => recoverWorkflow(store, recovery(extra).options);

// A ready outcome's attempt.
function readyAt(outcome: RecoveryOutcome, stepId: string): string {
  assert.equal(outcome.kind, 'ready', JSON.stringify(outcome));
  assert.equal((outcome as { stepId: string }).stepId, stepId);
  return (outcome as { attempt: string }).attempt;
}

const checkpointOf = (outcome: RecoveryOutcome): WorkflowCheckpointV1 => (outcome as { checkpoint: WorkflowCheckpointV1 }).checkpoint;
const bytesOf = (store: WorkflowCheckpointStore): Promise<string> => readFile(join(store.jobDir, CHECKPOINT_FILE), 'utf8');

test('no checkpoint: no_checkpoint; a fresh one is allocated its first attempt with no session', async () => {
  jobs += 1;
  const dir = join(root, `job-${jobs}`);
  const workflow = flow();
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: workflow.id, workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
  await writeWorkflowSnapshot(dir, Buffer.from(JSON.stringify({ digest: workflowSnapshotDigest(payload), payload })));
  assert.deepEqual(await recover(new WorkflowCheckpointStore(dir, JOB, new Redactor({ cwd: WORKTREE, env: {}, secrets: [] }))), { kind: 'no_checkpoint' });
  const store = await job();
  const ready = await recover(store);
  const attempt = readyAt(ready, 'a');
  assert.equal((ready as { session: unknown }).session, null);
  assert.deepEqual(checkpointOf(ready), await store.load());
  assert.equal(checkpointOf(ready).attempts[attempt]?.disposition, 'active');
});

test('a decision request\'s hold comes before any replay or dispatch: held, the checkpoint untouched; without a hold the recovery goes on', async () => {
  const store = await job();
  const before = await bytesOf(store);
  const seen: WorkflowCheckpointV1[] = [];
  const held = await recover(store, { restoreHold: async (checkpoint) => (seen.push(checkpoint), true) });
  assert.equal(held.kind, 'held');
  assert.deepEqual(seen, [await store.load()]);
  // Nothing was allocated, applied or probed while held.
  assert.equal(await bytesOf(store), before);
  readyAt(await recover(store, { restoreHold: async () => false }), 'a');
});

test('interruption before completion: interrupted once, its usage settled once, the same step retried without a failure or a counter charged; missing readings leave usage incomplete', async () => {
  const store = await job();
  const first = readyAt(await recover(store), 'a');
  // The runner died mid-attempt; the inconclusive session probe leaves the replacement pending.
  await store.recordSession(first, { provider: 'claude', sourceStepId: 'a', reference: 'session-1' });
  const { options, calls } = recovery({ interruptedUsage: { attempt: first, usage: { claude: 0.5 } } }, 'inconclusive');
  const pending = await recoverWorkflow(store, options);
  assert.deepEqual([pending.kind, (pending as { session: unknown }).session], ['pending_session', { provider: 'claude', sourceStepId: 'a', reference: 'session-1' }]);
  assert.deepEqual(calls.sessions, [[WORKTREE, { provider: 'claude', sourceStepId: 'a', reference: 'session-1' }]]);
  // The same usage offered again is not counted again.
  const again = recovery({ interruptedUsage: { attempt: first, usage: { claude: 0.5 } } }, 'usable');
  const ready = await recoverWorkflow(store, again.options);
  const second = readyAt(ready, 'a');
  assert.deepEqual((ready as { session: unknown }).session, { provider: 'claude', sourceStepId: 'a', reference: 'session-1' });
  const checkpoint = checkpointOf(ready);
  assert.notEqual(second, first);
  assert.equal(checkpoint.attempts[first]?.disposition, 'interrupted');
  assert.deepEqual(checkpoint.usage, { claude_usd: { total: 0.5, complete: true }, codex_tokens: { total: 0, complete: true } });
  assert.deepEqual([checkpoint.counters, checkpoint.results, checkpoint.decisions.applied], [{ iterations: 0, edgeUses: {} }, {}, []]);
  // Interrupted again with no reading: Claude's total is incomplete, Codex's (not expected) stays complete.
  const third = await recover(store);
  readyAt(third, 'a');
  assert.deepEqual(checkpointOf(third).usage, { claude_usd: { total: 0.5, complete: false }, codex_tokens: { total: 0, complete: true } });
});

test('relocated session outcomes: probed in the supplied worktree; unavailable or missing starts fresh; inconclusive stays pending until usable', async () => {
  for (const [outcome, kind, session] of [['usable', 'ready', 'kept'], ['unavailable', 'ready', null], ['inconclusive', 'pending_session', 'kept']] as const) {
    const store = await job();
    const first = readyAt(await recover(store), 'a');
    const reference: SessionReference = { provider: 'claude', sourceStepId: 'a', reference: `session-${outcome}` };
    await store.recordSession(first, reference);
    await store.completeAttempt({ stepId: 'a', attempt: first, status: 'pass', findings: [] }, { claude: 1 });
    // b resumes a's session.
    const { options, calls } = recovery({}, outcome);
    const next = await recoverWorkflow(store, options);
    assert.equal(next.kind, kind);
    assert.deepEqual(calls.sessions, [[WORKTREE, reference]]);
    assert.deepEqual((next as { session: unknown }).session, session === null ? null : reference);
    if (kind === 'pending_session') {
      assert.equal(checkpointOf(next).position.attempt, null);
      const ready = await recover(store);
      readyAt(ready, 'b');
      assert.deepEqual((ready as { session: unknown }).session, reference);
    }
  }
  // c (Codex) has no session to resume: no probe, fresh.
  const store = await job();
  const { options, calls } = recovery();
  readyAt(await recoverWorkflow(store, options), 'a');
  assert.deepEqual(calls.sessions, []);
});

test('completion before staging is evaluated and applied once; a restart before or after application applies it once; reapplication is inert', async () => {
  const store = await job();
  const first = readyAt(await recover(store), 'a');
  await store.completeAttempt({ stepId: 'a', attempt: first, status: 'pass', findings: [] }, { claude: 1 });
  const advanced = await recover(store);
  readyAt(advanced, 'b');
  assert.deepEqual(checkpointOf(advanced).decisions.applied, [`result:${first}`]);
  assert.equal(checkpointOf(advanced).decisions.last?.decision.kind, 'advance');

  // Staged but not applied when the runner died: applied by its ID, once.
  const second = (checkpointOf(advanced).position.attempt)!;
  await store.completeAttempt({ stepId: 'b', attempt: second, status: 'pass', findings: [] }, { claude: 1 });
  const loaded = (await store.load())!;
  const decision = { source: positionOf(loaded), findings: [], iterationDelta: 0 as const, kind: 'advance' as const, to: 'c', rule: { kind: 'sequential' as const } };
  await store.stageDecision(`result:${second}`, decision);
  const replayed = await recover(store);
  readyAt(replayed, 'c');
  assert.deepEqual(checkpointOf(replayed).decisions.applied, [`result:${first}`, `result:${second}`]);
  assert.equal(checkpointOf(replayed).decisions.pending, null);
  // Applied when it died: nothing is applied again.
  const bytes = await bytesOf(store);
  assert.deepEqual(await store.applyDecision(`result:${second}`), checkpointOf(replayed));
  assert.deepEqual(await store.stageDecision(`result:${second}`, decision), checkpointOf(replayed));
  assert.equal(await bytesOf(store), bytes);
});

test('a completed failure takes its retry edge, charged once; an unhandled one stops for the user until a decision is staged explicitly', async () => {
  const store = await job();
  const first = readyAt(await recover(store), 'a');
  await store.completeAttempt({ stepId: 'a', attempt: first, status: 'fail', findings: [] }, { claude: 1 });
  const retried = await recover(store);
  readyAt(retried, 'a');
  assert.deepEqual(checkpointOf(retried).counters, { iterations: 1, edgeUses: { 0: 1 } });
  const second = checkpointOf(retried).position.attempt!;
  await store.completeAttempt({ stepId: 'a', attempt: second, status: 'pass', findings: [] }, { claude: 1 });
  const third = readyAt(await recover(store), 'b');
  await store.completeAttempt({ stepId: 'b', attempt: third, status: 'fail', findings: [] }, { claude: 1 });
  const stopped = await recover(store);
  assert.equal(stopped.kind, 'human_stop');
  assert.deepEqual((stopped as { decision: { reason: unknown } }).decision.reason, { code: 'unhandled_result' });
  const bytes = await bytesOf(store);
  assert.equal((await recover(store)).kind, 'human_stop');
  assert.equal(await bytesOf(store), bytes);
  // The user's decision leaves the stop.
  await store.stageDecision('user:1', { source: positionOf(checkpointOf(stopped)), findings: [], iterationDelta: 0, kind: 'advance', to: 'c', rule: { kind: 'sequential' } });
  readyAt(await recover(store), 'c');
});

test('an advance to the end completes and holds; a human step stops there', async () => {
  const store = await job();
  for (const stepId of ['a', 'b', 'c']) {
    const attempt = readyAt(await recover(store), stepId);
    await store.completeAttempt({ stepId, attempt, status: 'pass', findings: [] }, stepId === 'c' ? { codex: 1200 } : { claude: 0.5 });
  }
  const done = await recover(store);
  assert.deepEqual([done.kind, (done as { decision: { to: unknown } }).decision.to], ['completed', null]);
  assert.deepEqual(checkpointOf(done).usage, { claude_usd: { total: 1, complete: true }, codex_tokens: { total: 1200, complete: true } });
  const bytes = await bytesOf(store);
  assert.equal((await recover(store)).kind, 'completed');
  assert.equal(await bytesOf(store), bytes);

  const human = await job(flow(OPEN, true));
  const attempt = readyAt(await recover(human), 'a');
  await human.completeAttempt({ stepId: 'a', attempt, status: 'pass', findings: [] }, { claude: 1 });
  const stop = await recover(human);
  assert.equal(stop.kind, 'human_stop');
  assert.deepEqual([(stop as { decision: { at: string; reason: unknown } }).decision.at, (stop as { decision: { reason: unknown } }).decision.reason], ['h', { code: 'human_step' }]);
});

test('cost caps: a total at the cap and incomplete usage stop as cost_stop, before a dispatch and before a replacement', async () => {
  const over = await job(flow({ ...OPEN, cost_usd: 1 }));
  const attempt = readyAt(await recover(over), 'a');
  await over.completeAttempt({ stepId: 'a', attempt, status: 'pass', findings: [] }, { claude: 1.5 });
  const stopped = await recover(over);
  assert.deepEqual([stopped.kind, (stopped as { decision: { reason: unknown } }).decision.reason], ['cost_stop', { code: 'cost_cap', usage: 'claude_usd' }]);

  const missing = await job(flow({ ...OPEN, cost_usd: 10 }));
  const first = readyAt(await recover(missing), 'a');
  await missing.completeAttempt({ stepId: 'a', attempt: first, status: 'pass', findings: [] }, {});
  const incomplete = await recover(missing);
  assert.deepEqual([incomplete.kind, (incomplete as { decision: { reason: unknown } }).decision.reason], ['cost_stop', { code: 'usage_incomplete', usage: 'claude_usd' }]);

  // An interrupted attempt with no reading: the budget guard stops the replacement.
  const replaced = await job(flow({ ...OPEN, cost_usd: 10 }));
  const lost = readyAt(await recover(replaced), 'a');
  const guarded = await recover(replaced);
  assert.deepEqual([guarded.kind, (guarded as { decision: { reason: unknown } }).decision.reason], ['cost_stop', { code: 'usage_incomplete', usage: 'claude_usd' }]);
  assert.deepEqual(checkpointOf(guarded).decisions.applied, [`budget:${lost}`]);
  assert.equal(checkpointOf(guarded).attempts[lost]?.disposition, 'interrupted');
  assert.equal((await recover(replaced)).kind, 'cost_stop');
});

test('a staged decision never dispatches past the budget: a staged retry after an interrupted attempt\'s cost_stop, and a staged move after a completed one\'s, hold as cost_stop with no attempt allocated', async () => {
  const replaced = await job(flow({ ...OPEN, cost_usd: 10 }));
  const lost = readyAt(await recover(replaced), 'a');
  const guarded = await recover(replaced);
  assert.equal(guarded.kind, 'cost_stop');
  await replaced.stageDecision('user:retry', { source: positionOf(checkpointOf(guarded)), findings: [], iterationDelta: 0, kind: 'retry', to: 'a', rule: { kind: 'provider_reset' } });
  const { options, calls } = recovery();
  const retried = await recoverWorkflow(replaced, options);
  assert.deepEqual([retried.kind, (retried as { decision: { reason: unknown } }).decision.reason], ['cost_stop', { code: 'usage_incomplete', usage: 'claude_usd' }]);
  const checkpoint = checkpointOf(retried);
  assert.deepEqual(checkpoint.decisions.applied, [`budget:${lost}`, 'user:retry', 'budget:after:user:retry']);
  assert.deepEqual([checkpoint.position, Object.keys(checkpoint.attempts)], [{ stepId: 'a', attempt: null }, [lost]]);
  assert.deepEqual(calls.sessions, []);
  const bytes = await bytesOf(replaced);
  assert.equal((await recover(replaced)).kind, 'cost_stop');
  assert.equal(await bytesOf(replaced), bytes);
  // A retry staged again at the attempt-less position holds the same way, under its own ID.
  await replaced.stageDecision('user:again', { source: positionOf(checkpoint), findings: [], iterationDelta: 0, kind: 'retry', to: 'a', rule: { kind: 'provider_reset' } });
  const again = await recover(replaced);
  assert.equal(again.kind, 'cost_stop');
  assert.deepEqual(checkpointOf(again).decisions.applied.slice(-2), ['user:again', 'budget:after:user:again']);
  assert.deepEqual(Object.keys(checkpointOf(again).attempts), [lost]);

  const over = await job(flow({ ...OPEN, cost_usd: 1 }));
  const attempt = readyAt(await recover(over), 'a');
  await over.completeAttempt({ stepId: 'a', attempt, status: 'pass', findings: [] }, { claude: 1.5 });
  const stopped = await recover(over);
  assert.equal(stopped.kind, 'cost_stop');
  await over.stageDecision('user:move', { source: positionOf(checkpointOf(stopped)), findings: [], iterationDelta: 0, kind: 'advance', to: 'b', rule: { kind: 'sequential' } });
  const moved = await recover(over);
  assert.deepEqual([moved.kind, (moved as { decision: { at: string; reason: unknown } }).decision.at, (moved as { decision: { reason: unknown } }).decision.reason], ['cost_stop', 'b', { code: 'cost_cap', usage: 'claude_usd' }]);
  assert.deepEqual([checkpointOf(moved).position, Object.keys(checkpointOf(moved).attempts)], [{ stepId: 'b', attempt: null }, [attempt]]);
});

// A job whose attempt at a failed under a provider limit resetting at reset.
async function limited(policy: ProviderLimit['policy'], reset: number, limits: Limits = OPEN, usage = 1): Promise<{ store: WorkflowCheckpointStore; attempt: string }> {
  const store = await job(flow(limits));
  const attempt = readyAt(await recover(store), 'a');
  await store.completeAttempt({ stepId: 'a', attempt, status: 'fail', findings: [] }, { claude: usage }, { providerLimit: { provider: 'claude', resets_at: new Date(reset).toISOString(), policy } });
  return { store, attempt };
}

test('a timed reset: waiting until the reset with nothing staged; at it a new attempt of the same step, no counter charged, the limit cleared', async () => {
  const reset = NOW + 3_600_000;
  const { store, attempt } = await limited('auto', reset);
  const bytes = await bytesOf(store);
  const waiting = await recover(store);
  assert.deepEqual([waiting.kind, (waiting as { until: string }).until], ['waiting', new Date(reset).toISOString()]);
  assert.equal(await bytesOf(store), bytes);
  const woken = await recover(store, { now: reset });
  readyAt(woken, 'a');
  const checkpoint = checkpointOf(woken);
  assert.deepEqual([checkpoint.counters, checkpoint.decisions.applied, checkpoint.context.providerLimit], [{ iterations: 0, edgeUses: {} }, [`reset:${attempt}`], undefined]);
  assert.equal(checkpoint.decisions.last?.decision.kind, 'retry');
});

test('a manual reset: waiting before it, a human stop at it; only a manualReset equal to the position, at or after the reset, releases it', async () => {
  const reset = NOW + 60_000;
  const { store, attempt } = await limited('manual', reset);
  assert.equal((await recover(store, { manualReset: positionOf((await store.load())!) })).kind, 'waiting');
  const held = await recover(store, { now: reset });
  assert.deepEqual([held.kind, (held as { decision: { reason: unknown } }).decision.reason], ['human_stop', { code: 'manual_reset' }]);
  const position = positionOf(checkpointOf(held));
  assert.equal((await recover(store, { now: reset + 1, manualReset: { ...position, iterations: 1 } })).kind, 'human_stop');
  assert.equal((await recover(store, { now: reset + 1 })).kind, 'human_stop');
  const released = await recover(store, { now: reset + 1, manualReset: position });
  readyAt(released, 'a');
  assert.deepEqual(checkpointOf(released).decisions.applied, [`reset:${attempt}`, `release:${attempt}`]);
  assert.equal(checkpointOf(released).context.providerLimit, undefined);
});

test('the budget on wake: an auto reset over the cap, and a manual release over it, stop as cost_stop', async () => {
  const reset = NOW + 1_000;
  const auto = await limited('auto', reset, { ...OPEN, cost_usd: 1 }, 2);
  const woken = await recover(auto.store, { now: reset });
  assert.deepEqual([woken.kind, (woken as { decision: { reason: unknown } }).decision.reason], ['cost_stop', { code: 'cost_cap', usage: 'claude_usd' }]);
  assert.deepEqual(checkpointOf(woken).decisions.applied, [`reset:${auto.attempt}`]);

  const manual = await limited('manual', reset, { ...OPEN, cost_usd: 1 }, 2);
  const held = await recover(manual.store, { now: reset });
  assert.equal(held.kind, 'human_stop');
  const released = await recover(manual.store, { now: reset, manualReset: positionOf(checkpointOf(held)) });
  assert.deepEqual([released.kind, (released as { decision: { reason: unknown } }).decision.reason], ['cost_stop', { code: 'cost_cap', usage: 'claude_usd' }]);
  assert.equal((await recover(manual.store, { now: reset, manualReset: positionOf(checkpointOf(held)) })).kind, 'cost_stop');
});

const COMMIT_IN = 'a'.repeat(40);
const COMMIT_OUT = 'b'.repeat(40);
const REMOTE = 'e'.repeat(64);

// A job whose active attempt at a recorded the intent of an effect.
async function intended(kind: EffectIntent['kind']): Promise<{ store: WorkflowCheckpointStore; intent: EffectIntent }> {
  const store = await job();
  const attempt = readyAt(await recover(store), 'a');
  const fields = { stepId: 'a', targetRef: kind === 'commit' ? 'refs/heads/R-1' : 'refs/remotes/origin/R-1', inputCommit: COMMIT_IN, inputDigest: 'd'.repeat(64), kind, remoteBinding: kind === 'push' ? REMOTE : null };
  const intent: EffectIntent = { ...fields, key: effectKey(fields), attempt };
  await store.recordEffectIntent(intent);
  return { store, intent };
}

test('effects: exact proof of a commit and of a push is kept as the receipt before finalize_effect; a recorded receipt finalizes without a probe', async () => {
  for (const kind of ['commit', 'push'] as const) {
    const { store, intent } = await intended(kind);
    const receipt = { ...intent, commit: kind === 'push' ? COMMIT_IN : COMMIT_OUT };
    const { options, calls } = recovery({}, 'usable', { kind: 'present', receipt });
    const finalized = await recoverWorkflow(store, options);
    assert.deepEqual([finalized.kind, (finalized as { receipt: unknown }).receipt], ['finalize_effect', receipt]);
    assert.deepEqual(calls.effects, [[WORKTREE, intent]]);
    assert.deepEqual(checkpointOf(finalized).effects[intent.key], [{ intent, receipt, proof: { kind: 'present', receipt } }]);
    const again = recovery({}, 'usable', { kind: 'absent' });
    assert.equal((await recoverWorkflow(store, again.options)).kind, 'finalize_effect');
    assert.deepEqual(again.calls.effects, []);
    // The caller finishes the step with it: the effect is done, the job moves on.
    await store.completeAttempt({ stepId: 'a', attempt: intent.attempt, status: 'pass', findings: [] }, { claude: 1 });
    readyAt(await recover(store), 'b');
  }
  const { store, intent } = await intended('commit');
  await store.recordEffectReceipt({ ...intent, commit: COMMIT_OUT });
  const { options, calls } = recovery();
  assert.equal((await recoverWorkflow(store, options)).kind, 'finalize_effect');
  assert.deepEqual(calls.effects, []);
});

test('effects: absence is recorded before the attempt is retried; a receipt of another intent or attempt is conflicting', async () => {
  const { store, intent } = await intended('commit');
  const { options } = recovery({}, 'usable', { kind: 'absent' });
  const retried = await recoverWorkflow(store, options);
  readyAt(retried, 'a');
  assert.deepEqual(checkpointOf(retried).effects[intent.key], [{ intent, proof: { kind: 'absent' } }]);
  assert.equal(checkpointOf(retried).attempts[intent.attempt]?.disposition, 'interrupted');

  const mismatched = [
    (of: EffectIntent) => ({ ...of, attempt: '20261212T000000000Z-00000000', commit: COMMIT_OUT }),
    (of: EffectIntent) => ({ ...of, inputDigest: 'f'.repeat(64), commit: COMMIT_OUT }),
    (of: EffectIntent) => ({ ...of, kind: 'push' as const, remoteBinding: REMOTE, commit: COMMIT_IN }),
  ];
  for (const receiptOf of mismatched) {
    const other = await intended('commit');
    const { options: probing } = recovery({}, 'usable', { kind: 'present', receipt: receiptOf(other.intent) });
    const stop = await recoverWorkflow(other.store, probing);
    assert.deepEqual([stop.kind, (stop as { reason: string }).reason], ['needs_human', 'conflicting']);
    assert.deepEqual(checkpointOf(stop).effects[other.intent.key], [{ intent: other.intent, proof: { kind: 'conflicting' } }]);
  }
});

test('effects: an ambiguous outcome stops until an explicit resolution of that key and attempt; present finalizes, absent retries', async () => {
  for (const resolution of ['present', 'absent'] as const) {
    const { store, intent } = await intended('commit');
    const { options } = recovery({}, 'usable', { kind: 'unavailable' });
    const stop = await recoverWorkflow(store, options);
    assert.deepEqual([stop.kind, (stop as { reason: string }).reason, (stop as { intent: unknown }).intent], ['needs_human', 'unavailable', intent]);
    // Persisted: no probe again, and a resolution of another attempt changes nothing.
    const bytes = await bytesOf(store);
    const again = recovery({ effectResolution: { key: intent.key, attempt: '20261212T000000000Z-00000000', proof: { kind: 'absent' } } }, 'usable', { kind: 'absent' });
    assert.equal((await recoverWorkflow(store, again.options)).kind, 'needs_human');
    assert.deepEqual(again.calls.effects, []);
    assert.equal(await bytesOf(store), bytes);
    // A late receipt of exactly the intent is refused: the stop still holds, unprobed.
    const receipt = { ...intent, commit: COMMIT_OUT };
    await assert.rejects(store.recordEffectReceipt(receipt), { code: 'checkpoint_conflict' });
    assert.equal(await bytesOf(store), bytes);
    const late = recovery({}, 'usable', { kind: 'absent' });
    assert.equal((await recoverWorkflow(store, late.options)).kind, 'needs_human');
    assert.deepEqual(late.calls.effects, []);
    const proof = resolution === 'present' ? { kind: 'present' as const, receipt } : { kind: 'absent' as const };
    const resolved = await recover(store, { effectResolution: { key: intent.key, attempt: intent.attempt, proof } });
    if (resolution === 'present') {
      assert.deepEqual([resolved.kind, (resolved as { receipt: unknown }).receipt], ['finalize_effect', receipt]);
    } else {
      readyAt(resolved, 'a');
      assert.deepEqual(checkpointOf(resolved).effects[intent.key]?.[0]?.proof, { kind: 'absent' });
    }
  }
  // A resolution as present whose receipt is not the intent's stays conflicting.
  const { store, intent } = await intended('commit');
  await recoverWorkflow(store, recovery({}, 'usable', { kind: 'conflicting' }).options);
  const wrong = await recover(store, { effectResolution: { key: intent.key, attempt: intent.attempt, proof: { kind: 'present', receipt: { ...intent, inputDigest: 'f'.repeat(64), commit: COMMIT_OUT } } } });
  assert.deepEqual([wrong.kind, (wrong as { reason: string }).reason], ['needs_human', 'conflicting']);
});

test('effects: probed in the order their intents were recorded; an attempt whose effect ran or may have is never interrupted around it', async () => {
  const { store, intent: commit } = await intended('commit');
  // A push recorded after the commit whose key sorts before it.
  let push: EffectIntent | undefined;
  for (let n = 0; push === undefined; n += 1) {
    const fields = { stepId: 'a', targetRef: `refs/remotes/origin/R-${n}`, inputCommit: COMMIT_OUT, inputDigest: 'd'.repeat(64), kind: 'push' as const, remoteBinding: REMOTE };
    const key = effectKey(fields);
    push = key < commit.key ? { ...fields, key, attempt: commit.attempt } : undefined;
  }
  await store.recordEffectIntent(push);
  const { options, calls } = recovery({}, 'usable', { kind: 'unavailable' });
  assert.equal((await recoverWorkflow(store, options)).kind, 'needs_human');
  assert.deepEqual(calls.effects.map(([, intent]) => intent.kind), ['commit']);

  // The runner reports the attempt interrupted while its effect has a receipt, or was never
  // probed: refused, so the recovery still settles the effect before any replacement.
  const ran = await intended('commit');
  const receipt = { ...ran.intent, commit: COMMIT_OUT };
  await ran.store.recordEffectReceipt(receipt);
  await assert.rejects(ran.store.interruptAttempt(ran.intent.attempt, { claude: 1 }), { code: 'checkpoint_conflict' });
  const finalized = await recover(ran.store);
  assert.deepEqual([finalized.kind, (finalized as { receipt: unknown }).receipt], ['finalize_effect', receipt]);
  assert.equal(checkpointOf(finalized).attempts[ran.intent.attempt]?.disposition, 'active');

  const unprobed = await intended('push');
  await assert.rejects(unprobed.store.interruptAttempt(unprobed.intent.attempt, { claude: 1 }), { code: 'checkpoint_conflict' });
  const probing = recovery({}, 'usable', { kind: 'unavailable' });
  const stop = await recoverWorkflow(unprobed.store, probing.options);
  assert.deepEqual([stop.kind, (stop as { reason: string }).reason], ['needs_human', 'unavailable']);
  assert.deepEqual(probing.calls.effects, [[WORKTREE, unprobed.intent]]);
  assert.equal(checkpointOf(stop).position.attempt, unprobed.intent.attempt);
});

test('effects: an attempt never completes around an effect that may have run; a late receipt after a recorded absence is refused and the replacement stands', async () => {
  // The runner reports the attempt completed while its push was never probed, or stopped ambiguous:
  // refused, so the recovery still settles the effect before the job moves on.
  for (const proof of ['unprobed', 'conflicting', 'unavailable'] as const) {
    const { store, intent } = await intended('push');
    if (proof !== 'unprobed') {
      await store.recordEffectProof(intent.key, intent.attempt, { kind: proof });
    }
    const bytes = await bytesOf(store);
    await assert.rejects(store.completeAttempt({ stepId: 'a', attempt: intent.attempt, status: 'pass', findings: [] }, { claude: 1 }), { code: 'checkpoint_conflict' });
    assert.equal(await bytesOf(store), bytes, proof);
    const probing = recovery({}, 'usable', { kind: 'unavailable' });
    const stop = await recoverWorkflow(store, probing.options);
    assert.deepEqual([stop.kind, (stop as { intent: unknown }).intent], ['needs_human', intent], proof);
    assert.equal(checkpointOf(stop).attempts[intent.attempt]?.disposition, 'active', proof);
  }

  // Absence recorded, the attempt retried: the old attempt's late receipt is refused, and the
  // recovery keeps the replacement instead of reading the effect as ran.
  const { store, intent } = await intended('commit');
  const retried = await recoverWorkflow(store, recovery({}, 'usable', { kind: 'absent' }).options);
  const replacement = readyAt(retried, 'a');
  const bytes = await bytesOf(store);
  await assert.rejects(store.recordEffectReceipt({ ...intent, commit: COMMIT_OUT }), { code: 'checkpoint_conflict' });
  await assert.rejects(store.recordEffectProof(intent.key, intent.attempt, { kind: 'present', receipt: { ...intent, commit: COMMIT_OUT } }), { code: 'checkpoint_conflict' });
  assert.equal(await bytesOf(store), bytes);
  const again = recovery({}, 'usable', { kind: 'present', receipt: { ...intent, commit: COMMIT_OUT } });
  const outcome = await recoverWorkflow(store, again.options);
  assert.equal(outcome.kind, 'ready');
  assert.notEqual((outcome as { attempt: string }).attempt, intent.attempt);
  assert.equal(checkpointOf(outcome).attempts[replacement]?.disposition, 'interrupted');
  assert.deepEqual(again.calls.effects, []);
});

test('effects: a receipted first effect waits for the attempt\'s unresolved second one; recovery probes it, then finalizes, and the attempt completes', async () => {
  const { store, intent: commit } = await intended('commit');
  const receipt = { ...commit, commit: COMMIT_OUT };
  await store.recordEffectReceipt(receipt);
  const fields = { stepId: 'a', targetRef: 'refs/remotes/origin/R-1', inputCommit: COMMIT_OUT, inputDigest: 'd'.repeat(64), kind: 'push' as const, remoteBinding: REMOTE };
  const push: EffectIntent = { ...fields, key: effectKey(fields), attempt: commit.attempt };
  await store.recordEffectIntent(push);
  const { options, calls } = recovery({}, 'usable', { kind: 'absent' });
  const finalized = await recoverWorkflow(store, options);
  assert.deepEqual([finalized.kind, (finalized as { receipt: unknown }).receipt], ['finalize_effect', receipt]);
  assert.deepEqual(calls.effects, [[WORKTREE, push]]);
  assert.deepEqual(checkpointOf(finalized).effects[push.key], [{ intent: push, proof: { kind: 'absent' } }]);
  // Recovery again changes nothing: the same finalization, no probe, the same bytes.
  const bytes = await bytesOf(store);
  const again = recovery({}, 'usable', { kind: 'unavailable' });
  const repeated = await recoverWorkflow(store, again.options);
  assert.deepEqual([repeated.kind, (repeated as { receipt: unknown }).receipt], ['finalize_effect', receipt]);
  assert.deepEqual(again.calls.effects, []);
  assert.equal(await bytesOf(store), bytes);
  // The caller finishes the step with it: the attempt completes and the job moves on.
  const done = await store.completeAttempt({ stepId: 'a', attempt: commit.attempt, status: 'pass', findings: [] }, { claude: 1 });
  assert.equal(done.attempts[commit.attempt]?.disposition, 'completed');
  readyAt(await recover(store), 'b');
});

test('a provider limit does not outlive its position: from a manual_reset hold, a staged move to b whose attempt fails takes b\'s own routing', async () => {
  const reset = NOW + 60_000;
  const { store } = await limited('manual', reset);
  const held = await recover(store, { now: reset });
  assert.deepEqual([held.kind, (held as { decision: { reason: unknown } }).decision.reason], ['human_stop', { code: 'manual_reset' }]);
  await store.stageDecision('user:1', { source: positionOf(checkpointOf(held)), findings: [], iterationDelta: 0, kind: 'advance', to: 'b', rule: { kind: 'sequential' } });
  const moved = await recover(store, { now: reset });
  const attempt = readyAt(moved, 'b');
  assert.equal(checkpointOf(moved).context.providerLimit, undefined);
  // b fails with no limit of its own: no failure edge, so the user decides (not a reset).
  await store.completeAttempt({ stepId: 'b', attempt, status: 'fail', findings: [] }, { claude: 1 });
  const stopped = await recover(store, { now: reset });
  assert.deepEqual([stopped.kind, (stopped as { decision: { reason: unknown } }).decision.reason], ['human_stop', { code: 'unhandled_result' }]);
  assert.deepEqual(checkpointOf(stopped).decisions.applied.at(-1), `result:${attempt}`);
});

test('a session report of an earlier attempt of the step is refused; the newer attempt\'s handle stays', async () => {
  const store = await job();
  const first = readyAt(await recover(store), 'a');
  // The first attempt dies before reporting; its replacement reports its session.
  const second = readyAt(await recover(store, { interruptedUsage: { attempt: first, usage: { claude: 0 } } }), 'a');
  await store.recordSession(second, { provider: 'claude', sourceStepId: 'a', reference: 'session-2' });
  const bytes = await bytesOf(store);
  await assert.rejects(store.recordSession(first, { provider: 'claude', sourceStepId: 'a', reference: 'session-1' }), { code: 'checkpoint_conflict' });
  assert.equal(await bytesOf(store), bytes);
  assert.deepEqual((await store.load())!.sessions, { claude: { a: { attempt: second, reference: 'session-2' } } });
  // A report naming another step than its attempt's is refused too.
  await assert.rejects(store.recordSession(second, { provider: 'claude', sourceStepId: 'b', reference: 'session-3' }), { code: 'checkpoint_conflict' });
  // The latest attempt may report a newer handle.
  assert.deepEqual((await store.recordSession(second, { provider: 'claude', sourceStepId: 'a', reference: 'session-2b' })).sessions.claude?.a, { attempt: second, reference: 'session-2b' });
});

// a, then a parallel group of c1 (Claude) and c2 (Codex), then z.
function grouped(): EffectiveWorkflow {
  const template = {
    schema_version: 1, id: 'grouped', bindings: BINDINGS, limits: OPEN,
    flow: {
      id: 'root', kind: 'sequential', children: [
        { id: 'a', executor: 'claude', action: 'think' },
        { id: 'grp', kind: 'parallel', join: 'all_pass', children: [{ id: 'c1', executor: 'claude', action: 'think' }, { id: 'c2', executor: 'codex', action: 'gate' }] },
        { id: 'z', executor: 'claude', action: 'think' },
      ],
    },
  };
  return buildWorkflow('grouped', JSON.stringify(template)).workflow;
}

test('a partial join replayed: the settled child kept, the interrupted one replaced once without a failure, its usage settled once; the join decided once', async () => {
  const store = await job(grouped());
  const a = readyAt(await recover(store), 'a');
  await store.completeAttempt({ stepId: 'a', attempt: a, status: 'pass', findings: [] }, { claude: 0.1 });
  const group = readyAt(await recover(store), 'grp');
  const begun = await store.beginJoin({ groupId: 'grp', groupAttempt: group, childIds: ['c1', 'c2'] }, '2026-12-12T12:00:01.000Z', (id) => (id === 'c2' ? ['codex'] : ['claude']));
  const { c1, c2 } = begun.joins![group]!.childAttempts as { c1: string; c2: string };
  await store.completeChild(group, { stepId: 'c1', attempt: c1, status: 'pass', findings: [] }, [], { claude: 0.2 });
  // The runner died while c2 ran: replayed, c1 kept, c2 replaced, its reported usage counted once.
  const replayed = await recover(store, { interruptedUsage: { attempt: c2, usage: { codex: 100 } } });
  assert.equal(replayed.kind, 'children', JSON.stringify(replayed));
  const { children } = replayed as { children: { childId: string; attempt: string }[] };
  assert.equal(children.length, 1);
  assert.equal(children[0]!.childId, 'c2');
  const next = children[0]!.attempt;
  assert.notEqual(next, c2);
  let checkpoint = checkpointOf(replayed);
  assert.equal(checkpoint.attempts[c2]!.disposition, 'interrupted');
  assert.equal(checkpoint.attempts[c1]!.disposition, 'completed');
  assert.deepEqual(checkpoint.usage, { claude_usd: { total: 0.30000000000000004, complete: true }, codex_tokens: { total: 100, complete: true } });
  assert.deepEqual([checkpoint.counters, checkpoint.decisions.applied.filter((id) => id.startsWith('join:'))], [{ iterations: 0, edgeUses: {} }, []]);
  // The same usage offered again for the old attempt is not counted again.
  const again = await recover(store, { interruptedUsage: { attempt: c2, usage: { codex: 100 } } });
  const newest = (again as { children: { attempt: string }[] }).children[0]!.attempt;
  assert.equal(checkpointOf(again).usage.codex_tokens.total, 100);
  await store.completeChild(group, { stepId: 'c2', attempt: newest, status: 'pass', findings: [] }, [], { codex: 50 });
  const joined = await recover(store);
  const z = readyAt(joined, 'z');
  checkpoint = checkpointOf(joined);
  assert.equal(checkpoint.attempts[group]!.disposition, 'completed');
  assert.deepEqual(checkpoint.decisions.applied.filter((id) => id.startsWith('join:')), [`join:${group}`]);
  assert.equal(checkpoint.usage.codex_tokens.total, 150);
  assert.equal(checkpoint.attempts[z]!.disposition, 'active');
});

test('steps owned elsewhere: an active attempt, a join with an unsettled child, is left (running) with no byte changed; a position without an attempt is allocated none (dispatch); a settled join still decides', async () => {
  const store = await job(grouped());
  const elsewhere = { ownedElsewhere: true };
  const dispatched = await recover(store, elsewhere);
  assert.deepEqual([dispatched.kind, (dispatched as { stepId: string }).stepId], ['dispatch', 'a']);
  assert.deepEqual(checkpointOf(dispatched).attempts, {});
  const a = readyAt(await recover(store), 'a');
  const bytes = await bytesOf(store);
  const running = await recover(store, { ...elsewhere, interruptedUsage: { attempt: a, usage: { claude: 1 } } });
  assert.deepEqual([running.kind, (running as { attempt: string }).attempt], ['running', a]);
  assert.equal(await bytesOf(store), bytes);
  await store.completeAttempt({ stepId: 'a', attempt: a, status: 'pass', findings: [] }, {});
  assert.deepEqual([(await recover(store, elsewhere)).kind], ['dispatch']);
  const group = readyAt(await recover(store), 'grp');
  const begun = await store.beginJoin({ groupId: 'grp', groupAttempt: group, childIds: ['c1', 'c2'] }, '2026-12-12T12:00:01.000Z', () => ['claude']);
  const { c1, c2 } = begun.joins![group]!.childAttempts as { c1: string; c2: string };
  await store.completeChild(group, { stepId: 'c1', attempt: c1, status: 'pass', findings: [] }, [], {});
  const joinBytes = await bytesOf(store);
  assert.equal((await recover(store, elsewhere)).kind, 'running');
  assert.equal(await bytesOf(store), joinBytes);
  await store.completeChild(group, { stepId: 'c2', attempt: c2, status: 'pass', findings: [] }, [], {});
  const joined = await recover(store, elsewhere);
  assert.deepEqual([joined.kind, (joined as { stepId: string }).stepId], ['dispatch', 'z']);
  assert.deepEqual(checkpointOf(joined).decisions.applied.filter((id) => id.startsWith('join:')), [`join:${group}`]);
});

test('a delivery step that did not complete, alone or as a group\'s child, owned elsewhere or not, is never retried: marked interrupted once, the run pinned (delivery)', async () => {
  for (const ownedElsewhere of [false, true]) {
    const store = await job(grouped());
    const a = readyAt(await recover(store), 'a');
    const outcome = await recover(store, { isDelivery: (stepId) => stepId === 'a', ownedElsewhere, interruptedUsage: { attempt: a, usage: { claude: 0.5 } } });
    assert.deepEqual([outcome.kind, (outcome as { stepId: string }).stepId, (outcome as { attempt: string }).attempt], ['delivery_interrupted', 'a', a]);
    const pinned = checkpointOf(outcome);
    assert.deepEqual([pinned.attempts[a]!.disposition, pinned.superseded, pinned.usage.claude_usd.total, Object.keys(pinned.attempts).length], ['interrupted', 'delivery', 0.5, 1]);
    // Again: the same outcome, no new attempt, usage counted once.
    const bytes = await bytesOf(store);
    const again = await recover(store, { isDelivery: (stepId) => stepId === 'a', ownedElsewhere, interruptedUsage: { attempt: a, usage: { claude: 0.5 } } });
    assert.equal(again.kind, 'delivery_interrupted');
    assert.equal(await bytesOf(store), bytes);
  }
  const store = await job(grouped());
  const a = readyAt(await recover(store), 'a');
  await store.completeAttempt({ stepId: 'a', attempt: a, status: 'pass', findings: [] }, {});
  const group = readyAt(await recover(store), 'grp');
  const begun = await store.beginJoin({ groupId: 'grp', groupAttempt: group, childIds: ['c1', 'c2'] }, '2026-12-12T12:00:01.000Z', () => ['claude']);
  const c2 = begun.joins![group]!.childAttempts.c2!;
  const child = await recover(store, { isDelivery: (stepId) => stepId === 'c2', ownedElsewhere: true });
  assert.deepEqual([child.kind, (child as { stepId: string }).stepId, (child as { attempt: string }).attempt], ['delivery_interrupted', 'c2', c2]);
  const after = checkpointOf(child);
  assert.deepEqual([after.attempts[c2]!.disposition, after.attempts[group]!.disposition, after.joins![group]!.childAttempts.c2, after.superseded], ['interrupted', 'active', c2, 'delivery']);
});
