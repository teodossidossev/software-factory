// The session and effort of agent steps (src/workflow-agent.ts) on the classic template and small
// validated workflows: omitted and explicit fresh, resume, both fallback reasons, a newest
// unavailable reference over an older usable one, binding isolation, non-agents, the classic
// Fix's frozen fix_session (Task precedence and both alternate arms through config.ts's
// fixSessionDecision, the legacy default), explicit fresh over fix_session, the MR text after a
// fresh Fix; effort precedence, first and repeated dispatch, escalation off, both ceilings,
// unknown and unset efforts, and zero completed failures after waits or interruptions.
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixSessionDecision } from '../src/config.js';
import { buildWorkflow, type EffectiveWorkflow, loadWorkflow } from '../src/workflow.js';
import { type ActionBinding, EFFORT_LADDERS, type ExecutorBinding, resolveWorkflowEffort, resolveWorkflowSession, type SessionReference } from '../src/workflow-agent.js';
import { place } from '../src/workflow-graph.js';
import { isGroup, type Step } from '../src/workflow-schema.js';

async function classic(): Promise<EffectiveWorkflow> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sf-agent-')));
  return (await loadWorkflow('demo', root)).workflow;
}

// A step of the workflow with its executor and action bindings.
function bound(workflow: EffectiveWorkflow, id: string): { step: Step; executor: ExecutorBinding; action: ActionBinding } {
  const node = place(workflow.flow).find((placed) => placed.node.id === id)?.node;
  assert.ok(node !== undefined && !isGroup(node), id);
  return { step: node, executor: workflow.bindings.executors![node.executor]!, action: workflow.bindings.actions![node.action]! };
}

const ref = (sourceStepId: string, reference: string | null, available = true, executorId = 'claude'): SessionReference => ({ sourceStepId, executorId, reference, available });

const BINDINGS = {
  executors: {
    claude: { kind: 'agent', handler: 'claude' }, other_claude: { kind: 'agent', handler: 'claude' }, codex: { kind: 'agent', handler: 'codex' },
    custom: { kind: 'agent', handler: 'custom' }, command: { kind: 'command', handler: 'command' },
  },
  actions: {
    think: { executor: 'claude', handler: 'think' }, think2: { executor: 'other_claude', handler: 'think' }, gate: { executor: 'codex', handler: 'gate' },
    own: { executor: 'custom', handler: 'own' }, run: { executor: 'command', handler: 'run' },
    fix: { executor: 'claude', handler: 'fix', settings: { session: 'SF_FIX_SESSION' } },
  },
  commands: { run: { shell: 'true' } },
};

function mini(children: unknown[]): EffectiveWorkflow {
  return buildWorkflow('mini', JSON.stringify({ schema_version: 1, id: 'mini', bindings: BINDINGS, limits: { iterations: null, cost_usd: null, codex_tokens: null }, flow: { id: 'root', kind: 'sequential', children } })).workflow;
}

test('session: omitted and explicit fresh start fresh; a resume takes the latest reference of its source under its own binding', async () => {
  const workflow = await classic();
  const references = [ref('implement', 'r1'), ref('fix', 'r2')];
  const { step: implement, executor, action } = bound(workflow, 'implement');
  assert.equal(implement.session, 'fresh');
  assert.deepEqual(resolveWorkflowSession(implement, executor, action, undefined, references), { kind: 'fresh' });
  const gate = bound(workflow, 'codex_gate');
  assert.equal(gate.step.session, undefined);
  assert.deepEqual(resolveWorkflowSession(gate.step, gate.executor, gate.action, 'resume', [ref('codex_gate', 'g1', true, 'codex')]), { kind: 'fresh' });
  const flow = mini([
    { id: 'a', executor: 'claude', action: 'think' },
    { id: 'b', executor: 'claude', action: 'think', session: { resume: 'a' } },
    { id: 'c', executor: 'other_claude', action: 'think2' },
    { id: 'd', executor: 'other_claude', action: 'think2', session: { resume: 'c' } },
  ]);
  const b = bound(flow, 'b');
  const resolve = (refs: SessionReference[]): unknown => resolveWorkflowSession(b.step, b.executor, b.action, undefined, refs);
  assert.deepEqual(resolve([ref('a', 'old'), ref('a', 'new')]), { kind: 'resume', reference: 'new' });
  // Another source's reference is not a's.
  assert.deepEqual(resolve([ref('a', 'mine'), ref('b', 'later'), ref('z', 'other')]), { kind: 'resume', reference: 'mine' });
  // Binding isolation: a's ID under another binding is not this session.
  assert.deepEqual(resolve([ref('a', 'mine'), ref('a', 'foreign', true, 'other_claude')]), { kind: 'resume', reference: 'mine' });
  assert.deepEqual(resolve([ref('a', 'foreign', true, 'other_claude')]), { kind: 'fresh', reason: 'resume_reference_missing' });
  const d = bound(flow, 'd');
  assert.deepEqual(resolveWorkflowSession(d.step, d.executor, d.action, undefined, [ref('c', 'theirs', true, 'other_claude'), ref('c', 'claude-side')]), { kind: 'resume', reference: 'theirs' });
});

