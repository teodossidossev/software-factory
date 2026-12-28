// The evaluator's limits (src/workflow-evaluator.ts) and the limits of a workflow file
// (src/workflow-schema.ts, src/workflow-graph.ts): backward and self edges refused without a cap,
// the capped self retry, edges sharing an endpoint counted apart, the uses at and below a cap,
// unresolved cap settings, capped forward edges checked but not charged, the job-wide iteration cap across edges, both provider cost caps (at
// the cap, disabled, incomplete and zero usage), the provider limit's wait, its exact reset, the
// manual stop and the cost stop on wake; the classic template's limits and its separate Fix caps,
// kept through an overlay, and the limits' field types.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { E2E_FIX_ROUNDS } from '../src/e2e-command.js';
import type { ResultFinding } from '../src/review-results.js';
import { TEST_FIX_ROUNDS } from '../src/test-command.js';
import { buildWorkflow, type EffectiveWorkflow, loadWorkflow, WorkflowError } from '../src/workflow.js';
import { dispatchBudgetStop, evaluateCommand, evaluateSequential, type UsageTotal, type WorkflowContext, type WorkflowPosition, type WorkflowResult } from '../src/workflow-evaluator.js';
import { effectiveCaps, type FrozenBudgetFuse } from '../src/workflow-budget.js';
import { STOCK_EDGES } from '../src/execution/workflow-dispatch-adapters.js';

const BINDINGS = {
  executors: { claude: { kind: 'agent', handler: 'claude' }, human: { kind: 'human', handler: 'human' } },
  actions: { think: { executor: 'claude', handler: 'think' }, ask: { executor: 'human', handler: 'ask' } },
};
const NO_CAPS = { iterations: null, cost_usd: null, codex_tokens: null };

function template(children: unknown[], transitions: unknown[], limits: Record<string, unknown> = NO_CAPS): string {
  return JSON.stringify({ schema_version: 1, id: 'mini', facts: ['go'], bindings: BINDINGS, limits, flow: { id: 'root', kind: 'sequential', children }, transitions });
}

const mini = (children: unknown[], transitions: unknown[], limits: Record<string, unknown> = NO_CAPS): EffectiveWorkflow => buildWorkflow('mini', template(children, transitions, limits)).workflow;

// The diagnostics of a template that does not validate, as field path and message.
function problems(text: string): string[] {
  try {
    buildWorkflow('mini', text);
  } catch (error) {
    assert.ok(error instanceof WorkflowError);
    return error.diagnostics.map((diagnostic) => `${diagnostic.path}: ${diagnostic.message}`);
  }
  assert.fail('the template validated');
}

const step = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ id, executor: 'claude', action: 'think', ...extra });
const edge = (id: string, node: string, status: string, to: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ id, from: { node, status }, to, ...extra });
const at = (stepId: string, extra: Partial<WorkflowPosition> = {}): WorkflowPosition => ({ stepId, attempt: 'a1', iterations: 0, edgeUses: {}, ...extra });
const blocker: ResultFinding = { severity: 'blocker', path: 'src/x.ts', line: 3, text: 'broken', source: 'codex' };
const result = (stepId: string, status: WorkflowResult['status'], findings: ResultFinding[] = []): WorkflowResult => ({ stepId, attempt: 'a1', status, findings });
const used = (total: number, complete = true): UsageTotal => ({ total, complete });
const context = (extra: Partial<WorkflowContext> = {}): WorkflowContext => ({
  facts: {}, results: {}, now: 0, edgeCapSettings: {}, usage: { claude_usd: used(0), codex_tokens: used(0) }, ...extra,
});

test('a backward or self edge without its own cap is a graph error; a capped self edge validates', () => {
  assert.deepEqual(problems(template([step('a'), step('b')], [edge('back', 'b', 'fail', 'a'), edge('self', 'b', 'findings', 'b')])), [
    'transitions.0.cap: A backward or self transition requires a cap.',
    'transitions.1.cap: A backward or self transition requires a cap.',
  ]);
  // A cap names one of the two settings only, and carries no stalled-round counter.
  assert.deepEqual(problems(template([step('a')], [edge('self', 'a', 'fail', 'a', { cap: { setting: 'SF_MAX_TURNS' } })])), ['transitions.0.cap: Expected number.']);
  assert.deepEqual(problems(template([step('a')], [edge('self', 'a', 'fail', 'a', { cap: { setting: 'SF_MAX_ITERATIONS', counter: 'stalled_review_rounds' } })])), ['transitions.0.cap: Expected number.']);
  const workflow = mini([step('a')], [edge('self', 'a', 'fail', 'a', { cap: 1 }), edge('gate', 'a', 'findings', 'a', { cap: { setting: 'SF_GATE_MAX_ROUNDS' } })]);
  assert.deepEqual(workflow.transitions?.map((transition) => transition.cap), [1, { setting: 'SF_GATE_MAX_ROUNDS' }]);
});

