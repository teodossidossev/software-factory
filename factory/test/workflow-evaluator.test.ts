// The sequential evaluator (src/workflow-evaluator.ts) and its conditions
// (src/workflow-conditions.ts) on validated workflows: entry, completion, forward jumps, the first
// matching edge in order, skipped steps, nested predicates with missing inputs, the current result
// over the stored one, every status and severity, nit- and advice-only findings, mixed blocking
// findings, the classic Simplify recovery, human and parallel destinations, result mismatches,
// unhandled results, and evaluation that is deterministic and changes none of its inputs.
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ResultFinding, ResultSeverity } from '../src/review-results.js';
import { buildWorkflow, type EffectiveWorkflow, loadWorkflow } from '../src/workflow.js';
import { evaluatePredicate, highestBlocking } from '../src/workflow-conditions.js';
import {
  COMMAND_FACTS, COMMAND_KINDS, evaluateCommand, evaluateSequential, isCommandEdge, type WorkflowContext, type WorkflowPosition, type WorkflowResult,
} from '../src/workflow-evaluator.js';
import type { Predicate } from '../src/workflow-schema.js';

const BINDINGS = {
  executors: { claude: { kind: 'agent', handler: 'claude' }, human: { kind: 'human', handler: 'human' } },
  actions: { think: { executor: 'claude', handler: 'think' }, ask: { executor: 'human', handler: 'ask' } },
};

// A validated template "mini" (JSON is YAML 1.2) with a sequential root.
function mini(children: unknown[], transitions: unknown[] = [], facts: string[] = ['go', 'other']): EffectiveWorkflow {
  const template = { schema_version: 1, id: 'mini', facts, bindings: BINDINGS, limits: { iterations: null, cost_usd: null, codex_tokens: null }, flow: { id: 'root', kind: 'sequential', children }, transitions };
  return buildWorkflow('mini', JSON.stringify(template)).workflow;
}

const step = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ id, executor: 'claude', action: 'think', ...extra });
const human = (id: string): Record<string, unknown> => ({ id, executor: 'human', action: 'ask' });
const when = (fact: string, equals = true): { fact: string; equals: boolean } => ({ fact, equals });
const edge = (id: string, node: string, status: string, to: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ id, from: { node, status }, to, ...extra });

const at = (stepId: string, attempt: string | null = 'a1', extra: Partial<WorkflowPosition> = {}): WorkflowPosition => ({ stepId, attempt, iterations: 0, edgeUses: {}, ...extra });
const finding = (severity: ResultSeverity, text: string = severity): ResultFinding => ({ severity, path: null, line: null, text, source: 'claude' });
const result = (stepId: string, status: WorkflowResult['status'], findings: ResultFinding[] = [], attempt = 'a1'): WorkflowResult => ({ stepId, attempt, status, findings });
const context = (extra: Partial<WorkflowContext> = {}): WorkflowContext => ({
  facts: {}, results: {}, now: 0, edgeCapSettings: {},
  usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } },
  ...extra,
});

async function classic(): Promise<EffectiveWorkflow> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sf-evaluator-')));
  return (await loadWorkflow('demo', root)).workflow;
}

test('entry: the supplied eligible node, else its first eligible successor; a sequence enters its first eligible descendant; a null attempt', () => {
  const workflow = mini([step('a'), step('b', { when: when('go') }), { id: 'seq', kind: 'sequential', children: [step('c', { optional: true, enabled: false }), step('d')] }]);
  const base = { source: at('a', null), findings: [], iterationDelta: 0 };
  assert.deepEqual(evaluateSequential(workflow, at('a', null), undefined, context()), { ...base, kind: 'advance', to: 'a', rule: { kind: 'entry' } });
  assert.deepEqual(evaluateSequential(workflow, at('b', null), undefined, context()), { ...base, source: at('b', null), kind: 'advance', to: 'd', rule: { kind: 'entry' } });
  assert.deepEqual(evaluateSequential(workflow, at('b', null), undefined, context({ facts: { go: true } })), { ...base, source: at('b', null), kind: 'advance', to: 'b', rule: { kind: 'entry' } });
  assert.deepEqual(evaluateSequential(workflow, at('seq', null), undefined, context()), { ...base, source: at('seq', null), kind: 'advance', to: 'd', rule: { kind: 'entry' } });
  assert.deepEqual(evaluateSequential(workflow, at('root', null), undefined, context()), { ...base, source: at('root', null), kind: 'advance', to: 'a', rule: { kind: 'entry' } });
});

