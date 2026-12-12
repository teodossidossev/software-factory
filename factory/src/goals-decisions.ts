// The Goals page's decisions on the records read (src/goals-records.ts) for src/goals.ts: what a
// measurement and a week's series are (measure, interval, seriesOf), how the user's answers to
// questions pair and how long each took, and which plan approvals count, each through the Task's
// landing and summed by week. Only identifiers, counts, times and durations come out.
//
// An Implementer's question is answered by the first Say of the same run whose question_stop names
// the stop's state change (its time and iteration): one answer per stop, timed from the stop to the
// Say. A Say naming a stop its run's log does not hold pairs with nothing and counts for none; a
// stop without such a Say is no answer; a Say without the link (an ordinary one, or one recorded
// before the link) times nothing. A coordinator's question about the Task is answered by its
// receipt (sf coordinator answered), timed from its ask; a general question (no ticket) counts for
// no Task. A pair whose time runs backwards, or whose ask's time is missing, leaves its duration
// unknown. A plan approval counts once per revision (its sha256), at its first time, when that is at
// or before the landing.
import type { AnsweredQuestion } from './coordinator.js';
import type { GoalsMeasure, GoalsResponses, GoalsSeries, GoalsTicket, GoalsWeekResponses } from './goals.js';
import { type JobFacts, sameTime } from './goals-records.js';
import type { HistoryEvent } from './ticket-history.js';

const timeMs = (ts: string): number => Date.parse(ts);

// Seconds from a to b; null when either is missing or b is before a.
export function interval(a: string | null, b: string | null): number | null {
  if (a === null || b === null || !Number.isFinite(timeMs(a)) || !Number.isFinite(timeMs(b)) || timeMs(b) < timeMs(a)) {
    return null;
  }
  return Math.round((timeMs(b) - timeMs(a)) / 1000);
}

// Measurements of one kind: the sum of the known ones (null with none), how many are known and how
// many unknown.
export function measure(values: ReadonlyArray<number | null>): GoalsMeasure {
  const known = values.filter((value): value is number => value !== null);
  return { value: known.length === 0 ? null : known.reduce((total, value) => total + value, 0), known: known.length, unknown: values.length - known.length };
}

// A series of a week's Tasks, each read as its value (null: none known) and its unknown count: the
// sum over the points of the Tasks with both, those Tasks' share of the week's, and what is missing.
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

// The answers to the Implementer's questions in one run (its facts through the landing): one per
// stop of the run's log (a stop recorded twice once) that a Say of the same run names, timed to the
// first such Say in the log's order (null: the Say is before the stop).
export function implementerAnswers(facts: Pick<JobFacts, 'question_stops' | 'linked_says'>): Array<number | null> {
  const same = (a: { ts: string; iteration: number }, b: { ts: string; iteration: number }): boolean => a.iteration === b.iteration && sameTime(a.ts, b.ts);
  const stops = facts.question_stops.filter((stop, index) => facts.question_stops.findIndex((other) => same(other, stop)) === index);
  return stops.flatMap((stop) => {
    const say = facts.linked_says.find((entry) => same(entry.stop, stop));
    return say === undefined ? [] : [interval(stop.ts, say.ts)];
  });
}

// The answers to the coordinator's questions about the Task answered at or before its landing:
// each receipt of its workspace and ticket, its duration from the ask (null: no ask time, or
// answered before it).
export function coordinatorAnswers(receipts: readonly AnsweredQuestion[], workspace: string, ticket: string, landing: string): Array<number | null> {
  return receipts
    .filter((receipt) => receipt.workspace === workspace && receipt.ticket === ticket && timeMs(receipt.answered_at) <= timeMs(landing))
    .map((receipt) => interval(receipt.asked_at, receipt.answered_at));
}

// The times of the plan approvals that count for the Task: the first of each revision, at or before
// the landing, oldest first.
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

// A Task's answers by source: how many, and their durations as a measurement.
export function responsesOf(implementer: ReadonlyArray<number | null>, coordinator: ReadonlyArray<number | null>): GoalsResponses {
  return {
    implementer: { answered: implementer.length, duration: measure(implementer) },
    coordinator: { answered: coordinator.length, duration: measure(coordinator) },
  };
}

// A week's answers by source: their count, their durations as a series per point (the measured
// Tasks with points), and mean_s, the measured seconds over the measured answers of every Task,
// unpointed ones too (null without one).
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