test('session: no reference or a null one is resume_reference_missing; an unavailable latest one is resume_reference_unavailable over an older usable one; no handle in the answer', async () => {
  const workflow = await classic();
  const { step, executor, action } = bound(workflow, 'fix');
  const resolve = (refs: SessionReference[]): unknown => resolveWorkflowSession(step, executor, action, 'resume', refs);
  assert.deepEqual(resolve([]), { kind: 'fresh', reason: 'resume_reference_missing' });
  assert.deepEqual(resolve([ref('implement', null)]), { kind: 'fresh', reason: 'resume_reference_missing' });
  assert.deepEqual(resolve([ref('implement', 'usable'), ref('implement', null)]), { kind: 'fresh', reason: 'resume_reference_missing' });
  const unavailable = resolve([ref('implement', 'usable'), ref('implement', 'secret-handle', false)]);
  assert.deepEqual(unavailable, { kind: 'fresh', reason: 'resume_reference_unavailable' });
  assert.doesNotMatch(JSON.stringify(unavailable), /handle|usable/);
  assert.deepEqual(resolve([ref('implement', 'gone', false), ref('implement', 'usable')]), { kind: 'resume', reference: 'usable' });
});

test('session and effort: a non-agent step resolves to undefined', async () => {
  const workflow = await classic();
  for (const id of ['tests', 'clean', 'review_stop']) {
    const { step, executor, action } = bound(workflow, id);
    assert.notEqual(executor.kind, 'agent');
    assert.equal(resolveWorkflowSession(step, executor, action, 'resume', [ref(id, 'r1', true, step.executor)]), undefined);
    assert.equal(resolveWorkflowEffort(step, executor, 'high', 3), undefined);
  }
});

test('classic Fix: the frozen fix_session decides; Task precedence, both alternate arms and the legacy default through fixSessionDecision', async () => {
  const workflow = await classic();
  const { step, executor, action } = bound(workflow, 'fix');
  const references = [ref('implement', 'impl')];
  const session = (fixSession: 'fresh' | 'resume' | undefined): unknown => resolveWorkflowSession(step, executor, action, fixSession, references);
  assert.deepEqual(session('fresh'), { kind: 'fresh' });
  assert.deepEqual(session('resume'), { kind: 'resume', reference: 'impl' });
  assert.deepEqual(session(undefined), { kind: 'resume', reference: 'impl' });
  const frozen = (setting: 'fresh' | 'resume' | 'alternate' | undefined, task: 'fresh' | 'resume' | undefined, ticket = 'SF-1'): 'fresh' | 'resume' => (
    fixSessionDecision(setting === undefined ? {} : { fixSession: setting }, task, 'demo', ticket).fix_session
  );
  // The legacy default (no setting, no Task key) resumes.
  assert.equal(frozen(undefined, undefined), 'resume');
  assert.deepEqual(session(frozen(undefined, undefined)), { kind: 'resume', reference: 'impl' });
  // The Task's key wins over the setting, both ways.
  assert.deepEqual(session(frozen('resume', 'fresh')), { kind: 'fresh' });
  assert.deepEqual(session(frozen('fresh', 'resume')), { kind: 'resume', reference: 'impl' });
  assert.deepEqual(session(frozen('alternate', 'fresh')), { kind: 'fresh' });
  // Both arms of alternate, each ticket always the same.
  const tickets = Array.from({ length: 40 }, (_, index) => `SF-${index + 1}`);
  const freshTicket = tickets.find((ticket) => frozen('alternate', undefined, ticket) === 'fresh');
  const resumeTicket = tickets.find((ticket) => frozen('alternate', undefined, ticket) === 'resume');
  assert.ok(freshTicket !== undefined && resumeTicket !== undefined);
  assert.deepEqual(session(frozen('alternate', undefined, freshTicket)), { kind: 'fresh' });
  assert.deepEqual(session(frozen('alternate', undefined, resumeTicket)), { kind: 'resume', reference: 'impl' });
  // Fix resuming takes the latest of implement or fix.
  assert.deepEqual(resolveWorkflowSession(step, executor, action, 'resume', [ref('implement', 'impl'), ref('fix', 'fix-1')]), { kind: 'resume', reference: 'fix-1' });
});