test('completion: a pass at the last step, and an entry with nothing eligible left, complete with to null', () => {
  const workflow = mini([step('a'), step('b', { when: when('go') })]);
  assert.deepEqual(evaluateSequential(workflow, at('a'), result('a', 'pass'), context()), { source: at('a'), findings: [], iterationDelta: 0, kind: 'advance', to: null, rule: { kind: 'complete' } });
  assert.deepEqual(evaluateSequential(workflow, at('b', null), undefined, context({ facts: { go: false } })), { source: at('b', null), findings: [], iterationDelta: 0, kind: 'advance', to: null, rule: { kind: 'complete' } });
  const nested = mini([{ id: 'seq', kind: 'sequential', children: [step('a'), { id: 'inner', kind: 'sequential', children: [step('b')] }] }, step('c')]);
  assert.deepEqual(evaluateSequential(nested, at('b'), result('b', 'pass'), context()), { source: at('b'), findings: [], iterationDelta: 0, kind: 'advance', to: 'c', rule: { kind: 'sequential' } });
});

test('a forward jump skips the steps between; the first matching edge in order wins, an edge with a false or unknown when or an ineligible destination is passed over', () => {
  const workflow = mini([step('a'), step('b'), step('c', { when: when('other') }), step('d'), step('e')], [
    edge('to_c', 'a', 'pass', 'c'),
    edge('to_d_if', 'a', 'pass', 'd', { when: when('go') }),
    edge('to_e', 'a', 'pass', 'e'),
    edge('to_b', 'a', 'pass', 'b'),
  ]);
  const jump = (facts: Record<string, boolean>): unknown => evaluateSequential(workflow, at('a'), result('a', 'pass'), context({ facts }));
  const to = (target: string, edgeId: string, edgeIndex: number): unknown => ({ source: at('a'), findings: [], iterationDelta: 0, kind: 'advance', to: target, rule: { kind: 'edge', edgeId, edgeIndex } });
  assert.deepEqual(jump({ other: true }), to('c', 'to_c', 0));
  assert.deepEqual(jump({ other: false, go: true }), to('d', 'to_d_if', 1));
  assert.deepEqual(jump({ other: false, go: false }), to('e', 'to_e', 2));
  assert.deepEqual(jump({}), to('e', 'to_e', 2));
  // An edge of another status never matches.
  const statuses = mini([step('a'), step('b'), step('c')], [edge('on_fail', 'a', 'fail', 'c')]);
  assert.deepEqual(evaluateSequential(statuses, at('a'), result('a', 'pass'), context()), { source: at('a'), findings: [], iterationDelta: 0, kind: 'advance', to: 'b', rule: { kind: 'sequential' } });
});

test('skips: a disabled optional step and a step whose when is false or unknown are skipped on the way forward', () => {
  const workflow = mini([step('a'), step('off', { optional: true, enabled: false }), step('no', { when: when('go') }), step('maybe', { when: when('other') }), step('z')]);
  assert.equal((evaluateSequential(workflow, at('a'), result('a', 'pass'), context({ facts: { go: false } })) as { to: string }).to, 'z');
  assert.equal((evaluateSequential(workflow, at('a'), result('a', 'pass'), context({ facts: { go: false, other: true } })) as { to: string }).to, 'maybe');
  const enabled = mini([step('a'), step('opt', { optional: true, enabled: true }), step('z')]);
  assert.equal((evaluateSequential(enabled, at('a'), result('a', 'pass'), context()) as { to: string }).to, 'opt');
});

