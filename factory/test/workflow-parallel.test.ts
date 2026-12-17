// The parallel groups (src/workflow-parallel.ts) and the sequential evaluator within a branch
// (src/workflow-evaluator.ts's branchId) on validated workflows: the plan's frozen and filtered
// membership, the join's default, every status and the empty group, pending children after an
// early failure, stale and foreign completions, a replaced child's descendants, waits and retries
// within a branch, the branch boundary, a planned step child dispatched by its frozen eligibility,
// a branch's earlier findings through its settlement into the join, deferred edges up to the outermost group they leave (the
// classic tests_fix through mr_prep to a delivery join), finding identity and order, group
// predicates, competing edges, human stops, cap boundaries, one charge, and evaluation that is
// deterministic and changes none of its inputs.
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ResultFinding, ResultSeverity } from '../src/review-results.js';
import { buildWorkflow, type EffectiveWorkflow, loadWorkflow } from '../src/workflow.js';
import { evaluatePredicate } from '../src/workflow-conditions.js';
import { evaluateCommand, evaluateSequential, type WorkflowContext, type WorkflowDecision, type WorkflowPosition, type WorkflowResult } from '../src/workflow-evaluator.js';
import {
  type ChildAttempts, evaluateParallel, type ParallelCompletion, type ParallelJoined, type ParallelPlan, type ParallelPosition, planParallel, settleBranch,
} from '../src/workflow-parallel.js';

const BINDINGS = {
  executors: { claude: { kind: 'agent', handler: 'claude' }, human: { kind: 'human', handler: 'human' } },
  actions: { think: { executor: 'claude', handler: 'think' }, ask: { executor: 'human', handler: 'ask' } },
};
const NO_CAPS = { iterations: null, cost_usd: null, codex_tokens: null };

function mini(children: unknown[], transitions: unknown[] = [], limits: Record<string, unknown> = NO_CAPS, facts: string[] = ['go', 'other', 'fix_due']): EffectiveWorkflow {
  const template = { schema_version: 1, id: 'mini', facts, bindings: BINDINGS, limits, flow: { id: 'root', kind: 'sequential', children }, transitions };
  return buildWorkflow('mini', JSON.stringify(template)).workflow;
}

const step = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ id, executor: 'claude', action: 'think', ...extra });
const human = (id: string): Record<string, unknown> => ({ id, executor: 'human', action: 'ask' });
const par = (id: string, children: unknown[], extra: Record<string, unknown> = { join: 'all_pass' }): Record<string, unknown> => ({ id, kind: 'parallel', ...extra, children });
const seq = (id: string, children: unknown[]): Record<string, unknown> => ({ id, kind: 'sequential', children });
const when = (fact: string, equals = true): { fact: string; equals: boolean } => ({ fact, equals });
const edge = (id: string, node: string, status: string, to: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ id, from: { node, status }, to, ...extra });

const finding = (severity: ResultSeverity, text: string = severity, extra: Partial<ResultFinding> = {}): ResultFinding => ({ severity, path: null, line: null, text, source: 'claude', ...extra });
const result = (stepId: string, status: WorkflowResult['status'], findings: ResultFinding[] = [], attempt = `${stepId}-1`): WorkflowResult => ({ stepId, attempt, status, findings });
const done = (child: WorkflowResult, descendantResults: readonly WorkflowResult[] = [], groupAttempt = 'g1'): ParallelCompletion => ({ groupAttempt, result: child, descendantResults });
const pos = (stepId: string, attempt = 'g1', extra: Partial<Omit<WorkflowPosition, 'attempt'>> = {}): ParallelPosition => ({ stepId, attempt, iterations: 0, edgeUses: {}, ...extra });
const at = (stepId: string, attempt: string | null = `${stepId}-1`, extra: Partial<WorkflowPosition> = {}): WorkflowPosition => ({ stepId, attempt, iterations: 0, edgeUses: {}, ...extra });
const attemptsOf = (plan: ParallelPlan): ChildAttempts => Object.fromEntries(plan.childIds.map((id) => [id, `${id}-1`]));
const context = (extra: Partial<WorkflowContext> = {}): WorkflowContext => ({
  facts: {}, results: {}, now: 0, edgeCapSettings: {},
  usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } },
  ...extra,
});

// The group's join at attempt g1 over a plan frozen from ctx, with each planned child at its
// first attempt; fails the test while the group is pending.
function joinOf(workflow: EffectiveWorkflow, groupId: string, completions: ParallelCompletion[], ctx: WorkflowContext = context(), position: ParallelPosition = pos(groupId)): ParallelJoined {
  const plan = planParallel(workflow, position, ctx);
  const outcome = evaluateParallel(workflow, position, plan, attemptsOf(plan), completions, ctx);
  assert.equal(outcome.kind, 'joined');
  return outcome as ParallelJoined;
}

const reasonOf = (decision: WorkflowDecision): unknown => (decision.kind === 'needs_human' ? decision.reason : undefined);
const ruleOf = (decision: WorkflowDecision): unknown => ('rule' in decision ? decision.rule : undefined);
const decided = (position: WorkflowPosition, findings: ResultFinding[], rest: Record<string, unknown>): WorkflowDecision => ({ source: position, findings, iterationDelta: 0, ...rest } as WorkflowDecision);

async function classic(): Promise<EffectiveWorkflow> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sf-parallel-')));
  return (await loadWorkflow('demo', root)).workflow;
}

test('plan: the direct children eligible at entry in declaration order under the group ID and attempt; a step by enabled and when, a sequence by an eligible descendant, a nested group always', () => {
  const workflow = mini([step('start'), par('grp', [
    step('a'), step('b', { when: when('go') }), step('off', { optional: true, enabled: false }), seq('s', [step('s1', { when: when('other') })]), par('p2', []), step('c'),
  ]), step('after')]);
  assert.deepEqual(planParallel(workflow, pos('grp', 'g7'), context()), { groupId: 'grp', groupAttempt: 'g7', childIds: ['a', 'p2', 'c'] });
  assert.deepEqual(planParallel(workflow, pos('grp'), context({ facts: { go: true, other: true } })), { groupId: 'grp', groupAttempt: 'g1', childIds: ['a', 'b', 's', 'p2', 'c'] });
  // A result predicate counts on the context's results; unknown skips.
  const byResult = mini([step('start'), par('grp', [step('a', { when: { result: 'start', status: 'pass' } }), step('b')])]);
  assert.deepEqual(planParallel(byResult, pos('grp'), context()).childIds, ['b']);
  assert.deepEqual(planParallel(byResult, pos('grp'), context({ results: { start: result('start', 'pass') } })).childIds, ['a', 'b']);
  assert.throws(() => planParallel(workflow, pos('s'), context()), /not a parallel group/);
  assert.throws(() => planParallel(workflow, pos('a'), context()), /not a parallel group/);
  assert.throws(() => planParallel(workflow, { ...pos('grp'), attempt: null as unknown as string }, context()), /needs its attempt/);
});

