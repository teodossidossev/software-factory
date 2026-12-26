// Reads tokens and API-equivalent USD from a Claude SDK result.
// In unified results, input includes cache reads and writes. cached_input is its cache-read subset.
// A zero cost is known only when the token count is known.
import type { ResultTokens } from './review-results.js';

export interface ClaudeAttemptUsage {
  tokens: ResultTokens | null;
  costUsd: number | null;
}

// tokensOf expects input, output, cache reads and cache writes in that order.
const MODEL_COUNTERS = ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens'] as const;
const USAGE_COUNTERS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'] as const;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const counter = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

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

export function claudeUsage(result: unknown): ClaudeAttemptUsage {
  if (!isObject(result)) {
    return { tokens: null, costUsd: null };
  }
  const tokens = tokensOf(result);
  const cost = result.total_cost_usd;
  const known = typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 && (cost > 0 || tokens !== null);
  return { tokens, costUsd: known ? cost : null };
}
