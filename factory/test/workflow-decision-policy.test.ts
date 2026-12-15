// The decision policy (src/workflow-decision-policy.ts): a workflow's decision bindings checked
// against version 1's registry (unknown versions and handlers, duplicate category handlers, the
// arbitration's mode rule, local actions and opposite-vendor aliases), the offers of a binding, and
// the payloads each action takes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatDiagnostic, validateEffectiveWorkflow, WorkflowError } from '../src/workflow.js';
import { checkPayload, DECISION_CATEGORIES, DECISION_REGISTRY_V1, decisionBinding, offersFor, orderedSubset, payloadSpec } from '../src/workflow-decision-policy.js';
import { ARBITER_HANDLERS } from '../src/workflow-arbiter.js';

const BASE = {
  schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null },
  bindings: {
    executors: { claude: { kind: 'agent', handler: 'claude' }, codex: { kind: 'agent', handler: 'codex' }, sh: { kind: 'command', handler: 'command' } },
    actions: { think: { executor: 'claude', handler: 'think' }, judge_c: { executor: 'claude', handler: 'judge' }, judge_x: { executor: 'codex', handler: 'judge' }, run: { executor: 'sh', handler: 'run' } },
  },
  flow: { id: 'root', kind: 'sequential', children: [{ id: 'a', executor: 'claude', action: 'think' }] },
};

const ARBITER = { actions: ['accept'], disputed_vendors: { claude: 'judge_x', codex: 'judge_c' } };
const CAPS = { category_handler: 'cap_reached', mode: 'arbiter', rule_version: 'v1', actions: { stop: 'stop', accept: 'accept' }, arbitration: ARBITER };

// The diagnostics of a workflow with these decision bindings; [] when it validates.
function problems(decisions: Record<string, unknown>): string[] {
  try {
    validateEffectiveWorkflow({ ...BASE, bindings: { ...BASE.bindings, decisions } });
    return [];
  } catch (error) {
    if (error instanceof WorkflowError) {
      return error.diagnostics.map(formatDiagnostic);
    }
    throw error;
  }
}

test('a valid binding of each category validates; the registry offers each category\'s actions', () => {
  assert.deepEqual(problems({
    caps: CAPS,
    simplify: { category_handler: 'simplify_offered', mode: 'human', rule_version: 'v1', actions: { skip: 'skip', simplify: 'simplify' } },
    disputes: { category_handler: 'reviewer_dispute', mode: 'propose', rule_version: 'v1', actions: { settle_findings: 'settle_findings', rerun_review: 'rerun_review' }, arbitration: { actions: ['settle_findings'], disputed_vendors: ARBITER.disputed_vendors } },
    infra: { category_handler: 'infrastructure_error', mode: 'human', rule_version: 'v1', actions: { retry: 'retry', stop: 'stop' } },
    comments: { category_handler: 'last_review_comments', mode: 'human', rule_version: 'v1', actions: { select_comments: 'select_comments', dismiss_comments: 'dismiss_comments' } },
  }), []);
  assert.deepEqual(Object.keys(DECISION_REGISTRY_V1), ['cap_reached', 'simplify_offered', 'reviewer_dispute', 'infrastructure_error', 'last_review_comments']);
  assert.deepEqual(DECISION_CATEGORIES, ['cap_reached', 'simplify_offered', 'reviewer_dispute', 'infrastructure_error', 'last_review_comments']);
  assert.deepEqual(DECISION_REGISTRY_V1.last_review_comments, ['select_comments', 'dismiss_comments']);
  assert.deepEqual(problems({ comments: { category_handler: 'last_review_comments', mode: 'human', rule_version: 'v1', actions: { pick: 'accept' } } }), ['workflow: bindings.decisions.comments.actions.pick: Not an action handler of the category.']);
});

test('the triage\'s handlers: the arbiter may select comments only, never dismiss them; both offered in the registry\'s order', () => {
  assert.deepEqual(ARBITER_HANDLERS.last_review_comments, ['select_comments']);
  const workflow = validateEffectiveWorkflow({ ...BASE, bindings: { ...BASE.bindings, decisions: { comments: { category_handler: 'last_review_comments', mode: 'human', rule_version: 'v1', actions: { drop: 'dismiss_comments', pick: 'select_comments' } } } } });
  assert.deepEqual(offersFor(decisionBinding(workflow, 'last_review_comments')!.binding, ['select_comments', 'dismiss_comments'], ['C1', 'C2']), [
    { action: 'pick', handler: 'select_comments', payload: { type: 'string_array', known_ids: ['C1', 'C2'] } },
    { action: 'drop', handler: 'dismiss_comments', payload: { type: 'null' } },
  ]);
});