test('cap: null is a command edge\'s alone: an ordinary edge refuses it, a backward command edge without a cap still needs one, the schema keeps null', () => {
  const say = { all: [{ fact: 'command_say', equals: true }, { fact: 'stuck', equals: true }] };
  const facts = (text: string): string => text.replace('"facts":["go"]', '"facts":["go","command_say","stuck"]');
  assert.deepEqual(problems(facts(template([step('a'), step('b')], [edge('back', 'b', 'fail', 'a', { cap: null }), edge('on', 'a', 'pass', 'b', { cap: null })]))), [
    'transitions.0.cap: Only a command edge may be uncapped (cap: null).',
    'transitions.1.cap: Only a command edge may be uncapped (cap: null).',
  ]);
  assert.deepEqual(problems(facts(template([step('a'), step('b')], [edge('back', 'b', 'fail', 'a', { when: say })]))), [
    'transitions.0.cap: A backward or self transition requires a cap (a command edge may say cap: null).',
  ]);
  const workflow = buildWorkflow('mini', facts(template([step('a'), step('b')], [edge('back', 'b', 'fail', 'a', { when: say, cap: null }), edge('self', 'b', 'needs_human', 'b', { when: say, cap: null })]))).workflow;
  assert.deepEqual(workflow.transitions?.map((transition) => transition.cap), [null, null]);
});

test('a command edge passes no cap and charges no counter, whatever the counters, on any result; a capped ordinary edge still stops at its cap; the cost caps stop both', () => {
  const say = { all: [{ fact: 'command_say', equals: true }, { fact: 'stuck', equals: true }] };
  const text = template([step('a'), step('b')], [edge('again', 'b', 'findings', 'a', { cap: 1 }), edge('told', 'b', 'needs_human', 'a', { when: say, cap: null }), edge('told_pass', 'b', 'pass', 'b', { when: say, cap: null })], { iterations: 1, cost_usd: 2, codex_tokens: null })
    .replace('"facts":["go"]', '"facts":["go","command_say","stuck"]');
  const workflow = buildWorkflow('mini', text).workflow;
  const spent = at('b', { iterations: 7, edgeUses: { 0: 1, 1: 40 } });
  const command = (status: WorkflowResult['status'], claude = used(0)): unknown => evaluateCommand(workflow, spent, 'say', context({ facts: { stuck: true }, results: { b: result('b', status) }, usage: { claude_usd: claude, codex_tokens: used(0) } }));
  // Repeated Says: past the iteration cap and any count, uncharged, on needs_human and on a pass alike.
  assert.deepEqual(command('needs_human'), { kind: 'decision', decision: { source: spent, findings: [], kind: 'back', to: 'a', rule: { kind: 'edge', edgeId: 'told', edgeIndex: 1 }, iterationDelta: 0 } });
  assert.deepEqual(command('pass'), { kind: 'decision', decision: { source: spent, findings: [], kind: 'retry', to: 'b', rule: { kind: 'edge', edgeId: 'told_pass', edgeIndex: 2 }, iterationDelta: 0 } });
  // The cost caps stay: a command edge stops at an exhausted budget before it dispatches; incomplete usage below the cap goes on.
  for (const complete of [true, false]) {
    assert.partialDeepStrictEqual(command('needs_human', used(2, complete)), { kind: 'decision', decision: { kind: 'needs_human', reason: { code: 'cost_cap', usage: 'claude_usd' } } });
  }
  assert.partialDeepStrictEqual(command('needs_human', used(1, false)), { kind: 'decision', decision: { kind: 'back', to: 'a', rule: { kind: 'edge', edgeId: 'told' } } });
  // The ordinary edge beside it is capped and counted as before.
  assert.partialDeepStrictEqual(evaluateSequential(workflow, spent, result('b', 'findings', [blocker]), context()), { kind: 'needs_human', reason: { code: 'edge_cap', edgeId: 'again', cap: 1 } });
  // A miss of a declared command falls back: no edge for the status, no current result.
  assert.deepEqual(command('fail'), { kind: 'fallback' });
  assert.deepEqual(evaluateCommand(workflow, spent, 'say', context({ facts: { stuck: true } })), { kind: 'fallback' });
});

test('a capped self edge retries the step, charging the iteration and its own edge once', () => {
  const workflow = mini([step('a'), step('b')], [edge('again', 'a', 'fail', 'a', { cap: 2 })]);
  assert.deepEqual(evaluateSequential(workflow, at('a', { iterations: 4, edgeUses: { 0: 1 } }), result('a', 'fail'), context()), {
    source: at('a', { iterations: 4, edgeUses: { 0: 1 } }), findings: [], kind: 'retry', to: 'a', rule: { kind: 'edge', edgeId: 'again', edgeIndex: 0 }, iterationDelta: 1, incrementEdgeIndex: 0,
  });
  // A pass never takes a backward or self edge, even one declared for it.
  const passing = mini([step('a'), step('b')], [edge('again', 'a', 'pass', 'a', { cap: 2 }), edge('back', 'b', 'pass', 'a', { cap: 2 })]);
  assert.partialDeepStrictEqual(evaluateSequential(passing, at('a'), result('a', 'pass'), context()), { kind: 'advance', to: 'b', iterationDelta: 0 });
  assert.partialDeepStrictEqual(evaluateSequential(passing, at('b'), result('b', 'pass'), context()), { kind: 'advance', to: null, iterationDelta: 0 });
});

