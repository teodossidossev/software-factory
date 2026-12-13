// A workflow job's decision request from its stop to its continuation
// (src/execution/workflow-decisions.ts) on Core's ports, with fixture bindings: an evaluator-counted
// cap bound to cap_reached stages exactly one durable request offering Stop alone and one
// decision_requested event before the job's state changes; every other stop is deferred and keeps
// its native stop, as do classic (a rollback), unbound and unproved stops. The trusted user alone
// resolves, only at the stop; Stop aborts once, a repeat is a receipt; a deferred answer is refused
// before any write. The fixture proof of the deferred categories, the declared Settle and Rerun
// (below the engine's entry points), the pickup's holds and the pending-decision refusal of every
// job mutation across the transports.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { COMMANDS, type Serve } from '../src/commands.js';
import type { Config } from '../src/config.js';
import type { DashboardActions } from '../src/dashboard.js';
import { POST_ROUTES } from '../src/dashboard-routes.js';
import { FactoryError } from '../src/errors.js';
import { Execution } from '../src/execution.js';
import { Core } from '../src/execution/core.js';
import {
  acceptWaivedIds, DECISION_REQUESTED, decisionRequestFor, evidenceFor, gateItemId, holdDecisionLock, issueDecisionAuthority, listDecisions, requestHold, resolveDecision, restoreDecisionHold,
} from '../src/execution/workflow-decisions.js';
import { checkpointStore, pinClassic, servePickup, WorkflowRecovery, type WorkflowPorts } from '../src/execution/workflow-dispatch-recovery.js';
import { questionResult, recordImplementerResult } from '../src/implementer-results.js';
import { dismissShownComments } from '../src/last-review-choices.js';
import { removeSuggestion, storeSuggestion } from '../src/planner.js';
import type { GateRecord, Job } from '../src/jobs.js';
import type { LedgerEntry } from '../src/ledger.js';
import { type HeldLock, tryLock } from '../src/pid-lock.js';
import { Redactor } from '../src/redact.js';
import type { Workspace } from '../src/registry.js';
import { canonicalResultPath, commandClassic, recordDeliveryResult, writeResultAt } from '../src/review-result-store.js';
import { attemptId, commandResult, deliveryResult, metricsOf, simplifyResult, verdictResult } from '../src/review-results.js';
import { lockPath } from '../src/runner.js';
import type { BoundResultRef, WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { offersFor } from '../src/workflow-decision-policy.js';
import type { DecisionBinding } from '../src/workflow-schema.js';
import { type DecisionCause, requestId, type WorkflowDecisionRequestV1 } from '../src/workflow-decision-records.js';
import type { WorkflowDecision } from '../src/workflow-evaluator.js';
import { canonicalSha256, workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { buildWorkflow } from '../src/workflow.js';

const roots: string[] = [];
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

const BINDINGS = {
  caps: { category_handler: 'cap_reached', mode: 'human', rule_version: 'v1', actions: { stop: 'stop', accept: 'accept' } },
  simplify: { category_handler: 'simplify_offered', mode: 'human', rule_version: 'v1', actions: { skip: 'skip', simplify: 'simplify' } },
  disputes: { category_handler: 'reviewer_dispute', mode: 'human', rule_version: 'v1', actions: { settle_findings: 'settle_findings', rerun_review: 'rerun_review' } },
  infra: { category_handler: 'infrastructure_error', mode: 'human', rule_version: 'v1', actions: { retry: 'retry', stop: 'stop' } },
};
const STARTED = '2026-12-12T10:00:00.000Z';
const SUGGESTION = { path: 'src/a.ts', what: 'w', why: 'y', saves_lines: 3, ledger_ids: [] };
const WAITING = 'Waiting for a decision: sf decision list app T-1';
const PENDING = 'A decision is pending: sf decision list app T-1';

type World = { core: Core; job: Job; dir: string; root: string; config: Config; ports: WorkflowPorts };

// A workflow job awaiting review on Core's ports (the engine its claim froze), its snapshot frozen
// with the decision bindings given and its checkpoint at step a.
async function world(decisions: Record<string, unknown> | null = BINDINGS, extra: Record<string, unknown> = {}): Promise<World> {
  const root = await mkdtemp(join(tmpdir(), 'sf-decision-flow-'));
  roots.push(root);
  const config = { stateDir: root, worktreeRoot: join(root, 'worktrees'), checkAfterStartMin: 15, checkAfterFixMin: 5, review: true, gate: { on: true }, maxIterations: 3, gateMaxRounds: 5 } as Config;
  const resolve = async (): Promise<Workspace> => {
    throw new Error('not resolved here');
  };
  const core = new Core(config, resolve, () => undefined, '', {});
  const job = {
    workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null,
    prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, state: 'awaiting_review', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
    created_at: STARTED, updated_at: STARTED, mr: null, engine: 'workflow',
  } as unknown as Job;
  await core.jobs.write(job);
  const dir = core.jobs.dir('app', 'T-1');
  const template = {
    schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { think: { executor: 'claude', handler: 'think' } }, ...(decisions === null ? {} : { decisions }) },
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'a', executor: 'claude', action: 'think' }] }, ...extra,
  };
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow: buildWorkflow('mini', JSON.stringify(template)).workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
  await writeWorkflowSnapshot(dir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
  const ports = { store: core, locks: core, settings: core };
  await asRunner(dir, async () => {
    const store = await checkpointStore(ports, job);
    await store.initialize({ stepId: 'a', attempt: null, iterations: 2, edgeUses: {} }, { facts: {}, results: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, now: 0, edgeCapSettings: {} });
  });
  return { core, job, dir, root, config, ports };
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

type ProofStep = 'claude_review' | 'clean_review' | 'simplify' | 'tests' | 'commit' | 'implementer';

// A unified result of the step written as its adapter writes it (a review with findings, the
// simplification's offer, an unavailable test run, a passing commit): its bound reference.
async function resultOf(current: World, step: ProofStep, attempt = attemptId(STARTED)): Promise<BoundResultRef> {
  const scrub = new Redactor({ cwd: '/work/app', env: {}, secrets: [] });
  const iterationDir = current.core.jobs.iterationDir('app', 'T-1', 1);
  await mkdir(iterationDir, { recursive: true });
  const metrics = metricsOf({ startedAt: STARTED, endedAt: STARTED, costUsd: 0.1, role: 'joint' }, scrub);
  if (step === 'implementer') {
    const written = await recordImplementerResult(current.dir, questionResult(attempt, 1, STARTED, null));
    return { attempt, path: written.path, step, iteration: 1, sha256: written.sha256 };
  }
  if (step === 'clean_review') {
    await writeResultAt(join(iterationDir, 'review.json'), verdictResult('claude_review', 1, { items: [] } as never, 'claude', metrics, scrub, attempt));
    const path = canonicalResultPath('claude_review', 1, attempt)!;
    return { attempt, path, step: 'claude_review', iteration: 1, sha256: createHash('sha256').update(await readFile(join(current.dir, path))).digest('hex') };
  }
  if (step === 'commit') {
    const written = (await recordDeliveryResult(current.dir, deliveryResult('commit', 1, { status: 'pass', reason: null }, { startedAt: STARTED, endedAt: STARTED }, attempt)))!;
    return { ...written, step, iteration: 1, sha256: createHash('sha256').update(await readFile(join(current.dir, written.path))).digest('hex') };
  }
  const [classic, result] = step === 'claude_review'
    ? [join(iterationDir, 'review.json'), verdictResult('claude_review', 1, { items: [{ path: 'src/a.ts', problem: 'p', expected: 'e', severity: 'major' }] } as never, 'claude', metrics, scrub, attempt)]
    : step === 'simplify'
      ? [join(iterationDir, 'simplify.json'), simplifyResult(1, [SUGGESTION], 'claude', metrics, scrub, attempt)]
      : [commandClassic(current.dir, 'tests', 1), commandResult('tests', 1, { status: 'needs_human', reason: 'could not run', classicReason: null, reusedFrom: null }, { evidence: [], omissions: [], exclusions: [] }, { startedAt: STARTED, endedAt: STARTED }, undefined, attempt)];
  await writeResultAt(classic, result);
  const path = canonicalResultPath(step, 1, attempt)!;
  return { attempt, path, step, iteration: 1, sha256: createHash('sha256').update(await readFile(join(current.dir, path))).digest('hex') };
}

// The cursor's attempt completed with a bound result of the step; the stop decision of reason.
async function proved(current: World, step: ProofStep, reason: Extract<WorkflowDecision, { kind: 'needs_human' }>['reason'] = { code: 'result_needs_human' }): Promise<Extract<WorkflowDecision, { kind: 'needs_human' }>> {
  const attempt = await asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, current.job);
    const begun = (await store.beginAttempt({ stepId: 'a', attempt: null, iterations: 2, edgeUses: {} }, STARTED, ['claude'])).position.attempt!;
    const ref = await resultOf(current, step);
    await store.bindResult(begun, { adapterAttempt: ref.attempt, resultRef: ref });
    await store.completeAttempt({ stepId: 'a', attempt: begun, status: 'findings', findings: [{ severity: 'major', path: 'src/a.ts', line: 1, text: 'A finding.', source: 'claude' }] }, {});
    return begun;
  });
  return { source: { stepId: 'a', attempt, iterations: 2, edgeUses: {} }, findings: [], iterationDelta: 0, kind: 'needs_human', at: 'a', reason };
}