test('select_comments: a nonempty selection of known IDs, each once, kept in the review\'s order; dismiss_comments takes null', () => {
  const select = payloadSpec('select_comments', ['C1', 'C2', 'C10']);
  assert.deepEqual(select, { type: 'string_array', known_ids: ['C1', 'C2', 'C10'] });
  assert.deepEqual(checkPayload(select, ['C10', 'C1']), { ok: true, payload: ['C1', 'C10'] });
  assert.deepEqual(checkPayload(select, ['C2']), { ok: true, payload: ['C2'] });
  assert.deepEqual(checkPayload(select, ['C1', 'C2', 'C10']), { ok: true, payload: ['C1', 'C2', 'C10'] });
  assert.deepEqual(checkPayload(select, []), { ok: false, reason: 'Choose at least one comment.' });
  assert.deepEqual(checkPayload(select, ['C1', 'C1']), { ok: false, reason: 'Each comment is chosen once.' });
  assert.deepEqual(checkPayload(select, ['C3']), { ok: false, reason: 'Each id must be one the request names.' });
  assert.deepEqual(checkPayload(select, ['c1']), { ok: false, reason: 'Each id must be one the request names.' });
  for (const payload of [null, 'C1', [1], [{ id: 'C1' }], {}]) {
    assert.deepEqual(checkPayload(select, payload), { ok: false, reason: 'This action takes a nonempty array of comment IDs.' }, JSON.stringify(payload));
  }
  const dismiss = payloadSpec('dismiss_comments', ['C1']);
  assert.deepEqual(dismiss, { type: 'null' });
  assert.deepEqual(checkPayload(dismiss, null), { ok: true, payload: null });
  assert.equal(checkPayload(dismiss, ['C1']).ok, false);
  assert.deepEqual(orderedSubset(['C1', 'C2'], ['C2', 'C1']), { ok: true, ids: ['C1', 'C2'] });
  assert.deepEqual(orderedSubset(['C1', 'C2'], ['C2', 'C3']), { ok: false, reason: 'unknown', id: 'C3' });
  assert.deepEqual(orderedSubset(['C1', 'C2'], ['C2', 'C2']), { ok: false, reason: 'duplicate', id: 'C2' });
});

test('refused: another rule version, an unknown mode or category, an action handler the category lacks, no actions, unknown fields', () => {
  assert.deepEqual(problems({ caps: { ...CAPS, rule_version: 'v2' } }), ['workflow: bindings.decisions.caps.rule_version: Expected "v1".']);
  assert.deepEqual(problems({ caps: { ...CAPS, mode: 'auto' } }), ['workflow: bindings.decisions.caps.mode: Expected "human" or "propose" or "arbiter".']);
  assert.deepEqual(problems({ caps: { ...CAPS, category_handler: 'budget' } }), ['workflow: bindings.decisions.caps.category_handler: Unknown decision category handler.']);
  assert.deepEqual(problems({ caps: { ...CAPS, actions: { stop: 'stop', accept: 'retry' } } }), ['workflow: bindings.decisions.caps.actions.accept: Not an action handler of the category.']);
  assert.deepEqual(problems({ caps: { ...CAPS, actions: {}, arbitration: { ...ARBITER, actions: [] } } }), [
    'workflow: bindings.decisions.caps.actions: At least one action is required.',
    'workflow: bindings.decisions.caps.arbitration.actions: Must be at least 1.',
  ]);
  assert.deepEqual(problems({ caps: { ...CAPS, note: 'x' } }), ['workflow: bindings.decisions.caps.note: Unknown field.']);
  assert.deepEqual(problems({ 'Caps': CAPS }), ['workflow: bindings.decisions.Caps: Names must match ^[a-z][a-z0-9_-]*$.']);
});

test('refused: a category handler bound twice, arbitration in the human mode or missing outside it, foreign or repeated arbitration actions', () => {
  assert.deepEqual(problems({ caps: CAPS, more: { ...CAPS, actions: { stop: 'stop' }, arbitration: { ...ARBITER, actions: ['stop'] } } }), ['workflow: bindings.decisions.more.category_handler: Each category handler is bound once.']);
  assert.deepEqual(problems({ caps: { ...CAPS, mode: 'human' } }), ['workflow: bindings.decisions.caps.arbitration: The human mode takes no arbitration.']);
  const { arbitration: _dropped, ...bare } = CAPS;
  assert.deepEqual(problems({ caps: { ...bare, mode: 'propose' } }), ['workflow: bindings.decisions.caps.arbitration: Required field is missing.']);
  assert.deepEqual(problems({ caps: { ...CAPS, arbitration: { ...ARBITER, actions: ['retry'] } } }), ['workflow: bindings.decisions.caps.arbitration.actions.0: Not an action of this decision.']);
  assert.deepEqual(problems({ caps: { ...CAPS, arbitration: { ...ARBITER, actions: ['accept', 'accept'] } } }), ['workflow: bindings.decisions.caps.arbitration.actions: Actions must be distinct.']);
});