test('the uses below the cap pass and the use at it stops; edges sharing an endpoint count apart (classic tests_fix and e2e_fix)', async () => {
  const workflow = mini([step('a'), step('b')], [edge('back', 'b', 'findings', 'a', { cap: 2 })]);
  const back = (uses: Partial<Record<number, number>>): unknown => evaluateSequential(workflow, at('b', { edgeUses: uses }), result('b', 'findings', [blocker]), context());
  const accepted = (uses: Partial<Record<number, number>>): unknown => ({ source: at('b', { edgeUses: uses }), findings: [blocker], kind: 'back', to: 'a', rule: { kind: 'edge', edgeId: 'back', edgeIndex: 0 }, iterationDelta: 1, incrementEdgeIndex: 0 });
  assert.deepEqual(back({}), accepted({}));
  assert.deepEqual(back({ 0: 0 }), accepted({ 0: 0 }));
  assert.deepEqual(back({ 0: 1 }), accepted({ 0: 1 }));
  assert.deepEqual(back({ 0: 2 }), { source: at('b', { edgeUses: { 0: 2 } }), findings: [blocker], kind: 'needs_human', at: 'b', reason: { code: 'edge_cap', edgeId: 'back', edgeIndex: 0, cap: 2 }, iterationDelta: 0 });
  assert.partialDeepStrictEqual(back({ 0: 3 }), { kind: 'needs_human', reason: { code: 'edge_cap' } });
  // Another edge's count does not touch this one's.
  assert.deepEqual(back({ 1: 9 }), accepted({ 1: 9 }));

  const classic = (await loadWorkflow('demo', await realpath(await mkdtemp(join(tmpdir(), 'sf-limits-'))))).workflow;
  const facts = { fix_due: true };
  const uses = { 2: 2 };
  assert.deepEqual(evaluateSequential(classic, at('tests', { edgeUses: uses }), result('tests', 'fail'), context({ facts })), {
    source: at('tests', { edgeUses: uses }), findings: [], kind: 'needs_human', at: 'tests', reason: { code: 'edge_cap', edgeId: 'tests_fix', edgeIndex: 2, cap: 2 }, iterationDelta: 0,
  });
  assert.deepEqual(evaluateSequential(classic, at('e2e', { edgeUses: uses }), result('e2e', 'fail'), context({ facts })), {
    source: at('e2e', { edgeUses: uses }), findings: [], kind: 'back', to: 'fix', rule: { kind: 'edge', edgeId: 'e2e_fix', edgeIndex: 3 }, iterationDelta: 1, incrementEdgeIndex: 3,
  });
  // The fix step skipped: the edge has no eligible destination, and the failure is unhandled.
  assert.partialDeepStrictEqual(evaluateSequential(classic, at('e2e'), result('e2e', 'fail'), context({ facts: { fix_due: false } })), { kind: 'needs_human', reason: { code: 'unhandled_result' } });
});

test('a failure edge at its cap leads on once when the caller names it: it counts as usual, every other edge and every later evaluation stops, and so do the round and cost limits', () => {
  const back = edge('back', 'b', 'fail', 'a', { cap: 2 });
  const workflow = mini([step('a'), step('b')], [back, edge('again', 'b', 'findings', 'b', { cap: 1 })]);
  const spent = at('b', { iterations: 3, edgeUses: { 0: 2, 1: 1 } });
  const decide = (pastCap?: number, position = spent, status: 'fail' | 'findings' = 'fail', extra: Partial<WorkflowContext> = {}, of = workflow): unknown =>
    evaluateSequential(of, position, result('b', status, status === 'findings' ? [blocker] : []), context(extra), undefined, pastCap);
  const capped = { kind: 'needs_human', at: 'b', iterationDelta: 0, reason: { code: 'edge_cap', edgeId: 'back', edgeIndex: 0, cap: 2 } };
  assert.deepEqual(decide(0), { source: spent, findings: [], kind: 'back', to: 'a', rule: { kind: 'edge', edgeId: 'back', edgeIndex: 0 }, iterationDelta: 1, incrementEdgeIndex: 0 });
  // Without the index, with that of another edge, and at the next failure it stops.
  assert.partialDeepStrictEqual(decide(), capped);
  assert.partialDeepStrictEqual(decide(1), capped);
  assert.partialDeepStrictEqual(decide(undefined, at('b', { iterations: 4, edgeUses: { 0: 3, 1: 1 } })), capped);
  // The index lets no edge pass that another result selects.
  const other = { kind: 'needs_human', reason: { code: 'edge_cap', edgeId: 'again', edgeIndex: 1, cap: 1 } };
  assert.partialDeepStrictEqual(decide(0, spent, 'findings'), other);
  assert.partialDeepStrictEqual(decide(1, spent, 'findings'), other);
  // A self edge is one retry more.
  const self = mini([step('a'), step('b')], [edge('self', 'b', 'fail', 'b', { cap: 2 })]);
  assert.partialDeepStrictEqual(decide(0, spent, 'fail', {}, self), { kind: 'retry', to: 'b', iterationDelta: 1, incrementEdgeIndex: 0 });
  // An edge whose cap has no value stays stopped.
  const unset = mini([step('a'), step('b')], [edge('back', 'b', 'fail', 'a', { cap: { setting: 'SF_GATE_MAX_ROUNDS' } })]);
  assert.partialDeepStrictEqual(decide(0, spent, 'fail', {}, unset), { kind: 'needs_human', reason: { code: 'unresolved_edge_cap' } });
  // The limits of the whole job hold, and nothing is counted then.
  const limited = (limits: Record<string, unknown>): EffectiveWorkflow => mini([step('a'), step('b')], [back], { ...NO_CAPS, ...limits });
  for (const [stopped, code] of [
    [decide(0, spent, 'fail', {}, limited({ iterations: 3 })), 'iteration_cap'],
    [decide(0, spent, 'fail', { usage: { claude_usd: used(5), codex_tokens: used(0) } }, limited({ cost_usd: 5 })), 'cost_cap'],
  ] as const) {
    assert.partialDeepStrictEqual(stopped, { kind: 'needs_human', reason: { code }, iterationDelta: 0 });
    assert.equal(Object.hasOwn(stopped as object, 'incrementEdgeIndex'), false, code);
  }
});

