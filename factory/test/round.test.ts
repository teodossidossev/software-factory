// Unit tests of the review round (src/round.ts): where the gate stands and who still runs, the
// order in which the reviewers' ends apply, the merge of two verdicts into one Fix section (one
// item and one ledger entry per shared finding, each item tagged with who raised it), the
// ledger's rules over both verdicts, Claude's fix winning over a gate that failed or would stop the
// job, the gate's fix winning over a Claude review that failed, and the words of the stops at the
// limits, the Fix round limit's too.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { GateRecord, ReviewRecord } from '../src/jobs.js';
import type { LedgerEntry } from '../src/ledger.js';
import { iterationLimitMessage } from '../src/execution/turns.js';
import { type ReviewItem, scopeItem, sensitiveItem } from '../src/review.js';
import { budgetMessage, gateBudget, gatePlace, gateRoundsMessage, overBudgetMessage, type ReviewLimits, type RoundInput, type RoundOutcome, roundOutcome, roundRuns, standingFix } from '../src/round.js';

const item = (path: string, problem: string, severity: ReviewItem['severity'] = 'major', extra: Partial<ReviewItem> = {}): ReviewItem => ({ path, problem, expected: 'Better.', severity, ...extra });

function entry(id: string, status: LedgerEntry['status'], extra: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    id, iteration: 1, reviewer: 'claude', severity: 'major', path: 'a.ts', problem: `Problem of ${id}.`, expected: 'Better.', status,
    response: '', evidence: '', reopened: 0, asked: 1, caused_by: '', dispute: null, settled: null, ...extra,
  };
}

const review = (items: ReviewItem[], accepted: string[] = [], summary = 'Claude says so.'): ReviewRecord => ({
  reviewer: 'claude', verdict: items.some((one) => one.severity !== 'nit') ? 'fix' : 'clean', summary, items, accepted_sensitive: accepted, cost_usd: 0, started_at: 'x', ended_at: 'x',
});
const gate = (items: ReviewItem[], accepted: string[] = [], summary = 'Codex says so.'): GateRecord => ({
  reviewer: 'codex', verdict: items.some((one) => one.severity !== 'nit') ? 'fix' : 'clean', summary, items, accepted_sensitive: accepted,
  tokens: { input: 10, cached_input: 0, output: 10 }, started_at: 'x', ended_at: 'x',
});

function joint(claude: ReviewItem[], codex: ReviewItem[], extra: Partial<RoundInput> = {}): RoundInput {
  return {
    place: 'joint', ledger: [], iteration: 2, claude: { record: review(claude), extra: [] }, gate: { record: gate(codex), extra: [] },
    gateFixes: 0, gateStalled: 0, least: undefined, gateTokens: 100, maxRounds: 2, maxTokens: 1000, lines: undefined, ...extra,
  };
}

test('where the gate stands: only without the Claude review; joint when the level runs it and a verdict is kept or it is under the budget; budget at SF_GATE_MAX_TOKENS; off otherwise', () => {
  const at = (extra: Partial<Parameters<typeof gatePlace>[0]>) => gatePlace({ claudeReview: true, levelRuns: true, stored: false, tokens: 0, maxTokens: 10, ...extra });
  assert.equal(at({ claudeReview: false }), 'only');
  assert.equal(at({}), 'joint');
  assert.equal(at({ tokens: 10 }), 'budget');
  assert.equal(at({ tokens: 10, stored: true }), 'joint');
  assert.equal(at({ levelRuns: false }), 'off');
});

test('the gate budget: SF_GATE_MAX_TOKENS for every started 2000 changed lines, at least once; its messages name the lines it was built from', () => {
  assert.equal(gateBudget(5_000_000, undefined), 5_000_000);
  assert.equal(gateBudget(5_000_000, 0), 5_000_000);
  assert.equal(gateBudget(5_000_000, 2000), 5_000_000);
  assert.equal(gateBudget(5_000_000, 2001), 10_000_000);
  assert.equal(gateBudget(5_000_000, 6000), 15_000_000);
  assert.equal(gatePlace({ claudeReview: true, levelRuns: true, stored: false, tokens: 1500, maxTokens: gateBudget(1000, 2001) }), 'joint');
  assert.equal(
    budgetMessage(2000, 2000, 2003),
    'The gate\'s tokens counted for this job (2000) reached its budget of 2000: SF_GATE_MAX_TOKENS for every started 2000 changed lines (the change has 2003 lines). The user decides how to go on.',
  );
  assert.ok(budgetMessage(5, 10, undefined).includes('(the change has an unknown number of lines)'));
  assert.ok(budgetMessage(5, 10, 1).includes('(the change has 1 line)'));
  assert.equal(
    overBudgetMessage(1500, 1000, 3, 'clean'),
    'The gate\'s tokens counted for this job (1500) went over its budget of 1000: SF_GATE_MAX_TOKENS for every started 2000 changed lines (the change has 3 lines); the gate\'s verdict (clean) was not applied.',
  );
});