const capStop: Extract<WorkflowDecision, { kind: 'needs_human' }> = {
  source: { stepId: 'a', attempt: null, iterations: 2, edgeUses: {} }, findings: [], iterationDelta: 0, kind: 'needs_human', at: 'a', reason: { code: 'iteration_cap', cap: 2, edgeId: 'loop', edgeIndex: 0 },
};
const refusedWith = (code: string, message?: string) => (error: unknown): boolean => error instanceof FactoryError && error.code === code && (message === undefined || error.message === message);
const entry = (id: string, status: LedgerEntry['status']): LedgerEntry => ({
  id, iteration: 1, reviewer: 'claude', severity: 'major', path: 'src/a.ts', problem: `Problem ${id}.`, expected: `Expected ${id}.`, status, response: '', evidence: '', reopened: 0, asked: 1, caused_by: '', dispute: null, settled: null,
});
const continuations = { goOn: async () => undefined, publish: async (job: Job) => job };
const checkpointBytes = (current: World): Promise<Buffer> => readFile(join(current.dir, 'workflow.checkpoint.json'));

// The decision_requested events of the job's log.
async function requestEvents(current: World): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(current.core.jobs.eventsPath('app', 'T-1'), 'utf8').catch(() => '');
  return text.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>).filter((record) => record.type === 'decision_requested');
}

// The stop staged (twice: inert the second time) and published; the job as written.
async function stopWith(current: World, decision: Extract<WorkflowDecision, { kind: 'needs_human' }>, error: { code: string; message: string }): Promise<{ published: { code: string; message: string } | undefined; job: Job }> {
  const published = await asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, decision, error));
  await asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, decision, error));
  const job = await current.core.transition(current.job, 'needs_human', 'verdict', published ?? error);
  return { published, job };
}

// A request of a deferred category staged as a fixture (below the engine's entry points: production
// stages none yet), its evidence the cursor's proof; the job held at decision_requested.
async function fixtureRequest(current: World, category: WorkflowDecisionRequestV1['category'], binding: keyof typeof BINDINGS, cause: DecisionCause, allowed: string[], requiredIds: string[] = []): Promise<{ request: WorkflowDecisionRequestV1; job: Job }> {
  const store = await checkpointStore(current.ports, current.job);
  const checkpoint = (await store.load())!;
  const evidence = await evidenceFor(current.ports, current.job, checkpoint, cause, false);
  assert.ok(evidence !== undefined, 'the fixture is proved');
  const fields = {
    workspace: 'app', ticket: 'T-1', created_at: STARTED, snapshot_digest: (await store.snapshot())!.digest,
    origin: { step_id: checkpoint.position.stepId, attempt: checkpoint.position.attempt, iterations: checkpoint.counters.iterations }, cause,
  };
  const request: WorkflowDecisionRequestV1 = {
    schema_version: 1, id: requestId(fields), ...fields, category, binding, mode: 'human', offers: offersFor(BINDINGS[binding] as DecisionBinding, allowed, requiredIds), evidence, requested_at: STARTED,
    stop_code: cause.kind === 'simplify' ? 'simplify_offered' : cause.code,
  };
  await asRunner(current.dir, () => store.stageDecisionRequest(request));
  const job = await current.core.transition(current.job, 'needs_human', 'verdict', { code: DECISION_REQUESTED, message: WAITING });
  return { request, job };
}

test('an evaluator-counted cap bound to cap_reached stages exactly one durable request offering Stop alone and one event before the stop; its frozen limit and counter or usage; every mode holds for the user', async () => {
  const cases: Array<{ reason: Extract<WorkflowDecision, { kind: 'needs_human' }>['reason']; code: string; cause: DecisionCause; mode: string }> = [
    { reason: { code: 'iteration_cap', cap: 2, edgeId: 'loop', edgeIndex: 0 }, code: 'iteration_limit', cause: { kind: 'cap', code: 'iteration_cap', limit: 2, used: 2, waived_ids: [] }, mode: 'human' },
    { reason: { code: 'edge_cap', cap: 3, edgeId: 'review_fix', edgeIndex: 0 }, code: 'iteration_limit', cause: { kind: 'cap', code: 'edge_cap', limit: 3, used: 0, waived_ids: [] }, mode: 'propose' },
    // The usage is the checkpoint's own total (no attempt used any in this fixture).
    { reason: { code: 'cost_cap', usage: 'claude_usd' }, code: 'workflow_cost_cap', cause: { kind: 'cap', code: 'cost_cap', limit: 1, used: 0, waived_ids: [] }, mode: 'arbiter' },
  ];
  for (const each of cases) {
    const arbitration = each.mode === 'human' ? {} : { arbitration: { actions: ['stop'], disputed_vendors: { claude: 'review', codex: 'think' } } };
    const bindings = { caps: { ...BINDINGS.caps, mode: each.mode, ...arbitration } };
    const extra = {
      limits: { iterations: null, cost_usd: 1, codex_tokens: null },
      ...(each.mode === 'human' ? {} : { bindings: { executors: { claude: { kind: 'agent', handler: 'claude' }, codex: { kind: 'agent', handler: 'codex' } }, actions: { think: { executor: 'claude', handler: 'think' }, review: { executor: 'codex', handler: 'review' } }, decisions: bindings } }),
    };
    const current = await world(bindings, extra);
    const { published, job } = await stopWith(current, { ...capStop, reason: each.reason }, { code: each.code, message: 'The classic stop.' });
    assert.deepEqual(published, { code: DECISION_REQUESTED, message: WAITING }, each.code);
    assert.deepEqual([job.state, job.error], ['needs_human', { code: DECISION_REQUESTED, message: WAITING }]);
    const listed = await listDecisions(current.ports, job);
    assert.deepEqual(listed.map((item) => [item.category, item.head, item.offers]), [['cap_reached', null, [{ action: 'stop', payload: { type: 'null' } }]]], each.reason.code);
    const staged = (await (await checkpointStore(current.ports, job)).load())!.decision_requests![listed[0]!.id]!;
    assert.deepEqual([staged.request.cause, staged.request.mode, staged.request.binding, staged.request.evidence, staged.request.stop_code, staged.head, staged.consumed, staged.resolutions, staged.continued],
      [each.cause, each.mode, 'caps', [], each.code, null, null, [], false]);
    assert.deepEqual((await requestEvents(current)).map((event) => [event.request_id, event.category, event.head, event.stop_code, typeof event.ts, event.iteration]), [[listed[0]!.id, 'cap_reached', null, each.code, 'string', 1]]);
  }
});