test('a cap naming a setting reads the caller\'s resolved value; unresolved, zero, negative or fractional values stop before traversal', async () => {
  const workflow = mini([step('a'), step('b')], [edge('back', 'b', 'fail', 'a', { cap: { setting: 'SF_GATE_MAX_ROUNDS' } })]);
  const decide = (settings: WorkflowContext['edgeCapSettings'], uses = 0): unknown => evaluateSequential(workflow, at('b', { edgeUses: { 0: uses } }), result('b', 'fail'), context({ edgeCapSettings: settings }));
  const unresolved = { kind: 'needs_human', at: 'b', reason: { code: 'unresolved_edge_cap', edgeId: 'back', edgeIndex: 0 }, iterationDelta: 0 };
  assert.partialDeepStrictEqual(decide({}), unresolved);
  assert.partialDeepStrictEqual(decide({ SF_MAX_ITERATIONS: 5 }), unresolved);
  assert.partialDeepStrictEqual(decide({ SF_GATE_MAX_ROUNDS: 0 }), unresolved);
  assert.partialDeepStrictEqual(decide({ SF_GATE_MAX_ROUNDS: -1 }), unresolved);
  assert.partialDeepStrictEqual(decide({ SF_GATE_MAX_ROUNDS: 1.5 }), unresolved);
  assert.partialDeepStrictEqual(decide(Object.create({ SF_GATE_MAX_ROUNDS: 5 }) as WorkflowContext['edgeCapSettings']), unresolved);
  assert.partialDeepStrictEqual(decide({ SF_GATE_MAX_ROUNDS: 2 }, 1), { kind: 'back', to: 'a', iterationDelta: 1, incrementEdgeIndex: 0 });
  assert.partialDeepStrictEqual(decide({ SF_GATE_MAX_ROUNDS: 2 }, 2), { kind: 'needs_human', reason: { code: 'edge_cap', cap: 2 } });
  assert.partialDeepStrictEqual(decide({ SF_GATE_MAX_ROUNDS: Number.MAX_SAFE_INTEGER }, Number.MAX_SAFE_INTEGER - 1), { kind: 'back' });
  // Classic's review_fix reads SF_MAX_ITERATIONS.
  const classic = (await loadWorkflow('demo', await realpath(await mkdtemp(join(tmpdir(), 'sf-limits-'))))).workflow;
  const round = (settings: WorkflowContext['edgeCapSettings']): unknown => evaluateSequential(classic, at('review_round', { edgeUses: { 0: 3 } }), result('review_round', 'findings', [blocker]), context({ facts: { fix_due: true }, edgeCapSettings: settings }));
  assert.partialDeepStrictEqual(round({ SF_MAX_ITERATIONS: 3 }), { kind: 'needs_human', reason: { code: 'edge_cap', edgeId: 'review_fix', edgeIndex: 0, cap: 3 } });
  assert.partialDeepStrictEqual(round({ SF_MAX_ITERATIONS: 4 }), { kind: 'back', to: 'fix', incrementEdgeIndex: 0 });
  assert.partialDeepStrictEqual(round({ SF_GATE_MAX_ROUNDS: 4 }), { kind: 'needs_human', reason: { code: 'unresolved_edge_cap', edgeId: 'review_fix' } });
});

test('a selected capped forward edge checks its cap too: below it the edge advances uncharged; at it, or with its setting unresolved, it stops', () => {
  const workflow = mini([step('a'), step('b'), step('c')], [edge('skip', 'a', 'pass', 'c', { cap: 2 }), edge('gated', 'b', 'fail', 'c', { cap: { setting: 'SF_GATE_MAX_ROUNDS' } })]);
  const skip = (uses: Partial<Record<number, number>>): unknown => evaluateSequential(workflow, at('a', { edgeUses: uses, iterations: 7 }), result('a', 'pass'), context());
  assert.deepEqual(skip({}), { source: at('a', { iterations: 7 }), findings: [], kind: 'advance', to: 'c', rule: { kind: 'edge', edgeId: 'skip', edgeIndex: 0 }, iterationDelta: 0 });
  assert.deepEqual(skip({ 0: 1 }), { source: at('a', { edgeUses: { 0: 1 }, iterations: 7 }), findings: [], kind: 'advance', to: 'c', rule: { kind: 'edge', edgeId: 'skip', edgeIndex: 0 }, iterationDelta: 0 });
  assert.deepEqual(skip({ 0: 2 }), { source: at('a', { edgeUses: { 0: 2 }, iterations: 7 }), findings: [], kind: 'needs_human', at: 'a', reason: { code: 'edge_cap', edgeId: 'skip', edgeIndex: 0, cap: 2 }, iterationDelta: 0 });
  const gated = (settings: WorkflowContext['edgeCapSettings'], uses = 0): unknown => evaluateSequential(workflow, at('b', { edgeUses: { 1: uses } }), result('b', 'fail'), context({ edgeCapSettings: settings }));
  assert.deepEqual(gated({}), { source: at('b', { edgeUses: { 1: 0 } }), findings: [], kind: 'needs_human', at: 'b', reason: { code: 'unresolved_edge_cap', edgeId: 'gated', edgeIndex: 1 }, iterationDelta: 0 });
  assert.partialDeepStrictEqual(gated({ SF_GATE_MAX_ROUNDS: 0 }), { kind: 'needs_human', reason: { code: 'unresolved_edge_cap', edgeId: 'gated' } });
  assert.partialDeepStrictEqual(gated({ SF_GATE_MAX_ROUNDS: 1 }, 1), { kind: 'needs_human', reason: { code: 'edge_cap', edgeId: 'gated', cap: 1 } });
  const passed = evaluateSequential(workflow, at('b', { edgeUses: { 1: 0 } }), result('b', 'fail'), context({ edgeCapSettings: { SF_GATE_MAX_ROUNDS: 1 } }));
  assert.deepEqual(passed, { source: at('b', { edgeUses: { 1: 0 } }), findings: [], kind: 'advance', to: 'c', rule: { kind: 'edge', edgeId: 'gated', edgeIndex: 1 }, iterationDelta: 0 });
  assert.equal('incrementEdgeIndex' in passed, false);
});