// The limits of a round as the job's claim froze them, or its settings' numbers.
const limitsOf = (frozen: boolean): ReviewLimits => ({
  stalled_review_rounds: { value: 3, frozen }, stalled_gate_rounds: { value: 2, frozen }, gate_token_budget: { value: { tokens_per_block: 500, changed_lines_per_block: 300 }, frozen },
});

test('the gate budget by another block size: at a block\'s end, one line more, and once with unknown lines', () => {
  assert.deepEqual([300, 301, 600, 601, 0, undefined].map((lines) => gateBudget(500, lines, 300)), [500, 1000, 1000, 1500, 500, 500]);
  assert.deepEqual([1, 2, undefined].map((lines) => gateBudget(500, lines, 1)), [500, 1000, 500]);
});

test('the words of a stop at a limit the job\'s claim froze name the workflow\'s limit; at the settings\' number they stay today\'s', () => {
  const [frozen, setting] = [limitsOf(true), limitsOf(false)];
  const budget = (used: number, did: string, lines: string): string => `The gate's tokens counted for this job (${used}) ${did} its budget of 1000 tokens under the workflow's gate_token_budget (500 tokens for every started 300 changed lines). The change has ${lines}.`;
  for (const [lines, words] of [[2003, '2003 lines'], [1, '1 line'], [undefined, 'an unknown number of lines']] as const) {
    assert.equal(budgetMessage(1000, 1000, lines, frozen.gate_token_budget), `${budget(1000, 'reached', words)} The user decides how to go on.`);
    assert.equal(overBudgetMessage(1500, 1000, lines, 'fix', frozen.gate_token_budget), `${budget(1500, 'went over', words)} The gate's verdict (fix) was not applied.`);
    assert.equal(budgetMessage(1000, 1000, lines, setting.gate_token_budget), budgetMessage(1000, 1000, lines));
    assert.equal(overBudgetMessage(1500, 1000, lines, 'fix', setting.gate_token_budget), overBudgetMessage(1500, 1000, lines, 'fix'));
  }
  const round = { open: 3, raised: 2, reopened: 1, progress: false, least: 2 };
  const counts = 'Open blocker or major findings: 3 (2 raised by the last review, 1 of them reopened; 1 carried from earlier rounds).';
  const gateRounds = 'The gate\'s fix rounds without progress since its first fix reached 2, the workflow\'s limit of 2 stalled gate rounds (stalled_gate_rounds). The fix was not applied.';
  assert.equal(gateRoundsMessage(2, 2, round, 'Right.', 'Still wrong.', true), `${gateRounds} ${counts} Claude: Right. Codex: Still wrong.`);
  assert.equal(gateRoundsMessage(2, 2, round, 'Right.', 'x'.repeat(3000), true).length, 2000);
  assert.equal(gateRoundsMessage(2, 2, round, 'Right.', 'Still wrong.', false), gateRoundsMessage(2, 2, round, 'Right.', 'Still wrong.'));
  const goOn = 'The user decides how to go on: sf accept takes iteration 5 as it is (the open findings go unapplied and are listed on the Merge request screen), sf say goes on: the count starts again, and the held-back findings go with the message.';
  assert.equal(
    iterationLimitMessage(4, 3, round, 5, true),
    `4 of the job's review rounds made no progress, reaching the workflow's limit of 3 stalled review rounds (stalled_review_rounds). Each left no fewer open blocker or major findings than the fewest before, or reopened a fixed or left one. ${counts} ${goOn}`,
  );
  assert.equal(
    iterationLimitMessage(4, 3, round, 5),
    `4 of the job's review rounds made no progress (SF_MAX_ITERATIONS is 3): each left no fewer open blocker and major findings than the fewest before, or reopened a fixed or left one. ${counts} ${goOn}`,
  );
});

test('a round\'s outcome words its stops by the limits it carries: gate_rounds, the tokens gone over, and the held gate\'s budget', () => {
  for (const frozen of [true, false]) {
    const limits = limitsOf(frozen);
    const messageOf = (outcome: RoundOutcome): string => (outcome.kind === 'stop' ? outcome.message : assert.fail(outcome.kind));
    const rounds = roundOutcome(joint([], [item('b.ts', 'Unsafe.')], { gateFixes: 2, gateStalled: 1, least: 1, limits }));
    assert.equal(messageOf(rounds), gateRoundsMessage(2, 2, { open: 1, raised: 1, reopened: 0, progress: false, least: 1 }, 'Claude says so.', 'Codex says so.', frozen));
    const over = roundOutcome(joint([], [], { gateTokens: 1001, lines: 301, limits }));
    assert.equal(messageOf(over), overBudgetMessage(1001, 1000, 301, 'clean', limits.gate_token_budget));
    const held = roundOutcome({ ...joint([], [], { place: 'budget', gateTokens: 1000, lines: 301, limits }), gate: undefined });
    assert.equal(messageOf(held), budgetMessage(1000, 1000, 301, limits.gate_token_budget));
  }
});