test('membership is frozen at entry: a planned child stays outstanding when its when turns false, an unplanned one is not awaited when it turns true; an empty group passes at once', () => {
  const workflow = mini([step('start'), par('grp', [step('a'), step('b', { when: when('go') })]), step('after')]);
  const plan = planParallel(workflow, pos('grp'), context({ facts: { go: true } }));
  const later = context({ facts: { go: false } });
  assert.deepEqual(evaluateParallel(workflow, pos('grp'), plan, attemptsOf(plan), [done(result('a', 'pass'))], later), { kind: 'pending', outstanding: [{ childId: 'b', attempt: 'b-1' }] });
  const filtered = planParallel(workflow, pos('grp'), later);
  assert.deepEqual(filtered.childIds, ['a']);
  assert.equal(evaluateParallel(workflow, pos('grp'), filtered, attemptsOf(filtered), [done(result('a', 'pass'))], context({ facts: { go: true } })).kind, 'joined');
  const empty = mini([step('start'), par('grp', []), step('after')]);
  const joined = joinOf(empty, 'grp', []);
  assert.deepEqual(joined, {
    kind: 'joined', result: { stepId: 'grp', attempt: 'g1', status: 'pass', findings: [] }, descendantResults: [],
    decision: decided(pos('grp'), [], { kind: 'advance', to: 'after', rule: { kind: 'sequential' } }),
  });
});

test('join: command edges of the group and its subtree are passed over at the join, whatever the facts; a command at the group\'s attempt takes them', () => {
  const facts = ['go', 'command_retry', 'command_clean'];
  const workflow = mini([step('fix'), par('grp', [step('a'), step('b')]), step('after'), step('end')], [
    edge('retry_group', 'grp', 'findings', 'fix', { when: when('command_retry'), cap: 2 }),
    edge('clean_child', 'a', 'pass', 'end', { when: when('command_clean') }),
  ], NO_CAPS, facts);
  const ctx = context({ facts: { command_retry: true, command_clean: true } });
  const blocking = joinOf(workflow, 'grp', [done(result('a', 'pass')), done(result('b', 'findings', [finding('major', 'b')]))], ctx);
  assert.deepEqual(reasonOf(blocking.decision), { code: 'unhandled_result' });
  const passing = joinOf(workflow, 'grp', [done(result('a', 'pass')), done(result('b', 'pass'))], ctx);
  assert.deepEqual(ruleOf(passing.decision), { kind: 'sequential' });
  assert.equal(passing.decision.kind === 'advance' ? passing.decision.to : undefined, 'after');
  // The command at the group's attempt, on the joined result the caller keeps, takes its edge.
  const command = evaluateCommand(workflow, pos('grp'), 'retry', context({ results: { grp: blocking.result } }));
  assert.equal(command.kind === 'decision' ? command.decision.kind : command.kind, 'back');
});

test('join: a skipped child (never ran) is never a pass: with ran passes the join needs a human; a failure before it decides the join; a predicate on it never matches', () => {
  const workflow = mini([step('fix'), par('grp', [step('a'), step('b')]), step('after')], [edge('a_fix', 'a', 'fail', 'fix', { cap: 2 })]);
  const skipped = (stepId: string): WorkflowResult => ({ ...result(stepId, 'pass'), status: 'skipped' });
  const withPass = joinOf(workflow, 'grp', [done(result('a', 'pass')), done(skipped('b'))]);
  assert.deepEqual([withPass.result.status, reasonOf(withPass.decision)], ['needs_human', { code: 'result_needs_human' }]);
  const afterFail = joinOf(workflow, 'grp', [done(result('a', 'fail')), done(skipped('b'))], context({ facts: {} }));
  assert.deepEqual([afterFail.result.status, afterFail.decision.kind, ruleOf(afterFail.decision)], ['fail', 'back', { kind: 'edge', edgeId: 'a_fix', edgeIndex: 0 }]);
  assert.equal(evaluatePredicate({ result: 'b', status: 'pass' }, { facts: {}, results: { b: skipped('b') } }), false);
  assert.equal(evaluatePredicate({ not: { result: 'b', status: 'pass' } }, { facts: {}, results: { b: skipped('b') } }), true);
  // A skipped result at a sequential position neither advances nor takes an edge.
  assert.deepEqual(reasonOf(evaluateSequential(workflow, at('after'), skipped('after'), context())), { code: 'unhandled_result' });
});

test('join: an omitted join is all_pass, and joins as the explicit one does', () => {
  const omitted = mini([par('grp', [step('a'), step('b')], {}), step('after')]);
  const explicit = mini([par('grp', [step('a'), step('b')]), step('after')]);
  assert.equal((omitted.flow.children[0] as { join?: string }).join, 'all_pass');
  for (const statuses of [['pass', 'pass'], ['findings', 'pass'], ['fail', 'findings'], ['pass', 'needs_human']] as const) {
    const completions = [done(result('a', statuses[0], [finding('major', 'a')])), done(result('b', statuses[1]))];
    assert.deepEqual(joinOf(omitted, 'grp', completions), joinOf(explicit, 'grp', completions));
  }
});

test('every status: the worst child status in order needs_human, fail, findings, pass, under the group ID and attempt, with the routing each leads to', () => {
  const workflow = mini([step('start'), par('grp', [step('a'), step('b')]), step('after')]);
  const blocker = finding('blocker', 'broken');
  const nit = finding('nit', 'style');
  const cases: [WorkflowResult['status'], WorkflowResult['status'], ResultFinding[], WorkflowResult['status'], Record<string, unknown>][] = [
    ['pass', 'pass', [], 'pass', { kind: 'advance', to: 'after', rule: { kind: 'sequential' } }],
    // Findings without a blocker or major count as a pass at the join as at a step.
    ['findings', 'pass', [nit], 'findings', { kind: 'advance', to: 'after', rule: { kind: 'sequential' } }],
    ['findings', 'pass', [blocker], 'findings', { kind: 'needs_human', at: 'grp', reason: { code: 'unhandled_result' } }],
    ['pass', 'fail', [], 'fail', { kind: 'needs_human', at: 'grp', reason: { code: 'unhandled_result' } }],
    ['findings', 'fail', [blocker], 'fail', { kind: 'needs_human', at: 'grp', reason: { code: 'unhandled_result' } }],
    ['needs_human', 'pass', [], 'needs_human', { kind: 'needs_human', at: 'grp', reason: { code: 'result_needs_human' } }],
    ['fail', 'needs_human', [blocker], 'needs_human', { kind: 'needs_human', at: 'grp', reason: { code: 'result_needs_human' } }],
    ['findings', 'needs_human', [blocker], 'needs_human', { kind: 'needs_human', at: 'grp', reason: { code: 'result_needs_human' } }],
  ];
  for (const [first, second, findings, status, rest] of cases) {
    const joined = joinOf(workflow, 'grp', [done(result('a', first, findings)), done(result('b', second))]);
    assert.deepEqual(joined.result, { stepId: 'grp', attempt: 'g1', status, findings }, `${first}+${second}`);
    assert.deepEqual(joined.decision, decided(pos('grp'), findings, rest), `${first}+${second}`);
    assert.deepEqual(joined.descendantResults, [result('a', first, findings), result('b', second)]);
  }
});