test('the iteration cap counts the backward and self traversals of every edge together, and stops at equality', () => {
  const workflow = mini([step('a'), step('b')], [edge('self_a', 'a', 'fail', 'a', { cap: 5 }), edge('back', 'b', 'fail', 'a', { cap: 5 })], { ...NO_CAPS, iterations: 2 });
  assert.partialDeepStrictEqual(evaluateSequential(workflow, at('b', { iterations: 1, edgeUses: { 0: 1 } }), result('b', 'fail'), context()), { kind: 'back', iterationDelta: 1, incrementEdgeIndex: 1 });
  assert.deepEqual(evaluateSequential(workflow, at('b', { iterations: 2, edgeUses: { 0: 2 } }), result('b', 'fail'), context()), {
    source: at('b', { iterations: 2, edgeUses: { 0: 2 } }), findings: [], kind: 'needs_human', at: 'b', reason: { code: 'iteration_cap', edgeId: 'back', edgeIndex: 1, cap: 2 }, iterationDelta: 0,
  });
  assert.partialDeepStrictEqual(evaluateSequential(workflow, at('a', { iterations: 2, edgeUses: { 1: 2 } }), result('a', 'fail'), context()), { kind: 'needs_human', reason: { code: 'iteration_cap', edgeId: 'self_a' } });
  // The edge's own cap is checked first.
  assert.partialDeepStrictEqual(evaluateSequential(workflow, at('a', { iterations: 2, edgeUses: { 0: 5 } }), result('a', 'fail'), context()), { kind: 'needs_human', reason: { code: 'edge_cap', edgeId: 'self_a' } });
  // Forward moves are not counted against it.
  assert.partialDeepStrictEqual(evaluateSequential(workflow, at('a', { iterations: 9 }), result('a', 'pass'), context()), { kind: 'advance', to: 'b', iterationDelta: 0 });
});

test('cost caps: Claude USD and Codex tokens each stop at their cap before a dispatch, also when the usage is incomplete; incomplete usage below a cap goes on; disabled caps read nothing', () => {
  const children = [step('a'), step('b')];
  const transitions = [edge('back', 'b', 'fail', 'a', { cap: 9 })];
  const capped = mini(children, transitions, { iterations: null, cost_usd: 1.5, codex_tokens: 1000 });
  const decide = (claude: UsageTotal, codex: UsageTotal, position = at('a'), current = result('a', 'pass')): unknown =>
    evaluateSequential(capped, position, current, context({ usage: { claude_usd: claude, codex_tokens: codex } }));
  const stop = (code: string, usage: string): unknown => ({ kind: 'needs_human', at: 'a', reason: { code, usage }, iterationDelta: 0 });
  assert.partialDeepStrictEqual(decide(used(1.49), used(999)), { kind: 'advance', to: 'b' });
  assert.partialDeepStrictEqual(decide(used(1.5), used(0)), stop('cost_cap', 'claude_usd'));
  assert.partialDeepStrictEqual(decide(used(0), used(1000)), stop('cost_cap', 'codex_tokens'));
  assert.partialDeepStrictEqual(decide(used(2), used(2000)), stop('cost_cap', 'claude_usd'));
  assert.partialDeepStrictEqual(decide(used(0.1, false), used(1000)), stop('cost_cap', 'codex_tokens'));
  assert.partialDeepStrictEqual(decide(used(1.5, false), used(10)), stop('cost_cap', 'claude_usd'));
  assert.partialDeepStrictEqual(decide(used(0.1), used(1000, false)), stop('cost_cap', 'codex_tokens'));
  // Below its cap an incomplete total stops nothing.
  assert.partialDeepStrictEqual(decide(used(1.49, false), used(10)), { kind: 'advance', to: 'b' });
  assert.partialDeepStrictEqual(decide(used(0.1), used(999, false)), { kind: 'advance', to: 'b' });
  assert.partialDeepStrictEqual(decide(used(0, false), used(0, false)), { kind: 'advance', to: 'b' });
  assert.partialDeepStrictEqual(decide(used(0), used(0)), { kind: 'advance', to: 'b' });
  // Before an entry dispatch and a backward one, which is then not charged.
  assert.partialDeepStrictEqual(evaluateSequential(capped, at('a', { attempt: null }), undefined, context({ usage: { claude_usd: used(1.5), codex_tokens: used(0) } })), stop('cost_cap', 'claude_usd'));
  const absolute = (total: number, cap = 1.5) => ({ code: 'cost_cap', usage: 'claude_usd', provider: 'claude', measured_total: total, effective_cap: cap, source: 'absolute' });
  assert.deepEqual(decide(used(1.5), used(0), at('b'), result('b', 'fail')), { source: at('b'), findings: [], kind: 'needs_human', at: 'b', reason: absolute(1.5), iterationDelta: 0 });
  // Completion dispatches nothing.
  assert.partialDeepStrictEqual(decide(used(9), used(9000), at('b'), result('b', 'pass')), { kind: 'advance', to: null, rule: { kind: 'complete' } });
  // One cap disabled: its usage is not read, incomplete or over.
  const claudeOnly = mini(children, transitions, { iterations: null, cost_usd: 1.5, codex_tokens: null });
  assert.partialDeepStrictEqual(evaluateSequential(claudeOnly, at('a'), result('a', 'pass'), context({ usage: { claude_usd: used(1), codex_tokens: used(1e12, false) } })), { kind: 'advance', to: 'b' });
  const none = mini(children, transitions);
  assert.partialDeepStrictEqual(evaluateSequential(none, at('a'), result('a', 'pass'), context({ usage: { claude_usd: used(1e9, false), codex_tokens: used(1e12, false) } })), { kind: 'advance', to: 'b' });
});