test('deferred, classic after a rollback, unbound and unproved stops keep their native stop and stage nothing', async () => {
  // Fully proved fixtures of every deferred stop: still native.
  const deferred: Array<[ProofStep, string]> = [['claude_review', 'review_churn'], ['claude_review', 'iteration_limit'], ['claude_review', 'gate_rounds'], ['claude_review', 'gate_budget'],
    ['simplify', 'simplify_offered'], ['implementer', 'escalated'], ['claude_review', 'review_disputed'], ['tests', 'tests_unavailable'], ['tests', 'e2e_unavailable']];
  for (const [step, code] of deferred) {
    const current = await world();
    await current.core.jobs.writeLedger('app', 'T-1', [entry('R1', 'escalated'), entry('R2', 'open')]);
    const decision = await proved(current, step);
    assert.equal(await asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, decision, { code, message: 'm' })), undefined, code);
    assert.deepEqual(await asRunner(current.dir, () => requestHold(current.ports, current.job, { code, message: 'native' })), { code, message: 'native' }, code);
    assert.deepEqual([await listDecisions(current.ports, current.job), await requestEvents(current)], [[], []], code);
  }
  const rolled = await world();
  assert.equal(await asRunner(rolled.dir, () => decisionRequestFor(rolled.ports, { ...rolled.job, engine: 'classic' } as Job, capStop, { code: 'iteration_limit', message: 'm' })), undefined);
  assert.deepEqual(await listDecisions(rolled.ports, rolled.job), []);
  for (const decisions of [null, { caps: { ...BINDINGS.caps, actions: { accept: 'accept' } } }]) {
    const unbound = await world(decisions);
    assert.equal(await asRunner(unbound.dir, () => decisionRequestFor(unbound.ports, unbound.job, capStop, { code: 'iteration_limit', message: 'm' })), undefined);
    assert.deepEqual(await listDecisions(unbound.ports, unbound.job), []);
  }
  // A cost cap without a frozen limit, and a cap whose cursor's bound result no longer reads back.
  const limitless = await world();
  assert.equal(await asRunner(limitless.dir, () => decisionRequestFor(limitless.ports, limitless.job, { ...capStop, reason: { code: 'cost_cap', usage: 'codex_tokens' } }, { code: 'workflow_cost_cap', message: 'm' })), undefined);
  const unproved = await world();
  const decision = await proved(unproved, 'claude_review', capStop.reason);
  const ref = (await (await checkpointStore(unproved.ports, unproved.job)).load())!.attempts[decision.source.attempt!]!.resultRef!;
  await writeFile(join(unproved.dir, ref.path), '{}');
  assert.equal(await asRunner(unproved.dir, () => decisionRequestFor(unproved.ports, unproved.job, decision, { code: 'iteration_limit', message: 'm' })), undefined);
  assert.deepEqual(await listDecisions(unproved.ports, unproved.job), []);
});

test('a cap at a completed attempt binds the attempt\'s verified results as its evidence; changed or linked evidence refuses the answer before anything is written', async () => {
  for (const tamper of ['changed', 'linked'] as const) {
    const current = await world();
    const decision = await proved(current, 'claude_review', capStop.reason);
    const { job } = await stopWith(current, decision, { code: 'iteration_limit', message: 'm' });
    const [pending] = await listDecisions(current.ports, job);
    const loaded = (await (await checkpointStore(current.ports, job)).load())!;
    const staged = loaded.decision_requests![pending!.id]!.request;
    const { path } = loaded.attempts[decision.source.attempt!]!.resultRef!;
    assert.deepEqual(staged.evidence, [{ path, sha256: createHash('sha256').update(await readFile(join(current.dir, path))).digest('hex') }]);
    const bytes = await readFile(join(current.dir, path));
    await rm(join(current.dir, path));
    if (tamper === 'changed') {
      await writeFile(join(current.dir, path), Buffer.concat([bytes, Buffer.from(' ')]));
    } else {
      await writeFile(join(current.root, 'copy.json'), bytes);
      await symlink(join(current.root, 'copy.json'), join(current.dir, path));
    }
    const before = await checkpointBytes(current);
    await asRunner(current.dir, () => assert.rejects(resolveDecision(current.ports, continuations, job, { request: pending!.id, head: null, action: 'stop', payload: null, reason: 'r', actor: 'user' }),
      refusedWith('invalid_state', 'The evidence the decision request was made on has changed.')));
    assert.deepEqual(await checkpointBytes(current), before, tamper);
  }
});

test('fixture proof: the cursor\'s attempt and its joined children read back verified; the cause\'s own result is required', async () => {
  const sha = canonicalSha256([SUGGESTION]);
  const causes: Array<[ProofStep, DecisionCause, boolean]> = [
    ['claude_review', { kind: 'cap', code: 'review_churn', limit: 3, used: 3, waived_ids: [] }, true],
    ['clean_review', { kind: 'cap', code: 'gate_rounds', limit: 3, used: 3, waived_ids: [] }, false],
    ['claude_review', { kind: 'dispute', code: 'review_disputed', ledger_ids: ['R1'] }, true],
    ['clean_review', { kind: 'dispute', code: 'review_disputed', ledger_ids: ['R1'] }, false],
    ['implementer', { kind: 'dispute', code: 'escalated', ledger_ids: ['R1'] }, true],
    ['claude_review', { kind: 'dispute', code: 'escalated', ledger_ids: ['R1'] }, false],
    ['simplify', { kind: 'simplify', attempt: 'x', suggestions: 1, suggestions_sha256: sha, waived_ids: [] }, true],
    ['commit', { kind: 'simplify', attempt: 'x', suggestions: 1, suggestions_sha256: sha, waived_ids: [] }, false],
    ['tests', { kind: 'infrastructure', code: 'tests_unavailable' }, true],
    ['tests', { kind: 'infrastructure', code: 'e2e_unavailable' }, false],
    ['commit', { kind: 'infrastructure', code: 'tests_unavailable' }, false],
  ];
  for (const [step, cause, proves] of causes) {
    const current = await world();
    const decision = await proved(current, step);
    const checkpoint = (await (await checkpointStore(current.ports, current.job)).load())!;
    const evidence = await evidenceFor(current.ports, current.job, checkpoint, cause, false);
    assert.equal(evidence !== undefined, proves, `${step} ${JSON.stringify(cause)}`);
    if (proves) {
      assert.deepEqual(evidence, [{ path: checkpoint.attempts[decision.source.attempt!]!.resultRef!.path, sha256: checkpoint.attempts[decision.source.attempt!]!.resultRef!.sha256 }]);
    }
  }
  // A joined child's result is evidence too: its proof counts, its broken bytes leave the stop unproved.
  const current = await world();
  const decision = await proved(current, 'commit');
  const loaded = (await (await checkpointStore(current.ports, current.job)).load())!;
  const child = attemptId('2026-12-12T10:05:00.000Z');
  const childRef = await resultOf(current, 'tests', child);
  const group = decision.source.attempt!;
  const joined = {
    ...loaded, attempts: { ...loaded.attempts, [child]: { ...loaded.attempts[group]!, resultRef: childRef } },
    joins: { [group]: { completions: [{ groupAttempt: group, result: { attempt: child }, descendantResults: [] }] } },
  } as unknown as WorkflowCheckpointV1;
  const infra: DecisionCause = { kind: 'infrastructure', code: 'tests_unavailable' };
  assert.deepEqual((await evidenceFor(current.ports, current.job, joined, infra, false))?.map((item) => item.path), [loaded.attempts[group]!.resultRef!.path, childRef.path]);
  await writeFile(join(current.dir, childRef.path), '{}');
  assert.equal(await evidenceFor(current.ports, current.job, joined, infra, false), undefined);
  assert.equal(await evidenceFor(current.ports, current.job, joined, { kind: 'cap', code: 'iteration_cap', limit: 1, used: 1, waived_ids: [] }, true), undefined);
  // A joined child that is a group itself: its descendant's result is bound evidence too, and its
  // changed or linked bytes leave the stop unproved.
  for (const tamper of ['intact', 'changed', 'linked'] as const) {
    const nested = await world();
    const stop = await proved(nested, 'commit');
    const base = (await (await checkpointStore(nested.ports, nested.job)).load())!;
    const outer = stop.source.attempt!;
    const inner = attemptId('2026-12-12T10:06:00.000Z');
    const leaf = attemptId('2026-12-12T10:07:00.000Z');
    const leafRef = await resultOf(nested, 'tests', leaf);
    const { resultRef: _none, ...unbound } = base.attempts[outer]!;
    const tree = {
      ...base, attempts: { ...base.attempts, [inner]: unbound, [leaf]: { ...unbound, resultRef: leafRef } },
      joins: { [outer]: { completions: [{ groupAttempt: outer, result: { attempt: inner }, descendantResults: [{ attempt: leaf }] }] } },
    } as unknown as WorkflowCheckpointV1;
    const bytes = await readFile(join(nested.dir, leafRef.path));
    if (tamper !== 'intact') {
      await rm(join(nested.dir, leafRef.path));
      if (tamper === 'changed') {
        await writeFile(join(nested.dir, leafRef.path), Buffer.concat([bytes, Buffer.from(' ')]));
      } else {
        await writeFile(join(nested.root, 'leaf.json'), bytes);
        await symlink(join(nested.root, 'leaf.json'), join(nested.dir, leafRef.path));
      }
    }
    const read = await evidenceFor(nested.ports, nested.job, tree, infra, false);
    assert.deepEqual(read?.map((item) => item.path), tamper === 'intact' ? [base.attempts[outer]!.resultRef!.path, leafRef.path] : undefined, tamper);
  }
});