test('predicates: three-valued all, any and not; missing facts and results are unknown, under not too; only true matches', () => {
  const T: Predicate = { fact: 'yes', equals: true };
  const F: Predicate = { fact: 'yes', equals: false };
  const U: Predicate = { fact: 'missing', equals: true };
  const conditions = { facts: { yes: true }, results: {} };
  const truth = (predicate: Predicate): boolean | undefined => evaluatePredicate(predicate, conditions);
  assert.deepEqual([truth(T), truth(F), truth(U)], [true, false, undefined]);
  assert.deepEqual([truth({ not: T }), truth({ not: F }), truth({ not: U }), truth({ not: { not: U } })], [false, true, undefined, undefined]);
  assert.deepEqual([truth({ all: [T, F] }), truth({ all: [U, F] }), truth({ all: [T, U] }), truth({ all: [T, T] }), truth({ all: [] })], [false, false, undefined, true, true]);
  assert.deepEqual([truth({ any: [F, T] }), truth({ any: [U, T] }), truth({ any: [F, U] }), truth({ any: [F, F] }), truth({ any: [] })], [true, true, undefined, false, false]);
  assert.equal(truth({ all: [{ any: [U, { not: F }] }, { not: { all: [F, U] } }] }), true);
  assert.equal(truth({ result: 'ghost', status: 'pass' }), undefined);
  assert.equal(truth({ not: { result: 'ghost', status: 'pass' } }), undefined);
  // An inherited name is no fact and no result.
  assert.equal(truth({ fact: 'toString', equals: true }), undefined);
  assert.equal(truth({ not: { result: 'constructor', status: 'pass' } }), undefined);
  // In a workflow: a step whose nested when is unknown is skipped; true runs it.
  const workflow = mini([step('a'), step('b', { when: { all: [when('go'), { not: when('other') }] } }), step('c')]);
  assert.equal((evaluateSequential(workflow, at('a'), result('a', 'pass'), context({ facts: { go: true } })) as { to: string }).to, 'c');
  assert.equal((evaluateSequential(workflow, at('a'), result('a', 'pass'), context({ facts: { go: true, other: false } })) as { to: string }).to, 'b');
});

test('the current result takes precedence over the stored one of its node; other nodes\' stored results are read', () => {
  const workflow = mini([step('a'), step('b'), step('c'), step('d')], [
    edge('a_failed_before', 'b', 'pass', 'd', { when: { result: 'a', status: 'fail' } }),
    edge('b_passed', 'b', 'pass', 'c', { when: { result: 'b', status: 'pass' } }),
  ]);
  const stored = { a: result('a', 'fail'), b: result('b', 'fail', [], 'old') };
  assert.equal((evaluateSequential(workflow, at('b'), result('b', 'pass'), context({ results: stored })) as { to: string }).to, 'd');
  assert.equal((evaluateSequential(workflow, at('b'), result('b', 'pass'), context({ results: { b: result('b', 'fail', [], 'old') } })) as { to: string }).to, 'c');
  // A step's when reads the current result too.
  const gated = mini([step('a'), step('b', { when: { result: 'a', status: 'pass' } }), step('c')]);
  assert.equal((evaluateSequential(gated, at('a'), result('a', 'pass'), context({ results: { a: result('a', 'fail', [], 'old') } })) as { to: string }).to, 'b');
});

test('statuses and severities: blockers and majors make findings, nits and advice alone count as a pass, blocking_severity matches the highest blocking severity', () => {
  assert.equal(highestBlocking([finding('nit'), finding('major'), finding('blocker')]), 'blocker');
  assert.equal(highestBlocking([finding('advice'), finding('major')]), 'major');
  assert.equal(highestBlocking([finding('nit'), finding('advice')]), undefined);
  assert.equal(highestBlocking([]), undefined);
  const workflow = mini([step('a'), step('b'), step('blocked'), step('majored'), step('passed'), step('failed')], [
    edge('blocker', 'a', 'findings', 'blocked', { when: { result: 'a', status: 'findings', blocking_severity: 'blocker' } }),
    edge('major', 'a', 'findings', 'majored', { when: { result: 'a', status: 'findings', blocking_severity: 'major' } }),
    edge('pass', 'a', 'pass', 'passed', { when: { result: 'a', status: 'pass' } }),
    edge('fail', 'a', 'fail', 'failed'),
  ]);
  const to = (status: WorkflowResult['status'], findings: ResultFinding[]): unknown => {
    const decision = evaluateSequential(workflow, at('a'), result('a', status, findings), context());
    return decision.kind === 'needs_human' ? decision.reason.code : (decision as { to: string | null }).to;
  };
  assert.equal(to('findings', [finding('major'), finding('blocker')]), 'blocked');
  assert.equal(to('findings', [finding('nit'), finding('major')]), 'majored');
  assert.equal(to('findings', [finding('nit')]), 'passed');
  assert.equal(to('findings', [finding('advice')]), 'passed');
  assert.equal(to('findings', []), 'passed');
  assert.equal(to('pass', []), 'passed');
  assert.equal(to('fail', []), 'failed');
  assert.equal(to('fail', [finding('nit')]), 'failed');
  assert.equal(to('needs_human', []), 'result_needs_human');
  // A blocking_severity on a result without a blocking finding never matches.
  assert.equal(evaluatePredicate({ result: 'a', status: 'pass', blocking_severity: 'major' }, { facts: {}, results: { a: result('a', 'findings', [finding('nit')]) } }), false);
});