test('classic Fix: an explicit fresh on the step wins over fix_session; a step not exactly the classic Fix keeps its own resume', () => {
  const flow = mini([
    { id: 'implement', executor: 'claude', action: 'think' },
    { id: 'fix', executor: 'claude', action: 'fix', session: 'fresh' },
  ]);
  const fresh = bound(flow, 'fix');
  assert.deepEqual(resolveWorkflowSession(fresh.step, fresh.executor, fresh.action, 'resume', [ref('implement', 'impl')]), { kind: 'fresh' });
  assert.deepEqual(resolveWorkflowSession(fresh.step, fresh.executor, fresh.action, undefined, [ref('implement', 'impl')]), { kind: 'fresh' });
  // Without the SF_FIX_SESSION setting (another action), fix_session does not apply and fix's own references do not count.
  const plain = mini([
    { id: 'implement', executor: 'claude', action: 'think' },
    { id: 'fix', executor: 'claude', action: 'think', session: { resume: 'implement' } },
  ]);
  const own = bound(plain, 'fix');
  assert.deepEqual(resolveWorkflowSession(own.step, own.executor, own.action, 'fresh', [ref('implement', 'impl'), ref('fix', 'fix-1')]), { kind: 'resume', reference: 'impl' });
});

test('classic MR text: resumes the active Implementer session, the latest of implement or fix under its binding, a fresh Fix\'s included', async () => {
  const workflow = await classic();
  const { step, executor, action } = bound(workflow, 'mr_text');
  const resolve = (refs: SessionReference[], fixSession: 'fresh' | 'resume' | undefined = 'fresh'): unknown => resolveWorkflowSession(step, executor, action, fixSession, refs);
  assert.deepEqual(resolve([ref('implement', 'impl')]), { kind: 'resume', reference: 'impl' });
  // A fresh Fix round ended the Implementer's session; its own is the active one.
  assert.deepEqual(resolve([ref('implement', 'impl'), ref('fix', 'fresh-fix-1'), ref('fix', 'fresh-fix-2')]), { kind: 'resume', reference: 'fresh-fix-2' });
  assert.deepEqual(resolve([ref('implement', 'impl'), ref('fix', 'fix-1')], 'resume'), { kind: 'resume', reference: 'fix-1' });
  // Another step's reference, or another binding's, is not the Implementer's.
  assert.deepEqual(resolve([ref('implement', 'impl'), ref('simplify', 'simp'), ref('fix', 'codex', true, 'codex')]), { kind: 'resume', reference: 'impl' });
  assert.deepEqual(resolve([ref('implement', 'impl'), ref('fix', 'gone', false)]), { kind: 'fresh', reason: 'resume_reference_unavailable' });
  assert.deepEqual(resolve([]), { kind: 'fresh', reason: 'resume_reference_missing' });
});

