// The guarded builtins (src/execution/workflow-builtin-guards.ts): every registered binding of the
// classic workflow resolves; runGuardedBuiltin enters a handler only for a registered alias, valid
// inputs and granted capabilities on a current, uncancelled attempt (a refusal enters nothing:
// builtin_unavailable with its typed reason); a stale or cancelled attempt publishes nothing, before
// or after the handler; the push needs the user's explicit approval of this run and of the exact
// commit; Clean's outcomes come back without being acted on.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ALL_CAPABILITIES, BUILTIN_CAPABILITIES, BUILTIN_HANDLERS, type BuiltinBindings, type BuiltinCapability, type BuiltinInvocation, resolveBuiltin, runGuardedBuiltin,
} from '../src/execution/workflow-builtin-guards.js';
import { checkPushApproval, type CleanOutcome } from '../src/execution/mr-guards.js';
import { runLiveBuiltin } from '../src/execution/workflow-builtin-guards.js';
import type { WorkflowPorts } from '../src/execution/workflow-dispatch-recovery.js';
import { FactoryError } from '../src/errors.js';
import { WORKFLOW_BUILTIN_STOP } from '../src/execution/workflow-guarded-decisions.js';
import type { Job } from '../src/jobs.js';
import type { Workspace } from '../src/registry.js';
import { buildWorkflow, type EffectiveWorkflow } from '../src/workflow.js';

const CLASSIC = buildWorkflow('classic', await readFile(fileURLToPath(new URL('../../workflows/classic.yaml', import.meta.url)), 'utf8')).workflow;
const COMMIT = 'c'.repeat(40);
const JOB = { workspace: 'app', ticket: 'T-1', created_at: '2026-12-14T10:00:00.000Z', iteration: 2, prepared_commit: COMMIT, state: 'ready_for_human_review' } as unknown as Job;
const ATTEMPT = { id: 'a1', startedAt: '2026-12-14T10:05:00.000Z' };

// Bindings that record each call and return a fixed value.
function recording(clean: CleanOutcome = { kind: 'stop', workspace: {} as Workspace, code: 'guard_hit', message: 'Found.', guarded: true }): { bindings: BuiltinBindings; calls: string[] } {
  const calls: string[] = [];
  const bindings: BuiltinBindings = {
    clean: async (_job, sensitive, options) => (calls.push(`clean ${sensitive.join(',')} ${options.retry === true}`), clean),
    evidence: async (_job, checks) => (calls.push(`evidence ${checks.length}`), { status: 'needs_human', reason: 'no_readable_evidence', missing: [] }),
    commit: async (_job, input) => (calls.push(`commit ${input.cwd}`), { kind: 'ready' } as never),
    handover: async (_job, workspace) => (calls.push(`handover ${workspace.name}`), { ok: true }),
    push: async (_job, request) => (calls.push(`push ${request.kind}`), { ok: true } as never),
    last_review_triage: async (_job, iteration) => (calls.push(`last_review_triage ${iteration}`), { missing: 'none read' }),
  };
  return { bindings, calls };
}

const invocation = (action: string, inputs: unknown, extra: Partial<BuiltinInvocation> = {}): BuiltinInvocation => ({
  workflow: CLASSIC, snapshotDigest: 'd'.repeat(64), action, stepId: action, job: JOB, attempt: 'p1', iterations: 2, current: async () => true, signal: new AbortController().signal, inputs, ...extra,
});

const INPUTS: Record<string, unknown> = {
  clean: { sensitive: ['src/a.ts'] },
  evidence: { checks: [] },
  commit: { input: { cwd: '/wt', baseCommit: 'b'.repeat(40), targetCommit: 't'.repeat(40), mrText: 'feat: x', onlyOwn: false } },
  handover: { content: { title: 'x' }, attempt: ATTEMPT },
  last_review_triage: { iteration: 2 },
};

test('every builtin binding of the classic workflow resolves to its registered handler; an agent\'s, a command\'s or an unknown alias does not', () => {
  for (const handler of ['clean', 'evidence', 'commit', 'handover', 'last_review_triage']) {
    assert.equal(resolveBuiltin(CLASSIC, handler), handler, handler);
  }
  assert.equal(resolveBuiltin(CLASSIC, 'dashboard_screenshots'), undefined, 'a builtin this module does not register');
  assert.equal(resolveBuiltin(CLASSIC, 'implement'), undefined, 'an agent action');
  assert.equal(resolveBuiltin(CLASSIC, 'tests'), undefined, 'a command action');
  assert.equal(resolveBuiltin(CLASSIC, 'nope'), undefined);
  assert.deepEqual(Object.keys(BUILTIN_CAPABILITIES), [...BUILTIN_HANDLERS]);
});