test('who still runs: each reviewer of the round without a stored verdict', () => {
  assert.deepEqual(roundRuns('joint', { claude: false, gate: false }), { claude: true, gate: true });
  assert.deepEqual(roundRuns('joint', { claude: true, gate: false }), { claude: false, gate: true });
  assert.deepEqual(roundRuns('joint', { claude: false, gate: true }), { claude: true, gate: false });
  assert.deepEqual(roundRuns('joint', { claude: true, gate: true }), { claude: false, gate: false });
  assert.deepEqual(roundRuns('off', { claude: false, gate: false }), { claude: true, gate: false });
  assert.deepEqual(roundRuns('budget', { claude: false, gate: true }), { claude: true, gate: false });
  assert.deepEqual(roundRuns('only', { claude: false, gate: false }), { claude: false, gate: true });
});

test('the order of the ends: Claude\'s usage limit, its failure, the gate\'s usage limit, then the gate\'s failure', () => {
  const claudeLimit = { provider: 'claude' as const, resets_at: null };
  const codexLimit = { provider: 'codex' as const, resets_at: null };
  const failed: ReviewRecord = { reviewer: 'claude', error: 'It broke.' };
  const gateFailed: GateRecord = { reviewer: 'codex', error: 'Codex broke.', tokens: { input: 0, cached_input: 0, output: 0 }, started_at: 'x', ended_at: 'x' };
  const base = joint([], []);
  assert.deepEqual(roundOutcome({ ...base, claude: { ...base.claude!, limit: claudeLimit }, gate: { ...base.gate!, limit: codexLimit } }), { kind: 'park', step: 'review', limit: claudeLimit, dropped: {} });
  assert.deepEqual(roundOutcome({ ...base, claude: { record: failed, extra: [], code: 'user_settings_weaken_sandbox' }, gate: { ...base.gate!, limit: codexLimit } }),
    { kind: 'stop', code: 'user_settings_weaken_sandbox', message: 'It broke.', dropped: {} });
  assert.deepEqual(roundOutcome({ ...base, claude: { record: failed, extra: [] } }), { kind: 'stop', code: 'review_failed', message: 'It broke.', dropped: {} });
  assert.deepEqual(roundOutcome({ ...base, gate: { ...base.gate!, limit: codexLimit } }), { kind: 'park', step: 'gate', limit: codexLimit, dropped: {} });
  const stopped = roundOutcome({ ...base, gate: { record: gateFailed, extra: [], code: 'gate_sandbox_unavailable' } });
  assert.deepEqual([stopped.kind, stopped.kind === 'stop' && stopped.code], ['stop', 'gate_sandbox_unavailable']);
  const over = roundOutcome({ ...base, gateTokens: 1001 });
  assert.deepEqual([over.kind, over.kind === 'stop' && over.code], ['stop', 'gate_budget']);
});

test('both say fix: one Fix section with both lead lines and both lists, Claude\'s ids first, each item named; a shared item is one item and one entry', () => {
  const outcome = roundOutcome(joint(
    [item('a.ts', 'Broken.'), item('n.ts', 'Wording.', 'nit')],
    [item('b.ts', 'Unsafe.', 'blocker'), item(' a.ts ', 'Broken. ')],
  ));
  assert.equal(outcome.kind, 'fix');
  if (outcome.kind !== 'fix') {
    return;
  }
  assert.equal(outcome.gateFix, true);
  assert.equal(outcome.content, [
    'Review by Claude: Claude says so.',
    'Review by Codex: Codex says so.',
    '',
    '1. [R1, major] `a.ts`: Broken. Expected: Better. (raised by Claude and Codex)',
    '2. [R3, blocker] `b.ts`: Unsafe. Expected: Better. (raised by Codex)',
    '',
    'Nits (optional):',
    '3. [R2, nit] `n.ts`: Wording. Expected: Better. (raised by Claude)',
  ].join('\n'));
  assert.deepEqual(outcome.ledger.map((one) => [one.id, one.reviewer, one.severity, one.path, one.problem, one.asked]), [
    ['R1', 'claude', 'major', 'a.ts', 'Broken.', 2], ['R2', 'claude', 'nit', 'n.ts', 'Wording.', 2], ['R3', 'codex', 'blocker', 'b.ts', 'Unsafe.', 2],
  ]);
});

test('a nit of Claude\'s the gate raises as a major: one entry, a major, and the round is a fix that counts for the gate', () => {
  const outcome = roundOutcome(joint([item('a.ts', 'Slow.', 'nit')], [item('a.ts', 'Slow.', 'major')]));
  assert.equal(outcome.kind, 'fix');
  if (outcome.kind !== 'fix') {
    return;
  }
  assert.equal(outcome.gateFix, true);
  assert.deepEqual(outcome.ledger.map((one) => [one.id, one.reviewer, one.severity]), [['R1', 'claude', 'major']]);
  assert.match(outcome.content, /^1\. \[R1, major\] `a\.ts`: Slow\. Expected: Better\. \(raised by Claude and Codex\)$/m);
  // The ledger entry keeps its own text: the tag is on the Fix item line only.
  assert.equal(outcome.ledger[0]!.problem, 'Slow.');
});