test('effort: the step\'s non-null effort over the resolved one; the first dispatch and escalation off keep the base', async () => {
  const workflow = await classic();
  const review = bound(workflow, 'claude_review');
  assert.equal(review.step.effort, null);
  assert.equal(resolveWorkflowEffort(review.step, review.executor, 'high', 0), 'high');
  assert.equal(resolveWorkflowEffort(review.step, review.executor, undefined, 0), undefined);
  const flow = mini([
    { id: 'set', executor: 'claude', action: 'think', effort: 'low' },
    { id: 'up', executor: 'claude', action: 'think', effort: 'medium', escalate: true },
    { id: 'off', executor: 'claude', action: 'think', effort: 'medium', escalate: false },
    { id: 'base', executor: 'claude', action: 'think', escalate: true },
  ]);
  const set = bound(flow, 'set');
  assert.equal(resolveWorkflowEffort(set.step, set.executor, 'xhigh', 0), 'low');
  assert.equal(resolveWorkflowEffort(set.step, set.executor, undefined, 2), 'low');
  const up = bound(flow, 'up');
  assert.equal(resolveWorkflowEffort(up.step, up.executor, 'low', 0), 'medium');
  const off = bound(flow, 'off');
  assert.equal(resolveWorkflowEffort(off.step, off.executor, undefined, 3), 'medium');
  const base = bound(flow, 'base');
  assert.equal(resolveWorkflowEffort(base.step, base.executor, 'low', 0), 'low');
  assert.equal(resolveWorkflowEffort(base.step, base.executor, 'low', 1), 'medium');
});

test('effort: a repeated dispatch raises one rung whatever the count; both ladders stop at their top; unknown and unset efforts and other handlers stay; zero completed failures add nothing', () => {
  assert.deepEqual(EFFORT_LADDERS.claude, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(EFFORT_LADDERS.codex, ['low', 'medium', 'high', 'xhigh']);
  const flow = mini([
    { id: 'c', executor: 'claude', action: 'think', escalate: true },
    { id: 'x', executor: 'codex', action: 'gate', escalate: true },
    { id: 'o', executor: 'custom', action: 'own', escalate: true },
  ]);
  const c = bound(flow, 'c');
  const x = bound(flow, 'x');
  const o = bound(flow, 'o');
  for (const count of [1, 2, 7, Number.MAX_SAFE_INTEGER]) {
    assert.equal(resolveWorkflowEffort(c.step, c.executor, 'medium', count), 'high', `claude ${count}`);
    assert.equal(resolveWorkflowEffort(x.step, x.executor, 'medium', count), 'high', `codex ${count}`);
  }
  assert.equal(resolveWorkflowEffort(c.step, c.executor, 'low', 1), 'medium');
  assert.equal(resolveWorkflowEffort(c.step, c.executor, 'high', 1), 'xhigh');
  assert.equal(resolveWorkflowEffort(c.step, c.executor, 'xhigh', 1), 'max');
  assert.equal(resolveWorkflowEffort(c.step, c.executor, 'max', 5), 'max');
  assert.equal(resolveWorkflowEffort(x.step, x.executor, 'high', 1), 'xhigh');
  assert.equal(resolveWorkflowEffort(x.step, x.executor, 'xhigh', 5), 'xhigh');
  // max is off the Codex ladder: kept as it is.
  assert.equal(resolveWorkflowEffort(x.step, x.executor, 'max', 1), 'max');
  assert.equal(resolveWorkflowEffort(c.step, c.executor, 'turbo', 1), 'turbo');
  assert.equal(resolveWorkflowEffort(c.step, c.executor, 'HIGH', 1), 'HIGH');
  assert.equal(resolveWorkflowEffort(c.step, c.executor, undefined, 1), undefined);
  assert.equal(resolveWorkflowEffort(o.step, o.executor, 'low', 1), 'low');
  // Waits and interruptions alone leave the count at zero.
  assert.equal(resolveWorkflowEffort(c.step, c.executor, 'medium', 0), 'medium');
  assert.equal(resolveWorkflowEffort(x.step, x.executor, 'medium', 0), 'medium');
  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => resolveWorkflowEffort(c.step, c.executor, 'medium', bad), /non-negative integer/);
  }
});
