// "Rounds and waiting" of the stopped and of the pushed job for dashboard captures, with the explanation of
// the second. It stands apart from dashboard-fixtures.ts for its size.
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

const PUSHED_DAY = '2026-12-09';
const QUESTION = 'What should the farewell say when nobody gives a name?';

// The two costs are the cost of the job's row.
export const PUSHED_CAUSES: RoundCauses = {
  rounds: [
    { number: 1, cause: 'first', note: null, usd: 2.9, complete: true },
    { number: 2, cause: 'message', note: 'answer', usd: 1.6, complete: true },
  ],
  before: null, outside: null,
  stops: [{ code: 'implementer_question', message: QUESTION, at: at('10:50', PUSHED_DAY), until: at('12:00', PUSHED_DAY) }],
};

// Its quotes are from that stop, from the answer to it and from a tool call of the second round.
export const PUSHED_EXPLANATION: WatcherShown = {
  run: at('10:00', PUSHED_DAY), round: 2, expensive: false, stopped: true, job: { usd: 4.5, complete: true }, model: 'claude-sonnet-5-5', read_at: at('16:02', PUSHED_DAY), cost: { usd: 0.12, complete: true },
  summary: 'The text did not say what the farewell is when nobody gives a name, so the job asked and waited an hour and ten minutes. Your answer also asked for a farewell for the evening, and that took a second round.',
  claims: [
    { kind: 'missing_in_text', text: 'The text left open what the farewell is without a name. The job had to ask.', quote: QUESTION, guess: false, round: null, at: at('10:50', PUSHED_DAY) },
    { kind: 'new_request', text: 'With the answer you asked for a second farewell that the text did not have.', quote: 'Just “Goodbye.” And please add one for the evening too.', guess: false, round: 1, at: at('12:00', PUSHED_DAY) },
    { kind: 'refused_tool', text: 'A test needed a browser that was not there, which could have cost some time.', quote: 'Error: no browser is installed', guess: true, round: 2, at: at('12:24', PUSHED_DAY) },
  ],
  error: null,
};