test('resolution: only the trusted user, only at the stop, only an offered action that is not deferred; Stop aborts once and keeps the worktree; a repeat is a receipt; a stale alternative conflicts; a correction after Stop is history', async () => {
  const current = await world();
  const { ports, core } = current;
  await asRunner(current.dir, () => decisionRequestFor(ports, current.job, capStop, { code: 'iteration_limit', message: 'm' }));
  const [pending] = await listDecisions(ports, current.job);
  const answer = { request: pending!.id, head: null, action: 'stop', payload: null, reason: 'Too many rounds.', actor: 'user' };
  await asRunner(current.dir, async () => {
    await assert.rejects(resolveDecision(ports, continuations, current.job, { ...answer, actor: 'arbiter' }), refusedWith('decision_authority_required'));
    await assert.rejects(resolveDecision(ports, continuations, current.job, answer), refusedWith('invalid_state'));
    const stopped = await core.transition(current.job, 'needs_human', 'verdict', { code: DECISION_REQUESTED, message: WAITING });
    const before = await checkpointBytes(current);
    await assert.rejects(resolveDecision(ports, continuations, stopped, { ...answer, request: 'f'.repeat(64) }), refusedWith('decision_request_unknown', 'No such decision request.'));
    for (const action of ['accept', 'retry', 'nope']) {
      await assert.rejects(resolveDecision(ports, continuations, stopped, { ...answer, action }), refusedWith('decision_action_unknown', 'The request does not offer this action.'), action);
    }
    await assert.rejects(resolveDecision(ports, continuations, stopped, { ...answer, payload: [] }), refusedWith('decision_payload_invalid'));
    assert.deepEqual(await checkpointBytes(current), before);
    const resolved = await resolveDecision(ports, continuations, stopped, answer);
    assert.deepEqual([resolved.result.request_id, resolved.result.state, resolved.deferred], [pending!.id, 'aborted', undefined]);
    const aborted = (await core.jobs.read('app', 'T-1'))!;
    assert.deepEqual([aborted.state, aborted.worktree], ['aborted', current.job.worktree]);
    assert.deepEqual(await listDecisions(ports, current.job), []);
    const again = await resolveDecision(ports, continuations, aborted, answer);
    assert.equal(again.result.resolution_id, resolved.result.resolution_id);
    assert.equal((await core.jobs.read('app', 'T-1'))!.updated_at, aborted.updated_at);
    await assert.rejects(resolveDecision(ports, continuations, aborted, { ...answer, reason: 'Other.' }),
      refusedWith('decision_head_conflict', 'The decision request was answered meanwhile; list it again and answer its current head.'));
    const corrected = await resolveDecision(ports, continuations, aborted, { ...answer, head: resolved.result.resolution_id, reason: 'Noted later.' });
    const kept = (await (await checkpointStore(ports, aborted)).load())!.decision_requests![pending!.id]!;
    assert.deepEqual([kept.head, kept.consumed, kept.resolutions.length, kept.resolutions[1]!.id, kept.resolutions[1]!.superseded], [resolved.result.resolution_id, resolved.result.resolution_id, 2, corrected.result.resolution_id, null]);
  });
  // Consumed: a republication of the stop is native.
  assert.equal(await asRunner(current.dir, () => decisionRequestFor(ports, current.job, capStop, { code: 'iteration_limit', message: 'm' })), undefined);
});

test('two answers race on one head: exactly one wins, the other conflicts and changes nothing', async () => {
  const current = await world();
  await asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, capStop, { code: 'iteration_limit', message: 'm' }));
  const held = await current.core.transition(current.job, 'needs_human', 'verdict', { code: DECISION_REQUESTED, message: WAITING });
  const [pending] = await listDecisions(current.ports, held);
  const answer = (reason: string) => ({ request: pending!.id, head: null, action: 'stop', payload: null, reason, actor: 'user' });
  const settled = await asRunner(current.dir, () => Promise.allSettled([
    current.core.locked(() => resolveDecision(current.ports, continuations, held, answer('First.'))),
    current.core.locked(() => resolveDecision(current.ports, continuations, held, answer('Second.'))),
  ]));
  assert.deepEqual(settled.map((each) => each.status), ['fulfilled', 'rejected']);
  assert.ok(refusedWith('decision_head_conflict')((settled[1] as PromiseRejectedResult).reason));
  const kept = (await (await checkpointStore(current.ports, held)).load())!.decision_requests![pending!.id]!;
  assert.deepEqual([kept.resolutions.length, kept.resolutions[0]!.reason, kept.continued], [1, 'First.', true]);
});

test('a settlement below the engine\'s entry points settles every listed entry in one write, matching the IDs, choices, resolution ID and receipt time, and goes on the classic way once with the run pinned', async () => {
  for (const cut of [false, true]) {
    const current = await world();
    await current.core.jobs.writeLedger('app', 'T-1', [entry('R1', 'escalated'), entry('R2', 'open'), entry('R3', 'fixed')]);
    await proved(current, 'implementer');
    const { request, job } = await fixtureRequest(current, 'reviewer_dispute', 'disputes', { kind: 'dispute', code: 'escalated', ledger_ids: ['R1', 'R2'] }, ['settle_findings', 'rerun_review'], ['R1', 'R2']);
    assert.deepEqual((await listDecisions(current.ports, job))[0]!.offers, [
      { action: 'settle_findings', payload: { type: 'array', required_ids: ['R1', 'R2'], choices: ['accept_risk', 'must_fix'] } }, { action: 'rerun_review', payload: { type: 'null' } },
    ]);
    const answer = { request: request.id, head: null, action: 'settle_findings', payload: [{ id: 'R2', choice: 'must_fix' }, { id: 'R1', choice: 'accept_risk' }], reason: 'R1 is rare.', actor: 'user' };
    const went: Job[] = [];
    const going = { goOn: async (pinned: Job, ledger: LedgerEntry[]) => {
      went.push(pinned);
      assert.deepEqual(ledger.map((item) => `${item.id}:${item.status}`), ['R1:accepted_risk', 'R2:user_fix', 'R3:fixed']);
      if (cut) {
        throw new Error('the runner ended');
      }
    }, publish: async (j: Job) => j };
    await asRunner(current.dir, async () => {
      // An incomplete settlement is refused before anything is written.
      await assert.rejects(resolveDecision(current.ports, going, job, { ...answer, payload: [{ id: 'R1', choice: 'accept_risk' }] }), refusedWith('decision_payload_invalid'));
      const resolved = cut ? await assert.rejects(resolveDecision(current.ports, going, job, answer), /the runner ended/) : await resolveDecision(current.ports, going, job, answer);
      const kept = (await (await checkpointStore(current.ports, job)).load())!;
      const resolution = kept.decision_requests![request.id]!.resolutions[0]!;
      assert.deepEqual(resolution.payload, [{ id: 'R1', choice: 'accept_risk' }, { id: 'R2', choice: 'must_fix' }]);
      if (resolved !== undefined) {
        assert.equal(resolved.result.resolution_id, resolution.id);
      }
      const note = `Settled by workflow decision ${resolution.id}.`;
      assert.deepEqual((await current.core.jobs.readLedger('app', 'T-1')).map((item) => [item.id, item.status, item.settled]), [
        ['R1', 'accepted_risk', { decision: 'accept', note, at: resolution.at }], ['R2', 'user_fix', { decision: 'fix', note, at: resolution.at }], ['R3', 'fixed', null],
      ]);
      // The classic going on pinned the run: its records are archival, neither listed nor answered again.
      assert.deepEqual([went.length, went[0]!.workflow_superseded, kept.superseded, kept.decision_requests![request.id]!.continued], [1, 'command', 'command', !cut]);
      assert.deepEqual(await listDecisions(current.ports, (await current.core.jobs.read('app', 'T-1'))!), []);
      await assert.rejects(resolveDecision(current.ports, going, job, answer), refusedWith('decision_request_unknown'));
    });
    const settles = (await readFile(current.core.jobs.eventsPath('app', 'T-1'), 'utf8')).split('\n').filter((line) => line.includes('"action":"settle"'));
    assert.equal(settles.length, 2, 'one settle record per entry, written once');
  }
});