test('a Claude nit the gate raises as a major does not make Claude\'s fix: at SF_GATE_MAX_ROUNDS the round stops with gate_rounds; beside a failed gate, open entries alone do not go on', () => {
  const stopped = roundOutcome(joint([item('a.ts', 'Slow.', 'nit')], [item('a.ts', 'Slow.', 'major')], { gateFixes: 2, gateStalled: 1, least: 1 }));
  assert.ok(stopped.kind === 'stop' && stopped.code === 'gate_rounds');
  const failed: GateRecord = { reviewer: 'codex', error: 'Codex broke.', tokens: { input: 0, cached_input: 0, output: 0 }, started_at: 'x', ended_at: 'x' };
  const carried = roundOutcome({ ...joint([], [], { ledger: [entry('R1', 'open', { asked: 1 })] }), gate: { record: failed, extra: [] } });
  assert.ok(carried.kind === 'stop' && carried.code === 'gate_failed');
});

test('a gate ledger stop beside a Claude pass that is a fix only by carried entries: the ledger gets no new id and no ask', () => {
  const ledger = [entry('R1', 'open', { asked: 1 }), entry('R2', 'contested', { path: 'c.ts', evidence: 'c.ts:3', asked: 1 })];
  const outcome = roundOutcome(joint([item('n.ts', 'Wording.', 'nit')], [item('c.ts', 'Still.', 'major', { reopens: 'R2' })], { ledger }));
  assert.ok(outcome.kind === 'stop' && outcome.code === 'review_disputed', JSON.stringify(outcome));
  assert.ok(outcome.kind === 'stop');
  if (outcome.kind !== 'stop') {
    return;
  }
  assert.deepEqual(outcome.ledger!.map((one) => [one.id, one.status, one.asked, one.dispute?.reviewer ?? null]), [['R1', 'open', 1, null], ['R2', 'contested', 1, 'codex']]);
});

test('Claude\'s fix that wins over a gate stop is Claude\'s own: its severity and text, not the shared merge', () => {
  const outcome = roundOutcome(joint([item('a.ts', 'Broken.')], [item('a.ts', 'Broken.', 'blocker', { reopens: 'R9' })], { gateFixes: 2, gateStalled: 1, least: 1 }));
  assert.ok(outcome.kind === 'fix' && !outcome.gateFix);
  assert.ok(outcome.kind === 'fix' && outcome.content === 'Review by Claude: Claude says so.\n\n1. [R1, major] `a.ts`: Broken. Expected: Better.', outcome.kind === 'fix' ? outcome.content : '');
  assert.ok(outcome.kind === 'fix' && outcome.ledger.length === 1 && outcome.ledger[0]!.severity === 'major');
});

test('a gate item that reopens an entry and shares Claude\'s text: Claude\'s item reopens it, once', () => {
  const ledger = [entry('R1', 'fixed', { path: 'a.ts', problem: 'Broken.' })];
  const outcome = roundOutcome(joint([item('a.ts', 'Broken again.')], [item('a.ts', 'Broken again.', 'major', { reopens: 'R1' })], { ledger }));
  assert.ok(outcome.kind === 'fix');
  assert.ok(outcome.kind === 'fix' && outcome.ledger.length === 1 && outcome.ledger[0]!.reopened === 1 && outcome.ledger[0]!.status === 'open');
});

test('an item both reopen is one: the same entry reopened once, not counted twice', () => {
  const ledger = [entry('R1', 'fixed', { path: 'a.ts', problem: 'Broken.' })];
  const outcome = roundOutcome(joint([item('a.ts', 'Broken again.', 'major', { reopens: 'R1' })], [item('a.ts', 'Still broken.', 'blocker', { reopens: 'R1' })], { ledger }));
  assert.equal(outcome.kind, 'fix');
  if (outcome.kind !== 'fix') {
    return;
  }
  assert.deepEqual(outcome.ledger.map((one) => [one.id, one.status, one.reopened, one.severity]), [['R1', 'open', 1, 'blocker']]);
  assert.match(outcome.content, /^1\. \[R1, blocker\] .*\(raised by Claude and Codex\)$/m);
});

test('Claude fix, gate clean: the Fix section has both lead lines and Claude\'s items; no gate fix', () => {
  const outcome = roundOutcome(joint([item('a.ts', 'Broken.')], [item('n.ts', 'Wording.', 'nit')]));
  assert.equal(outcome.kind, 'fix');
  assert.ok(outcome.kind === 'fix' && !outcome.gateFix);
  assert.ok(outcome.kind === 'fix' && outcome.content.startsWith('Review by Claude: Claude says so.\nReview by Codex: Codex says so.\n\n1. [R1, major] `a.ts`'));
});