test('nit- and advice-only findings advance in order with the findings carried in their order; mixed blocking findings without an edge stop, findings carried', () => {
  const workflow = mini([step('a'), step('b')]);
  const light = [finding('advice', 'first'), finding('nit', 'second'), finding('advice', 'third')];
  assert.deepEqual(evaluateSequential(workflow, at('a'), result('a', 'findings', light), context()), { source: at('a'), findings: light, iterationDelta: 0, kind: 'advance', to: 'b', rule: { kind: 'sequential' } });
  const mixed = [finding('nit', 'n'), finding('major', 'm'), finding('advice', 'v'), finding('blocker', 'b')];
  assert.deepEqual(evaluateSequential(workflow, at('a'), result('a', 'findings', mixed), context()), { source: at('a'), findings: mixed, iterationDelta: 0, kind: 'needs_human', at: 'a', reason: { code: 'unhandled_result' } });
  assert.deepEqual(evaluateSequential(workflow, at('a'), result('a', 'fail'), context()), { source: at('a'), findings: [], iterationDelta: 0, kind: 'needs_human', at: 'a', reason: { code: 'unhandled_result' } });
});

test('a result of another step or attempt stops as a mismatch; a needs_human result stops', () => {
  const workflow = mini([step('a'), step('b')]);
  const mismatch = { kind: 'needs_human', at: 'a', reason: { code: 'result_mismatch' } };
  assert.partialDeepStrictEqual(evaluateSequential(workflow, at('a'), result('b', 'pass'), context()), mismatch);
  assert.partialDeepStrictEqual(evaluateSequential(workflow, at('a'), result('a', 'pass', [], 'a2'), context()), mismatch);
  assert.partialDeepStrictEqual(evaluateSequential(workflow, at('a', null), result('a', 'pass'), context()), mismatch);
  assert.partialDeepStrictEqual(evaluateSequential(workflow, at('a'), result('a', 'needs_human', [finding('nit')]), context()), { kind: 'needs_human', at: 'a', reason: { code: 'result_needs_human' }, findings: [finding('nit')] });
  assert.throws(() => evaluateSequential(workflow, at('ghost'), undefined, context()), /The workflow has no node "ghost"\./);
});

test('classic: Simplify\'s ordinary failure and its advice-only suggestions both go on into the MR preparation, a parallel destination returned whole', async () => {
  const workflow = await classic();
  const failed = evaluateSequential(workflow, at('simplify'), result('simplify', 'fail'), context());
  assert.deepEqual(failed, { source: at('simplify'), findings: [], iterationDelta: 0, kind: 'advance', to: 'mr_prep', rule: { kind: 'edge', edgeId: 'simplify_failed', edgeIndex: 1 } });
  const advice = [finding('advice', 'inline it')];
  assert.deepEqual(evaluateSequential(workflow, at('simplify'), result('simplify', 'findings', advice), context()), { source: at('simplify'), findings: advice, iterationDelta: 0, kind: 'advance', to: 'mr_prep', rule: { kind: 'sequential' } });
});