test('a declared Settle is staged as decision:<resolution> with the consumption, applied once and published again by the same answer; a declared Rerun goes on with the ledger kept', async () => {
  const transitions = [{ id: 'settled', from: { node: 'a', status: 'findings' }, to: 'a', when: { fact: 'command_settle', equals: true }, cap: 2 },
    { id: 'reviewed', from: { node: 'a', status: 'findings' }, to: 'a', when: { fact: 'command_review', equals: true }, cap: 2 }];
  for (const action of ['settle_findings', 'rerun_review'] as const) {
    const current = await world(BINDINGS, { facts: ['command_settle', 'command_review'], transitions });
    await current.core.jobs.writeLedger('app', 'T-1', [entry('R1', 'escalated')]);
    await proved(current, 'implementer');
    const { request, job } = await fixtureRequest(current, 'reviewer_dispute', 'disputes', { kind: 'dispute', code: 'escalated', ledger_ids: ['R1'] }, ['settle_findings', 'rerun_review'], ['R1']);
    const answer = { request: request.id, head: null, action, payload: action === 'settle_findings' ? [{ id: 'R1', choice: 'must_fix' }] : null, reason: 'Go on.', actor: 'user' };
    const published: string[] = [];
    let failing = true;
    const flaky = { goOn: async () => assert.fail('a declared command never goes the classic way'), publish: async (j: Job, _w: unknown, id: string) => {
      published.push(id);
      if (failing) {
        failing = false;
        throw new Error('the runner ended');
      }
      return j;
    } };
    await asRunner(current.dir, async () => {
      await assert.rejects(resolveDecision(current.ports, flaky, job, answer), /the runner ended/);
      const store = await checkpointStore(current.ports, job);
      let checkpoint = (await store.load())!;
      const resolution = checkpoint.decision_requests![request.id]!.consumed!;
      assert.deepEqual([checkpoint.decisions.pending, checkpoint.decisions.last?.id, checkpoint.decision_requests![request.id]!.continued], [null, `decision:${resolution}`, false], action);
      await resolveDecision(current.ports, flaky, job, answer);
      checkpoint = (await store.load())!;
      assert.deepEqual(published, [`decision:${resolution}`, `decision:${resolution}`], action);
      assert.equal(checkpoint.decisions.applied.filter((id) => id === `decision:${resolution}`).length, 1);
      assert.deepEqual([checkpoint.decision_requests![request.id]!.continued, checkpoint.superseded], [true, undefined]);
    });
    assert.equal((await current.core.jobs.readLedger('app', 'T-1'))[0]!.status, action === 'settle_findings' ? 'user_fix' : 'escalated', action);
  }
});

test('a settlement or rerun the workflow holds is refused before anything is recorded, and the run is never pinned', async () => {
  const transitions = [{ id: 'settled', from: { node: 'a', status: 'pass' }, to: 'a', when: { fact: 'command_settle', equals: true }, cap: 1 }, { id: 'reviewed', from: { node: 'a', status: 'pass' }, to: 'a', when: { fact: 'command_review', equals: true }, cap: 1 }];
  const current = await world(BINDINGS, { facts: ['command_settle', 'command_review'], transitions });
  await current.core.jobs.writeLedger('app', 'T-1', [entry('R1', 'escalated')]);
  await proved(current, 'implementer');
  const { request, job } = await fixtureRequest(current, 'reviewer_dispute', 'disputes', { kind: 'dispute', code: 'escalated', ledger_ids: ['R1'] }, ['settle_findings', 'rerun_review'], ['R1']);
  const pins: string[] = [];
  const watching = { goOn: async () => void pins.push('goOn'), publish: async (j: Job) => j };
  await asRunner(current.dir, async () => {
    const before = await checkpointBytes(current);
    for (const answer of [{ action: 'settle_findings', payload: [{ id: 'R1', choice: 'accept_risk' }] }, { action: 'rerun_review', payload: null }]) {
      await assert.rejects(resolveDecision(current.ports, watching, job, { request: request.id, head: null, reason: 'r', actor: 'user', ...answer }),
        (error: unknown) => error instanceof FactoryError && error.code === 'invalid_state' && /^The workflow holds (settle|review) at this step\.$/.test(error.message));
    }
    assert.deepEqual(await checkpointBytes(current), before);
    // A pending request blocks the pin itself.
    await assert.rejects(pinClassic(current.ports, job, 'command'), refusedWith('invalid_state', PENDING));
  });
  assert.deepEqual(pins, []);
  const after = (await current.core.jobs.read('app', 'T-1'))!;
  assert.deepEqual([after.error?.code, after.workflow_superseded], [DECISION_REQUESTED, undefined]);
});

test('pickup: a staged hold cut off before its stop is published with exactly one event before any replay; a consumed settlement left at the stop\'s own code is held again; one its continuation moved on is marked continued', async () => {
  const current = await world();
  await asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, capStop, { code: 'iteration_limit', message: 'm' }));
  await rm(current.core.jobs.eventsPath('app', 'T-1'), { force: true });
  const checkpoint = (await (await checkpointStore(current.ports, current.job)).load())!;
  assert.equal(await asRunner(current.dir, () => restoreDecisionHold(current.ports, current.job, checkpoint)), true);
  const held = (await current.core.jobs.read('app', 'T-1'))!;
  assert.deepEqual([held.state, held.error?.code], ['needs_human', DECISION_REQUESTED]);
  assert.equal(await asRunner(current.dir, () => restoreDecisionHold(current.ports, held, checkpoint)), true);
  // Exactly one event, with the code the stop published (not the cause's iteration_cap).
  assert.deepEqual((await requestEvents(current)).map((event) => [event.stop_code, event.head]), [['iteration_limit', null]]);
  // A declared rerun consumed, its publication cut off with the job back at the stop's own code.
  const transitions = [{ id: 'reviewed', from: { node: 'a', status: 'findings' }, to: 'a', when: { fact: 'command_review', equals: true }, cap: 2 }];
  const dispute = await world(BINDINGS, { facts: ['command_review'], transitions });
  await dispute.core.jobs.writeLedger('app', 'T-1', [entry('R1', 'escalated')]);
  await proved(dispute, 'implementer');
  const { request, job } = await fixtureRequest(dispute, 'reviewer_dispute', 'disputes', { kind: 'dispute', code: 'escalated', ledger_ids: ['R1'] }, ['settle_findings', 'rerun_review'], ['R1']);
  const cut = { goOn: async () => assert.fail('a declared rerun never goes the classic way'), publish: async (): Promise<Job> => {
    throw new Error('the runner ended');
  } };
  await asRunner(dispute.dir, () => assert.rejects(resolveDecision(dispute.ports, cut, job, { request: request.id, head: null, action: 'rerun_review', payload: null, reason: 'r', actor: 'user' }), /the runner ended/));
  const native = (await dispute.core.jobs.read('app', 'T-1'))!;
  assert.equal(native.error?.code, 'escalated');
  const picked = await servePickup(dispute.ports, native, false);
  assert.equal(picked?.error?.code, DECISION_REQUESTED);
  const moved = await dispute.core.transition(picked!, 'working', 'say');
  const loaded = (await (await checkpointStore(dispute.ports, moved)).load())!;
  assert.equal(await asRunner(dispute.dir, () => restoreDecisionHold(dispute.ports, moved, loaded)), false);
  assert.deepEqual(await listDecisions(dispute.ports, moved), []);
});

