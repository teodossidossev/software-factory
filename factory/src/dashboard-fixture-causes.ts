// "Rounds and waiting" of the stopped job for dashboard captures. It stands apart from
// dashboard-fixtures.ts for its size.
/// <reference path="../web/types.d.ts" />
import { at, GATE_ROUNDS_MESSAGE } from './dashboard-fixture-streams.js';

// The three costs are the cost of the job's row, and the open stop is the one the job stands at.
export const STOPPED_CAUSES: RoundCauses = {
  rounds: [
    { number: 1, cause: 'first', note: null, usd: 0.6, complete: true },
    { number: 2, cause: 'review', note: null, usd: 0.3, complete: true },
    { number: 3, cause: 'review', note: 'answer', usd: 0.35, complete: true },
  ],
  before: null, outside: null,
  stops: [
    { code: 'review_churn', message: null, at: at('09:50'), until: at('10:05') },
    { code: 'gate_rounds', message: GATE_ROUNDS_MESSAGE, at: at('10:41'), until: null },
  ],
};