test('an early failure leaves the group pending, the rest reported in plan order; stale, foreign and replaced completions do not count', () => {
  const workflow = mini([step('start'), par('grp', [step('a'), step('b', { when: when('go') }), step('c'), step('d')]), step('after')]);
  const plan = planParallel(workflow, pos('grp'), context());
  const childAttempts = { a: 'a-2', c: 'c-1', d: 'd-1' };
  const evaluate = (completions: ParallelCompletion[]): unknown => evaluateParallel(workflow, pos('grp'), plan, childAttempts, completions, context());
  const failed = done(result('c', 'fail'));
  assert.deepEqual(evaluate([failed]), { kind: 'pending', outstanding: [{ childId: 'a', attempt: 'a-2' }, { childId: 'd', attempt: 'd-1' }] });
  // Another group attempt's, an unplanned child's, a replaced attempt's and another group's child's.
  const ignored = [done(result('a', 'pass', [], 'a-2'), [], 'g0'), done(result('b', 'pass', [], 'b-1')), done(result('a', 'pass', [], 'a-1')), done(result('start', 'pass', [], 'start-1')), done(result('d', 'pass', [], 'd-1'), [], 'g2')];
  assert.deepEqual(evaluate([...ignored, failed]), { kind: 'pending', outstanding: [{ childId: 'a', attempt: 'a-2' }, { childId: 'd', attempt: 'd-1' }] });
  const joined = evaluate([...ignored, failed, done(result('a', 'pass', [], 'a-2')), done(result('d', 'pass'))]) as ParallelJoined;
  assert.equal(joined.result.status, 'fail');
  assert.deepEqual(joined.descendantResults.map((entry) => `${entry.stepId}:${entry.attempt}`), ['a:a-2', 'c:c-1', 'd:d-1']);
});

test('a replaced child loses its earlier completion with its descendants; the joined output carries the accepted children each followed by its own descendants', () => {
  const workflow = mini([step('start'), par('grp', [step('a'), seq('s', [step('s1'), step('s2')])]), step('after')]);
  const plan = planParallel(workflow, pos('grp'), context());
  const first = done(result('s', 'fail', [finding('major', 'old')], 's-1'), [result('s1', 'fail', [finding('major', 'old')], 's1-1')]);
  const second = done(result('s', 'pass', [], 's-2'), [result('s1', 'pass', [], 's1-2'), result('s2', 'pass', [], 's2-1')]);
  const leaf = done(result('a', 'pass'));
  assert.deepEqual(evaluateParallel(workflow, pos('grp'), plan, { a: 'a-1', s: 's-2' }, [leaf, first], context()), { kind: 'pending', outstanding: [{ childId: 's', attempt: 's-2' }] });
  const joined = evaluateParallel(workflow, pos('grp'), plan, { a: 'a-1', s: 's-2' }, [first, second, leaf], context()) as ParallelJoined;
  assert.deepEqual(joined.result, { stepId: 'grp', attempt: 'g1', status: 'pass', findings: [] });
  assert.deepEqual(joined.descendantResults, [result('a', 'pass'), result('s', 'pass', [], 's-2'), result('s1', 'pass', [], 's1-2'), result('s2', 'pass', [], 's2-1')]);
  // The latest counting completion of a child stands.
  const again = evaluateParallel(workflow, pos('grp'), plan, { a: 'a-1', s: 's-2' }, [second, leaf, done(result('s', 'fail', [], 's-2'), [result('s1', 'fail', [], 's1-2')])], context()) as ParallelJoined;
  assert.equal(again.result.status, 'fail');
});