test('after the consumption, before its continuation ran: another answer is history with its own ID and runs nothing; the consumed action on the current head carries the continuation out once and answers its own ID', async () => {
  const transitions = [{ id: 'reviewed', from: { node: 'a', status: 'findings' }, to: 'a', when: { fact: 'command_review', equals: true }, cap: 2 }];
  const current = await world(BINDINGS, { facts: ['command_review'], transitions });
  await current.core.jobs.writeLedger('app', 'T-1', [entry('R1', 'escalated')]);
  await proved(current, 'implementer');
  const { request, job } = await fixtureRequest(current, 'reviewer_dispute', 'disputes', { kind: 'dispute', code: 'escalated', ledger_ids: ['R1'] }, ['settle_findings', 'rerun_review'], ['R1']);
  const published: string[] = [];
  let failing = true;
  const flaky = { goOn: async () => assert.fail('a declared rerun never goes the classic way'), publish: async (j: Job, _w: unknown, id: string) => {
    published.push(id);
    if (failing) {
      failing = false;
      throw new Error('the runner ended');
    }
    return j;
  } };
  const rerun = { request: request.id, head: null, action: 'rerun_review', payload: null, reason: 'Again.', actor: 'user' };
  await asRunner(current.dir, async () => {
    await assert.rejects(resolveDecision(current.ports, flaky, job, rerun), /the runner ended/);
    const store = await checkpointStore(current.ports, job);
    const consumed = (await store.load())!.decision_requests![request.id]!.consumed!;
    // A settlement now: recorded as history only; the ledger, the head and the continuation stay.
    const settle = await resolveDecision(current.ports, flaky, job, { ...rerun, head: consumed, action: 'settle_findings', payload: [{ id: 'R1', choice: 'accept_risk' }], reason: 'Accept it.' });
    let kept = (await store.load())!.decision_requests![request.id]!;
    assert.deepEqual([settle.result.resolution_id === consumed, kept.resolutions.at(-1)!.id, kept.head, kept.consumed, kept.continued], [false, settle.result.resolution_id, consumed, consumed, false]);
    assert.equal((await current.core.jobs.readLedger('app', 'T-1'))[0]!.status, 'escalated');
    assert.deepEqual(published, [`decision:${consumed}`]);
    // The consumed action on the head the list shows: its own record, the consumed continuation run once.
    const again = await resolveDecision(current.ports, flaky, job, { ...rerun, head: consumed, reason: 'Run it now.' });
    kept = (await store.load())!.decision_requests![request.id]!;
    assert.deepEqual([again.result.resolution_id, kept.resolutions.length, kept.head, kept.continued], [kept.resolutions.at(-1)!.id, 3, consumed, true]);
    assert.notEqual(again.result.resolution_id, consumed);
    assert.deepEqual(published, [`decision:${consumed}`, `decision:${consumed}`]);
  });
});

test('suggest_changes checks for a pending decision where it writes: a store queued behind another in the file\'s section is refused once a hold was staged meanwhile', async () => {
  const current = await world();
  await current.core.transition(current.job, 'needs_human', 'verdict', { code: 'escalated', message: 'm' });
  const execution = new Execution(current.config, async () => assert.fail('no registry'), () => undefined, '', {});
  // A store in the suggestion file's section, held at its read of the job.
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holding = storeSuggestion({ dir: (w, t) => current.core.jobs.dir(w, t), read: async (w, t) => (await gate, current.core.jobs.read(w, t)) }, 'app', 'T-1', 'First note.');
  const queued = execution.suggestChanges('app', 'T-1', 'Second note.');
  // The hold is staged after the second store was asked for, before it reached the file.
  await asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, capStop, { code: 'iteration_limit', message: 'm' }));
  release();
  assert.equal((await holding).stored, true);
  await assert.rejects(queued, refusedWith('invalid_state', PENDING));
  assert.equal(JSON.parse(await readFile(join(current.dir, 'planner-suggestion.json'), 'utf8')).note, 'First note.');
  await assert.rejects(execution.dismissLastReview('app', 'T-1', 1, []), refusedWith('invalid_state', PENDING));
});

test('the decision lock serializes a staging with a change sf serve makes to the job\'s files: a staging waits while a change holds it, a change waits while a staging holds it', async () => {
  const current = await world();
  await current.core.transition(current.job, 'needs_human', 'verdict', { code: 'escalated', message: 'm' });
  const settledWithin = async (promise: Promise<unknown>, ms: number): Promise<boolean> => Promise.race([promise.then(() => true, () => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))]);
  // A change holds the lock (its check passed, its write not yet made): the staging waits for it.
  const change = await holdDecisionLock(current.root, current.job);
  const staging = asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, capStop, { code: 'iteration_limit', message: 'm' }));
  assert.equal(await settledWithin(staging, 300), false);
  assert.deepEqual(await listDecisions(current.ports, current.job), []);
  await change.release();
  assert.deepEqual(await staging, { code: DECISION_REQUESTED, message: WAITING });
  // A staging holds it: the store waits, then finds the hold and writes nothing.
  const other = await world();
  await other.core.transition(other.job, 'needs_human', 'verdict', { code: 'escalated', message: 'm' });
  const execution = new Execution(other.config, async () => assert.fail('no registry'), () => undefined, '', {});
  const stagingLock = await holdDecisionLock(other.root, other.job);
  const store = execution.suggestChanges('app', 'T-1', 'A note.');
  assert.equal(await settledWithin(store, 300), false);
  await asRunner(other.dir, async () => {
    const checkpointStoreOf = await checkpointStore(other.ports, other.job);
    const snapshot = (await checkpointStoreOf.snapshot())!;
    const loaded = (await checkpointStoreOf.load())!;
    const fields = { workspace: 'app', ticket: 'T-1', created_at: STARTED, snapshot_digest: snapshot.digest, origin: { step_id: 'a', attempt: null, iterations: loaded.counters.iterations }, cause: { kind: 'cap' as const, code: 'iteration_cap' as const, limit: 2, used: 2, waived_ids: [] } };
    await checkpointStoreOf.stageDecisionRequest({ schema_version: 1, id: requestId(fields), ...fields, category: 'cap_reached', binding: 'caps', mode: 'human', offers: [{ action: 'stop', handler: 'stop', payload: { type: 'null' } }], evidence: [], requested_at: STARTED, stop_code: 'iteration_limit' });
  });
  await stagingLock.release();
  await assert.rejects(store, refusedWith('invalid_state', PENDING));
  await assert.rejects(readFile(join(other.dir, 'planner-suggestion.json')), { code: 'ENOENT' });
});

test('an already pending decision refuses every dismissal and store before any effect: the suggestion and both sending files stay', async () => {
  const current = await world();
  await current.core.transition(current.job, 'needs_human', 'verdict', { code: 'escalated', message: 'm' });
  const execution = new Execution(current.config, async () => assert.fail('no registry'), () => undefined, '', {});
  await execution.suggestChanges('app', 'T-1', 'Kept note.');
  const files = ['planner-suggestion.json', 'planner-send.json', 'last-review-send.json'];
  await writeFile(join(current.dir, 'planner-send.json'), '{"sha256":"x","iteration":1}\n');
  await writeFile(join(current.dir, 'last-review-send.json'), '{}\n');
  const before = await Promise.all(files.map((file) => readFile(join(current.dir, file))));
  await asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, capStop, { code: 'iteration_limit', message: 'm' }));
  for (const attempt of [() => execution.dismissSuggestion('app', 'T-1'), () => execution.dismissLastReview('app', 'T-1', 1, ['C1']), () => execution.suggestChanges('app', 'T-1', 'Another.')]) {
    await assert.rejects(attempt(), refusedWith('invalid_state', PENDING));
  }
  assert.deepEqual(await Promise.all(files.map((file) => readFile(join(current.dir, file)))), before);
});

