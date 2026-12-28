// The recovery of a frozen workflow (src/workflow-recovery.ts) on real checkpoints held by this
// process as the job's runner: interruption before completion, completion before staging, a
// restart before and after a decision's application, a completed failure, usage settled once and
// incomplete usage, an advance, terminal and human stops, timed and manual resets, the budget on
// wake and before a replacement, a relocated worktree's session outcomes and a pending session
// that becomes ready; then the effects: commit and push receipts, exact proof, absence, ambiguity
// and its explicit resolution.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
import { contextOf, recoverWorkflow, type RecoveryOptions, type RecoveryOutcome } from '../src/workflow-recovery.js';
import { readVerifiedSnapshot, workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { budgetEventId, type BudgetWarning, type FrozenBudgetFuse } from '../src/workflow-budget.js';
import { BudgetRefusal } from '../src/workflow-checkpoint-budget.js';
import { publishBudgetWarning, replayBudgetNotes } from '../src/execution/workflow-budget.js';
import type { WorkflowPorts } from '../src/execution/workflow-dispatch-recovery.js';
import { stalledUses } from '../src/execution/workflow-settled-round.js';
import { admitStockLaunch, stockLaunch } from '../src/execution/workflow-stock-launch.js';
import { lineEntries, streamContext } from '../src/job-stream.js';
import { type Job, JobStore } from '../src/jobs.js';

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
async function job(workflow: EffectiveWorkflow = flow(), edgeCapSettings: { SF_MAX_ITERATIONS?: number } = {}): Promise<WorkflowCheckpointStore> {
  jobs += 1;
  const dir = join(root, `job-${jobs}`);
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: workflow.id, workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
  await writeWorkflowSnapshot(dir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
  const taken = await tryLock(lockPath(dir));
  assert.ok('held' in taken);
  locks.push(taken.held);
  const store = new WorkflowCheckpointStore(dir, JOB, new Redactor({ cwd: WORKTREE, env: {}, secrets: [] }));
  await store.initialize({ stepId: 'a', attempt: null, iterations: 0, edgeUses: {} }, { facts: {}, results: {}, usage: ZERO, now: NOW, edgeCapSettings });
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

// A cost stop at an absolute Claude cap: what reached it.
const absoluteCost = (total: number, cap: number): unknown => ({ code: 'cost_cap', usage: 'claude_usd', provider: 'claude', measured_total: total, effective_cap: cap, source: 'absolute' });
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

test('contextOf reads a pass without findings only for the latest visit that a Yes at its cap answered; the saved results stay as they are', async () => {
  const store = await job();
  const finding = { severity: 'blocker', path: null, line: null, text: 'broken', source: 'a' } as const;
  const first = readyAt(await recover(store), 'a');
  await store.completeAttempt({ stepId: 'a', attempt: first, status: 'fail', findings: [finding] }, { claude: 1 });
  const answer = (attempt: string, said: 'yes' | 'no'): Promise<WorkflowCheckpointV1> => store.amend((next) => {
    next.attempts[attempt]!.cap_answer = { answer: said, text: 'Good enough.' };
    return true;
  });
  const read = (checkpoint: WorkflowCheckpointV1): unknown => contextOf(checkpoint, NOW, undefined).results.a;
  const failed = { stepId: 'a', attempt: first, status: 'fail', findings: [finding] };
  assert.deepEqual(read((await store.load())!), failed);
  assert.deepEqual(read(await answer(first, 'no')), failed);
  const yes = await answer(first, 'yes');
  assert.deepEqual([read(yes), yes.results.a], [{ stepId: 'a', attempt: first, status: 'pass', findings: [] }, failed]);
  // The next visit of the step has a result of its own, and the answer to the visit before says nothing of it.
  const retried = await store.stageDecision(`result:${first}`, { source: positionOf(yes), findings: [finding], iterationDelta: 1, kind: 'retry', to: 'a', rule: { kind: 'edge', edgeId: 'a_retry', edgeIndex: 0 }, incrementEdgeIndex: 0 });
  assert.equal(retried.attempts[first]?.cap_answer?.answer, 'yes');
  const second = readyAt(await recover(store), 'a');
  await store.completeAttempt({ stepId: 'a', attempt: second, status: 'fail', findings: [] }, { claude: 1 });
  const later = (await store.load())!;
  assert.deepEqual([read(later), later.attempts[first]?.cap_answer], [{ stepId: 'a', attempt: second, status: 'fail', findings: [] }, { answer: 'yes', text: 'Good enough.' }]);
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

// A job under a 10 USD Claude cap whose step a was interrupted twice, first without a reading, then
// (lost) with 10 USD measured: the total at the cap and incomplete, and the recovery's outcome there.
async function interruptedAtCap(): Promise<{ store: WorkflowCheckpointStore; lost: string; stopped: RecoveryOutcome }> {
  const store = await job(flow({ ...OPEN, cost_usd: 10 }));
  readyAt(await recover(store), 'a');
  const lost = readyAt(await recover(store), 'a');
  const stopped = await recover(store, { interruptedUsage: { attempt: lost, usage: { claude: 10 } } });
  assert.deepEqual(checkpointOf(stopped).usage.claude_usd, { total: 10, complete: false });
  return { store, lost, stopped };
}

test('cost caps: a total at the cap stops as cost_stop, incomplete or not, before a dispatch and before a replacement; incomplete usage below it goes on', async () => {
  const over = await job(flow({ ...OPEN, cost_usd: 1 }));
  const attempt = readyAt(await recover(over), 'a');
  await over.completeAttempt({ stepId: 'a', attempt, status: 'pass', findings: [] }, { claude: 1.5 });
  const stopped = await recover(over);
  assert.deepEqual([stopped.kind, (stopped as { decision: { reason: unknown } }).decision.reason], ['cost_stop', absoluteCost(1.5, 1)]);

  const missing = await job(flow({ ...OPEN, cost_usd: 10 }));
  const first = readyAt(await recover(missing), 'a');
  await missing.completeAttempt({ stepId: 'a', attempt: first, status: 'pass', findings: [] }, {});
  const incomplete = await recover(missing);
  const second = readyAt(incomplete, 'b');
  assert.deepEqual(checkpointOf(incomplete).usage.claude_usd, { total: 0, complete: false });
  // The total still incomplete once b's measured cost reaches the cap: the next dispatch stops.
  await missing.completeAttempt({ stepId: 'b', attempt: second, status: 'pass', findings: [] }, { claude: 10 });
  const reached = await recover(missing);
  assert.deepEqual([reached.kind, (reached as { decision: { reason: unknown } }).decision.reason], ['cost_stop', absoluteCost(10, 10)]);
  assert.deepEqual(checkpointOf(reached).usage.claude_usd, { total: 10, complete: false });

  // An interrupted attempt with no reading gets its replacement, no stop applied.
  const replaced = await job(flow({ ...OPEN, cost_usd: 10 }));
  const lost = readyAt(await recover(replaced), 'a');
  const replacing = await recover(replaced);
  assert.notEqual(readyAt(replacing, 'a'), lost);
  assert.deepEqual([checkpointOf(replacing).decisions.applied, checkpointOf(replacing).attempts[lost]?.disposition], [[], 'interrupted']);
  assert.deepEqual(checkpointOf(replacing).usage.claude_usd, { total: 0, complete: false });
  // At the cap the budget guard stops the replacement.
  const capped = await interruptedAtCap();
  assert.deepEqual([capped.stopped.kind, (capped.stopped as { decision: { reason: unknown } }).decision.reason], ['cost_stop', absoluteCost(10, 10)]);
  assert.deepEqual(checkpointOf(capped.stopped).decisions.applied, [`budget:${capped.lost}`]);
  assert.equal(checkpointOf(capped.stopped).attempts[capped.lost]?.disposition, 'interrupted');
  assert.equal((await recover(capped.store)).kind, 'cost_stop');
});

test('a retry staged after an interrupted attempt with no reading goes on under the cap', async () => {
  const store = await job(flow({ ...OPEN, cost_usd: 10 }));
  const lost = readyAt(await recover(store), 'a');
  const interrupted = await store.interruptAttempt(lost, {});
  await store.stageDecision('user:retry', { source: positionOf(interrupted), findings: [], iterationDelta: 0, kind: 'retry', to: 'a', rule: { kind: 'provider_reset' } });
  const retried = await recover(store);
  assert.notEqual(readyAt(retried, 'a'), lost);
  assert.deepEqual([checkpointOf(retried).decisions.applied, checkpointOf(retried).usage.claude_usd], [['user:retry'], { total: 0, complete: false }]);
});

test('an older run stopped at usage_incomplete still loads and keeps its stop, after a takeover and with its usage settled complete since; a retry staged at it goes on', async () => {
  const store = await job(flow({ ...OPEN, cost_usd: 10 }));
  const lost = readyAt(await recover(store), 'a');
  const reason = { code: 'usage_incomplete', usage: 'claude_usd' } as const;
  // As the guard of that run staged and applied it: the attempt interrupted without a reading, then its stop.
  const source = positionOf(await store.interruptAttempt(lost, {}));
  await store.stageDecision(`budget:${lost}`, { source, findings: [], iterationDelta: 0, kind: 'needs_human', at: 'a', reason });
  await store.applyDecision(`budget:${lost}`);
  const bytes = await bytesOf(store);
  const taken = new WorkflowCheckpointStore(store.jobDir, JOB, new Redactor({ cwd: WORKTREE, env: {}, secrets: [] }));
  const held = await recover(taken);
  assert.deepEqual([held.kind, (held as { decision: { reason: unknown } }).decision.reason], ['cost_stop', reason]);
  assert.equal(await bytesOf(store), bytes);
  await taken.amend((next) => (Object.assign(next.usage.claude_usd, { total: 1, complete: true }), true));
  assert.equal((await recover(taken)).kind, 'cost_stop');
  await taken.stageDecision('user:retry', { source, findings: [], iterationDelta: 0, kind: 'retry', to: 'a', rule: { kind: 'provider_reset' } });
  assert.notEqual(readyAt(await recover(taken), 'a'), lost);
});

test('a staged decision never dispatches past the budget: a staged retry after an interrupted attempt\'s cost_stop, and a staged move after a completed one\'s, hold as cost_stop with no attempt allocated', async () => {
  const { store: replaced, lost, stopped: guarded } = await interruptedAtCap();
  assert.equal(guarded.kind, 'cost_stop');
  const attempts = Object.keys(checkpointOf(guarded).attempts);
  await replaced.stageDecision('user:retry', { source: positionOf(checkpointOf(guarded)), findings: [], iterationDelta: 0, kind: 'retry', to: 'a', rule: { kind: 'provider_reset' } });
  const { options, calls } = recovery();
  const retried = await recoverWorkflow(replaced, options);
  assert.deepEqual([retried.kind, (retried as { decision: { reason: unknown } }).decision.reason], ['cost_stop', absoluteCost(10, 10)]);
  const checkpoint = checkpointOf(retried);
  assert.deepEqual(checkpoint.decisions.applied, [`budget:${lost}`, 'user:retry', 'budget:after:user:retry']);
  assert.deepEqual([checkpoint.position, Object.keys(checkpoint.attempts)], [{ stepId: 'a', attempt: null }, attempts]);
  assert.deepEqual(calls.sessions, []);
  const bytes = await bytesOf(replaced);
  assert.equal((await recover(replaced)).kind, 'cost_stop');
  assert.equal(await bytesOf(replaced), bytes);
  // A retry staged again at the attempt-less position holds the same way, under its own ID.
  await replaced.stageDecision('user:again', { source: positionOf(checkpoint), findings: [], iterationDelta: 0, kind: 'retry', to: 'a', rule: { kind: 'provider_reset' } });
  const again = await recover(replaced);
  assert.equal(again.kind, 'cost_stop');
  assert.deepEqual(checkpointOf(again).decisions.applied.slice(-2), ['user:again', 'budget:after:user:again']);
  assert.deepEqual(Object.keys(checkpointOf(again).attempts), attempts);

  const over = await job(flow({ ...OPEN, cost_usd: 1 }));
  const attempt = readyAt(await recover(over), 'a');
  await over.completeAttempt({ stepId: 'a', attempt, status: 'pass', findings: [] }, { claude: 1.5 });
  const stopped = await recover(over);
  assert.equal(stopped.kind, 'cost_stop');
  await over.stageDecision('user:move', { source: positionOf(checkpointOf(stopped)), findings: [], iterationDelta: 0, kind: 'advance', to: 'b', rule: { kind: 'sequential' } });
  const moved = await recover(over);
  assert.deepEqual([moved.kind, (moved as { decision: { at: string; reason: unknown } }).decision.at, (moved as { decision: { reason: unknown } }).decision.reason], ['cost_stop', 'b', absoluteCost(1.5, 1)]);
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
  assert.deepEqual([woken.kind, (woken as { decision: { reason: unknown } }).decision.reason], ['cost_stop', absoluteCost(2, 1)]);
  assert.deepEqual(checkpointOf(woken).decisions.applied, [`reset:${auto.attempt}`]);

  const manual = await limited('manual', reset, { ...OPEN, cost_usd: 1 }, 2);
  const held = await recover(manual.store, { now: reset });
  assert.equal(held.kind, 'human_stop');
  const released = await recover(manual.store, { now: reset, manualReset: positionOf(checkpointOf(held)) });
  assert.deepEqual([released.kind, (released as { decision: { reason: unknown } }).decision.reason], ['cost_stop', absoluteCost(2, 1)]);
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

// The review round's own cut: its number is in its edge's counter before its children complete
// (src/execution/workflow-dispatch-steps.ts), so the finished round, evaluated again, goes by it and not
// by what an earlier round left there.
test('a review round whose children all completed before a cut, evaluated again: with its edge\'s counter at the cap SF_MAX_ITERATIONS the run stops, with 0 it goes back to the Fix', async () => {
  const review = { ...grouped(), transitions: [{ id: 'review_fix', from: { node: 'grp', status: 'findings' as const }, to: 'a', cap: { setting: 'SF_MAX_ITERATIONS' as const } }, { id: 'numbered', from: { node: 'grp', status: 'fail' as const }, to: 'a', cap: 3 }] };
  for (const [before, uses] of [[0, 2], [2, 0]] as const) {
    const store = await job(review, { SF_MAX_ITERATIONS: 2 });
    const a = readyAt(await recover(store), 'a');
    await store.completeAttempt({ stepId: 'a', attempt: a, status: 'pass', findings: [] }, {});
    const group = readyAt(await recover(store), 'grp');
    const begun = await store.beginJoin({ groupId: 'grp', groupAttempt: group, childIds: ['c1', 'c2'] }, '2026-12-12T12:00:01.000Z', () => ['claude']);
    const { c1, c2 } = begun.joins![group]!.childAttempts as { c1: string; c2: string };
    // What the last round left, then this round's number, as its gate writes it.
    await store.amend((next) => (next.counters.edgeUses = { 0: before, 1: 1 }, true));
    await store.amend((next) => (next.counters.edgeUses = stalledUses(review, 'grp', next.counters.edgeUses, uses), true));
    await store.completeChild(group, { stepId: 'c1', attempt: c1, status: 'findings', findings: [{ severity: 'major', path: 'a.txt', line: null, text: 'Wrong.', source: 'claude' }] }, [], {});
    await store.completeChild(group, { stepId: 'c2', attempt: c2, status: 'pass', findings: [] }, [], {});
    const outcome = await recover(store);
    const { counters, decisions } = checkpointOf(outcome);
    if (uses === 0) {
      readyAt(outcome, 'a');
      assert.deepEqual([decisions.last!.id, decisions.last!.decision.kind, counters], [`join:${group}`, 'back', { iterations: 1, edgeUses: { 0: 1, 1: 1 } }]);
    } else {
      assert.deepEqual([decisions.last!.id, (decisions.last!.decision as { reason?: unknown }).reason, counters], [`join:${group}`, { code: 'edge_cap', edgeId: 'review_fix', edgeIndex: 0, cap: 2 }, { iterations: 0, edgeUses: { 0: 2, 1: 1 } }]);
      const bytes = await bytesOf(store);
      assert.deepEqual([(await recover(store)).kind, await bytesOf(store)], [outcome.kind, bytes], 'the stop holds');
    }
  }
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

test('a delivery step that did not complete, alone or as a group\'s child, owned elsewhere or not, is never retried: marked interrupted once, the run left where it is', async () => {
  for (const ownedElsewhere of [false, true]) {
    const store = await job(grouped());
    const a = readyAt(await recover(store), 'a');
    const outcome = await recover(store, { isDelivery: (stepId) => stepId === 'a', ownedElsewhere, interruptedUsage: { attempt: a, usage: { claude: 0.5 } } });
    assert.deepEqual([outcome.kind, (outcome as { stepId: string }).stepId, (outcome as { attempt: string }).attempt], ['delivery_interrupted', 'a', a]);
    const marked = checkpointOf(outcome);
    assert.deepEqual([marked.attempts[a]!.disposition, marked.superseded, marked.usage.claude_usd.total, Object.keys(marked.attempts).length], ['interrupted', undefined, 0.5, 1]);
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
  assert.deepEqual([after.attempts[c2]!.disposition, after.attempts[group]!.disposition, after.joins![group]!.childAttempts.c2, after.superseded], ['interrupted', 'active', c2, undefined]);
});

// The budget fuse (src/workflow-budget.ts, src/workflow-checkpoint-budget.ts): a fuse whose Claude
// median is 1 USD (warning 2, stop 3) and whose Codex cohort is sparse.
const COVERAGE = { unpointed_runs: 0, undated_landings: 0, truncated: 0, unreadable: 0, events_skipped: 0, scan_incomplete: false };
const FUSE: FrozenBudgetFuse = {
  window_start: '2026-09-13T09:00:00.000Z', window_end: JOB.created_at, coverage: COVERAGE,
  providers: { claude: { median: 1, warning: 2, stop: 3, reason: null, measured: 5 }, codex: { median: null, warning: null, stop: null, reason: 'insufficient_samples', measured: 1 } },
};
const FUSED_JOB = { ...JOB, engine: 'workflow' as const, iteration: 2 };

// An opted-in job's snapshot bytes: the workflow's limits with calibrated_budget on, and the fuse
// unless null; held by this process as its runner. warnings: what the store's publication hook got.
// log: the job store whose folder of the job is used and whose event log gets each warning.
async function fusedJob(workflow: EffectiveWorkflow, fuse: FrozenBudgetFuse | null = FUSE, log?: JobStore): Promise<{ store: WorkflowCheckpointStore; dir: string; warnings: BudgetWarning[] }> {
  jobs += 1;
  const dir = log?.dir(FUSED_JOB.workspace, FUSED_JOB.ticket) ?? join(root, `job-${jobs}`);
  const opted = { ...workflow, limits: { ...workflow.limits, calibrated_budget: true } };
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: opted.id, workflow: opted, required_check_ids: [], floor_gaps: [], command_fingerprints: {}, ...(fuse === null ? {} : { budget_fuse: fuse }) };
  await writeWorkflowSnapshot(dir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
  const taken = await tryLock(lockPath(dir));
  assert.ok('held' in taken);
  locks.push(taken.held);
  const warnings: BudgetWarning[] = [];
  const store = new WorkflowCheckpointStore(dir, FUSED_JOB, new Redactor({ cwd: WORKTREE, env: {}, secrets: [] }), async (warning) => {
    warnings.push(warning);
    await (log === undefined ? undefined : publishBudgetWarning(log, FUSED_JOB, warning, { modeOf: async () => 'off' }));
  });
  if (fuse !== null) {
    await store.initialize({ stepId: workflow.flow.children[0]!.id, attempt: null, iterations: 0, edgeUses: {} }, { facts: {}, results: {}, usage: ZERO, now: NOW, edgeCapSettings: {} });
  }
  return { store, dir, warnings };
}

const calibratedCost = (total: number): unknown => ({ code: 'cost_cap', usage: 'claude_usd', provider: 'claude', measured_total: total, effective_cap: 3, source: 'calibrated' });

test('budget fuse: the first settlement that reaches the calibrated 2× commits the warning once (an overshoot), published once; the next dispatch past 3× stops, also after a takeover', async () => {
  const { store, dir, warnings } = await fusedJob(flow());
  const a = readyAt(await recover(store), 'a');
  const warned = await store.completeAttempt({ stepId: 'a', attempt: a, status: 'pass', findings: [] }, { claude: 2.5 });
  const expected: BudgetWarning = { event_id: budgetEventId('app', 'R-1', JOB.created_at, 'budget_warning'), ts: warned.budget_warning!.ts, iteration: 2, provider: 'claude', amount: 2.5, unit: 'usd', warning: 2 };
  assert.deepEqual([warned.budget_warning, warnings], [expected, [expected]]);
  // Under 3×: b dispatches; its settlement past 3× keeps the first warning and publishes nothing more.
  const b = readyAt(await recover(store), 'b');
  const over = await store.completeAttempt({ stepId: 'b', attempt: b, status: 'pass', findings: [] }, { claude: 0.5 });
  assert.deepEqual([over.budget_warning, warnings.length, over.usage.claude_usd.total], [expected, 1, 3]);
  // A takeover (a new store of the folder) reads the same frozen caps: the stop at exactly 3×, calibrated.
  const taken = await recover(new WorkflowCheckpointStore(dir, FUSED_JOB, new Redactor({ cwd: WORKTREE, env: {}, secrets: [] })));
  assert.deepEqual([taken.kind, (taken as { decision: { reason: unknown } }).decision.reason], ['cost_stop', calibratedCost(3)]);
});

// The fuse with a usable Codex cohort of median 100 tokens: warning only as a claim freezes it now,
// or with the stop an older claim froze.
const codexFuse = (stop: number | null): FrozenBudgetFuse => ({ ...FUSE, providers: { ...FUSE.providers, codex: { median: 100, warning: 200, stop, reason: null, measured: 5 } } });

// Three Codex steps, c1 to c3, under the given absolute caps; every attempt is expected to report Codex usage.
function codexFlow(limits: Limits = OPEN): EffectiveWorkflow {
  const children = ['c1', 'c2', 'c3'].map((id) => ({ id, executor: 'codex', action: 'gate' }));
  return buildWorkflow('mini', JSON.stringify({ schema_version: 1, id: 'mini', bindings: BINDINGS, limits, flow: { id: 'root', kind: 'sequential', children } })).workflow;
}
const CODEX = { usageKeys: () => ['codex' as const] };
const codexCost = (total: number, cap: number, source: 'absolute' | 'calibrated'): unknown => ({ code: 'cost_cap', usage: 'codex_tokens', provider: 'codex', measured_total: total, effective_cap: cap, source });
const stopOf = (outcome: RecoveryOutcome): unknown => {
  assert.equal(outcome.kind, 'cost_stop', JSON.stringify(outcome));
  return (outcome as { decision: { reason: unknown } }).decision.reason;
};

test('budget fuse: Codex usage past 3× its median on a warning-only snapshot admits the next step; the Stream shows one warning through later settlements and a pickup', async () => {
  const log = new JobStore(join(root, 'warning-only'));
  const { store, dir, warnings } = await fusedJob(codexFlow(), codexFuse(null), log);
  const stream = async (): Promise<string[]> => {
    const lines = (await readFile(log.eventsPath('app', 'R-1'), 'utf8')).trim().split('\n');
    // One line in the log too: the Stream's own deduplication by event ID must not be what hides a second.
    assert.equal(lines.length, 1);
    const context = streamContext(log, 'app', 'R-1');
    const entries = await Promise.all(lines.map((line, index) => lineEntries(line, index, context)));
    return entries.flat().map((entry) => (entry as { text: string }).text);
  };
  const shown = ['Budget warning: Codex reached 2× typical cost (350 tokens of 200)'];
  const c1 = readyAt(await recover(store, CODEX), 'c1');
  await store.completeAttempt({ stepId: 'c1', attempt: c1, status: 'pass', findings: [] }, { codex: 350 });
  assert.deepEqual(await stream(), shown);
  const c2 = readyAt(await recover(store, CODEX), 'c2');
  const later = await store.completeAttempt({ stepId: 'c2', attempt: c2, status: 'pass', findings: [] }, { codex: 400 });
  assert.deepEqual([later.usage.codex_tokens, later.budget_warning?.amount, warnings.length], [{ total: 750, complete: true }, 350, 1]);
  assert.deepEqual(await stream(), shown);
  // A pickup (a new store of the folder, the notes replayed): the next step still, no second warning.
  const ports = { store: { jobs: log }, settings: { config: { stateDir: root } } } as unknown as WorkflowPorts;
  await replayBudgetNotes(ports, { ...FUSED_JOB, worktree: null } as unknown as Job);
  readyAt(await recover(new WorkflowCheckpointStore(dir, FUSED_JOB, new Redactor({ cwd: WORKTREE, env: {}, secrets: [] })), CODEX), 'c3');
  assert.deepEqual(await stream(), shown);
});

test('budget fuse: an absolute Codex cap stops at its value; incomplete Codex usage below it, or without a cap, is recorded and the next step admitted; an older snapshot\'s Codex stop holds', async () => {
  const settled = async (limits: Limits, stop: number | null, usage: { codex?: number }): Promise<RecoveryOutcome> => {
    const { store } = await fusedJob(codexFlow(limits), codexFuse(stop));
    const c1 = readyAt(await recover(store, CODEX), 'c1');
    await store.completeAttempt({ stepId: 'c1', attempt: c1, status: 'pass', findings: [] }, usage);
    return recover(store, CODEX);
  };
  const capped = { ...OPEN, codex_tokens: 1000 };
  readyAt(await settled(capped, null, { codex: 999 }), 'c2');
  assert.deepEqual(stopOf(await settled(capped, null, { codex: 1000 })), codexCost(1000, 1000, 'absolute'));
  for (const [limits, stop] of [[capped, null], [OPEN, null], [OPEN, 300]] as const) {
    const unknown = await settled(limits, stop, {});
    readyAt(unknown, 'c2');
    assert.deepEqual(checkpointOf(unknown).usage.codex_tokens, { total: 0, complete: false });
  }
  readyAt(await settled(OPEN, 300, { codex: 299 }), 'c2');
  assert.deepEqual(stopOf(await settled(OPEN, 300, { codex: 300 })), codexCost(300, 300, 'calibrated'));
});

test('budget fuse: the final admission refuses a new attempt past the cap under the checkpoint\'s ownership, nothing written; an interrupted attempt is settled once, then its retry stops', async () => {
  const { store } = await fusedJob(flow());
  const a = readyAt(await recover(store), 'a');
  const done = await store.completeAttempt({ stepId: 'a', attempt: a, status: 'pass', findings: [] }, { claude: 3.25 });
  await store.stageDecision(`result:${a}`, { source: positionOf(done), findings: [], iterationDelta: 0, kind: 'advance', to: 'b', rule: { kind: 'sequential' } });
  const moved = await store.applyDecision(`result:${a}`);
  const before = await bytesOf(store);
  await assert.rejects(store.beginAttempt(positionOf(moved), '2026-12-12T12:00:05.000Z', ['claude']), (error: unknown) => error instanceof BudgetRefusal && error.code === 'workflow_cost_cap'
    && JSON.stringify(error.reason) === JSON.stringify(calibratedCost(3.25)));
  assert.equal(await bytesOf(store), before);
  // The recovery applies the same stop at the position (budget:after:<decision>).
  const stopped = await recover(store);
  assert.deepEqual([stopped.kind, (stopped as { decision: { reason: unknown } }).decision.reason, checkpointOf(stopped).decisions.applied.at(-1)], ['cost_stop', calibratedCost(3.25), `budget:after:result:${a}`]);

  // An active attempt interrupted with its usage: settled once, then its retry passes the guard and stops.
  const second = await fusedJob(flow());
  const active = readyAt(await recover(second.store), 'a');
  const woken = await recover(second.store, { interruptedUsage: { attempt: active, usage: { claude: 3 } } });
  assert.deepEqual([woken.kind, (woken as { decision: { reason: unknown } }).decision.reason], ['cost_stop', calibratedCost(3)]);
  assert.deepEqual([checkpointOf(woken).attempts[active]!.disposition, checkpointOf(woken).usage.claude_usd.total], ['interrupted', 3]);
  assert.equal((await recover(second.store, { interruptedUsage: { attempt: active, usage: { claude: 3 } } })).kind, 'cost_stop');
  assert.equal((await second.store.load())!.usage.claude_usd.total, 3);
});

test('budget fuse: a join\'s interrupted child is settled before its replacement, which the calibrated cap holds; one interrupted without a reading is replaced under the cap; incomplete usage under an enabled cap admits the next step', async () => {
  const { store } = await fusedJob(grouped());
  const a = readyAt(await recover(store), 'a');
  await store.completeAttempt({ stepId: 'a', attempt: a, status: 'pass', findings: [] }, { claude: 1 });
  const group = readyAt(await recover(store), 'grp');
  const begun = await store.beginJoin({ groupId: 'grp', groupAttempt: group, childIds: ['c1', 'c2'] }, '2026-12-12T12:00:01.000Z', (id) => (id === 'c2' ? ['codex'] : ['claude']));
  const { c1, c2 } = begun.joins![group]!.childAttempts as { c1: string; c2: string };
  const replayed = await recover(store, { interruptedUsage: { attempt: c1, usage: { claude: 2.5 } } });
  assert.deepEqual([replayed.kind, (replayed as { decision: { reason: unknown } }).decision.reason], ['cost_stop', calibratedCost(3.5)]);
  const checkpoint = checkpointOf(replayed);
  assert.deepEqual([checkpoint.attempts[c1]!.disposition, checkpoint.joins![group]!.childAttempts.c1, checkpoint.attempts[c2]!.disposition], ['interrupted', c1, 'active']);
  assert.ok(checkpoint.decisions.applied.includes(`budget:${c1}`));

  // The same child interrupted without a reading: the total incomplete below the cap, both children replaced.
  const silent = await fusedJob(grouped());
  const before = readyAt(await recover(silent.store), 'a');
  await silent.store.completeAttempt({ stepId: 'a', attempt: before, status: 'pass', findings: [] }, { claude: 1 });
  const grp = readyAt(await recover(silent.store), 'grp');
  const children = (await silent.store.beginJoin({ groupId: 'grp', groupAttempt: grp, childIds: ['c1', 'c2'] }, '2026-12-12T12:00:01.000Z', (id) => (id === 'c2' ? ['codex'] : ['claude']))).joins![grp]!.childAttempts;
  const replaced = await recover(silent.store);
  assert.equal(replaced.kind, 'children');
  const current = checkpointOf(replaced);
  assert.deepEqual([current.usage.claude_usd, current.attempts[children.c1!]!.disposition], [{ total: 1, complete: false }, 'interrupted']);
  assert.notEqual(current.joins![grp]!.childAttempts.c1, children.c1);

  // A Claude attempt that reported nothing under the enabled calibrated cap: the next step is admitted, the total incomplete.
  const unknown = await fusedJob(flow());
  const first = readyAt(await recover(unknown.store), 'a');
  await unknown.store.completeAttempt({ stepId: 'a', attempt: first, status: 'pass', findings: [] }, {});
  const incomplete = await recover(unknown.store);
  readyAt(incomplete, 'b');
  assert.deepEqual(checkpointOf(incomplete).usage.claude_usd, { total: 0, complete: false });
});

test('budget fuse: the snapshot\'s fuse is digested and verified after the raw digest, against the switch and the job\'s frozen engine; the checkpoint keeps legacy cost stops and refuses incoherent ones', async () => {
  const fused = await fusedJob(flow());
  // The budget fuse reads with engine: workflow or no filter. The classic filter rejects it.
  assert.deepEqual((await readVerifiedSnapshot(fused.dir, 'workflow'))!.payload.budget_fuse, FUSE);
  await assert.rejects(readVerifiedSnapshot(fused.dir, 'classic'), { code: 'snapshot_malformed' });
  assert.deepEqual((await readVerifiedSnapshot(fused.dir))!.payload.budget_fuse, FUSE);
  // An opted-in snapshot without a fuse blocks pickup.
  const missing = await fusedJob(flow(), null);
  await assert.rejects(readVerifiedSnapshot(missing.dir, 'workflow'), { code: 'snapshot_malformed' });
  await assert.rejects(new WorkflowCheckpointStore(missing.dir, FUSED_JOB, new Redactor({ cwd: WORKTREE, env: {}, secrets: [] })).load(), { code: 'snapshot_malformed' });
  // A valid unavailable block is read; an invalid one, or one beside the switch off, is malformed.
  const write = async (dir: string, workflow: EffectiveWorkflow, fuse: unknown): Promise<void> => {
    const payload = { schema_version: 1, template_id: workflow.id, workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {}, budget_fuse: fuse } as unknown as WorkflowSnapshotV1;
    await writeWorkflowSnapshot(dir, Buffer.from(JSON.stringify({ digest: workflowSnapshotDigest(payload), payload })));
  };
  const opted = { ...flow(), limits: { ...flow().limits, calibrated_budget: true } };
  const unavailable = { ...FUSE, coverage: null, providers: { claude: { median: null, warning: null, stop: null, reason: 'missing_points', measured: 0 }, codex: { median: null, warning: null, stop: null, reason: 'missing_points', measured: 0 } } };
  await write(missing.dir, opted, unavailable);
  assert.deepEqual((await readVerifiedSnapshot(missing.dir, 'workflow'))!.payload.budget_fuse, unavailable);
  // A usable Codex entry: warning only, or with an older claim's 3× stop, read back as frozen.
  for (const stop of [null, 300]) {
    await write(missing.dir, opted, codexFuse(stop));
    assert.deepEqual((await readVerifiedSnapshot(missing.dir, 'workflow'))!.payload.budget_fuse, codexFuse(stop));
  }
  for (const [workflow, fuse] of [
    [opted, codexFuse(250)], [opted, codexFuse(0)],
    [opted, { ...unavailable, coverage: COVERAGE }], [opted, { ...FUSE, providers: { ...FUSE.providers, claude: { ...FUSE.providers.claude, stop: null } } }],
    [opted, { ...FUSE, providers: { ...FUSE.providers, codex: { ...FUSE.providers.codex, measured: -1 } } }], [opted, { ...FUSE, window_start: 'yesterday' }], [flow(), FUSE],
    // Against the calibration's invariants: too few runs, thresholds not 2× and 3× the median (above: a Codex stop neither null nor 3×, a Claude stop of null), a sparse cohort with enough runs or a median, an unusable one with a nonzero median.
    [opted, { ...FUSE, providers: { ...FUSE.providers, claude: { median: 1, warning: 0, stop: 100, reason: null, measured: 0 } } }],
    [opted, { ...FUSE, providers: { ...FUSE.providers, claude: { median: 1, warning: 2, stop: 3, reason: null, measured: 4 } } }],
    [opted, { ...FUSE, providers: { ...FUSE.providers, claude: { median: 1, warning: 2.5, stop: 3, reason: null, measured: 5 } } }],
    [opted, { ...FUSE, providers: { ...FUSE.providers, codex: { median: null, warning: null, stop: null, reason: 'insufficient_samples', measured: 5 } } }],
    [opted, { ...FUSE, providers: { ...FUSE.providers, codex: { median: 3, warning: null, stop: null, reason: 'insufficient_samples', measured: 2 } } }],
    [opted, { ...FUSE, providers: { ...FUSE.providers, codex: { median: 3, warning: null, stop: null, reason: 'unusable_median', measured: 6 } } }],
  ] as const) {
    await write(missing.dir, workflow, fuse);
    await assert.rejects(readVerifiedSnapshot(missing.dir), { code: 'snapshot_malformed' }, JSON.stringify(fuse));
  }
  // A legacy snapshot verifies by its raw digest and defaults to no budget fuse.
  const { calibrated_budget: _off, ...older } = flow().limits;
  const legacyPayload = { schema_version: 1, template_id: 'mini', workflow: { ...flow(), limits: older }, required_check_ids: [], floor_gaps: [], command_fingerprints: {} } as unknown as WorkflowSnapshotV1;
  await writeWorkflowSnapshot(missing.dir, Buffer.from(JSON.stringify({ digest: workflowSnapshotDigest(legacyPayload), payload: legacyPayload })));
  for (const engine of ['workflow', 'classic'] as const) {
    const read = (await readVerifiedSnapshot(missing.dir, engine))!;
    assert.deepEqual([read.payload.workflow.limits.calibrated_budget, read.payload.budget_fuse], [false, undefined]);
  }

  // The checkpoint: a legacy cost stop (its usage alone) reads back; an enriched one under its cap or of the other provider is malformed.
  const { store } = await fusedJob(flow());
  const a = readyAt(await recover(store), 'a');
  await store.completeAttempt({ stepId: 'a', attempt: a, status: 'pass', findings: [] }, { claude: 3 });
  await recover(store);
  const path = join(store.jobDir, CHECKPOINT_FILE);
  const saved = JSON.parse(await readFile(path, 'utf8')) as WorkflowCheckpointV1;
  const withReason = (reason: unknown): string => JSON.stringify({ ...saved, decisions: { ...saved.decisions, last: { ...saved.decisions.last!, decision: { ...saved.decisions.last!.decision, reason } } } });
  await writeFile(path, withReason({ code: 'cost_cap', usage: 'claude_usd' }));
  assert.deepEqual((await store.load())!.decisions.last!.decision, { ...saved.decisions.last!.decision, reason: { code: 'cost_cap', usage: 'claude_usd' } });
  for (const reason of [{ ...(calibratedCost(3) as object), measured_total: 2 }, { ...(calibratedCost(3) as object), provider: 'codex' }, { ...(calibratedCost(3) as object), source: 'guess' }]) {
    await writeFile(path, withReason(reason));
    await assert.rejects(store.load(), { code: 'checkpoint_malformed' }, JSON.stringify(reason));
  }
  // A warning of another run is malformed.
  await writeFile(path, JSON.stringify({ ...saved, budget_warning: { event_id: 'f'.repeat(64), ts: JOB.created_at, iteration: 0, provider: 'claude', amount: 3, unit: 'usd', warning: 2 } }));
  await assert.rejects(store.load(), { code: 'checkpoint_malformed' });
});

test('budget fuse: a sibling\'s settlement and a child\'s replacement race under the checkpoint\'s ownership: settled first, the replacement is refused (the old child still settled once); replaced first, the settlement still counts once', async () => {
  // Both orders of the same two changes, started together.
  for (const settledFirst of [true, false]) {
    const { store, warnings } = await fusedJob(grouped());
    const a = readyAt(await recover(store), 'a');
    await store.completeAttempt({ stepId: 'a', attempt: a, status: 'pass', findings: [] }, { claude: 1 });
    const group = readyAt(await recover(store), 'grp');
    const begun = await store.beginJoin({ groupId: 'grp', groupAttempt: group, childIds: ['c1', 'c2'] }, '2026-12-12T12:00:01.000Z', (id) => (id === 'c2' ? ['codex'] : ['claude']));
    const { c1, c2 } = begun.joins![group]!.childAttempts as { c1: string; c2: string };
    const settle = (): Promise<WorkflowCheckpointV1> => store.completeChild(group, { stepId: 'c1', attempt: c1, status: 'pass', findings: [] }, [], { claude: 2.5 });
    const replace = (): Promise<WorkflowCheckpointV1> => store.replaceChild(group, 'c2', '2026-12-12T12:00:02.000Z', { codex: 10 }, ['codex']);
    const [settled, replaced] = settledFirst
      ? await Promise.allSettled([settle(), replace()])
      : await Promise.allSettled([replace(), settle()]).then(([one, two]) => [two, one] as const);
    const after = (await store.load())!;
    assert.equal(settled.status, 'fulfilled');
    // The old child's interruption is its own change: its usage settled once whatever the admission said.
    assert.deepEqual([after.attempts[c2]!.disposition, after.usage.codex_tokens.total], ['interrupted', 10]);
    if (replaced.status === 'rejected') {
      // Refused (always when c1 settled first): nothing more written, the old child still the join's.
      assert.ok(replaced.reason instanceof BudgetRefusal && replaced.reason.code === 'workflow_cost_cap');
      assert.equal(after.joins![group]!.childAttempts.c2, c2);
    } else {
      assert.ok(!settledFirst);
      assert.notEqual(after.joins![group]!.childAttempts.c2, c2);
    }
    assert.ok(!settledFirst || replaced.status === 'rejected');
    // Either way c1's 2.5 counted once and the overshoot past 2× warned once.
    assert.deepEqual([after.usage.claude_usd.total, after.budget_warning?.amount, warnings.length], [3.5, 3.5, 1]);
  }
});

test('budget fuse: a wake is denied by the calibrated cap: an auto reset over 3× and a manual release over it stop as cost_stop at the frozen cap', async () => {
  const reset = NOW + 1_000;
  const failed = async (policy: ProviderLimit['policy']): Promise<{ store: WorkflowCheckpointStore; attempt: string }> => {
    const { store } = await fusedJob(flow());
    const attempt = readyAt(await recover(store), 'a');
    await store.completeAttempt({ stepId: 'a', attempt, status: 'fail', findings: [] }, { claude: 3.5 }, { providerLimit: { provider: 'claude', resets_at: new Date(reset).toISOString(), policy } });
    return { store, attempt };
  };
  const auto = await failed('auto');
  assert.equal((await recover(auto.store)).kind, 'waiting');
  const woken = await recover(auto.store, { now: reset });
  assert.deepEqual([woken.kind, (woken as { decision: { reason: unknown } }).decision.reason, checkpointOf(woken).decisions.applied], ['cost_stop', calibratedCost(3.5), [`reset:${auto.attempt}`]]);
  const manual = await failed('manual');
  const held = await recover(manual.store, { now: reset });
  assert.equal(held.kind, 'human_stop');
  const released = await recover(manual.store, { now: reset, manualReset: positionOf(checkpointOf(held)) });
  assert.deepEqual([released.kind, (released as { decision: { reason: unknown } }).decision.reason], ['cost_stop', calibratedCost(3.5)]);
});

test('budget fuse: a stock launch is admitted under the checkpoint\'s ownership and recorded on its attempt; past a cap it is refused, its attempt settled once as a proven zero; data the recovery has to judge is left to it', async () => {
  const { store, dir } = await fusedJob(grouped());
  const job = { ...FUSED_JOB, worktree: null } as unknown as Job;
  const ports = { store: { jobs: { dir: () => dir } as unknown as JobStore } };
  const a = readyAt(await recover(store), 'a');
  let launched = 0;
  assert.equal(await stockLaunch(ports, job, 'think', async () => (launched += 1)), 1);
  assert.equal(typeof (await store.load())!.attempts[a]!.admitted_at, 'string');
  await store.completeAttempt({ stepId: 'a', attempt: a, status: 'pass', findings: [] }, { claude: 1 });
  const group = readyAt(await recover(store), 'grp');
  const begun = await store.beginJoin({ groupId: 'grp', groupAttempt: group, childIds: ['c1', 'c2'] }, '2026-12-12T12:00:01.000Z', (id) => (id === 'c2' ? ['codex'] : ['claude']));
  const { c1, c2 } = begun.joins![group]!.childAttempts as { c1: string; c2: string };
  // The Claude sibling settles past 3× before the gate (c2) launches: the gate's launch is refused.
  await store.completeChild(group, { stepId: 'c1', attempt: c1, status: 'pass', findings: [] }, [], { claude: 2.5 });
  await assert.rejects(stockLaunch(ports, job, 'gate', async () => (launched += 1)), (error: unknown) => error instanceof BudgetRefusal && error.code === 'workflow_cost_cap'
    && error.key === c2 && JSON.stringify(error.reason) === JSON.stringify(calibratedCost(3.5)));
  const after = (await store.load())!;
  assert.deepEqual([launched, after.attempts[c2]!.disposition, after.attempts[c2]!.admitted_at, after.usage.codex_tokens], [1, 'interrupted', undefined, { total: 0, complete: true }]);
  // Refused again: nothing more to settle, and still refused.
  const before = await bytesOf(store);
  await assert.rejects(admitStockLaunch(ports, job, 'gate'), BudgetRefusal);
  assert.equal(await bytesOf(store), before);
  // A job whose data the recovery refuses (another run's created_at) is left to it.
  await admitStockLaunch(ports, { ...job, created_at: '2026-12-12T09:30:00.000Z' } as Job, 'gate');
});