test('a malformed plan, attempts or descendant list is refused', () => {
  const workflow = mini([step('start'), par('grp', [step('a'), seq('s', [step('s1')])]), step('after')]);
  const plan = planParallel(workflow, pos('grp'), context());
  const evaluate = (position: ParallelPosition, thePlan: ParallelPlan, attempts: ChildAttempts, completions: ParallelCompletion[] = []): unknown => evaluateParallel(workflow, position, thePlan, attempts, completions, context());
  assert.throws(() => evaluate(pos('grp', 'g2'), plan, attemptsOf(plan)), /not the group's/);
  assert.throws(() => evaluate(pos('grp'), { ...plan, childIds: ['s', 'a'] }, attemptsOf(plan)), /declaration order/);
  assert.throws(() => evaluate(pos('grp'), { ...plan, childIds: ['a', 'a'] }, { a: 'a-1' }), /declaration order/);
  assert.throws(() => evaluate(pos('grp'), { ...plan, childIds: ['a', 'start'] }, { a: 'a-1', start: 'start-1' }), /declaration order/);
  assert.throws(() => evaluate(pos('grp'), plan, { a: 'a-1' }), /one attempt/);
  assert.throws(() => evaluate(pos('grp'), plan, { a: 'a-1', s: 's-1', x: 'x-1' }), /one attempt/);
  assert.throws(() => evaluate(pos('grp'), plan, attemptsOf(plan), [done(result('a', 'pass'), [result('s1', 'pass')])]), /descendants/);
  assert.throws(() => evaluate(pos('grp'), plan, attemptsOf(plan), [done(result('s', 'pass'), [result('s1', 'pass'), result('s1', 'pass')])]), /descendants/);
  assert.throws(() => evaluate(pos('grp'), plan, attemptsOf(plan), [done(result('s', 'pass'), [result('s', 'pass')])]), /descendants/);
  assert.throws(() => evaluate(pos('s'), plan, attemptsOf(plan)), /not a parallel group/);
});

test('within a branch: a capped self edge retries and a wait waits, both keeping the child pending; the default traversal ends at the branch; an edge leaving the group is left to the join', () => {
  const workflow = mini([step('start'), par('grp', [step('a'), seq('s', [step('s1'), step('s2')])]), step('after')], [
    edge('s1_retry', 's1', 'fail', 's1', { cap: 2 }),
    edge('s1_out', 's1', 'findings', 'start', { cap: 2 }),
    edge('s1_jump', 's1', 'pass', 'after'),
    edge('s_restart', 's2', 'fail', 's', { cap: 1 }),
  ]);
  const plan = planParallel(workflow, pos('grp'), context());
  const pending = evaluateParallel(workflow, pos('grp'), plan, attemptsOf(plan), [done(result('a', 'fail'))], context());
  assert.deepEqual(pending, { kind: 'pending', outstanding: [{ childId: 's', attempt: 's-1' }] });
  const settle = (decision: WorkflowDecision, read: WorkflowResult | undefined, earlier: WorkflowResult[] = []): WorkflowResult | undefined => settleBranch('s', 's-1', decision, read, earlier);
  // Entry into the branch.
  const entry = evaluateSequential(workflow, at('s', null), undefined, context(), 's');
  assert.deepEqual(entry, decided(at('s', null), [], { kind: 'advance', to: 's1', rule: { kind: 'entry' } }));
  assert.equal(settle(entry, undefined), undefined);
  // The capped self edge retries within the branch.
  const failed = result('s1', 'fail');
  const retry = evaluateSequential(workflow, at('s1'), failed, context(), 's');
  assert.deepEqual(retry, decided(at('s1'), [], { kind: 'retry', to: 's1', rule: { kind: 'edge', edgeId: 's1_retry', edgeIndex: 0 }, iterationDelta: 1, incrementEdgeIndex: 0 }));
  assert.equal(settle(retry, failed), undefined);
  // A provider limit waits.
  const wait = evaluateSequential(workflow, at('s1'), failed, context({ providerLimit: { provider: 'claude', resets_at: '1970-01-01T00:00:01.000Z', policy: 'auto' } }), 's');
  assert.equal(wait.kind, 'wait');
  assert.equal(settle(wait, failed), undefined);
  // A restart of the branch is within it.
  assert.deepEqual(evaluateSequential(workflow, at('s2'), result('s2', 'fail'), context(), 's'), decided(at('s2'), [], { kind: 'back', to: 's1', rule: { kind: 'edge', edgeId: 's_restart', edgeIndex: 3 }, iterationDelta: 1, incrementEdgeIndex: 3 }));
  // A pass skips s1_jump (it leaves the group) and goes on in the branch; at its end the branch completes.
  const onward = evaluateSequential(workflow, at('s1'), result('s1', 'pass'), context(), 's');
  assert.deepEqual(onward, decided(at('s1'), [], { kind: 'advance', to: 's2', rule: { kind: 'sequential' } }));
  assert.equal(settle(onward, result('s1', 'pass')), undefined);
  const nits = result('s2', 'findings', [finding('nit')]);
  const end = evaluateSequential(workflow, at('s2'), nits, context(), 's');
  assert.deepEqual(end, decided(at('s2'), [finding('nit')], { kind: 'advance', to: null, rule: { kind: 'complete' } }));
  assert.deepEqual(settle(end, nits, [result('s1', 'pass')]), { stepId: 's', attempt: 's-1', status: 'findings', findings: [finding('nit')] });
  // Blocking findings with only an exit edge stop as unhandled, and the branch keeps them for the join.
  const blocking = result('s1', 'findings', [finding('blocker')]);
  const unhandled = evaluateSequential(workflow, at('s1'), blocking, context(), 's');
  assert.deepEqual(unhandled, decided(at('s1'), [finding('blocker')], { kind: 'needs_human', at: 's1', reason: { code: 'unhandled_result' } }));
  assert.deepEqual(settle(unhandled, blocking), { stepId: 's', attempt: 's-1', status: 'findings', findings: [finding('blocker')] });
  // The capped self edge at its cap is a stop for the user: needs_human.
  const capped = evaluateSequential(workflow, at('s1', 's1-1', { edgeUses: { 0: 2 } }), failed, context(), 's');
  assert.deepEqual(capped.kind === 'needs_human' && capped.reason, { code: 'edge_cap', edgeId: 's1_retry', edgeIndex: 0, cap: 2 });
  assert.deepEqual(settle(capped, failed), { stepId: 's', attempt: 's-1', status: 'needs_human', findings: [] });
  const asked = evaluateSequential(workflow, at('s1'), result('s1', 'needs_human'), context(), 's');
  assert.deepEqual(settle(asked, result('s1', 'needs_human')), { stepId: 's', attempt: 's-1', status: 'needs_human', findings: [] });
  // A step child is a branch of its own: its failure, without an edge inside it, is unhandled and kept.
  const leaf = evaluateSequential(workflow, at('a'), result('a', 'fail'), context(), 'a');
  assert.deepEqual(settleBranch('a', 'a-1', leaf, result('a', 'fail'), []), result('a', 'fail'));
  // Without the branch, the four-argument evaluator is as before: the edge out is taken, the end has no successor.
  assert.deepEqual(evaluateSequential(workflow, at('s1'), result('s1', 'pass'), context()), decided(at('s1'), [], { kind: 'advance', to: 'after', rule: { kind: 'edge', edgeId: 's1_jump', edgeIndex: 2 } }));
  assert.throws(() => evaluateSequential(workflow, at('s2'), result('s2', 'pass'), context()), /inside a parallel group/);
  assert.throws(() => evaluateSequential(workflow, at('s1'), failed, context(), 'grp'), /not a child of a parallel group/);
  assert.throws(() => evaluateSequential(workflow, at('s1'), failed, context(), 's1'), /not a child of a parallel group/);
  assert.throws(() => evaluateSequential(workflow, at('a'), failed, context(), 's'), /not in the branch/);
  assert.throws(() => evaluateSequential(workflow, at('s1'), failed, context(), 'nope'), /no node/);
});

test('a planned step child is dispatched at branch entry by its frozen eligibility; moves within a sequence and the four-argument evaluator check eligibility as before', () => {
  const workflow = mini([step('start'), par('grp', [step('a'), step('b', { when: when('go') }), seq('s', [step('s1', { when: when('go') }), step('s2'), step('s3', { when: when('go') })])]), step('after')]);
  assert.deepEqual(planParallel(workflow, pos('grp'), context({ facts: { go: true } })).childIds, ['a', 'b', 's']);
  const later = context({ facts: { go: false } });
  assert.deepEqual(evaluateSequential(workflow, at('b', null), undefined, later, 'b'), decided(at('b', null), [], { kind: 'advance', to: 'b', rule: { kind: 'entry' } }));
  // Within a sequential child, entry and every later move skip the steps whose when is now false.
  assert.deepEqual(evaluateSequential(workflow, at('s', null), undefined, later, 's'), decided(at('s', null), [], { kind: 'advance', to: 's2', rule: { kind: 'entry' } }));
  assert.deepEqual(evaluateSequential(workflow, at('s2'), result('s2', 'pass'), later, 's'), decided(at('s2'), [], { kind: 'advance', to: null, rule: { kind: 'complete' } }));
  // Without the branch, entry checks eligibility as before: b has no successor but its group's join.
  assert.throws(() => evaluateSequential(workflow, at('b', null), undefined, later), /inside a parallel group/);
  // The planned step's dispatch still meets the cost caps, and a human step child still stops.
  const capped = mini([par('grp', [step('b', { when: when('go') }), human('h')])], [], { ...NO_CAPS, cost_usd: 5 });
  const spent = context({ usage: { claude_usd: { total: 5, complete: true }, codex_tokens: { total: 0, complete: true } } });
  assert.deepEqual(reasonOf(evaluateSequential(capped, at('b', null), undefined, spent, 'b')), { code: 'cost_cap', usage: 'claude_usd', provider: 'claude', measured_total: 5, effective_cap: 5, source: 'absolute' });
  assert.deepEqual(evaluateSequential(capped, at('h', null), undefined, context(), 'h'), decided(at('h', null), [], { kind: 'needs_human', at: 'h', reason: { code: 'human_step' } }));
});

test('a sequential branch keeps an earlier step\'s findings when a later step passes, through its settlement into the join, in a stable order', () => {
  const workflow = mini([step('start'), par('grp', [step('a'), seq('s', [step('s1'), step('s2'), step('s3')])]), step('after')]);
  const minor = finding('advice', 'early');
  const nit = finding('nit', 'twice');
  const s1 = result('s1', 'findings', [minor, nit]);
  const s2 = result('s2', 'pass', [nit]);
  const s3 = result('s3', 'pass');
  assert.deepEqual(evaluateSequential(workflow, at('s1'), s1, context(), 's'), decided(at('s1'), [minor, nit], { kind: 'advance', to: 's2', rule: { kind: 'sequential' } }));
  assert.equal(evaluateSequential(workflow, at('s2'), s2, context(), 's').kind, 'advance');
  const end = evaluateSequential(workflow, at('s3'), s3, context(), 's');
  assert.deepEqual(end, decided(at('s3'), [], { kind: 'advance', to: null, rule: { kind: 'complete' } }));
  const settled = settleBranch('s', 's-1', end, s3, [s1, s2, s3]);
  assert.deepEqual(settled, { stepId: 's', attempt: 's-1', status: 'pass', findings: [minor, nit] });
  // The result read stands in for its node's stale entry, and joins the list when it has none.
  assert.deepEqual(settleBranch('s', 's-1', end, s3, [s1, s2, result('s3', 'fail', [finding('blocker', 'old')])]), settled);
  assert.deepEqual(settleBranch('s', 's-1', end, s3, [s1, s2]), settled);
  // The join carries them, in child declaration order whatever the completions' order.
  const completions = [done(result('a', 'pass', [finding('nit', 'a')])), done(settled!, [s1, s2, s3])];
  const joined = joinOf(workflow, 'grp', completions);
  const expected = [finding('nit', 'a'), minor, nit];
  assert.deepEqual(joined.result, { stepId: 'grp', attempt: 'g1', status: 'pass', findings: expected });
  assert.deepEqual(joined.decision, decided(pos('grp'), expected, { kind: 'advance', to: 'after', rule: { kind: 'sequential' } }));
  assert.deepEqual(joinOf(workflow, 'grp', [...completions].reverse()), joined);
  // The stops keep the earlier findings too.
  const failed = result('s3', 'fail');
  const unhandled = evaluateSequential(workflow, at('s3'), failed, context(), 's');
  assert.deepEqual(reasonOf(unhandled), { code: 'unhandled_result' });
  assert.deepEqual(settleBranch('s', 's-1', unhandled, failed, [s1, s2]), { stepId: 's', attempt: 's-1', status: 'fail', findings: [minor, nit] });
  const asked = result('s3', 'needs_human');
  assert.deepEqual(settleBranch('s', 's-1', evaluateSequential(workflow, at('s3'), asked, context(), 's'), asked, [s1, s2]), { stepId: 's', attempt: 's-1', status: 'needs_human', findings: [minor, nit] });
});

test('a nested join advances within its containing branch and completes at its end; its joined result is the child result or a descendant of a sequential child', () => {
  const workflow = mini([step('start'), par('grp', [seq('s', [par('p2', [step('x'), step('y')]), step('s3')]), seq('t', [step('t0'), par('p3', [step('z')])]), par('p4', [step('w')])]), step('after')], [
    edge('x_to_s3', 'x', 'findings', 's3'),
  ]);
  const p2 = joinOf(workflow, 'p2', [done(result('x', 'pass'), [], 'p2-1'), done(result('y', 'pass'), [], 'p2-1')], context(), pos('p2', 'p2-1'));
  assert.deepEqual(p2.decision, decided(pos('p2', 'p2-1'), [], { kind: 'advance', to: 's3', rule: { kind: 'sequential' } }));
  // An edge that leaves only p2 is p2's to take.
  const jumped = joinOf(workflow, 'p2', [done(result('x', 'findings', [finding('major')]), [], 'p2-1'), done(result('y', 'pass'), [], 'p2-1')], context(), pos('p2', 'p2-1'));
  assert.deepEqual(jumped.decision, decided(pos('p2', 'p2-1'), [finding('major')], { kind: 'advance', to: 's3', rule: { kind: 'edge', edgeId: 'x_to_s3', edgeIndex: 0 } }));
  const p3 = joinOf(workflow, 'p3', [done(result('z', 'pass'), [], 'p3-1')], context(), pos('p3', 'p3-1'));
  assert.deepEqual(p3.decision, decided(pos('p3', 'p3-1'), [], { kind: 'advance', to: null, rule: { kind: 'complete' } }));
  assert.deepEqual(settleBranch('t', 't-1', p3.decision, p3.result, [result('t0', 'pass'), p3.result, ...p3.descendantResults]), { stepId: 't', attempt: 't-1', status: 'pass', findings: [] });
  const p4 = joinOf(workflow, 'p4', [done(result('w', 'pass'), [], 'p4-1')], context(), pos('p4', 'p4-1'));
  assert.deepEqual(p4.decision, decided(pos('p4', 'p4-1'), [], { kind: 'advance', to: null, rule: { kind: 'complete' } }));
  const grp = joinOf(workflow, 'grp', [
    done(result('s', 'pass'), [p2.result, ...p2.descendantResults, result('s3', 'pass')]),
    done(result('t', 'pass'), [result('t0', 'pass'), p3.result, ...p3.descendantResults]),
    done(p4.result, p4.descendantResults),
  ]);
  assert.deepEqual(grp.descendantResults.map((entry) => `${entry.stepId}:${entry.attempt}`), ['s:s-1', 'p2:p2-1', 'x:x-1', 'y:y-1', 's3:s3-1', 't:t-1', 't0:t0-1', 'p3:p3-1', 'z:z-1', 'p4:p4-1', 'w:w-1']);
  assert.deepEqual(grp.decision, decided(pos('grp'), [], { kind: 'advance', to: 'after', rule: { kind: 'sequential' } }));
});

// The classic delivery with its two groups nested: delivery runs mr_prep beside last_review.
function nestedDelivery(limits: Record<string, unknown> = NO_CAPS): EffectiveWorkflow {
  return mini([
    step('implement'), step('fix', { when: when('fix_due') }),
    par('delivery', [par('mr_prep', [step('tests'), step('e2e'), step('mr_text')]), step('last_review')]),
    step('commit'),
  ], [edge('tests_fix', 'tests', 'fail', 'fix', { cap: 2 })], limits);
}

test('tests_fix is deferred through mr_prep to the delivery join, which takes it back to fix with one charge at its index', () => {
  const workflow = nestedDelivery();
  const ctx = context({ facts: { fix_due: true } });
  const mrPrep = joinOf(workflow, 'mr_prep', [done(result('tests', 'fail'), [], 'm1'), done(result('e2e', 'pass'), [], 'm1'), done(result('mr_text', 'pass'), [], 'm1')], ctx, pos('mr_prep', 'm1'));
  // mr_prep's join leaves the edge to delivery: its failure is unhandled there and kept for the join.
  assert.deepEqual(mrPrep.decision, decided(pos('mr_prep', 'm1'), [], { kind: 'needs_human', at: 'mr_prep', reason: { code: 'unhandled_result' } }));
  const child = settleBranch('mr_prep', 'm1', mrPrep.decision, mrPrep.result, mrPrep.descendantResults);
  assert.deepEqual(child, { stepId: 'mr_prep', attempt: 'm1', status: 'fail', findings: [] });
  const position = pos('delivery', 'd1');
  const plan = planParallel(workflow, position, ctx);
  assert.deepEqual(plan.childIds, ['mr_prep', 'last_review']);
  const childAttempts = { mr_prep: 'm1', last_review: 'last_review-1' };
  const completions = [done(child!, mrPrep.descendantResults, 'd1'), done(result('last_review', 'pass'), [], 'd1')];
  const joined = evaluateParallel(workflow, position, plan, childAttempts, completions, ctx) as ParallelJoined;
  assert.deepEqual(joined.result, { stepId: 'delivery', attempt: 'd1', status: 'fail', findings: [] });
  assert.deepEqual(joined.decision, decided(position, [], { kind: 'back', to: 'fix', rule: { kind: 'edge', edgeId: 'tests_fix', edgeIndex: 0 }, iterationDelta: 1, incrementEdgeIndex: 0 }));
  // At its cap the join stops; the iteration cap stops it too.
  const capped = evaluateParallel(workflow, pos('delivery', 'd1', { edgeUses: { 0: 2 } }), plan, childAttempts, completions, ctx) as ParallelJoined;
  assert.deepEqual(capped.decision, decided(pos('delivery', 'd1', { edgeUses: { 0: 2 } }), [], { kind: 'needs_human', at: 'delivery', reason: { code: 'edge_cap', edgeId: 'tests_fix', edgeIndex: 0, cap: 2 } }));
  const once = evaluateParallel(workflow, pos('delivery', 'd1', { edgeUses: { 0: 1 } }), plan, childAttempts, completions, ctx) as ParallelJoined;
  assert.equal(once.decision.kind, 'back');
  const limited = nestedDelivery({ ...NO_CAPS, iterations: 4 });
  const stopped = evaluateParallel(limited, pos('delivery', 'd1', { iterations: 4 }), plan, childAttempts, completions, ctx) as ParallelJoined;
  assert.deepEqual(stopped.decision.kind === 'needs_human' && stopped.decision.reason, { code: 'iteration_cap', edgeId: 'tests_fix', edgeIndex: 0, cap: 4 });
  const under = evaluateParallel(limited, pos('delivery', 'd1', { iterations: 3 }), plan, childAttempts, completions, ctx) as ParallelJoined;
  assert.equal(under.decision.kind, 'back');
  // Without fix eligible the edge is passed over and the failure is unhandled.
  const ineligible = evaluateParallel(workflow, position, plan, childAttempts, completions, context()) as ParallelJoined;
  assert.deepEqual(ineligible.decision.kind === 'needs_human' && ineligible.decision.reason, { code: 'unhandled_result' });
});

test('classic: tests_fix leaves mr_prep for fix at mr_prep\'s join, the earlier of two failing exits charged alone; review_fix from the review round\'s findings', async () => {
  const workflow = await classic();
  const ctx = context({ facts: { fix_due: true, tests_configured: true, e2e_configured: true }, edgeCapSettings: { SF_MAX_ITERATIONS: 3 } });
  const failing = [done(result('tests', 'fail')), done(result('e2e', 'fail'))];
  const mrPrep = joinOf(workflow, 'mr_prep', failing, ctx);
  assert.deepEqual(mrPrep.decision, decided(pos('mr_prep'), [], { kind: 'back', to: 'fix', rule: { kind: 'edge', edgeId: 'tests_fix', edgeIndex: 2 }, iterationDelta: 1, incrementEdgeIndex: 2 }));
  // tests_fix at its cap stops there; e2e_fix is not tried in its place.
  const capped = joinOf(workflow, 'mr_prep', failing, ctx, pos('mr_prep', 'g1', { edgeUses: { 2: 2 } }));
  assert.deepEqual(capped.decision.kind === 'needs_human' && capped.decision.reason, { code: 'edge_cap', edgeId: 'tests_fix', edgeIndex: 2, cap: 2 });
  const e2eOnly = joinOf(workflow, 'mr_prep', [done(result('tests', 'pass')), done(result('e2e', 'fail'))], ctx, pos('mr_prep', 'g1', { edgeUses: { 2: 2 } }));
  assert.deepEqual(e2eOnly.decision, decided(pos('mr_prep', 'g1', { edgeUses: { 2: 2 } }), [], { kind: 'back', to: 'fix', rule: { kind: 'edge', edgeId: 'e2e_fix', edgeIndex: 3 }, iterationDelta: 1, incrementEdgeIndex: 3 }));
  // A pass goes on inside delivery, which is sequential: to the dashboard screenshots where the
  // iteration changes the dashboard, else past them to the MR text.
  const checked = [done(result('tests', 'pass')), done(result('e2e', 'pass'))];
  const passing = joinOf(workflow, 'mr_prep', checked, context({ facts: { tests_configured: true, e2e_configured: true, last_review_configured: true, dashboard_screenshots_required: true } }));
  assert.deepEqual(passing.decision, decided(pos('mr_prep'), [], { kind: 'advance', to: 'dashboard_screenshots', rule: { kind: 'sequential' } }));
  const plain = joinOf(workflow, 'mr_prep', checked, context({ facts: { tests_configured: true, e2e_configured: true, last_review_configured: true, dashboard_screenshots_required: false } }));
  assert.deepEqual(plain.decision, decided(pos('mr_prep'), [], { kind: 'advance', to: 'mr_text', rule: { kind: 'sequential' } }));
  const reviewCtx = context({ facts: { fix_due: true, claude_review_eligible: true, gate_eligible: true }, edgeCapSettings: { SF_MAX_ITERATIONS: 3 } });
  const blocker = finding('blocker', 'broken', { path: 'src/x.ts', line: 3, source: 'codex' });
  const review = joinOf(workflow, 'review_round', [done(result('claude_review', 'pass')), done(result('codex_gate', 'findings', [blocker]))], reviewCtx);
  assert.deepEqual(review.decision, decided(pos('review_round'), [blocker], { kind: 'back', to: 'fix', rule: { kind: 'edge', edgeId: 'review_fix', edgeIndex: 0 }, iterationDelta: 1, incrementEdgeIndex: 0 }));
  const unresolved = joinOf(workflow, 'review_round', [done(result('claude_review', 'pass')), done(result('codex_gate', 'findings', [blocker]))], { ...reviewCtx, edgeCapSettings: {} });
  assert.deepEqual(unresolved.decision.kind === 'needs_human' && unresolved.decision.reason, { code: 'unresolved_edge_cap', edgeId: 'review_fix', edgeIndex: 0 });
});

test('findings: each exact finding once at its first occurrence in child declaration order, whatever the completion order; one differing field keeps both', () => {
  const workflow = mini([step('start'), par('grp', [step('a'), step('b'), step('c')]), step('after')]);
  const base = finding('major', 'same', { path: 'src/x.ts', line: 3, source: 'claude' });
  const variants = [
    { ...base, severity: 'blocker' as const }, { ...base, path: 'src/y.ts' }, { ...base, path: null }, { ...base, line: 4 }, { ...base, line: null }, { ...base, text: 'other' }, { ...base, source: 'codex' },
  ];
  const a = result('a', 'findings', [base, variants[0]!, base]);
  const b = result('b', 'findings', [variants[1]!, { ...base }, variants[2]!, variants[3]!]);
  const c = result('c', 'fail', [variants[4]!, variants[5]!, variants[6]!, { ...variants[0]! }]);
  const expected = [base, ...variants];
  const orders = [[a, b, c], [c, b, a], [b, c, a]];
  for (const order of orders) {
    const joined = joinOf(workflow, 'grp', order.map((child) => done(child)));
    assert.deepEqual(joined.result.findings, expected);
    assert.equal(joined.result.status, 'fail');
    assert.deepEqual(joined.decision.findings, expected);
    assert.deepEqual(joined.descendantResults, [a, b, c]);
  }
});

test('group predicates: an edge reads its source\'s accepted result and the joined result under the group ID; the context\'s results for the subtree do not count', () => {
  const workflow = mini([step('start'), par('grp', [step('a'), step('b', { when: when('go') }), seq('s', [step('s1'), step('s2')])]), step('after'), step('later')], [
    edge('b_out', 'b', 'fail', 'start', { cap: 2 }),
    edge('when_b', 'grp', 'pass', 'later', { when: { result: 'b', status: 'pass' } }),
    edge('when_s1', 'grp', 'fail', 'start', { cap: 2, when: { result: 's1', status: 'fail' } }),
    edge('when_grp', 'a', 'pass', 'later', { when: { result: 'grp', status: 'findings', blocking_severity: 'major' } }),
  ]);
  // b is not planned; its stale failure and its stale pass neither take b_out nor make when_b true.
  const stale = context({ results: { b: result('b', 'fail'), s1: result('s1', 'pass'), grp: result('grp', 'pass', [], 'g0') } });
  const passed = joinOf(workflow, 'grp', [done(result('a', 'pass')), done(result('s', 'pass'), [result('s1', 'pass'), result('s2', 'pass')])], stale);
  assert.deepEqual(passed.decision, decided(pos('grp'), [], { kind: 'advance', to: 'after', rule: { kind: 'sequential' } }));
  const staleBPass = context({ results: { b: result('b', 'pass') } });
  assert.deepEqual(joinOf(workflow, 'grp', [done(result('a', 'pass')), done(result('s', 'pass'))], staleBPass).decision, decided(pos('grp'), [], { kind: 'advance', to: 'after', rule: { kind: 'sequential' } }));
  // s1's accepted failure (over the context's stale pass) makes when_s1 true.
  const failed = joinOf(workflow, 'grp', [done(result('a', 'pass')), done(result('s', 'fail'), [result('s1', 'fail')])], stale);
  assert.deepEqual(failed.decision, decided(pos('grp'), [], { kind: 'back', to: 'start', rule: { kind: 'edge', edgeId: 'when_s1', edgeIndex: 2 }, iterationDelta: 1, incrementEdgeIndex: 2 }));
  // Its own descendant passing, s failing: when_s1 is false, so the failure is unhandled.
  const other = joinOf(workflow, 'grp', [done(result('a', 'pass')), done(result('s', 'fail'), [result('s1', 'pass'), result('s2', 'fail')])], context({ results: { s1: result('s1', 'fail') } }));
  assert.deepEqual(other.decision.kind === 'needs_human' && other.decision.reason, { code: 'unhandled_result' });
  // a's pass with the joined result carrying a major takes when_grp (a deferred forward edge).
  const major = joinOf(workflow, 'grp', [done(result('a', 'pass')), done(result('s', 'findings', [finding('major')]), [result('s1', 'findings', [finding('major')])])]);
  assert.deepEqual(major.decision, decided(pos('grp'), [finding('major')], { kind: 'advance', to: 'later', rule: { kind: 'edge', edgeId: 'when_grp', edgeIndex: 3 } }));
  // b planned and passing makes when_b true.
  const withB = joinOf(workflow, 'grp', [done(result('a', 'pass')), done(result('b', 'pass')), done(result('s', 'pass'))], context({ facts: { go: true } }));
  assert.deepEqual(withB.decision, decided(pos('grp'), [], { kind: 'advance', to: 'later', rule: { kind: 'edge', edgeId: 'when_b', edgeIndex: 1 } }));
});

test('competing edges: deferred exits and group edges in the workflow\'s order, the first eligible one wins; a passing source takes no backward edge', () => {
  const children = [step('start'), par('grp', [step('a'), seq('s', [step('s1')])]), step('after')];
  const exitFirst = mini(children, [edge('a_out', 'a', 'fail', 'start', { cap: 2 }), edge('grp_out', 'grp', 'fail', 'start', { cap: 3 })]);
  const groupFirst = mini(children, [edge('grp_out', 'grp', 'fail', 'start', { cap: 3 }), edge('a_out', 'a', 'fail', 'start', { cap: 2 })]);
  const completions = [done(result('a', 'fail')), done(result('s', 'fail'), [result('s1', 'fail')])];
  assert.deepEqual(joinOf(exitFirst, 'grp', completions).decision, decided(pos('grp'), [], { kind: 'back', to: 'start', rule: { kind: 'edge', edgeId: 'a_out', edgeIndex: 0 }, iterationDelta: 1, incrementEdgeIndex: 0 }));
  assert.deepEqual(joinOf(groupFirst, 'grp', completions).decision, decided(pos('grp'), [], { kind: 'back', to: 'start', rule: { kind: 'edge', edgeId: 'grp_out', edgeIndex: 0 }, iterationDelta: 1, incrementEdgeIndex: 0 }));
  // a passing: a_out does not match its status; the group's failure takes grp_out.
  assert.deepEqual(joinOf(exitFirst, 'grp', [done(result('a', 'pass')), completions[1]!]).decision, decided(pos('grp'), [], { kind: 'back', to: 'start', rule: { kind: 'edge', edgeId: 'grp_out', edgeIndex: 1 }, iterationDelta: 1, incrementEdgeIndex: 1 }));
  // A backward edge on a non-blocking source is passed over even when the join fails.
  const onPass = mini(children, [edge('a_back', 'a', 'findings', 'start', { cap: 2 }), edge('grp_out', 'grp', 'fail', 'start', { cap: 3 })]);
  const nitOnly = [done(result('a', 'findings', [finding('nit')])), done(result('s', 'fail'), [result('s1', 'fail')])];
  assert.deepEqual(ruleOf(joinOf(onPass, 'grp', nitOnly).decision), { kind: 'edge', edgeId: 'grp_out', edgeIndex: 1 });
  // A group's self edge retries the whole group and at its cap stops, the next edge untried; a
  // child's edge onto the group goes back to it.
  const self = mini(children, [edge('again', 'grp', 'fail', 'grp', { cap: 2 }), edge('restart', 'a', 'fail', 'grp', { cap: 2 })]);
  assert.deepEqual(joinOf(self, 'grp', completions).decision, decided(pos('grp'), [], { kind: 'retry', to: 'grp', rule: { kind: 'edge', edgeId: 'again', edgeIndex: 0 }, iterationDelta: 1, incrementEdgeIndex: 0 }));
  assert.deepEqual(reasonOf(joinOf(self, 'grp', completions, context(), pos('grp', 'g1', { edgeUses: { 0: 2 } })).decision), { code: 'edge_cap', edgeId: 'again', edgeIndex: 0, cap: 2 });
  const restart = mini(children, [edge('restart', 'a', 'fail', 'grp', { cap: 2 })]);
  assert.deepEqual(joinOf(restart, 'grp', completions).decision, decided(pos('grp'), [], { kind: 'back', to: 'grp', rule: { kind: 'edge', edgeId: 'restart', edgeIndex: 0 }, iterationDelta: 1, incrementEdgeIndex: 0 }));
  // The child's edge onto the group is not the branch's to take.
  assert.deepEqual(reasonOf(evaluateSequential(self, at('a'), result('a', 'fail'), context(), 'a')), { code: 'unhandled_result' });
});

test('one charge: several failing children with their own exits charge only the selected edge, at its original index', () => {
  const workflow = mini([step('start'), par('grp', [step('a'), step('b'), seq('s', [step('s1')])]), step('after')], [
    edge('jump', 'start', 'pass', 'after'),
    edge('s1_out', 's1', 'fail', 'start', { cap: 2 }),
    edge('a_out', 'a', 'fail', 'start', { cap: 2 }),
    edge('b_out', 'b', 'fail', 'start', { cap: 2 }),
  ], { ...NO_CAPS, iterations: 10 });
  const completions = [done(result('a', 'fail')), done(result('b', 'fail')), done(result('s', 'fail'), [result('s1', 'fail')])];
  const first = joinOf(workflow, 'grp', completions, context(), pos('grp', 'g1', { iterations: 2, edgeUses: { 2: 1, 3: 1 } }));
  assert.deepEqual(first.decision, decided(pos('grp', 'g1', { iterations: 2, edgeUses: { 2: 1, 3: 1 } }), [], { kind: 'back', to: 'start', rule: { kind: 'edge', edgeId: 's1_out', edgeIndex: 1 }, iterationDelta: 1, incrementEdgeIndex: 1 }));
  // The first eligible edge at its cap stops; the next one is not taken instead.
  const capped = joinOf(workflow, 'grp', completions, context(), pos('grp', 'g1', { edgeUses: { 1: 2 } }));
  assert.deepEqual(capped.decision.kind === 'needs_human' && capped.decision.reason, { code: 'edge_cap', edgeId: 's1_out', edgeIndex: 1, cap: 2 });
});

test('human stops: a joined needs_human stops at the group with the joined findings; an edge or the order onto a human step stops there', () => {
  const workflow = mini([step('start'), par('grp', [step('a'), step('b')]), human('ask'), step('after')], [edge('ask_user', 'grp', 'findings', 'ask')]);
  const major = finding('major', 'm');
  const asked = joinOf(workflow, 'grp', [done(result('a', 'fail', [major])), done(result('b', 'needs_human', [finding('nit')]))]);
  assert.deepEqual(asked.decision, decided(pos('grp'), [major, finding('nit')], { kind: 'needs_human', at: 'grp', reason: { code: 'result_needs_human' } }));
  const edged = joinOf(workflow, 'grp', [done(result('a', 'findings', [major])), done(result('b', 'pass'))]);
  assert.deepEqual(edged.decision, decided(pos('grp'), [major], { kind: 'needs_human', at: 'ask', reason: { code: 'human_step', edgeId: 'ask_user', edgeIndex: 0 } }));
  const ordered = joinOf(workflow, 'grp', [done(result('a', 'pass')), done(result('b', 'pass'))]);
  assert.deepEqual(ordered.decision, decided(pos('grp'), [], { kind: 'needs_human', at: 'ask', reason: { code: 'human_step' } }));
  // The cost caps come before a dispatch from the join.
  const costly = mini([step('start'), par('grp', [step('a')]), step('after')], [], { iterations: null, cost_usd: 5, codex_tokens: null });
  const over = joinOf(costly, 'grp', [done(result('a', 'pass'))], context({ usage: { claude_usd: { total: 5, complete: true }, codex_tokens: { total: 0, complete: true } } }));
  assert.deepEqual(over.decision.kind === 'needs_human' && over.decision.reason, { code: 'cost_cap', usage: 'claude_usd', provider: 'claude', measured_total: 5, effective_cap: 5, source: 'absolute' });
  const under = joinOf(costly, 'grp', [done(result('a', 'pass'))], context({ usage: { claude_usd: { total: 4.99, complete: true }, codex_tokens: { total: 0, complete: true } } }));
  assert.equal(under.decision.kind, 'advance');
  // A root parallel flow completes at its join.
  const rootParallel = buildWorkflow('mini', JSON.stringify({ schema_version: 1, id: 'mini', bindings: BINDINGS, limits: NO_CAPS, flow: par('root', [step('a')]) })).workflow;
  assert.deepEqual(joinOf(rootParallel, 'root', [done(result('a', 'pass'))]).decision, decided(pos('root'), [], { kind: 'advance', to: null, rule: { kind: 'complete' } }));
});

// Every object and array of a value frozen, recursively.
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) {
      deepFreeze(item);
    }
  }
  return value;
}