test('runGuardedBuiltin: each binding entered with its parsed inputs only; Clean\'s outcome reported, not acted on', async () => {
  for (const action of ['clean', 'evidence', 'commit', 'handover']) {
    const { bindings, calls } = recording();
    const outcome = await runGuardedBuiltin(bindings, ALL_CAPABILITIES, invocation(action, INPUTS[action], { workspace: { name: 'app' } as Workspace }));
    assert.equal(outcome.kind, 'done', action);
    assert.equal(calls.length, 1, action);
  }
  const { bindings, calls } = recording();
  const clean = await runGuardedBuiltin(bindings, ALL_CAPABILITIES, invocation('clean', { sensitive: [], retry: true }));
  assert.deepEqual(clean, { kind: 'done', handler: 'clean', value: { kind: 'stop', workspace: {}, code: 'guard_hit', message: 'Found.', guarded: true } });
  assert.deepEqual(calls, ['clean  true']);
});

test('refusals enter nothing: an unregistered alias, invalid inputs (extra keys too), a handover without its workspace and a missing capability are builtin_unavailable with their reason', async () => {
  const cases: Array<[string, BuiltinInvocation, BuiltinCapability[] | undefined, string]> = [
    ['unregistered', invocation('dashboard_screenshots', {}), undefined, 'alias_unregistered'],
    ['agent alias', invocation('implement', {}), undefined, 'alias_unregistered'],
    ['bad inputs', invocation('clean', { sensitive: 'src/a.ts' }), undefined, 'input_invalid'],
    ['extra key', invocation('clean', { sensitive: [], shell: 'rm -rf /' }), undefined, 'input_invalid'],
    ['handover without workspace', invocation('handover', INPUTS.handover), undefined, 'input_invalid'],
    ['no capability', invocation('commit', INPUTS.commit), ['clean_checks'], 'capability_missing'],
  ];
  for (const [name, call, granted, reason] of cases) {
    const { bindings, calls } = recording();
    const outcome = await runGuardedBuiltin(bindings, granted === undefined ? ALL_CAPABILITIES : { granted: new Set(granted) }, call);
    assert.equal(outcome.kind, 'refused', name);
    if (outcome.kind === 'refused') {
      assert.deepEqual([outcome.code, outcome.message, outcome.refusal.reason], ['builtin_unavailable', WORKFLOW_BUILTIN_STOP, reason], name);
      assert.deepEqual(outcome.refusal.context.executor.kind, 'builtin', name);
      assert.match(outcome.refusal.launch_id, /^[0-9a-f]{32}$/u, name);
    }
    assert.deepEqual(calls, [], `${name}: zero refused effects`);
  }
});

test('stale and cancelled attempts publish nothing, before the handler (not entered) and after it (its result dropped)', async () => {
  const { bindings, calls } = recording();
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await runGuardedBuiltin(bindings, ALL_CAPABILITIES, invocation('evidence', INPUTS.evidence, { signal: aborted.signal })), { kind: 'cancelled' });
  assert.deepEqual(await runGuardedBuiltin(bindings, ALL_CAPABILITIES, invocation('evidence', INPUTS.evidence, { current: async () => false })), { kind: 'stale' });
  assert.deepEqual(calls, []);
  let checks = 0;
  assert.deepEqual(await runGuardedBuiltin(bindings, ALL_CAPABILITIES, invocation('evidence', INPUTS.evidence, { current: async () => (checks += 1) === 1 })), { kind: 'stale' });
  const late = new AbortController();
  const slow: BuiltinBindings = { ...bindings, evidence: async () => (late.abort(), { status: 'needs_human', reason: 'no_readable_evidence', missing: [] }) };
  assert.deepEqual(await runGuardedBuiltin(slow, ALL_CAPABILITIES, invocation('evidence', INPUTS.evidence, { signal: late.signal })), { kind: 'cancelled' });
});

test('receipt reuse: a builtin attempt whose effect was recorded is not entered again; a repeat of the same invocation once its attempt moved on publishes nothing', async () => {
  const { bindings, calls } = recording();
  // The attempt stays current until its commit is recorded (the checkpoint moves on to the next step).
  let recorded = false;
  const commit: BuiltinBindings = { ...bindings, commit: async (job, input, given) => (recorded = true, bindings.commit(job, input, given)) };
  const call = invocation('commit', INPUTS.commit, { current: async () => !recorded });
  const first = await runGuardedBuiltin(commit, ALL_CAPABILITIES, call);
  assert.equal(first.kind, 'stale', 'the attempt moved on once its commit was recorded: its end is not published by this call');
  assert.deepEqual(calls, ['commit /wt']);
  assert.deepEqual(await runGuardedBuiltin(commit, ALL_CAPABILITIES, call), { kind: 'stale' }, 'a repeat is not entered');
  assert.deepEqual(calls, ['commit /wt'], 'the commit ran once');
});