// A world whose job waits at escalated with the suggestion, both sending markers and the last review's
// choices on disk; the files' bytes, and an Execution of sf serve on it.
async function dismissible(): Promise<{ current: World; execution: Execution; files: string[]; bytes: () => Promise<Buffer[]> }> {
  const current = await world();
  await current.core.transition(current.job, 'needs_human', 'verdict', { code: 'escalated', message: 'm' });
  const execution = new Execution(current.config, async () => assert.fail('no registry'), () => undefined, '', {});
  await execution.suggestChanges('app', 'T-1', 'Kept note.');
  const files = ['planner-suggestion.json', 'planner-send.json', 'last-review-send.json', 'last-review-choices.json'];
  for (const file of files.slice(1)) {
    await writeFile(join(current.dir, file), `{"file":"${file}"}\n`);
  }
  return { current, execution, files, bytes: () => Promise.all(files.map((file) => readFile(join(current.dir, file)))) };
}

// A hold staged while a dismissal, its first check passed, waits for its file's section (held by
// holder until released): the dismissal's check in the section refuses it before any effect.
async function stagedWhileWaiting(current: World, holder: (gate: Promise<void>) => Promise<unknown>, dismissal: () => Promise<unknown>): Promise<void> {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holding = holder(gate).catch(() => undefined);
  const dismissing = dismissal();
  // The dismissal's first check (the job-scoped lock's) has passed: no decision is pending yet.
  await new Promise((resolve) => setTimeout(resolve, 300));
  await asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, capStop, { code: 'iteration_limit', message: 'm' }));
  release();
  await holding;
  await assert.rejects(dismissing, refusedWith('invalid_state', PENDING));
}

test('the suggestion\'s Dismiss checks first in its section: a decision pending by then leaves the note and the planner\'s sending marker on disk', async () => {
  const { current, execution, bytes } = await dismissible();
  const before = await bytes();
  const held = new Error('held');
  await stagedWhileWaiting(current, (gate) => removeSuggestion(current.core.jobs, 'app', 'T-1', async () => {
    await gate;
    throw held;
  }), () => execution.dismissSuggestion('app', 'T-1'));
  assert.deepEqual(await bytes(), before);
});

test('the last review\'s Dismiss checks first in its section: a decision pending by then leaves the sending marker and the choices on disk', async () => {
  const { current, execution, bytes } = await dismissible();
  const before = await bytes();
  await stagedWhileWaiting(current, (gate) => dismissShownComments(current.core.jobs, 'app', 'T-1', 1, ['C1'], () => current.core.job('app', 'T-1'), async () => {
    await gate;
    throw new Error('held');
  }), () => execution.dismissLastReview('app', 'T-1', 1, ['C1']));
  assert.deepEqual(await bytes(), before);
});

test('a pause whose check passed before the runner staged a hold (another process\'s lock) is refused once the runner stopped: the hold is published with one event, the job never paused', async () => {
  const current = await world();
  const checkout = join(current.root, 'checkout');
  execFileSync('git', ['init', '-q', checkout]);
  const workspace = { name: 'app', workCheckout: checkout } as unknown as Workspace;
  const execution = new Execution(current.config, async () => workspace, () => undefined, '', {});
  // The runner stages its hold right after pause's check read the job: at pause's next read.
  const read = execution.jobs.read.bind(execution.jobs);
  let reads = 0;
  execution.jobs.read = async (workspaceName, ticket) => {
    reads += 1;
    if (reads === 2) {
      await asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, capStop, { code: 'iteration_limit', message: 'm' }));
    }
    return read(workspaceName, ticket);
  };
  await assert.rejects(execution.pause('app', 'T-1'), refusedWith('invalid_state', PENDING));
  assert.ok(reads >= 2);
  const held = (await current.core.jobs.read('app', 'T-1'))!;
  assert.deepEqual([held.state, held.error?.code, held.paused], ['needs_human', DECISION_REQUESTED, undefined]);
  assert.deepEqual((await requestEvents(current)).map((event) => event.stop_code), ['iteration_limit']);
  const [listed] = await listDecisions(current.ports, held);
  assert.equal(listed?.head, null);
});

test('an unfinished record of a deferred action holds the job at pickup; its answer is refused before any write', async () => {
  const current = await world();
  await current.core.jobs.writeLedger('app', 'T-1', [entry('R1', 'open')]);
  await proved(current, 'claude_review');
  const { request } = await fixtureRequest(current, 'cap_reached', 'caps', { kind: 'cap', code: 'review_churn', limit: 3, used: 3, waived_ids: ['R1'] }, ['stop', 'accept']);
  // An Accept recorded and consumed by an earlier version, its hand-off never run.
  const store = await checkpointStore(current.ports, current.job);
  await asRunner(current.dir, async () => {
    const { resolution } = await store.resolveDecisionRequest({ requestId: request.id, priorHead: null, action: 'accept', payload: null, actor: 'user', at: STARTED, reason: 'r' });
    await store.consumeDecisionResolution(request.id, resolution.id);
  });
  const native = await current.core.jobs.read('app', 'T-1');
  await current.core.jobs.write({ ...native!, error: { code: 'review_churn', message: 'm' } });
  const picked = await servePickup(current.ports, (await current.core.jobs.read('app', 'T-1'))!, false);
  assert.deepEqual([picked?.state, picked?.error?.code], ['needs_human', DECISION_REQUESTED]);
  assert.equal(await asRunner(current.dir, async () => restoreDecisionHold(current.ports, picked!, (await store.load())!)), true);
  assert.equal((await requestEvents(current)).length, 1);
  const before = await checkpointBytes(current);
  await asRunner(current.dir, () => assert.rejects(resolveDecision(current.ports, continuations, picked!, { request: request.id, head: null, action: 'accept', payload: null, reason: 'r', actor: 'user' }), refusedWith('decision_action_unknown')));
  assert.deepEqual(await checkpointBytes(current), before);
  assert.equal((await listDecisions(current.ports, picked!)).length, 1);
});

test('the job-scoped lock refuses every mutation while a decision of the current run is pending: a staged hold, the published stop; never a finished job, a pinned run or a classic one', async () => {
  const current = await world();
  const scope = { workspace: 'app', ticket: 'T-1' };
  const ran = (): Promise<string> => current.core.lockedJob(scope, async () => 'ran');
  assert.equal(await ran(), 'ran');
  await asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, capStop, { code: 'iteration_limit', message: 'm' }));
  // Staged, its stop not yet published: the job still awaits review.
  await assert.rejects(ran(), refusedWith('invalid_state', PENDING));
  const held = await current.core.transition(current.job, 'needs_human', 'verdict', { code: DECISION_REQUESTED, message: WAITING });
  await assert.rejects(ran(), refusedWith('invalid_state', PENDING));
  // The answer and Abort take the lock without the scope.
  assert.equal(await current.core.locked(async () => 'answer'), 'answer');
  const [pending] = await listDecisions(current.ports, held);
  await asRunner(current.dir, () => resolveDecision(current.ports, continuations, held, { request: pending!.id, head: null, action: 'stop', payload: null, reason: 'Enough.', actor: 'user' }));
  assert.equal(await ran(), 'ran');
  // A classic claim and a pinned run hold no request.
  const classic = await world();
  await asRunner(classic.dir, () => decisionRequestFor(classic.ports, classic.job, capStop, { code: 'iteration_limit', message: 'm' }));
  await classic.core.jobs.write({ ...classic.job, workflow_superseded: 'command' });
  assert.equal(await classic.core.lockedJob(scope, async () => 'ran'), 'ran');
  assert.deepEqual(await listDecisions(classic.ports, { ...classic.job, workflow_superseded: 'command' }), []);
});