test('Claude clean, gate fix: the gate\'s items, a gate fix', () => {
  const outcome = roundOutcome(joint([], [item('b.ts', 'Unsafe.')]));
  assert.ok(outcome.kind === 'fix' && outcome.gateFix);
  assert.ok(outcome.kind === 'fix' && outcome.content.includes('1. [R1, major] `b.ts`: Unsafe. Expected: Better. (raised by Codex)'));
});

test('both clean: Clean with the union of the accepted paths; the earlier rounds\' open entries are settled', () => {
  const ledger = [entry('R1', 'open', { asked: 1 })];
  const input = joint([], [], { ledger });
  const outcome = roundOutcome({ ...input, claude: { record: review([], ['package.json']), extra: [] }, gate: { record: gate([], ['.github/ci.yml', 'package.json']), extra: [] } });
  assert.equal(outcome.kind, 'clean');
  assert.ok(outcome.kind === 'clean' && outcome.accepted.join() === 'package.json,.github/ci.yml');
  assert.ok(outcome.kind === 'clean' && outcome.ledger[0]!.status === 'fixed' && outcome.ledger[0]!.fixed_by_clean === 2);
});

test('only a clean round settles: a clean Claude verdict the gate does not follow settles nothing', () => {
  const ledger = [entry('R1', 'open', { asked: 1, reviewer: 'codex' })];
  const outcome = roundOutcome(joint([], [item('b.ts', 'Unsafe.')], { ledger }));
  assert.ok(outcome.kind === 'fix');
  if (outcome.kind !== 'fix') {
    return;
  }
  assert.deepEqual(outcome.ledger.map((one) => [one.id, one.status, one.asked]), [['R1', 'open', 2], ['R2', 'open', 2]]);
  // The entry carried over is named by its ledger reviewer.
  assert.match(outcome.content, /\[R1, major\] `a\.ts`: Problem of R1\. Expected: Better\. \(raised by Codex\)/);
});

test('a marked path one reviewer refuses stays a major item, its entry open, though the other accepts it; one neither accepts is one item of both', () => {
  const both = sensitiveItem('package.json');
  const claudeOnly = scopeItem('docs/x.md');
  const input = joint([], []);
  const outcome = roundOutcome({ ...input, claude: { record: review([], ['.github/ci.yml']), extra: [both, claudeOnly] }, gate: { record: gate([], ['docs/x.md']), extra: [both] } });
  assert.equal(outcome.kind, 'fix');
  if (outcome.kind !== 'fix') {
    return;
  }
  assert.deepEqual(outcome.ledger.map((one) => [one.id, one.path, one.problem, one.status]), [
    ['R1', 'package.json', both.problem, 'open'], ['R2', 'docs/x.md', claudeOnly.problem, 'open'],
  ]);
  assert.match(outcome.content, /\[R1, major\] `package\.json`: .*\(raised by Claude and Codex\)/);
  assert.match(outcome.content, /\[R2, major\] `docs\/x\.md`: .*\(raised by Claude\)$/m);
  // The gate does not accept package.json: its verdict is a fix too.
  assert.equal(outcome.gateFix, true);
  // A path only Claude refuses: the gate's verdict is clean, and the Fix does not count for gate_fixes.
  const alone = roundOutcome({ ...input, claude: { record: review([]), extra: [claudeOnly] }, gate: { record: gate([], ['docs/x.md']), extra: [] } });
  assert.ok(alone.kind === 'fix' && !alone.gateFix && alone.ledger.length === 1 && alone.ledger[0]!.status === 'open');
});

test('a ledger stop of Claude\'s verdict stops the round first; the gate\'s items get no entry', () => {
  const ledger = [entry('R1', 'contested', { evidence: 'a.ts:3' })];
  const outcome = roundOutcome(joint([item('a.ts', 'Still.', 'major', { reopens: 'R1' })], [item('b.ts', 'Unsafe.')], { ledger }));
  assert.equal(outcome.kind, 'stop');
  assert.ok(outcome.kind === 'stop' && outcome.code === 'review_disputed' && outcome.message.startsWith('Claude disputes'));
  assert.ok(outcome.kind === 'stop' && outcome.ledger!.length === 1);
});

test('a ledger stop of the gate\'s verdict: it stops a clean Claude round; with Claude\'s fix, Claude\'s Fix section alone is made', () => {
  const ledger = [entry('R1', 'contested', { evidence: 'a.ts:3', path: 'c.ts' })];
  const stopped = roundOutcome(joint([], [item('c.ts', 'Still.', 'major', { reopens: 'R1' })], { ledger }));
  assert.ok(stopped.kind === 'stop' && stopped.code === 'review_disputed' && stopped.message.startsWith('Codex disputes'));
  const fixed = roundOutcome(joint([item('a.ts', 'Broken.')], [item('c.ts', 'Still.', 'major', { reopens: 'R1' })], { ledger }));
  assert.ok(fixed.kind === 'fix' && !fixed.gateFix);
  assert.ok(fixed.kind === 'fix' && fixed.content === 'Review by Claude: Claude says so.\n\n1. [R2, major] `a.ts`: Broken. Expected: Better.', fixed.kind === 'fix' ? fixed.content : '');
  assert.ok(fixed.kind === 'fix' && fixed.ledger.find((one) => one.id === 'R1')!.dispute === null);
});