test('classic: parallel groups are opaque destinations, a human step stops on arrival, and a step inside a parallel group has no sequential successor', async () => {
  const workflow = await classic();
  assert.deepEqual(evaluateSequential(workflow, at('implement'), result('implement', 'pass'), context({ facts: { fix_due: false } })), { source: at('implement'), findings: [], iterationDelta: 0, kind: 'advance', to: 'review_round', rule: { kind: 'sequential' } });
  assert.deepEqual(evaluateSequential(workflow, at('review_round'), result('review_round', 'pass'), context({ facts: { review_enabled: false } })), { source: at('review_round'), findings: [], iterationDelta: 0, kind: 'needs_human', at: 'review_stop', reason: { code: 'human_step' } });
  assert.partialDeepStrictEqual(evaluateSequential(workflow, at('review_round'), result('review_round', 'pass'), context({ facts: { review_enabled: true } })), { kind: 'advance', to: 'clean' });
  assert.partialDeepStrictEqual(evaluateSequential(workflow, at('review_stop', null), undefined, context({ facts: { review_enabled: false } })), { kind: 'needs_human', at: 'review_stop', reason: { code: 'human_step' } });
  assert.partialDeepStrictEqual(evaluateSequential(workflow, at('clean'), result('clean', 'pass'), context({ facts: { simplify_due: false } })), { kind: 'advance', to: 'mr_prep' });
  assert.partialDeepStrictEqual(evaluateSequential(workflow, at('last_review'), result('last_review', 'pass'), context()), { kind: 'advance', to: 'evidence' });
  assert.partialDeepStrictEqual(evaluateSequential(workflow, at('evidence'), result('evidence', 'pass'), context()), { kind: 'advance', to: 'commit' });
  assert.partialDeepStrictEqual(evaluateSequential(workflow, at('commit'), result('commit', 'pass'), context({ facts: { handover_due: false } })), { kind: 'advance', to: null, rule: { kind: 'complete' } });
  assert.throws(() => evaluateSequential(workflow, at('tests'), result('tests', 'pass'), context()), /inside a parallel group/);
  // A forward edge onto a human step stops there, citing the edge.
  const edged = mini([step('a'), step('b'), human('h')], [edge('ask', 'a', 'pass', 'h')]);
  assert.deepEqual(evaluateSequential(edged, at('a'), result('a', 'pass'), context()), { source: at('a'), findings: [], iterationDelta: 0, kind: 'needs_human', at: 'h', reason: { code: 'human_step', edgeId: 'ask', edgeIndex: 0 } });
});

// Every object and array of the value frozen, so a write anywhere throws.
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

test('evaluation is deterministic and changes none of its inputs; the decision shares no container with them', () => {
  const workflow = deepFreeze(mini([step('a'), step('b')], [edge('again', 'a', 'findings', 'a', { cap: 3 })]));
  const position = deepFreeze(at('a', 'a1', { iterations: 1, edgeUses: { 0: 1 } }));
  const current = deepFreeze(result('a', 'findings', [finding('blocker'), finding('nit')]));
  const ctx = deepFreeze(context({ facts: { go: true }, results: { b: result('b', 'pass') } }));
  const snapshot = structuredClone({ workflow, position, current, ctx });
  const first = evaluateSequential(workflow, position, current, ctx);
  const second = evaluateSequential(workflow, position, current, ctx);
  assert.deepEqual(first, second);
  assert.deepEqual({ workflow, position, current, ctx }, snapshot);
  assert.deepEqual(first, { source: position, findings: current.findings, iterationDelta: 1, incrementEdgeIndex: 0, kind: 'retry', to: 'a', rule: { kind: 'edge', edgeId: 'again', edgeIndex: 0 } });
  assert.notEqual(first.source, position);
  assert.notEqual(first.source.edgeUses, position.edgeUses);
  assert.notEqual(first.findings, current.findings);
});

// A workflow whose commands clean and fix are declared by edges from b: clean a forward edge on a
// pass, fix a capped backward edge on blocking findings reading another command fact too.
const COMMANDS = ['go', 'other', 'command_clean', 'command_fix', 'command_say'];
function commanded(): EffectiveWorkflow {
  return mini([step('a'), step('b'), step('c'), step('d')], [
    edge('clean_jump', 'b', 'pass', 'd', { when: when('command_clean') }),
    edge('fix_back', 'b', 'findings', 'a', { when: { all: [when('command_fix'), { not: when('command_say') }] }, cap: 1 }),
  ], COMMANDS);
}

test('commands: an undeclared command falls back to the classic one; the classic template declares Accept, Simplify, Retry and Say at its stops alone', async () => {
  assert.deepEqual(evaluateCommand(commanded(), at('b'), 'review', context({ results: { b: result('b', 'pass') } })), { kind: 'fallback' });
  // say is read under the not of fix_back's when: declared, and no edge of its own matches: the classic Say.
  assert.deepEqual(evaluateCommand(commanded(), at('b'), 'say', context({ results: { b: result('b', 'findings', [finding('major')]) } })), { kind: 'fallback' });
  assert.deepEqual(evaluateCommand(commanded(), at('b'), 'retry', context({ results: { b: result('b', 'pass') } })), { kind: 'fallback' });
  const workflow = await classic();
  assert.deepEqual(COMMAND_KINDS.filter((kind) => (workflow.transitions ?? []).some((transition) => isCommandEdge(transition, kind))), ['say', 'accept', 'simplify', 'retry']);
  for (const kind of COMMAND_KINDS) {
    // No stop fact holds after a passing turn: every command is the classic one's.
    assert.deepEqual(evaluateCommand(workflow, at('implement'), kind, context({ results: { implement: result('implement', 'pass') } })), { kind: 'fallback' });
  }
  assert.deepEqual(COMMAND_FACTS, {
    say: 'command_say', fix: 'command_fix', clean: 'command_clean', review: 'command_review', accept: 'command_accept', settle: 'command_settle', simplify: 'command_simplify', retry: 'command_retry',
  });
  assert.throws(() => evaluateCommand(commanded(), at('b'), 'toString' as never, context()), /not one a workflow routes/);
});