test('a provider-limited failure waits before the reset, ahead of any edge; at the exact reset auto retries the step uncharged, manual stops, and a cost cap stops on wake', () => {
  const workflow = mini([step('a'), step('b')], [edge('again', 'a', 'fail', 'a', { cap: 3 }), edge('on', 'a', 'fail', 'b')], { iterations: null, cost_usd: 2, codex_tokens: null });
  const resets = '2026-12-12T10:00:00.000Z';
  const reset = Date.parse(resets);
  const limit = (policy: 'auto' | 'manual'): WorkflowContext['providerLimit'] => ({ provider: 'claude', resets_at: resets, policy });
  const decide = (now: number, policy: 'auto' | 'manual', claude = used(0)): unknown =>
    evaluateSequential(workflow, at('a', { iterations: 1, edgeUses: { 0: 1 } }), result('a', 'fail', [blocker]), context({ now, providerLimit: limit(policy), usage: { claude_usd: claude, codex_tokens: used(0) } }));
  const source = at('a', { iterations: 1, edgeUses: { 0: 1 } });
  assert.deepEqual(decide(reset - 1, 'auto'), { source, findings: [blocker], kind: 'wait', providerLimit: limit('auto'), iterationDelta: 0 });
  assert.deepEqual(decide(reset - 1, 'manual'), { source, findings: [blocker], kind: 'wait', providerLimit: limit('manual'), iterationDelta: 0 });
  assert.deepEqual(decide(reset, 'auto'), { source, findings: [blocker], kind: 'retry', to: 'a', rule: { kind: 'provider_reset' }, iterationDelta: 0 });
  assert.deepEqual(decide(reset + 60_000, 'auto'), { source, findings: [blocker], kind: 'retry', to: 'a', rule: { kind: 'provider_reset' }, iterationDelta: 0 });
  assert.deepEqual(decide(reset, 'manual'), { source, findings: [blocker], kind: 'needs_human', at: 'a', reason: { code: 'manual_reset' }, iterationDelta: 0 });
  const reason = { code: 'cost_cap', usage: 'claude_usd', provider: 'claude', measured_total: 2, effective_cap: 2, source: 'absolute' } as const;
  assert.deepEqual(decide(reset, 'auto', used(2)), { source, findings: [blocker], kind: 'needs_human', at: 'a', reason, iterationDelta: 0 });
  assert.deepEqual(decide(reset, 'auto', used(2, false)), { source, findings: [blocker], kind: 'needs_human', at: 'a', reason, iterationDelta: 0 });
  assert.deepEqual(decide(reset, 'auto', used(1, false)), { source, findings: [blocker], kind: 'retry', to: 'a', rule: { kind: 'provider_reset' }, iterationDelta: 0 });
  // Only a failure is provider-limited; a pass beside a reported limit advances as usual.
  assert.partialDeepStrictEqual(evaluateSequential(workflow, at('a'), result('a', 'pass'), context({ now: reset - 1, providerLimit: limit('auto') })), { kind: 'advance', to: 'b' });
  assert.throws(() => evaluateSequential(workflow, at('a'), result('a', 'fail'), context({ providerLimit: { provider: 'codex', resets_at: 'soon', policy: 'auto' } })), /resets_at is not a valid time/);
});