test('gate_rounds: the gate\'s fix at SF_GATE_MAX_ROUNDS stops a clean Claude round with nothing applied; with Claude\'s fix, Claude\'s alone', () => {
  const stopped = roundOutcome(joint([], [item('b.ts', 'Unsafe.')], { gateFixes: 2, gateStalled: 1, least: 1 }));
  assert.ok(stopped.kind === 'stop' && stopped.code === 'gate_rounds' && stopped.ledger === undefined);
  assert.ok(stopped.kind === 'stop');
  assert.equal(stopped.message, gateRoundsMessage(2, 2, { open: 1, raised: 1, reopened: 0, progress: false, least: 1 }, 'Claude says so.', 'Codex says so.'));
  const fixed = roundOutcome(joint([item('a.ts', 'Broken.')], [item('b.ts', 'Unsafe.')], { gateFixes: 2, gateStalled: 1, least: 2 }));
  assert.ok(fixed.kind === 'fix' && !fixed.gateFix && fixed.content === 'Review by Claude: Claude says so.\n\n1. [R1, major] `a.ts`: Broken. Expected: Better.');
  assert.ok(fixed.kind === 'fix' && fixed.ledger.length === 1);
});

test('gate_rounds counts the gate\'s fix rounds without progress on the merged ledger, never its first fix: a new low applies at the limit, a reopen never is progress', () => {
  const unsafe = [item('b.ts', 'Unsafe.')];
  const low = roundOutcome(joint([], unsafe, { gateFixes: 1, gateStalled: 1, least: 2 }));
  assert.ok(low.kind === 'fix' && low.gateFix);
  assert.deepEqual(low.kind === 'fix' ? low.progress : undefined, { open: 1, raised: 1, reopened: 0, progress: true, least: 1 });
  const below = roundOutcome(joint([], unsafe, { gateFixes: 1, gateStalled: 0, least: 1 }));
  assert.ok(below.kind === 'fix' && below.gateFix && !below.progress.progress);
  const firstJudged = roundOutcome(joint([], unsafe, { gateFixes: 1, gateStalled: 1 }));
  assert.ok(firstJudged.kind === 'fix' && firstJudged.gateFix && firstJudged.progress.progress);
  const firstFix = roundOutcome(joint([], unsafe, { gateFixes: 0, gateStalled: 0, least: 1, maxRounds: 1 }));
  assert.ok(firstFix.kind === 'fix' && firstFix.gateFix && !firstFix.progress.progress);
  const secondFix = roundOutcome(joint([], unsafe, { gateFixes: 1, gateStalled: 0, least: 1, maxRounds: 1 }));
  assert.ok(secondFix.kind === 'stop' && secondFix.code === 'gate_rounds');
  const reopen = roundOutcome(joint([], [item('a.ts', 'Again.', 'major', { reopens: 'R1' })], { ledger: [entry('R1', 'fixed')], gateFixes: 1, gateStalled: 1, least: 3 }));
  assert.ok(reopen.kind === 'stop' && reopen.code === 'gate_rounds');
  assert.equal(reopen.kind === 'stop' ? reopen.message : '', gateRoundsMessage(2, 2, { open: 1, raised: 1, reopened: 1, progress: false, least: 1 }, 'Claude says so.', 'Codex says so.'));
  assert.equal(
    gateRoundsMessage(1, 1, { open: 1, raised: 1, reopened: 0, progress: false, least: 1 }, 'Claude found it right.', 'Still wrong.'),
    'The gate\'s fix rounds without progress since its first fix reached 1, the limit of SF_GATE_MAX_ROUNDS (1); the fix was not applied. Open blocker or major findings: 1 (1 raised by the last review, 0 of them reopened; 0 carried from earlier rounds). Claude: Claude found it right. Codex: Still wrong.',
  );
});

test('a gate that failed: Claude\'s fix is its Fix section as Claude alone makes it; a clean Claude verdict stops with the gate\'s code', () => {
  const failed: GateRecord = { reviewer: 'codex', error: 'Codex broke.', tokens: { input: 0, cached_input: 0, output: 0 }, started_at: 'x', ended_at: 'x' };
  const fixed = roundOutcome({ ...joint([item('a.ts', 'Broken.')], []), gate: { record: failed, extra: [] } });
  assert.ok(fixed.kind === 'fix' && !fixed.gateFix && fixed.content === 'Review by Claude: Claude says so.\n\n1. [R1, major] `a.ts`: Broken. Expected: Better.');
  const stopped = roundOutcome({ ...joint([], []), gate: { record: failed, extra: [] } });
  assert.deepEqual(stopped, { kind: 'stop', code: 'gate_failed', message: 'Codex broke.', dropped: { claude: [] } });
  const over = roundOutcome({ ...joint([item('a.ts', 'Broken.')], []), gateTokens: 2000 });
  assert.ok(over.kind === 'fix' && !over.gateFix);
});