test('immutability: frozen inputs, the same decision twice, and an output that shares no container with the inputs', () => {
  const workflow = deepFreeze(mini([step('start'), par('grp', [step('a'), seq('s', [step('s1')])]), step('after')], [edge('s1_out', 's1', 'fail', 'start', { cap: 2 })]));
  const position = deepFreeze(pos('grp', 'g1', { iterations: 1, edgeUses: { 0: 1 } }));
  const ctx = deepFreeze(context({ results: { s1: result('s1', 'pass') } }));
  const plan = deepFreeze(planParallel(workflow, position, ctx));
  const childAttempts = deepFreeze(attemptsOf(plan));
  const completions = deepFreeze([done(result('a', 'findings', [finding('major', 'x')])), done(result('s', 'fail'), [result('s1', 'fail', [finding('blocker', 'y')])])]);
  const snapshot = structuredClone({ position, ctx, plan, childAttempts, completions });
  const first = evaluateParallel(workflow, position, plan, childAttempts, completions, ctx) as ParallelJoined;
  const second = evaluateParallel(workflow, position, plan, childAttempts, completions, ctx);
  assert.deepEqual(first, second);
  assert.deepEqual({ position, ctx, plan, childAttempts, completions }, snapshot);
  assert.equal(first.decision.kind, 'back');
  assert.deepEqual(first.decision.source, position);
  assert.notEqual(first.decision.source, position);
  assert.notEqual(first.decision.source.edgeUses, position.edgeUses);
  first.result.findings[0]!.text = 'changed';
  first.descendantResults[0]!.findings[0]!.text = 'changed';
  first.decision.findings[0]!.text = 'changed';
  assert.deepEqual(completions, snapshot.completions);
  const settled = settleBranch('s', 's-1', first.decision, completions[1]!.result, completions[1]!.descendantResults);
  assert.equal(settled, undefined);
});