test('refused: a disputed vendor\'s alias of the same vendor, of a command, or of no action; each vendor is required', () => {
  assert.deepEqual(problems({ caps: { ...CAPS, arbitration: { ...ARBITER, disputed_vendors: { claude: 'judge_c', codex: 'judge_c' } } } }), [
    'workflow: bindings.decisions.caps.arbitration.disputed_vendors.claude: Must name an agent action of codex, the other vendor.',
  ]);
  assert.deepEqual(problems({ caps: { ...CAPS, arbitration: { ...ARBITER, disputed_vendors: { claude: 'run', codex: 'judge_x' } } } }), [
    'workflow: bindings.decisions.caps.arbitration.disputed_vendors.claude: Must name an agent action of codex, the other vendor.',
    'workflow: bindings.decisions.caps.arbitration.disputed_vendors.codex: Must name an agent action of claude, the other vendor.',
  ]);
  assert.deepEqual(problems({ caps: { ...CAPS, arbitration: { ...ARBITER, disputed_vendors: { claude: 'nobody', codex: 'judge_c' } } } }), ['workflow: bindings.decisions.caps.arbitration.disputed_vendors.claude: Unknown action.']);
  assert.deepEqual(problems({ caps: { ...CAPS, arbitration: { ...ARBITER, disputed_vendors: { claude: 'judge_x' } } } }), ['workflow: bindings.decisions.caps.arbitration.disputed_vendors.codex: Required field is missing.']);
});

test('offers: a binding\'s actions the stop allows, in the registry\'s order, each with its payload', () => {
  const workflow = validateEffectiveWorkflow({ ...BASE, bindings: { ...BASE.bindings, decisions: { caps: { ...CAPS, actions: { accept: 'accept', halt: 'stop' } } } } });
  const { binding } = decisionBinding(workflow, 'cap_reached')!;
  assert.equal(decisionBinding(workflow, 'simplify_offered'), undefined);
  assert.deepEqual(offersFor(binding, ['stop', 'accept']), [
    { action: 'halt', handler: 'stop', payload: { type: 'null' } },
    { action: 'accept', handler: 'accept', payload: { type: 'null' } },
  ]);
  assert.deepEqual(offersFor(binding, ['stop']).map((offer) => offer.action), ['halt']);
  assert.deepEqual(payloadSpec('settle_findings', ['R1']), { type: 'array', required_ids: ['R1'], choices: ['accept_risk', 'must_fix'] });
});

test('payloads: null for every action but settle_findings; a settlement names every required ID once with a known choice, strict items only', () => {
  const nothing = payloadSpec('retry', []);
  assert.deepEqual(checkPayload(nothing, null), { ok: true, payload: null });
  for (const payload of [undefined, [], {}, 'null', 0]) {
    assert.equal(checkPayload(nothing, payload).ok, false);
  }
  const settle = payloadSpec('settle_findings', ['R1', 'R10']);
  assert.deepEqual(checkPayload(settle, [{ choice: 'must_fix', id: 'R10' }, { id: 'R1', choice: 'accept_risk' }]), { ok: true, payload: [{ id: 'R1', choice: 'accept_risk' }, { id: 'R10', choice: 'must_fix' }] });
  const refused = [null, [], [{ id: 'R1', choice: 'accept_risk' }], [{ id: 'R1', choice: 'accept_risk' }, { id: 'R1', choice: 'must_fix' }, { id: 'R10', choice: 'must_fix' }],
    [{ id: 'R1', choice: 'accept' }, { id: 'R10', choice: 'must_fix' }], [{ id: 'R1', choice: 'accept_risk', why: '' }, { id: 'R10', choice: 'must_fix' }], [['R1', 'accept_risk'], { id: 'R10', choice: 'must_fix' }],
    [{ id: 'R2', choice: 'must_fix' }, { id: 'R1', choice: 'accept_risk' }, { id: 'R10', choice: 'must_fix' }]];
  for (const payload of refused) {
    assert.equal(checkPayload(settle, payload).ok, false, JSON.stringify(payload));
  }
});