test('across the transports (the CLI\'s command, the dashboard\'s job POST, MCP\'s suggest_changes, a queued request) a pending decision refuses the mutation before any check; Abort and Reset stay; only the local CLI authorizes an answer', async () => {
  const run = async (): Promise<{ current: World; execution: Execution }> => {
    const current = await world();
    await asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, capStop, { code: 'iteration_limit', message: 'm' }));
    await current.core.transition(current.job, 'needs_human', 'verdict', { code: DECISION_REQUESTED, message: WAITING });
    // The workspace's checkout, a repository of its own (Abort and Reset clear its sandbox lock).
    const checkout = join(current.root, 'checkout');
    execFileSync('git', ['init', '-q', checkout]);
    const workspace = { name: 'app', workCheckout: checkout } as unknown as Workspace;
    return { current, execution: new Execution(current.config, async () => workspace, () => undefined, '', {}) };
  };
  const { current, execution } = await run();
  const pending = refusedWith('invalid_state', PENDING);
  await assert.rejects(COMMANDS.say.run({ execution } as unknown as Serve, ['app', 'T-1', 'Go', 'on.']) as Promise<unknown>, pending);
  await assert.rejects(COMMANDS.restart.run({ execution } as unknown as Serve, ['app', 'T-1'], {}) as Promise<unknown>, pending);
  await assert.rejects(POST_ROUTES.say.call(execution as unknown as DashboardActions, undefined, ['app', 'T-1'], { message: 'Go on.' }), pending);
  await assert.rejects(POST_ROUTES.accept.call(execution as unknown as DashboardActions, undefined, ['app', 'T-1'], {}), pending);
  await assert.rejects(POST_ROUTES.pause.call(execution as unknown as DashboardActions, undefined, ['app', 'T-1'], {}), pending);
  await assert.rejects(execution.settle('app', 'T-1', 'R1', 'accept', 'n'), pending);
  await assert.rejects(execution.dismissSuggestion('app', 'T-1'), pending);
  await assert.rejects(execution.suggestChanges('app', 'T-1', 'A note.'), pending);
  // An answer without the local CLI's authority (the dashboard, MCP, a forged token) is refused first.
  const [listed] = await listDecisions(current.ports, (await current.core.jobs.read('app', 'T-1'))!);
  const answer = { request: listed!.id, head: null, action: 'stop', payload: null, reason: 'r' };
  for (const authority of [undefined, { kind: 'local_cli' as const }]) {
    await assert.rejects(execution.resolveDecision('app', 'T-1', answer, authority), refusedWith('decision_authority_required'));
  }
  await assert.rejects(COMMANDS.decisionResolve.run({ execution } as unknown as Serve, ['app', 'T-1', listed!.id, 'none', 'stop', 'null', 'r']) as Promise<unknown>, refusedWith('decision_authority_required'));
  assert.equal(issueDecisionAuthority() === issueDecisionAuthority(), false);
  // A request queued before the hold is refused again where the job's runner applies it.
  const runner = new Execution(current.config, async () => assert.fail('no registry'), () => undefined, '', { runner: { workspace: 'app', ticket: 'T-1' } });
  for (const request of [{ kind: 'accept' }, { kind: 'say', message: 'Go on.' }, { kind: 'settle', id: 'R1', decision: 'accept', note: 'n' }, { kind: 'review' }] as const) {
    await assert.rejects(runner.apply(request), pending, request.kind);
  }
  // Abort stays open; the job is aborted with its worktree kept.
  const aborted = await execution.abort('app', 'T-1', false);
  assert.equal(aborted.state, 'aborted');
  // Reset stays open too.
  const second = await run();
  await second.execution.reset('app', 'T-1');
  assert.equal(await second.current.core.jobs.read('app', 'T-1'), undefined);
});

test('a review stop\'s waived IDs are exactly what its classic Accept leaves unapplied: the gate\'s items at the gate\'s stops, settled entries and gate items at review_churn', () => {
  const items = [{ path: 'src/a.ts', problem: 'Gate major.', expected: 'e', severity: 'major' as const }, { path: 'src/b.ts', problem: 'Gate nit.', expected: 'e', severity: 'nit' as const }];
  const gate = { reviewer: 'codex', verdict: 'fix', items, started_at: STARTED, ended_at: STARTED } as unknown as GateRecord;
  const ledger = [entry('R1', 'open'), entry('R2', 'escalated'), entry('R3', 'fixed')];
  const ids = items.map((item) => gateItemId(1, item));
  assert.ok(ids.every((id) => /^gate:1:[0-9a-f]{16}$/.test(id)) && ids[0] === `gate:1:${canonicalSha256(items[0]).slice(0, 16)}`);
  for (const code of ['gate_rounds', 'gate_budget']) {
    assert.deepEqual(acceptWaivedIds(ledger, code, gate, 1), ids, code);
    assert.deepEqual(acceptWaivedIds(ledger, code, undefined, 1), [], code);
  }
  assert.deepEqual(acceptWaivedIds(ledger, 'iteration_limit', gate, 1), ['R1']);
  const churn = acceptWaivedIds(ledger, 'review_churn', gate, 1);
  assert.equal(churn[0], 'R1');
  assert.ok(churn.length > 1 && churn.slice(1).every((id) => /^(R\d+|gate:1:[0-9a-f]{16})$/.test(id)), churn.join(','));
  assert.equal(churn.includes('R2'), false);
});

test('a finished job takes a further answer to a consumed request as history only, under its runner lock; its head and state stay', async () => {
  const current = await world();
  await asRunner(current.dir, () => decisionRequestFor(current.ports, current.job, capStop, { code: 'iteration_limit', message: 'm' }));
  const stopped = await current.core.transition(current.job, 'needs_human', 'verdict', { code: DECISION_REQUESTED, message: WAITING });
  const [pending] = await listDecisions(current.ports, stopped);
  const resolved = await asRunner(current.dir, () => resolveDecision(current.ports, continuations, stopped, { request: pending!.id, head: null, action: 'stop', payload: null, reason: 'Enough.', actor: 'user' }));
  const workspace = { name: 'app', workCheckout: current.root } as unknown as Workspace;
  const execution = new Execution(current.config, async () => workspace, () => undefined, '', {});
  const authority = issueDecisionAuthority();
  const receipt = await execution.resolveDecision('app', 'T-1', { request: pending!.id, head: null, action: 'stop', payload: null, reason: 'Enough.' }, authority);
  assert.equal(receipt.resolution_id, resolved.result.resolution_id);
  const later = await execution.resolveDecision('app', 'T-1', { request: pending!.id, head: resolved.result.resolution_id, action: 'stop', payload: null, reason: 'Recorded later.' }, authority);
  const kept = (await (await checkpointStore(current.ports, stopped)).load())!.decision_requests![pending!.id]!;
  assert.deepEqual([kept.head, kept.consumed, kept.continued, kept.resolutions.length, kept.resolutions[1]!.id], [resolved.result.resolution_id, resolved.result.resolution_id, true, 2, later.resolution_id]);
  await assert.rejects(execution.resolveDecision('app', 'T-1', { request: pending!.id, head: null, action: 'accept', payload: null, reason: 'r' }, authority), refusedWith('decision_action_unknown'));
  assert.equal((await current.core.jobs.read('app', 'T-1'))!.state, 'aborted');
});

test('a needs_human decision published on a job already at needs_human writes decision_requested with the mark; a direct hold on invalid recovery data keeps its native stop', async () => {
  const current = await world();
  const native = await current.core.transition(current.job, 'needs_human', 'verdict', { code: 'escalated', message: 'm' });
  const recovery = new WorkflowRecovery(current.ports, () => ({ workspace: 'app', ticket: 'T-1' }), async () => undefined);
  const snapshot = (await (await checkpointStore(current.ports, native)).snapshot())!;
  const published = await asRunner(current.dir, () => recovery.publish(native, snapshot.payload.workflow, 'command:settle:x', capStop));
  assert.deepEqual([published.state, published.error?.code, published.workflow_decision], ['needs_human', DECISION_REQUESTED, 'command:settle:x']);
  assert.equal((await listDecisions(current.ports, published)).length, 1);
  const broken = await world();
  await rm(join(broken.dir, 'workflow.checkpoint.json'));
  assert.deepEqual(await asRunner(broken.dir, () => requestHold(broken.ports, broken.job, { code: 'gate_budget', message: 'Budget.' })), { code: 'gate_budget', message: 'Budget.' });
});
