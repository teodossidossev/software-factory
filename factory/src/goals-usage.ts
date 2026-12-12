// The usage of a job's attempts as the Goals page (src/goals.ts) and the budget calibration
// (src/budget-calibration.ts) count it: the attempts that started up to a landing, and a token count
// as known or unknown. A USD is usdOf of src/goals-records.ts.
import type { Attempt } from './goals-records.js';

const timeMs = (ts: string): number => Date.parse(ts);

// A token measurement as known (its value) or unknown (null). Codex's tokens, and the Claude tokens
// of a Task check's or a last review's sidecar, count input plus output once (cached input is part
// of input), and are unknown when every count is zero.
export const tokensOf = (tokens: Attempt['codex'] | Attempt['claude']): number | null =>
  tokens === null || tokens === undefined || tokens.input + tokens.cached_input + tokens.output <= 0 ? null : tokens.input + tokens.output;

// The attempts that started up to the landing; one without a start, which no time places before or
// after it, stays with its usage unknown.
export function attemptsThrough(attempts: readonly Attempt[], landing: string): Attempt[] {
  return attempts.flatMap((attempt): Attempt[] => {
    if (attempt.started_at === null) {
      return [{ ...attempt, ...('usd' in attempt ? { usd: null } : {}), ...('codex' in attempt ? { codex: null } : {}), ...('claude' in attempt ? { claude: null } : {}) }];
    }
    return timeMs(attempt.started_at) <= timeMs(landing) ? [attempt] : [];
  });
}
