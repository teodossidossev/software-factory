// What one Claude session measured, read from the SDK's result message: its tokens and its
// API-equivalent USD (total_cost_usd). The tokens are the sum of every model's counters in
// modelUsage (inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens), or, when
// modelUsage is absent or empty, the snake-case counters of usage; each counter a nonnegative safe
// integer, each sum and the total safe too. As a unified result keeps them (schema version 1),
// input holds the cache reads and writes, and cached_input the reads already counted in input. A
// counter that is missing or invalid, a sum or a total past the safe integers, or counters that are
// all zero make the tokens unknown. The USD is read on its own (finite, nonnegative); a zero USD is
// known only beside known tokens.
import type { ResultTokens } from './review-results.js';

export interface ClaudeAttemptUsage {
  tokens: ResultTokens | null;
  costUsd: number | null;
}

// The four counters in the order input, output, cache reads, cache writes: modelUsage's names, then usage's.
const MODEL_COUNTERS = ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens'] as const;
const USAGE_COUNTERS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'] as const;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const counter = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

// The sums of the four counters over sources, in the order of names; undefined when a source is not
// an object, a counter is missing or invalid, or a sum is past the safe integers.
function sums(sources: readonly unknown[], names: readonly string[]): number[] | undefined {
  const totals = names.map(() => 0);
  for (const source of sources) {
    if (!isObject(source)) {
      return undefined;
    }
    for (const [index, name] of names.entries()) {
      const value = source[name];
      if (!counter(value) || !Number.isSafeInteger(totals[index]! + value)) {
        return undefined;
      }
      totals[index]! += value;
    }
  }
  return totals;
}

// The tokens of a result message: modelUsage's models when it has any, else usage; null when unknown.
function tokensOf(result: Record<string, unknown>): ResultTokens | null {
  const { modelUsage } = result;
  if (modelUsage !== undefined && modelUsage !== null && !isObject(modelUsage)) {
    return null;
  }
  const models = modelUsage === undefined || modelUsage === null ? [] : Object.values(modelUsage);
  const counted = models.length > 0 ? sums(models, MODEL_COUNTERS) : sums([result.usage], USAGE_COUNTERS);
  if (counted === undefined) {
    return null;
  }
  const [input, output, reads, writes] = counted as [number, number, number, number];
  const all = input + reads + writes;
  if (!Number.isSafeInteger(all) || !Number.isSafeInteger(all + output) || all + output === 0) {
    return null;
  }
  return { input: all, cached_input: reads, output };
}

// The usage of one SDK result message (anything else: both unknown).
export function claudeUsage(result: unknown): ClaudeAttemptUsage {
  if (!isObject(result)) {
    return { tokens: null, costUsd: null };
  }
  const tokens = tokensOf(result);
  const cost = result.total_cost_usd;
  const known = typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 && (cost > 0 || tokens !== null);
  return { tokens, costUsd: known ? cost : null };
}