test('classic: its limits are the classic defaults with the evaluator\'s caps off, its Fix edges capped apart, all kept through an overlay', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sf-limits-')));
  const { workflow } = await loadWorkflow('demo', root);
  assert.deepEqual(workflow.limits, {
    iterations: null, cost_usd: null, codex_tokens: null, calibrated_budget: false,
    stalled_review_rounds: 3, stalled_gate_rounds: 5,
    implementer_max_turns: 150, implementer_turn_limit_continues: 1, review_max_turns: 60,
    gate_token_budget: { tokens_per_block: 5_000_000, changed_lines_per_block: 2000 },
  });
  const caps = Object.fromEntries((workflow.transitions ?? []).map((transition) => [transition.id, transition.cap]));
  // The five result edges keep their caps; each of the 38 command edges after them is uncapped.
  assert.deepEqual(caps, {
    review_fix: { setting: 'SF_MAX_ITERATIONS' }, simplify_failed: undefined, tests_fix: TEST_FIX_ROUNDS, e2e_fix: E2E_FIX_ROUNDS, last_review_triage_fix: 1,
    ...Object.fromEntries(STOCK_EDGES.map((edge) => [edge.id, null])),
  });
  assert.equal(STOCK_EDGES.length, 38);
  // The last two: a rebase conflict at Commit back to the owning Implementer step, uncapped.
  assert.deepEqual(STOCK_EDGES.slice(-2).map((edge) => [edge.id, edge.from.node, edge.from.status, edge.to, edge.cap]), [
    ['say_mr_conflict_implement', 'commit', 'needs_human', 'implement', null], ['say_mr_conflict_fix', 'commit', 'needs_human', 'fix', null],
  ]);
  assert.deepEqual((workflow.transitions ?? []).slice(5), STOCK_EDGES);
  assert.deepEqual([TEST_FIX_ROUNDS, E2E_FIX_ROUNDS], [2, 2]);
  await mkdir(join(root, 'workflows'));
  await writeFile(join(root, 'workflows', 'demo.yaml'), 'schema_version: 1\nextends: classic\nsteps:\n  simplify:\n    enabled: false\n');
  const overlaid = (await loadWorkflow('demo', root)).workflow;
  assert.deepEqual(overlaid.limits, workflow.limits);
  assert.deepEqual(overlaid.transitions, workflow.transitions);
});

test('limits: the three caps required and null or positive, cost_usd any positive finite number, the policies optional positive integers, turn continues zero too, the gate budget strict', () => {
  const children = [step('a')];
  const limits = (value: Record<string, unknown>): string[] => problems(template(children, [], value));
  const valid = (value: Record<string, unknown>): unknown => mini(children, [], value).limits;
  assert.deepEqual(limits({ iterations: null, cost_usd: null }), ['limits.codex_tokens: Required field is missing.']);
  assert.deepEqual(limits({}), ['limits.iterations: Required field is missing.', 'limits.cost_usd: Required field is missing.', 'limits.codex_tokens: Required field is missing.']);
  assert.deepEqual(valid({ iterations: 1, cost_usd: 0.0001, codex_tokens: 1 }), { iterations: 1, cost_usd: 0.0001, codex_tokens: 1, calibrated_budget: false });
  assert.deepEqual(valid({ ...NO_CAPS, implementer_turn_limit_continues: 0 }), { ...NO_CAPS, calibrated_budget: false, implementer_turn_limit_continues: 0 });
  assert.deepEqual(limits({ ...NO_CAPS, cost_usd: 0 }), ['limits.cost_usd: Must be greater than 0.']);
  assert.deepEqual(limits({ ...NO_CAPS, codex_tokens: 1.5 }), ['limits.codex_tokens: Expected int.']);
  assert.deepEqual(limits({ ...NO_CAPS, iterations: 0 }), ['limits.iterations: Must be greater than 0.']);
  for (const field of ['stalled_review_rounds', 'stalled_gate_rounds', 'implementer_max_turns', 'review_max_turns']) {
    assert.deepEqual(limits({ ...NO_CAPS, [field]: 0 }), [`limits.${field}: Must be greater than 0.`]);
    assert.deepEqual(limits({ ...NO_CAPS, [field]: null }), [`limits.${field}: Expected number.`]);
  }
  assert.deepEqual(limits({ ...NO_CAPS, implementer_turn_limit_continues: -1 }), ['limits.implementer_turn_limit_continues: Must be at least 0.']);
  assert.deepEqual(limits({ ...NO_CAPS, gate_token_budget: { tokens_per_block: 5 } }), ['limits.gate_token_budget.changed_lines_per_block: Required field is missing.']);
  assert.deepEqual(limits({ ...NO_CAPS, gate_token_budget: { tokens_per_block: 5, changed_lines_per_block: 0, extra: 1 } }), ['limits.gate_token_budget.changed_lines_per_block: Must be greater than 0.', 'limits.gate_token_budget.extra: Unknown field.']);
  assert.deepEqual(limits({ ...NO_CAPS, budget: 1 }), ['limits.budget: Unknown field.']);
  // A result predicate's blocking_severity is blocker or major.
  const predicate = (severity: string): string[] => problems(template(children, [edge('e', 'a', 'findings', 'a', { cap: 1, when: { result: 'a', status: 'findings', blocking_severity: severity } })]));
  assert.deepEqual(predicate('nit'), ['transitions.0.when.blocking_severity: Expected "blocker" or "major".']);
  assert.equal(mini(children, [edge('e', 'a', 'findings', 'a', { cap: 1, when: { result: 'a', status: 'findings', blocking_severity: 'major' } })]).transitions?.[0]?.when !== undefined, true);
});