test('checkPushApproval (MrPart\'s #prepareApprovedPush): a workflow push needs the request\'s approval of its run and of the exact commit sent, whatever the push (a tip as it is, a handed-over branch\'s commit); a classic claim is not checked', () => {
  const refused = (error: unknown): boolean => error instanceof FactoryError && error.code === 'push_approval_required';
  const workflowJob = { ...JOB, engine: 'workflow' } as Job;
  const tip = 'e'.repeat(40);
  assert.doesNotThrow(() => checkPushApproval(workflowJob, COMMIT, { run: JOB.created_at, oid: COMMIT }));
  assert.throws(() => checkPushApproval(workflowJob, COMMIT, undefined), refused, 'no approval');
  assert.throws(() => checkPushApproval(workflowJob, COMMIT, { run: '2026-12-14T11:00:00.000Z', oid: COMMIT }), refused, 'a stale run');
  assert.throws(() => checkPushApproval(workflowJob, tip, { run: JOB.created_at, oid: COMMIT }), refused, 'a stale commit: a tip as it is approved for the prepared commit');
  assert.doesNotThrow(() => checkPushApproval(workflowJob, tip, { run: JOB.created_at, oid: tip }), 'the tip itself approved');
  assert.throws(() => checkPushApproval({ ...workflowJob, state: 'handed_over' } as Job, tip, { run: JOB.created_at, oid: COMMIT }), refused, 'a handed-over branch\'s commit is compared too');
  assert.throws(() => checkPushApproval(workflowJob, 'f'.repeat(64), { run: JOB.created_at, oid: 'f'.repeat(40) }), refused, 'a full OID, never a prefix');
  assert.doesNotThrow(() => checkPushApproval({ ...JOB, engine: 'classic' } as Job, COMMIT, undefined), 'a classic claim goes on as before');
  assert.doesNotThrow(() => checkPushApproval({ ...JOB, engine: 'classic' } as Job, COMMIT, { run: 'x', oid: tip }), 'a classic claim ignores an approval');
  try {
    checkPushApproval(workflowJob, tip, undefined);
  } catch (error) {
    assert.match((error as Error).message, new RegExp(`sf approve --commit ${tip}`), 'the refusal names the commit to approve');
  }
});

test('runLiveBuiltin: a classic claim and a run pinned to classic go the classic way, unguarded', async () => {
  const ports = { store: {}, locks: {}, settings: {} } as unknown as WorkflowPorts;
  const { bindings, calls } = recording();
  assert.deepEqual(await runLiveBuiltin(ports, { ...JOB, engine: 'classic' } as Job, 'evidence', bindings, INPUTS.evidence), { kind: 'classic' });
  assert.deepEqual(await runLiveBuiltin(ports, { ...JOB, engine: 'workflow', workflow_superseded: { at: JOB.created_at } } as unknown as Job, 'evidence', bindings, INPUTS.evidence), { kind: 'classic' });
  assert.deepEqual(calls, []);
});

test('the push builtin needs the request\'s approval of this run and a full commit OID before it is entered; the exact commit is compared with the one sent (checkPushApproval)', async () => {
  const workflow: EffectiveWorkflow = { ...CLASSIC, bindings: { ...CLASSIC.bindings, actions: { ...CLASSIC.bindings.actions, push: { executor: 'builtin', handler: 'push' } } } };
  const push = (approval: unknown) => invocation('push', { request: { kind: 'approve', asIs: false }, attempt: ATTEMPT, approval }, { workflow });
  for (const [name, approval] of [['none', undefined], ['another run', { run: '2026-12-14T11:00:00.000Z', oid: COMMIT }], ['short oid', { run: JOB.created_at, oid: COMMIT.slice(0, 12) }]] as const) {
    const { bindings, calls } = recording();
    const outcome = await runGuardedBuiltin(bindings, ALL_CAPABILITIES, push(approval));
    assert.deepEqual(outcome.kind === 'refused' ? outcome.refusal.reason : outcome.kind, 'input_invalid', name);
    assert.deepEqual(calls, [], name);
  }
  const { bindings, calls } = recording();
  assert.equal((await runGuardedBuiltin(bindings, ALL_CAPABILITIES, push({ run: JOB.created_at, oid: COMMIT }))).kind, 'done');
  // Another full commit of this run is entered: the send compares it with the commit it would push.
  assert.equal((await runGuardedBuiltin(bindings, ALL_CAPABILITIES, push({ run: JOB.created_at, oid: 'e'.repeat(40) }))).kind, 'done');
  assert.deepEqual(calls, ['push approve', 'push approve']);
});