const REVIEW_BROKE: ReviewRecord = { reviewer: 'claude', error: 'It broke.' };
// A round whose Claude review was refused (its own code), the gate's verdict beside it.
const besideRefused = (codex: ReviewItem[], extra: Partial<RoundInput> = {}): RoundInput => joint([], codex, { claude: { record: REVIEW_BROKE, extra: [], code: 'user_settings_weaken_sandbox' }, ...extra });

test('a Claude review that failed, was refused or left no record: the gate\'s fix is its Fix section as the gate alone makes it, a gate fix that settles no earlier entry', () => {
  const ledger = [entry('R1', 'open', { asked: 1 })];
  const outcomes = [{ record: REVIEW_BROKE, extra: [] }, { record: REVIEW_BROKE, extra: [], code: 'user_settings_weaken_sandbox' }, { record: undefined, extra: [] }]
    .map((claude) => roundOutcome(joint([], [item('b.ts', 'Unsafe.')], { ledger, claude })));
  for (const outcome of outcomes) {
    assert.ok(outcome.kind === 'fix' && outcome.gateFix, JSON.stringify(outcome));
    assert.equal(outcome.content, 'Review by Codex: Codex says so.\n\n1. [R2, major] `b.ts`: Unsafe. Expected: Better.\n2. [R1, major] `a.ts`: Problem of R1. Expected: Better.');
    assert.deepEqual(outcome.ledger.map((one) => [one.id, one.reviewer, one.status, one.asked]), [['R1', 'claude', 'open', 2], ['R2', 'codex', 'open', 2]]);
  }
  // A marked path the gate does not accept is a fix as decide reads it, though the gate says clean.
  const marked = roundOutcome(besideRefused([], { gate: { record: gate([]), extra: [sensitiveItem('package.json')] } }));
  assert.ok(marked.kind === 'fix' && marked.gateFix && marked.content.includes('`package.json`'), JSON.stringify(marked));
});

test('a gate fix whose one item is an accepted risk settles no earlier entry beside a failed Claude review: the open one is asked again', () => {
  const ledger = [entry('R1', 'open', { asked: 1 }), entry('R2', 'accepted_risk', { path: 'c.ts' })];
  const outcome = roundOutcome(besideRefused([item('c.ts', 'Again.', 'major', { reopens: 'R2' })], { ledger }));
  assert.ok(outcome.kind === 'fix', JSON.stringify(outcome));
  assert.deepEqual([outcome.ledger.map((one) => [one.id, one.status]), outcome.dropped.gate?.length], [[['R1', 'open'], ['R2', 'accepted_risk']], 1]);
});

test('a failed Claude review stops the round with its own code and message, no ledger written: a gate without a fix, failed, at its usage limit, over its budget, with a ledger stop or at SF_GATE_MAX_ROUNDS', () => {
  const unsafe = [item('b.ts', 'Unsafe.')];
  const failed: GateRecord = { reviewer: 'codex', error: 'Codex broke.', tokens: { input: 0, cached_input: 0, output: 0 }, started_at: 'x', ended_at: 'x' };
  const cases: Array<[string, RoundInput]> = [
    ['clean', besideRefused([])],
    ['clean, an earlier entry open', besideRefused([], { ledger: [entry('R1', 'open')] })],
    ['nits only', besideRefused([item('n.ts', 'Wording.', 'nit')])],
    ['failed', besideRefused([], { gate: { record: failed, extra: [] } })],
    ['no record', besideRefused([], { gate: { record: undefined, extra: [] } })],
    ['usage limit', besideRefused([], { gate: { record: undefined, extra: [], limit: { provider: 'codex', resets_at: null } } })],
    ['no gate in the round', besideRefused([], { gate: undefined, place: 'off' })],
    ['over the budget', besideRefused(unsafe, { gateTokens: 1001 })],
    ['review_disputed', besideRefused([item('a.ts', 'Still.', 'major', { reopens: 'R1' })], { ledger: [entry('R1', 'contested', { evidence: 'a.ts:3' })] })],
    ['review_churn', besideRefused([item('b.ts', 'New.', 'major', { caused_by: 'R1' })], { ledger: [entry('R1', 'fixed')] })],
    ['SF_GATE_MAX_ROUNDS', besideRefused(unsafe, { gateFixes: 2, gateStalled: 1, least: 1 })],
  ];
  for (const [name, input] of cases) {
    assert.deepEqual(roundOutcome(input), { kind: 'stop', code: 'user_settings_weaken_sandbox', message: 'It broke.', dropped: {} }, name);
  }
  // Under each limit the same fix goes on: the last tokens of the budget, a round with progress, the round before the limit, the gate's first fix.
  for (const under of [{ gateTokens: 1000 }, { gateFixes: 2, gateStalled: 1, least: 2 }, { gateFixes: 2, gateStalled: 0, least: 1 }, { gateFixes: 0, least: 1, maxRounds: 1 }]) {
    assert.equal(roundOutcome(besideRefused(unsafe, under)).kind, 'fix', JSON.stringify(under));
  }
  const limit = { provider: 'claude' as const, resets_at: null };
  assert.deepEqual(roundOutcome(besideRefused(unsafe, { claude: { record: undefined, extra: [], limit } })), { kind: 'park', step: 'review', limit, dropped: {} });
});