// A frozen fuse (src/workflow-budget.ts) with these Claude and Codex medians; null: a sparse cohort.
function fuseOf(claude: number | null, codex: number | null): FrozenBudgetFuse {
  const entry = (median: number | null) => (median === null ? { median: null, warning: null, stop: null, reason: 'insufficient_samples' as const, measured: 2 } : { median, warning: median * 2, stop: median * 3, reason: null, measured: 5 });
  const coverage = { unpointed_runs: 0, undated_landings: 0, truncated: 0, unreadable: 0, events_skipped: 0, scan_incomplete: false };
  return { window_start: '2026-09-16T12:00:00.000Z', window_end: '2026-12-15T12:00:00.000Z', coverage, providers: { claude: entry(claude), codex: entry(codex) } };
}

test('budget fuse caps: the calibrated 3× stops inclusively, fractions kept; a lower absolute cap stops sooner, a tie is the absolute one; a sparse cohort keeps the absolute cap; incomplete usage below a cap goes on', () => {
  const children = [step('a'), step('b')];
  const workflow = (limits: Record<string, unknown>): EffectiveWorkflow => mini(children, [], { ...NO_CAPS, calibrated_budget: true, ...limits });
  const decide = (flow: EffectiveWorkflow, budget: WorkflowContext['budget'], claude: UsageTotal, codex = used(0)): unknown =>
    evaluateSequential(flow, at('a'), result('a', 'pass'), context({ usage: { claude_usd: claude, codex_tokens: codex }, ...(budget === undefined ? {} : { budget }) }));
  const cost = (usage: string, total: number, cap: number, source: string) => ({ kind: 'needs_human', at: 'a', reason: { code: 'cost_cap', usage, provider: usage === 'claude_usd' ? 'claude' : 'codex', measured_total: total, effective_cap: cap, source } });
  // Median 0.35 USD: warning 0.7, stop 1.05 (a fraction kept); 1.0499 goes on, 1.05 stops.
  const open = workflow({});
  const caps = effectiveCaps(open.limits, fuseOf(0.35, 1001));
  assert.deepEqual(caps, { caps: { claude_usd: { cap: 0.35 * 3, source: 'calibrated' }, codex_tokens: { cap: 3003, source: 'calibrated' } }, warnings: { claude_usd: 0.7, codex_tokens: 2002 } });
  assert.partialDeepStrictEqual(decide(open, caps, used(0.35 * 3 - 0.0001)), { kind: 'advance', to: 'b' });
  assert.partialDeepStrictEqual(decide(open, caps, used(0.35 * 3)), cost('claude_usd', 0.35 * 3, 0.35 * 3, 'calibrated'));
  assert.partialDeepStrictEqual(decide(open, caps, used(0), used(3003)), cost('codex_tokens', 3003, 3003, 'calibrated'));
  // The warning alone never stops.
  assert.partialDeepStrictEqual(decide(open, caps, used(0.9), used(2500)), { kind: 'advance', to: 'b' });
  // A lower absolute cap stops sooner; an equal one wins the tie; a higher one leaves the calibrated stop.
  // Median 0.5: the calibrated stop is 1.5.
  for (const [absolute, cap, source] of [[1, 1, 'absolute'], [1.5, 1.5, 'absolute'], [2, 1.5, 'calibrated']] as const) {
    const flow = workflow({ cost_usd: absolute });
    const budget = effectiveCaps(flow.limits, fuseOf(0.5, null));
    assert.deepEqual(budget.caps.claude_usd, { cap, source }, String(absolute));
    assert.partialDeepStrictEqual(decide(flow, budget, used(cap - 0.001)), { kind: 'advance', to: 'b' }, String(absolute));
    assert.partialDeepStrictEqual(decide(flow, budget, used(cap)), cost('claude_usd', cap, cap, source), String(absolute));
  }
  // A sparse Codex cohort: no calibrated cap, the absolute one (or none) applies.
  const sparse = workflow({ codex_tokens: 500 });
  const sparseCaps = effectiveCaps(sparse.limits, fuseOf(1, null));
  assert.deepEqual([sparseCaps.caps.codex_tokens, sparseCaps.warnings.codex_tokens], [{ cap: 500, source: 'absolute' }, null]);
  assert.partialDeepStrictEqual(decide(sparse, sparseCaps, used(0), used(500)), cost('codex_tokens', 500, 500, 'absolute'));
  assert.deepEqual(effectiveCaps(open.limits, fuseOf(null, null)).caps, { claude_usd: null, codex_tokens: null });
  // A measured total at a calibrated cap stops, incomplete or not; incomplete usage below it goes on.
  assert.partialDeepStrictEqual(decide(open, caps, used(0.1, false), used(3003)), cost('codex_tokens', 3003, 3003, 'calibrated'));
  assert.partialDeepStrictEqual(decide(open, caps, used(0.35 * 3, false)), cost('claude_usd', 0.35 * 3, 0.35 * 3, 'calibrated'));
  assert.partialDeepStrictEqual(decide(open, caps, used(0.1, false), used(10, false)), { kind: 'advance', to: 'b' });
  // Without a budget the absolute caps alone apply: an opted-out job, a legacy snapshot.
  assert.partialDeepStrictEqual(decide(open, undefined, used(1e9, false)), { kind: 'advance', to: 'b' });
  assert.equal(dispatchBudgetStop(workflow({ cost_usd: 1 }), { claude_usd: used(1), codex_tokens: used(0) })?.code, 'cost_cap');
});
