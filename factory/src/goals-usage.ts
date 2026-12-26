// Shared usage rules for Goals and budget calibration.
import type { Attempt } from './goals-records.js';

const timeMs = (ts: string): number => Date.parse(ts);

// Cached input is part of input. An all-zero count means usage is unknown.
export const tokensOf = (tokens: Attempt['codex'] | Attempt['claude']): number | null =>
  tokens === null || tokens === undefined || tokens.input + tokens.cached_input + tokens.output <= 0 ? null : tokens.input + tokens.output;

// An attempt without a start time might precede the landing, so keep it with unknown usage.
export function attemptsThrough(attempts: readonly Attempt[], landing: string): Attempt[] {
  return attempts.flatMap((attempt): Attempt[] => {
    if (attempt.started_at === null) {
      return [{ ...attempt, ...('usd' in attempt ? { usd: null } : {}), ...('codex' in attempt ? { codex: null } : {}), ...('claude' in attempt ? { claude: null } : {}) }];
    }
    return timeMs(attempt.started_at) <= timeMs(landing) ? [attempt] : [];
  });
}
