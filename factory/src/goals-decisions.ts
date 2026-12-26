// Computes Goals measurements from question replies and plan approvals through the first landing.
// Unpaired questions and replies contribute no response time.
import type { AnsweredQuestion } from './coordinator.js';
import type { GoalsMeasure, GoalsResponses, GoalsSeries, GoalsTicket, GoalsWeekResponses } from './goals.js';
import { type JobFacts, sameTime } from './goals-records.js';
import type { HistoryEvent } from './ticket-history.js';

const timeMs = (ts: string): number => Date.parse(ts);

// Round to whole seconds. Missing, invalid or reversed times yield null.
export function interval(a: string | null, b: string | null): number | null {
  if (a === null || b === null || !Number.isFinite(timeMs(a)) || !Number.isFinite(timeMs(b)) || timeMs(b) < timeMs(a)) {
    return null;
  }
  return Math.round((timeMs(b) - timeMs(a)) / 1000);
}

export function measure(values: ReadonlyArray<number | null>): GoalsMeasure {
  const known = values.filter((value): value is number => value !== null);
  return { value: known.length === 0 ? null : known.reduce((total, value) => total + value, 0), known: known.length, unknown: values.length - known.length };
}

// The rate uses Tasks with both a measurement and points. Coverage uses all Tasks as its base.
export function seriesOf(tickets: readonly GoalsTicket[], read: (ticket: GoalsTicket) => { value: number | null; unknown: number }): GoalsSeries {
  const series: GoalsSeries = { sum: 0, points: 0, tasks: 0, per_point: null, covered: null, partial: 0, unknown: 0, unpointed: 0 };
  for (const ticket of tickets) {
    const { value, unknown } = read(ticket);
    series.unknown += unknown;
    if (value === null) {
      continue;
    }
    if (ticket.points === null) {
      series.unpointed += 1;
      continue;
    }
    series.sum += value;
    series.points += ticket.points;
    series.tasks += 1;
    series.partial += unknown > 0 ? 1 : 0;
  }
  series.per_point = series.points > 0 ? series.sum / series.points : null;
  series.covered = tickets.length > 0 ? series.tasks / tickets.length : null;
  return series;
}

// Count a question stop once, using the run's first Say that links to its time and iteration.
export function implementerAnswers(facts: Pick<JobFacts, 'question_stops' | 'linked_says'>): Array<number | null> {
  const same = (a: { ts: string; iteration: number }, b: { ts: string; iteration: number }): boolean => a.iteration === b.iteration && sameTime(a.ts, b.ts);
  const stops = facts.question_stops.filter((stop, index) => facts.question_stops.findIndex((other) => same(other, stop)) === index);
  return stops.flatMap((stop) => {
    const say = facts.linked_says.find((entry) => same(entry.stop, stop));
    return say === undefined ? [] : [interval(stop.ts, say.ts)];
  });
}

// A coordinator receipt without a ticket cannot count toward a Task.
export function coordinatorAnswers(receipts: readonly AnsweredQuestion[], workspace: string, ticket: string, landing: string): Array<number | null> {
  return receipts
    .filter((receipt) => receipt.workspace === workspace && receipt.ticket === ticket && timeMs(receipt.answered_at) <= timeMs(landing))
    .map((receipt) => interval(receipt.asked_at, receipt.answered_at));
}

// Count the first approval of each revision by its content hash.
export function approvalTimes(history: readonly HistoryEvent[], landing: string): string[] {
  const first = new Map<string, string>();
  for (const event of history) {
    const seen = first.get(event.sha256);
    if (event.kind === 'plan_approved' && (seen === undefined || timeMs(event.ts) < timeMs(seen))) {
      first.set(event.sha256, event.ts);
    }
  }
  return [...first.values()].filter((ts) => timeMs(ts) <= timeMs(landing)).sort((a, b) => timeMs(a) - timeMs(b));
}

// A matched answer with unknown timing counts as an answer with a null duration.
export function responsesOf(implementer: ReadonlyArray<number | null>, coordinator: ReadonlyArray<number | null>): GoalsResponses {
  return {
    implementer: { answered: implementer.length, duration: measure(implementer) },
    coordinator: { answered: coordinator.length, duration: measure(coordinator) },
  };
}

// The average includes measured replies on Tasks without points.
export function weekResponses(tickets: readonly GoalsTicket[]): GoalsWeekResponses {
  const source = (name: keyof GoalsResponses): GoalsWeekResponses[keyof GoalsWeekResponses] => {
    const durations = tickets.map((ticket) => ticket.question_responses[name].duration);
    const seconds = durations.reduce((total, duration) => total + (duration.value ?? 0), 0);
    const measured = durations.reduce((total, duration) => total + duration.known, 0);
    return {
      answered: tickets.reduce((total, ticket) => total + ticket.question_responses[name].answered, 0),
      duration: seriesOf(tickets, (ticket) => ticket.question_responses[name].duration),
      mean_s: measured > 0 ? seconds / measured : null,
    };
  };
  return { implementer: source('implementer'), coordinator: source('coordinator') };
}