test('commands: a declared command takes its edge from the cursor on the current attempt\'s result; its fact alone is true in the copied facts', () => {
  const workflow = commanded();
  const pass = context({ results: { b: result('b', 'pass') } });
  assert.deepEqual(evaluateCommand(workflow, at('b'), 'clean', pass), {
    kind: 'decision', decision: { source: at('b'), findings: [], iterationDelta: 0, kind: 'advance', to: 'd', rule: { kind: 'edge', edgeId: 'clean_jump', edgeIndex: 0 } },
  });
  // The other command facts are cleared even when the caller's facts set them.
  const blocking = context({ facts: { command_say: true, command_clean: true }, results: { b: result('b', 'findings', [finding('major')]) } });
  // A command edge is the user's: uncharged, and past its cap too (ADR 0005's 2026-11-16 amendment).
  assert.deepEqual(evaluateCommand(workflow, at('b'), 'fix', blocking), {
    kind: 'decision', decision: { source: at('b'), findings: [finding('major')], iterationDelta: 0, kind: 'back', to: 'a', rule: { kind: 'edge', edgeId: 'fix_back', edgeIndex: 1 } },
  });
  const used = at('b', 'a1', { edgeUses: { 1: 1 } });
  assert.deepEqual(evaluateCommand(workflow, used, 'fix', blocking), {
    kind: 'decision', decision: { source: used, findings: [finding('major')], iterationDelta: 0, kind: 'back', to: 'a', rule: { kind: 'edge', edgeId: 'fix_back', edgeIndex: 1 } },
  });
});

test('commands: a declared miss falls back to the classic command: another status, no result, another attempt\'s result, another node, an attempt not begun', () => {
  const workflow = commanded();
  assert.deepEqual(evaluateCommand(workflow, at('b'), 'clean', context({ results: { b: result('b', 'findings', [finding('blocker')]) } })), { kind: 'fallback' });
  assert.deepEqual(evaluateCommand(workflow, at('b'), 'clean', context()), { kind: 'fallback' });
  assert.deepEqual(evaluateCommand(workflow, at('b'), 'clean', context({ results: { b: result('b', 'pass', [], 'a0') } })), { kind: 'fallback' });
  assert.deepEqual(evaluateCommand(workflow, at('c'), 'clean', context({ results: { c: result('c', 'pass'), b: result('b', 'pass') } })), { kind: 'fallback' });
  assert.deepEqual(evaluateCommand(workflow, at('b', null), 'clean', context({ results: { b: result('b', 'pass') } })), { kind: 'fallback' });
  // fix_back reads a findings result: a pass misses it, so fix falls back.
  assert.deepEqual(evaluateCommand(workflow, at('b'), 'fix', context({ results: { b: result('b', 'pass') } })), { kind: 'fallback' });
});

test('commands: the result routing never takes a command edge, whatever the facts say', () => {
  const workflow = commanded();
  const facts = { command_clean: true, command_fix: true, command_say: false };
  assert.deepEqual(evaluateSequential(workflow, at('b'), result('b', 'pass'), context({ facts })), { source: at('b'), findings: [], iterationDelta: 0, kind: 'advance', to: 'c', rule: { kind: 'sequential' } });
  assert.deepEqual(evaluateSequential(workflow, at('b'), result('b', 'findings', [finding('blocker')]), context({ facts })), {
    source: at('b'), findings: [finding('blocker')], iterationDelta: 0, kind: 'needs_human', at: 'b', reason: { code: 'unhandled_result' },
  });
  assert.equal(isCommandEdge(workflow.transitions![1]!), true);
  assert.equal(isCommandEdge(workflow.transitions![1]!, 'say'), true);
  assert.equal(isCommandEdge(workflow.transitions![1]!, 'clean'), false);
});
