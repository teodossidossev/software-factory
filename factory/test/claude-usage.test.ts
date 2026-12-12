// The usage of a Claude session from its SDK result message (src/claude-usage.ts): the tokens of
// every model in modelUsage, or usage's counters when modelUsage is absent or empty, with the cache
// reads and writes in input and the reads again as cached_input; a missing, invalid or all-zero
// counter set, or one past the safe integers, unknown; the USD on its own, a zero known only beside
// known tokens.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claudeUsage } from '../src/claude-usage.js';

const model = (input: number, output: number, reads: number, writes: number): Record<string, unknown> => ({
  inputTokens: input, outputTokens: output, cacheReadInputTokens: reads, cacheCreationInputTokens: writes, webSearchRequests: 0, costUSD: 0.1, contextWindow: 200_000, maxOutputTokens: 32_000,
});
const usage = (input: number, output: number, reads: number, writes: number): Record<string, unknown> => ({
  input_tokens: input, output_tokens: output, cache_read_input_tokens: reads, cache_creation_input_tokens: writes,
});

test('claudeUsage: every model of modelUsage summed, the cache reads and writes in input and the reads as cached_input; usage left aside', () => {
  assert.deepEqual(claudeUsage({
    type: 'result', total_cost_usd: 0.42, usage: usage(1, 1, 1, 1),
    modelUsage: { 'claude-opus': model(100, 20, 1000, 50), 'claude-haiku': model(10, 2, 0, 5) },
  }), { tokens: { input: 110 + 1000 + 55, cached_input: 1000, output: 22 }, costUsd: 0.42 });
});

test('claudeUsage: usage\'s snake-case counters when modelUsage is absent, null or empty', () => {
  const expected = { tokens: { input: 7 + 30 + 4, cached_input: 30, output: 9 }, costUsd: 0.01 };
  assert.deepEqual(claudeUsage({ total_cost_usd: 0.01, usage: usage(7, 9, 30, 4) }), expected);
  assert.deepEqual(claudeUsage({ total_cost_usd: 0.01, usage: usage(7, 9, 30, 4), modelUsage: null }), expected);
  assert.deepEqual(claudeUsage({ total_cost_usd: 0.01, usage: usage(7, 9, 30, 4), modelUsage: {} }), expected);
});

test('claudeUsage: a missing, negative, fractional or non-number counter, a model that is not an object, a modelUsage that is not one: unknown tokens, the USD still known', () => {
  const { cacheCreationInputTokens: _dropped, ...partial } = model(1, 1, 1, 1);
  for (const result of [
    { usage: {} }, {}, { usage: null },
    { usage: { input_tokens: 5, output_tokens: 5, cache_read_input_tokens: 0 } },
    { usage: usage(-1, 5, 0, 0) }, { usage: usage(1.5, 5, 0, 0) }, { usage: { ...usage(1, 1, 1, 1), output_tokens: '5' } },
    { modelUsage: { a: partial }, usage: usage(1, 1, 1, 1) },
    { modelUsage: { a: model(1, 1, 1, 1), b: null } },
    { modelUsage: { a: { ...model(1, 1, 1, 1), inputTokens: Number.NaN } } },
    { modelUsage: [model(1, 1, 1, 1)], usage: usage(1, 1, 1, 1) },
    { modelUsage: 'x', usage: usage(1, 1, 1, 1) },
  ]) {
    assert.deepEqual(claudeUsage({ type: 'result', total_cost_usd: 0.3, ...result }), { tokens: null, costUsd: 0.3 }, JSON.stringify(result));
  }
});

test('claudeUsage: every counter zero is unknown; one nonzero counter is known', () => {
  assert.deepEqual(claudeUsage({ total_cost_usd: 0.2, usage: usage(0, 0, 0, 0) }).tokens, null);
  assert.deepEqual(claudeUsage({ total_cost_usd: 0.2, modelUsage: { a: model(0, 0, 0, 0), b: model(0, 0, 0, 0) } }).tokens, null);
  assert.deepEqual(claudeUsage({ total_cost_usd: 0.2, usage: usage(0, 0, 3, 0) }).tokens, { input: 3, cached_input: 3, output: 0 });
  assert.deepEqual(claudeUsage({ total_cost_usd: 0.2, usage: usage(0, 1, 0, 0) }).tokens, { input: 0, cached_input: 0, output: 1 });
});

test('claudeUsage: a counter, a sum over models, the input with the cache or the total past the safe integers is unknown; the largest safe total is known', () => {
  const max = Number.MAX_SAFE_INTEGER;
  for (const result of [
    { usage: usage(max + 1, 0, 0, 0) },
    { modelUsage: { a: model(max, 0, 0, 0), b: model(1, 0, 0, 0) } },
    { usage: usage(max, 0, 1, 0) },
    { usage: usage(0, 0, max, 1) },
    { usage: usage(max, 1, 0, 0) },
  ]) {
    assert.equal(claudeUsage({ total_cost_usd: 1, ...result }).tokens, null, JSON.stringify(result));
  }
  assert.deepEqual(claudeUsage({ total_cost_usd: 1, usage: usage(max - 3, 1, 1, 1) }).tokens, { input: max - 1, cached_input: 1, output: 1 });
});

test('claudeUsage: the USD finite and nonnegative, read apart from the tokens; zero known only with known tokens', () => {
  const tokens = { input: 1, cached_input: 0, output: 1 };
  assert.deepEqual(claudeUsage({ total_cost_usd: 0, usage: usage(1, 1, 0, 0) }), { tokens, costUsd: 0 });
  assert.deepEqual(claudeUsage({ total_cost_usd: 0, usage: {} }), { tokens: null, costUsd: null });
  assert.deepEqual(claudeUsage({ total_cost_usd: 0, usage: usage(0, 0, 0, 0) }), { tokens: null, costUsd: null });
  for (const cost of [-0.1, Number.NaN, Number.POSITIVE_INFINITY, '0.5', null, undefined]) {
    assert.deepEqual(claudeUsage({ total_cost_usd: cost, usage: usage(1, 1, 0, 0) }), { tokens, costUsd: null }, String(cost));
  }
  assert.deepEqual(claudeUsage({ total_cost_usd: 0.05, usage: usage(-1, 0, 0, 0) }), { tokens: null, costUsd: 0.05 });
});

test('claudeUsage: anything but an object measures nothing', () => {
  for (const value of [undefined, null, 'result', 3, []]) {
    assert.deepEqual(claudeUsage(value), { tokens: null, costUsd: null });
  }
});