test('the Fix a verdict stands for while the round waits for the other reviewer: its own items and the factory\'s, without accepted risks; it is the round\'s Fix when the other one then fails, and none when the round can end clean', () => {
  const pack = sensitiveItem('package.json');
  const unsafe = item('b.ts', 'Unsafe.');
  const again = item('c.ts', 'Again.', 'major', { reopens: 'R2' });
  const risk = entry('R2', 'accepted_risk', { path: 'c.ts' });
  const packRisk = entry('R3', 'accepted_risk', { path: pack.path, problem: pack.problem });
  const cases: Array<[string, ReviewItem[], ReviewItem[], LedgerEntry[], ReturnType<typeof standingFix>]> = [
    ['clean', [], [], [], undefined],
    ['nits only', [item('n.ts', 'Wording.', 'nit')], [], [], undefined],
    ['clean, an earlier finding open', [], [], [entry('R1', 'open')], undefined],
    ['an item', [unsafe], [], [], { items: [unsafe], extra: [] }],
    ['an unaccepted marked path', [], [pack], [], { items: [], extra: [pack] }],
    ['accepted risks only', [again], [pack], [risk, packRisk], undefined],
    ['accepted risks only, an earlier finding open', [again], [pack], [entry('R1', 'open'), risk, packRisk], { items: [], extra: [] }],
    ['an accepted risk and an item', [again, unsafe], [], [risk], { items: [unsafe], extra: [] }],
  ];
  for (const [name, items, extra, ledger, expected] of cases) {
    const byGate = joint([], [], { ledger, gate: { record: gate(items), extra } });
    const byClaude = joint([], [], { ledger, claude: { record: review(items), extra } });
    assert.deepEqual([standingFix(byGate, 'gate'), standingFix(byClaude, 'claude')], [expected, expected], name);
    // The other one failed: a Fix, or the failure's stop.
    const kind = expected === undefined ? 'stop' : 'fix';
    const gateBroke: GateRecord = { reviewer: 'codex', error: 'Codex broke.', tokens: { input: 0, cached_input: 0, output: 0 }, started_at: 'x', ended_at: 'x' };
    assert.deepEqual([roundOutcome({ ...byGate, claude: { record: REVIEW_BROKE, extra: [] } }).kind, roundOutcome({ ...byClaude, gate: { record: gateBroke, extra: [] } }).kind], [kind, kind], name);
    // The other one clean: a Fix, or Clean.
    assert.deepEqual([roundOutcome(byGate).kind, roundOutcome(byClaude).kind], Array(2).fill(expected === undefined ? 'clean' : 'fix'), name);
  }
  assert.deepEqual([standingFix(besideRefused([]), 'claude'), standingFix(joint([], [], { gate: undefined }), 'gate')], [undefined, undefined]);
});

test('the Claude review alone: off decides and goes to Clean; at the budget a clean verdict ends in gate_budget; a fix is Claude\'s Fix section', () => {
  const ledger = [entry('R1', 'open', { asked: 1 })];
  const off = roundOutcome({ ...joint([], [], { ledger, place: 'off' }), gate: undefined });
  assert.ok(off.kind === 'clean' && off.ledger[0]!.status === 'fixed');
  const budget = roundOutcome({ ...joint([], [], { place: 'budget', gateTokens: 1000 }), gate: undefined });
  assert.ok(budget.kind === 'stop' && budget.code === 'gate_budget' && budget.message === budgetMessage(1000, 1000, undefined));
  const fix = roundOutcome({ ...joint([item('a.ts', 'Broken.')], [], { place: 'budget', gateTokens: 1000 }), gate: undefined });
  assert.ok(fix.kind === 'fix' && fix.content === 'Review by Claude: Claude says so.\n\n1. [R1, major] `a.ts`: Broken. Expected: Better.');
});

test('the gate alone (no Claude review): today\'s Fix text by Codex, a gate fix, without SF_GATE_MAX_ROUNDS', () => {
  const outcome = roundOutcome({ ...joint([], [item('b.ts', 'Unsafe.')], { place: 'only', gateFixes: 5 }), claude: undefined });
  assert.ok(outcome.kind === 'fix' && outcome.gateFix && outcome.content === 'Review by Codex: Codex says so.\n\n1. [R1, major] `b.ts`: Unsafe. Expected: Better.');
});
