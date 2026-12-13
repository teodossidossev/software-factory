// The Goals page: the Tasks the factory delivered, by the week of their first confirmed landing,
// computed from the state directory and only read from it (the records: src/goals-records.ts).
//
// A Task is a workspace and a ticket, counted once: its jobs are the job directories of the ticket
// that are archived or finished (a running job has not landed and is no earlier run of a landed
// Task), within the Stats page's scan limit (the newest STATS_MAX_JOBS), created up to its first landing (the earliest merge_request event
// with mr_state merged, or merged_on_target event, of any of them: the "observed landing"; on a tie
// the newer run's, firstLanding of src/landings.ts), and its
// points and engine the frozen points and engine of the job that landed. Its week is the Monday-start week of that
// landing in the factory's local time. A confirmed merge without a landing time (job.json's merge
// request merged, or a landing event whose time cannot be read, and no dated one) is only counted
// in the coverage, outside the weeks. Of those jobs only the facts up to the landing count (each
// dated fact by its time; an attempt without a start, which no time places, as unknown usage).
//
// For each Task: its elapsed time from the first recorded Task write (the earliest written or
// edited history entry before its first Start, by any actor, the watcher's writes by file included;
// created, the skeleton, is not one; without one, the earliest valid started_at of its stored Task
// check records, an estimate counted per interval as estimated when that interval is known) to the
// landing and to its first ready (the earliest change to ready_for_human_review or handed_over); its usage:
// Claude's USD (the SDK's API-equivalent cost: Implementer meta.json costs, the review,
// simplification, last review and Task check attempts), Claude's tokens (the SDK result event of
// each turn of the Implementer and each attempt of the review and the simplification, a turn or
// attempt without one unknown; and the tokens each last review and Task check attempt's sidecar
// holds, one without them unknown, input plus output with the cache counted once) and Codex's
// tokens (input plus output of the gate's attempts and the Task checks' Codex parts); the user's actions (Say and Settle from user_action events, with a
// legacy job's Say decisions and explicit ledger settlements: a legacy job's counts are partial,
// whatever survived, and so are those of a job with an action that could not be recorded or with
// a malformed event-log line, which may have held one; each Accept once; each quick fix asked) and
// the findings its Accepts went without (a gate override's event count, else its file's; an
// Accept whose count neither holds is counted as unknown); the user's answers to the Implementer's
// questions (a stop and the linked Say of the same run) and to the coordinator's questions about the
// Task (its receipts; general questions count for none), each counted once with its duration, and
// the plan approvals, once per revision (src/goals-decisions.ts). A week's answers per source give
// their mean too: the measured seconds over the measured answers, unpointed Tasks included. Each week
// also counts the findings of human reviews on its Tasks' merge requests and the bugs linked to
// their landings, over every completed Task of the week (src/goals-delivery.ts).
//
// A week's series divide the sum of the measurements by the sum of the points of the Tasks that
// have both, with the points, those Tasks' share of every completed Task of the week, the Tasks
// whose sum is partial, the measurements unknown and the measured Tasks without points. A
// measurement that is missing, or all zero (no tokens and no cost: a run that did its work always
// used some; a zero USD beside an attempt's own known tokens is measured), is unknown; an interval
// that is missing or runs backwards too. A Task whose measurements of a kind are all unknown has no
// value for it (null). The payload holds
// identifiers, counts, times, measurements and coverage only, the weeks once over every Task and
// once per engine (each cohort over its own Tasks: payload.engines), and the overview: the last 12
// Mondays with each week's Tasks split into the factory's own workspace and the product workspaces
// (every other one, removed ones included), the medians of their hours from the first Start, and the
// selection's actions, Claude USD and first-plan intervals. For one workspace it also holds the
// budget calibration (src/budget-calibration.ts) of the same scan's runs, before the receipts, the
// ticket histories and the Task checks are read.
import type { AnsweredQuestion } from './coordinator.js';
import { approvalTimes, coordinatorAnswers, implementerAnswers, interval, measure, responsesOf, seriesOf, weekResponses } from './goals-decisions.js';
import { type BudgetCalibration, calibrateBudgets } from './budget-calibration.js';
import { type GoalsHumanFindings, type GoalsLinkedBugs, type TicketBugs, ticketBugs, type TicketFindings, ticketFindings, weekBugs, weekFindings } from './goals-delivery.js';
import { type AcceptMark, GoalsRecords, type JobFacts, type ReadableDir, sameTime, type TokenRole, usdOf } from './goals-records.js';
import { attemptsThrough, tokensOf } from './goals-usage.js';
import { type JobStore, sameMr, type TaskPoints, TERMINAL_STATES } from './jobs.js';
import { firstLanding, landingMergeTime } from './landings.js';
import { STATS_CACHE_MS, STATS_MAX_JOBS } from './stats.js';
import { type HistoryEvent, TicketHistory } from './ticket-history.js';
import { FACTORY_WORKSPACE } from './workspace-engine.js';

export interface GoalsQuery {
  // One workspace, or null for every workspace.
  workspace: string | null;
}

// A Task's measurements of one kind: the sum of the known ones (null with none), how many are
// known and how many unknown.
export interface GoalsMeasure {
  value: number | null;
  known: number;
  unknown: number;
}

export interface GoalsActions {
  say: number;
  settle: number;
  accept: number;
  quick_fix: number;
}

export interface GoalsTicket {
  workspace: string;
  ticket: string;
  points: TaskPoints | null;
  // The engine of the run that first landed (firstLanding's run, archived runs included), frozen in
  // its job.json at the claim; classic for a run whose job.json has none.
  engine: GoalsEngine;
  // The job directories of the Task up to its landing.
  runs: number;
  // The earliest recorded write before the first Start, else the earliest stored Task check's start
  // (first_write_estimated); null with neither.
  first_write: string | null;
  first_write_estimated: boolean;
  first_start: string;
  first_ready: string | null;
  landed_at: string;
  landing: 'merge_request' | 'merged_on_target';
  // The Git host's merge time, verbatim: the landing mark's, else that of the landing job's merged
  // merge request in job.json when it is the one the mark names (host, number and URL); null
  // when neither holds a valid one. landed_at alone places the Task in its week and its intervals.
  merged_at: string | null;
  // Seconds from first_write; null when either end is missing or the interval runs backwards.
  to_merge_s: number | null;
  to_ready_s: number | null;
  claude_usd: GoalsMeasure;
  claude_tokens: GoalsMeasure;
  codex_tokens: GoalsMeasure;
  actions: GoalsActions;
  // A count may miss actions: a job claimed before Say and Settle were recorded as user_action
  // events (with or without legacy counts that survived), an action whose event could not be
  // written (its job's gap file), or an event log not read.
  actions_partial: boolean;
  // The findings its Accepts went without, of those whose count is known; findings_unknown: its
  // Accepts whose count no record holds (a gate override's event and file without a count).
  findings_at_accept: number;
  findings_unknown: number;
  // The user's answers to the Implementer's questions and to the coordinator's questions about the
  // Task, through the landing (src/goals-decisions.ts).
  question_responses: GoalsResponses;
  // The plan approvals that count (one per revision, at or before the landing), and their times,
  // oldest first.
  plan_approval_count: number;
  plan_approval_times: string[];
}

// The answers of one source: how many, and their durations in seconds (unknown: a pair whose time
// is missing or runs backwards).
export interface GoalsResponseSource {
  answered: number;
  duration: GoalsMeasure;
}

export interface GoalsResponses {
  implementer: GoalsResponseSource;
  coordinator: GoalsResponseSource;
}

// A week's answers of one source: how many, their durations as a series per point, and mean_s, the
// measured seconds over the measured answers of all the week's Tasks (null without one).
export interface GoalsWeekResponseSource {
  answered: number;
  duration: GoalsSeries;
  mean_s: number | null;
}

export interface GoalsWeekResponses {
  implementer: GoalsWeekResponseSource;
  coordinator: GoalsWeekResponseSource;
}

// One series of a week: sum over points for the Tasks with both (per_point; null without points),
// tasks over the week's completed Tasks (covered), and what is missing.
export interface GoalsSeries {
  sum: number;
  points: number;
  tasks: number;
  per_point: number | null;
  covered: number | null;
  // Of the Tasks counted, those whose sum leaves an unknown measurement out.
  partial: number;
  // The unknown measurements (or intervals) of every completed Task of the week.
  unknown: number;
  // The Tasks with a measurement but no points.
  unpointed: number;
}

// The series of an elapsed time, with estimated: of the week's Tasks whose interval is known (with or
// without points), those whose first write is estimated from a Task check.
export interface GoalsIntervalSeries extends GoalsSeries {
  estimated: number;
}

export interface GoalsWeek {
  // The Monday the week starts on, YYYY-MM-DD in local time.
  week: string;
  completed: number;
  pointed: number;
  points: number;
  to_merge: GoalsIntervalSeries;
  to_ready: GoalsIntervalSeries;
  claude_usd: GoalsSeries;
  claude_tokens: GoalsSeries;
  codex_tokens: GoalsSeries;
  actions: GoalsActions;
  // The Tasks whose action counts are partial.
  actions_partial: number;
  // The Tasks' known findings at Accept, and their Accepts whose count is unknown.
  findings_at_accept: number;
  findings_unknown: number;
  // The Tasks' answers to questions by source, and their plan approvals.
  question_responses: GoalsWeekResponses;
  plan_approval_count: number;
  // The findings of human reviews on the Tasks' merge requests, and the bugs linked to their
  // landings (src/goals-delivery.ts).
  human_mr_findings: GoalsHumanFindings;
  recorded_linked_bugs: GoalsLinkedBugs;
  // In the order they landed.
  tickets: GoalsTicket[];
}

export type GoalsEngine = 'classic' | 'workflow';

// The weeks again by engine: the same Mondays as weeks, each cohort's week computed over its own
// Tasks only (its denominators, coverage, findings of human MR reviews and linked bugs).
export interface GoalsEngines {
  classic: GoalsWeek[];
  workflow: GoalsWeek[];
}

export interface GoalsTicketRef {
  workspace: string;
  ticket: string;
}

export interface GoalsNotes {
  // The job directories left out beyond the Stats page's limit, the files that could not be read,
  // and the event logs too large to read.
  truncated: number;
  unreadable: number;
  events_skipped: number;
}

// One group of a week in the overview: its landed Tasks and the medians, in hours, of their valid
// intervals from the first Start to the first ready and to the landing (unpointed Tasks included;
// null without one).
export interface GoalsGroupWeek {
  completed: number;
  median_start_to_ready_h: number | null;
  median_start_to_landed_h: number | null;
}

// One week of the overview: the factory's own Tasks (FACTORY_WORKSPACE) and every other
// workspace's (Product workspaces, removed ones included, whatever their registry product flag),
// then the selection's actions, Claude USD and first-plan intervals, as GoalsWeek holds them.
export interface GoalsOverviewWeek {
  week: string;
  factory: GoalsGroupWeek;
  product: GoalsGroupWeek;
  actions: GoalsActions;
  actions_partial: number;
  // The actions over every landed Task of the week; null without a landing.
  actions_per_task: number | null;
  claude_usd: GoalsSeries;
  to_ready: GoalsWeek['to_ready'];
  to_merge: GoalsWeek['to_merge'];
}

export interface GoalsOverview {
  // The week of the earliest landing of a Task with points, over the whole filtered history.
  first_pointed_week: string | null;
  // Exactly 12 Mondays, newest first, the current week's first.
  weeks: GoalsOverviewWeek[];
}

export interface GoalsPayload {
  generated_at: string;
  workspace: string | null;
  workspaces: string[];
  // Newest first: every week from the current one back to the week of the earliest landing.
  weeks: GoalsWeek[];
  // The page's headline numbers and charts: the last 12 weeks by group.
  overview: GoalsOverview;
  // The same weeks by the engine of each Task's first landing.
  engines: GoalsEngines;
  // The completed Tasks of the weeks, those with points, and the confirmed merges without a
  // landing time.
  coverage: { completed: number; pointed: number; undated: GoalsTicketRef[] };
  notes: GoalsNotes;
  // The chosen workspace's budget calibration (src/budget-calibration.ts) from the same scan; null
  // when no workspace is chosen (All workspaces).
  budget_calibration: BudgetCalibration | null;
}

export interface GoalsOptions {
  now?: () => Date;
  maxJobs?: number;
}

const TOKEN_ROLES: readonly TokenRole[] = ['implementer', 'claude_review', 'simplify'];
const pad = (value: number): string => String(value).padStart(2, '0');
const dateOf = (date: Date): string => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const timeMs = (ts: string): number => Date.parse(ts);
const earliest = (times: ReadonlyArray<string | null>): string | null =>
  times.reduce<string | null>((found, ts) => (ts !== null && Number.isFinite(timeMs(ts)) && (found === null || timeMs(ts) < timeMs(found)) ? ts : found), null);

// The Monday (local time) of the week of a time.
export function mondayOf(ts: string | Date): string {
  const date = new Date(ts);
  return dateOf(new Date(date.getFullYear(), date.getMonth(), date.getDate() - ((date.getDay() + 6) % 7)));
}

// The Monday a number of weeks before a Monday.
function mondayBefore(monday: string, weeks: number): string {
  const [year, month, day] = monday.split('-').map(Number) as [number, number, number];
  return dateOf(new Date(year, month - 1, day - 7 * weeks));
}

// Every Monday from first to last, newest first.
function weeksBetween(first: string, last: string): string[] {
  const [year, month, day] = first.split('-').map(Number) as [number, number, number];
  const weeks: string[] = [];
  for (let step = 0; ; step += 1) {
    const week = dateOf(new Date(year, month - 1, day + 7 * step));
    if (week > last) {
      break;
    }
    weeks.push(week);
  }
  return weeks.reverse();
}

// The host's merge time of a landing: the mark's own, else that of the landing job's merged merge
// request when the mark names it (same host, number and URL); null when unknown.
export function hostMergeTime(landing: JobFacts['landings'][number] & { facts: Pick<JobFacts, 'mr'> }): string | null {
  if (landing.merged_at !== null) {
    return landing.merged_at;
  }
  const { mr } = landing.facts;
  const named = landing.mr;
  return mr !== null && named !== null && sameMr(mr, named) ? mr.merged_at : null;
}

// A job's facts through the landing: each dated fact up to its time (attemptsThrough).
export function factsThrough(facts: JobFacts, landing: string): JobFacts {
  const upTo = (ts: string): boolean => timeMs(ts) <= timeMs(landing);
  return {
    ...facts, ready: facts.ready.filter(upTo), results: facts.results.filter((result) => upTo(result.ts)), prompts: facts.prompts.filter(upTo),
    says: facts.says.filter(upTo), question_stops: facts.question_stops.filter((stop) => upTo(stop.ts)), linked_says: facts.linked_says.filter((say) => upTo(say.ts)), settles: facts.settles.filter((settle) => upTo(settle.ts)), quick_fixes: facts.quick_fixes.filter(upTo),
    accept_events: facts.accept_events.filter((mark) => upTo(mark.ts)), accept_files: facts.accept_files.filter((mark) => upTo(mark.ts)),
    attempts: attemptsThrough(facts.attempts, landing), ledger_settlements: facts.ledger_settlements.filter((entry) => upTo(entry.at)), say_decisions: facts.say_decisions.filter(upTo),
  };
}

// A job's Claude token measurements: each SDK result event of the Implementer, the review and the
// simplification (all zero: unknown), and one unknown for each turn or attempt that has no result:
// the Implementer's turns (its prompts, at least one per iteration it ran) beyond its results, and
// each iteration's review or simplification attempts beyond that iteration's results.
export function claudeTokensOf(facts: Pick<JobFacts, 'results' | 'prompts' | 'attempts'>): Array<number | null> {
  const values: Array<number | null> = facts.results.map((result) => (result.tokens > 0 ? result.tokens : null));
  const missing = (count: number): null[] => Array.from({ length: Math.max(0, count) }, () => null);
  const ranOf = (role: TokenRole, iteration?: number | null): number => facts.attempts.filter((attempt) => attempt.step === role && (iteration === undefined || attempt.iteration === iteration)).length;
  const resultsOf = (role: TokenRole, iteration?: number | null): number => facts.results.filter((result) => result.role === role && (iteration === undefined || result.iteration === iteration)).length;
  values.push(...missing(Math.max(facts.prompts.length, ranOf('implementer')) - resultsOf('implementer')));
  for (const role of TOKEN_ROLES.filter((name) => name !== 'implementer')) {
    for (const iteration of new Set(facts.attempts.filter((attempt) => attempt.step === role).map((attempt) => attempt.iteration))) {
      values.push(...missing(ranOf(role, iteration) - resultsOf(role, iteration)));
    }
  }
  return values;
}

// The Accepts of a job, each once: an event's, then a file's only when no event of the same kind,
// iteration and time recorded it. An event whose findings are unknown takes the count of the file
// that records the same Accept; with neither, they stay unknown (null).
export function acceptsOf(facts: Pick<JobFacts, 'accept_events' | 'accept_files'>): AcceptMark[] {
  const marks = new Map<string, AcceptMark>();
  const keyOf = (mark: AcceptMark): string => `${mark.kind}|${mark.iteration}|${timeMs(mark.ts)}`;
  for (const mark of facts.accept_events) {
    marks.set(keyOf(mark), mark);
  }
  for (const mark of facts.accept_files) {
    const event = marks.get(keyOf(mark));
    if (event === undefined) {
      marks.set(keyOf(mark), mark);
    } else if (event.findings === null) {
      marks.set(keyOf(mark), { ...event, findings: mark.findings });
    }
  }
  return [...marks.values()];
}

// The Says and Settles of a job: its user_action events, with the decision rows of a Say no
// user_action Say records (a Say that changed the state is recorded at that change's time, the
// row's: a Say in the same state never matches a row) and the ledger's explicit settlements no
// user_action Settle of the same entry and time records (a legacy job's: partial).
export function userActionsOf(facts: Pick<JobFacts, 'says' | 'settles' | 'say_decisions' | 'ledger_settlements'>): { say: number; settle: number; legacy: number } {
  const legacySays = facts.say_decisions.filter((ts) => !facts.says.some((say) => sameTime(say, ts))).length;
  const legacySettles = facts.ledger_settlements.filter((entry) => !facts.settles.some((settle) => settle.id === entry.id && sameTime(settle.ts, entry.at))).length;
  return { say: facts.says.length + legacySays, settle: facts.settles.length + legacySettles, legacy: legacySays + legacySettles };
}

const elapsed = (value: number | null): { value: number | null; unknown: number } => ({ value, unknown: value === null ? 1 : 0 });
// An elapsed time's series of a week's Tasks, and how many of the Tasks with a known interval have an
// estimated first write.
const intervalSeries = (tickets: readonly GoalsTicket[], read: (ticket: GoalsTicket) => number | null): GoalsIntervalSeries => ({
  ...seriesOf(tickets, (ticket) => elapsed(read(ticket))),
  estimated: tickets.filter((ticket) => ticket.first_write_estimated && read(ticket) !== null).length,
});
const noActions = (): GoalsActions => ({ say: 0, settle: 0, accept: 0, quick_fix: 0 });

// What a Task adds after its merge (src/goals-delivery.ts).
interface Delivery {
  findings: TicketFindings;
  bugs: TicketBugs;
}

function weekOf(week: string, tickets: GoalsTicket[], delivery: ReadonlyMap<GoalsTicket, Delivery>, generatedAt: Date): GoalsWeek {
  const rows = tickets.map((ticket) => delivery.get(ticket)!);
  const actions = noActions();
  for (const ticket of tickets) {
    for (const kind of ['say', 'settle', 'accept', 'quick_fix'] as const) {
      actions[kind] += ticket.actions[kind];
    }
  }
  const pointed = tickets.filter((ticket) => ticket.points !== null);
  return {
    week, completed: tickets.length, pointed: pointed.length, points: pointed.reduce((total, ticket) => total + ticket.points!, 0),
    to_merge: intervalSeries(tickets, (ticket) => ticket.to_merge_s), to_ready: intervalSeries(tickets, (ticket) => ticket.to_ready_s),
    claude_usd: seriesOf(tickets, (ticket) => ticket.claude_usd), claude_tokens: seriesOf(tickets, (ticket) => ticket.claude_tokens),
    codex_tokens: seriesOf(tickets, (ticket) => ticket.codex_tokens), actions, actions_partial: tickets.filter((ticket) => ticket.actions_partial).length,
    findings_at_accept: tickets.reduce((total, ticket) => total + ticket.findings_at_accept, 0), findings_unknown: tickets.reduce((total, ticket) => total + ticket.findings_unknown, 0),
    question_responses: weekResponses(tickets), plan_approval_count: tickets.reduce((total, ticket) => total + ticket.plan_approval_count, 0),
    human_mr_findings: weekFindings(rows.map((row) => row.findings)), recorded_linked_bugs: weekBugs(rows.map((row) => row.bugs), generatedAt), tickets,
  };
}

// The weeks the overview holds.
export const OVERVIEW_WEEKS = 12;
const HOUR_S = 3600;

// The median of the values; null without one.
function median(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

// A group's week: its Tasks and the medians of their valid intervals from the first Start, in hours.
function groupWeek(tickets: readonly GoalsTicket[]): GoalsGroupWeek {
  const hours = (end: (ticket: GoalsTicket) => string | null): number | null =>
    median(tickets.map((ticket) => interval(ticket.first_start, end(ticket))).filter((seconds): seconds is number => seconds !== null).map((seconds) => seconds / HOUR_S));
  return { completed: tickets.length, median_start_to_ready_h: hours((ticket) => ticket.first_ready), median_start_to_landed_h: hours((ticket) => ticket.landed_at) };
}

// The overview: the OVERVIEW_WEEKS Mondays up to the current one, newest first, each week's Tasks
// split into the factory's and the product workspaces', with the selection's aggregates of the week
// (weekOf's); and the first week a Task with points landed in.
function overviewOf(current: string, byWeek: ReadonlyMap<string, GoalsTicket[]>, week: (monday: string) => GoalsWeek): GoalsOverview {
  const mondays = weeksBetween(mondayBefore(current, OVERVIEW_WEEKS - 1), current);
  const pointed = [...byWeek.entries()].filter(([, tickets]) => tickets.some((ticket) => ticket.points !== null)).map(([monday]) => monday).sort();
  return {
    first_pointed_week: pointed[0] ?? null,
    weeks: mondays.map((monday) => {
      const tickets = byWeek.get(monday) ?? [];
      const all = week(monday);
      const total = all.actions.say + all.actions.settle + all.actions.accept + all.actions.quick_fix;
      return {
        week: monday,
        factory: groupWeek(tickets.filter((ticket) => ticket.workspace === FACTORY_WORKSPACE)),
        product: groupWeek(tickets.filter((ticket) => ticket.workspace !== FACTORY_WORKSPACE)),
        actions: all.actions, actions_partial: all.actions_partial, actions_per_task: all.completed === 0 ? null : total / all.completed,
        claude_usd: all.claude_usd, to_ready: all.to_ready, to_merge: all.to_merge,
      };
    }),
  };
}

export class Goals {
  readonly #jobs: JobStore;
  readonly #now: () => Date;
  readonly #maxJobs: number;
  readonly #history: TicketHistory;
  readonly records: GoalsRecords;
  readonly #payloads = new Map<string, { at: number | null; payload: Promise<GoalsPayload> }>();
  // One computation at a time: the kept records are never read and changed by two at once.
  #chain: Promise<unknown> = Promise.resolve();

  constructor(stateDir: string, jobs: JobStore, options: GoalsOptions = {}) {
    this.#jobs = jobs;
    this.#now = options.now ?? (() => new Date());
    this.#maxJobs = options.maxJobs ?? STATS_MAX_JOBS;
    this.#history = new TicketHistory(stateDir);
    this.records = new GoalsRecords(jobs);
  }

  // The payload of the query: a finished one of the last STATS_CACHE_MS, the one being computed,
  // or a new one.
  compute(query: GoalsQuery): Promise<GoalsPayload> {
    const key = query.workspace ?? '';
    const kept = this.#payloads.get(key);
    if (kept !== undefined && (kept.at === null || this.#now().getTime() - kept.at < STATS_CACHE_MS)) {
      return kept.payload;
    }
    const entry: { at: number | null; payload: Promise<GoalsPayload> } = { at: null, payload: Promise.resolve(undefined as never) };
    const run = this.#chain.then(() => this.#compute(query));
    this.#chain = run.catch(() => undefined);
    entry.payload = run.then(
      (payload) => {
        entry.at = this.#now().getTime();
        return payload;
      },
      (error: unknown) => {
        if (this.#payloads.get(key) === entry) {
          this.#payloads.delete(key);
        }
        throw error;
      },
    );
    this.#payloads.set(key, entry);
    return entry.payload;
  }

  async #compute(query: GoalsQuery): Promise<GoalsPayload> {
    const now = this.#now();
    const { workspace } = query;
    const notes: GoalsNotes = { truncated: 0, unreadable: 0, events_skipped: 0 };
    const dirs = await this.#jobs.listAll();
    this.records.prune(new Set(dirs.map((dir) => `${dir.workspace}/${dir.name}`)));
    let readable: ReadableDir[] = [];
    for (const dir of dirs) {
      if (workspace !== null && dir.workspace !== workspace) {
        continue;
      }
      if (dir.job === undefined) {
        notes.unreadable += 1;
      } else {
        readable.push(dir as ReadableDir);
      }
    }
    readable.sort((a, b) => b.job.created_at.localeCompare(a.job.created_at));
    if (readable.length > this.#maxJobs) {
      notes.truncated = readable.length - this.#maxJobs;
      readable = readable.slice(0, this.#maxJobs);
    }
    // Only a finished or archived job can have landed, or be an earlier run of a Task that did.
    const tasks = new Map<string, JobFacts[]>();
    const runs: JobFacts[] = [];
    for (const dir of readable) {
      if (!dir.archived && !TERMINAL_STATES.includes(dir.job.state)) {
        continue;
      }
      const facts = await this.records.job(dir);
      notes.unreadable += facts.unreadable;
      notes.events_skipped += facts.events === 'skipped' ? 1 : 0;
      runs.push(facts);
      const key = `${facts.workspace}/${facts.ticket}`;
      tasks.set(key, [...(tasks.get(key) ?? []), facts]);
    }
    // The calibration counts the scan's omissions so far: the runs' own, not the receipts', the
    // ticket histories' or the Task checks' read below.
    const budget = workspace === null ? null : calibrateBudgets(workspace, runs, now, { ...notes });

    const tickets: GoalsTicket[] = [];
    const undated: GoalsTicketRef[] = [];
    // The coordinator's receipts, once for every Task of the computation.
    const coordinator = await this.records.receipts();
    notes.unreadable += coordinator.unreadable;
    const delivery = new Map<GoalsTicket, Delivery>();
    for (const jobs of tasks.values()) {
      const { workspace: name, ticket } = jobs[0]!;
      const first = firstLanding(jobs);
      if (first === undefined) {
        if (jobs.some((facts) => facts.mr_merged || facts.landing_undated)) {
          undated.push({ workspace: name, ticket });
        }
        continue;
      }
      const landing = { ...first.landing, facts: first.run };
      const through = jobs.filter((facts) => timeMs(facts.created_at) <= timeMs(landing.ts)).map((facts) => factsThrough(facts, landing.ts));
      const row = await this.#ticket(through, landing, coordinator.receipts, notes);
      tickets.push(row);
      delivery.set(row, {
        findings: ticketFindings(first.run, first.landing),
        bugs: ticketBugs(await this.records.bugLinks(name, ticket), first.run, first.landing, row.merged_at),
      });
    }

    const byWeek = new Map<string, GoalsTicket[]>();
    for (const ticket of tickets.sort((a, b) => timeMs(a.landed_at) - timeMs(b.landed_at))) {
      const week = mondayOf(ticket.landed_at);
      byWeek.set(week, [...(byWeek.get(week) ?? []), ticket]);
    }
    const known = [...byWeek.keys()].sort();
    const current = mondayOf(now);
    const mondays = known.length === 0 ? [] : weeksBetween(known[0]!, known.at(-1)! > current ? known.at(-1)! : current);
    const weeks = mondays.map((week) => weekOf(week, byWeek.get(week) ?? [], delivery, now));
    const cohort = (engine: GoalsEngine): GoalsWeek[] => mondays.map((week) => weekOf(week, (byWeek.get(week) ?? []).filter((ticket) => ticket.engine === engine), delivery, now));
    const overview = overviewOf(current, byWeek, (monday) => weeks.find((week) => week.week === monday) ?? weekOf(monday, [], delivery, now));
    return {
      generated_at: now.toISOString(), workspace, workspaces: await this.#jobs.workspaceNames(), weeks, overview, engines: { classic: cohort('classic'), workflow: cohort('workflow') },
      coverage: { completed: tickets.length, pointed: tickets.filter((ticket) => ticket.points !== null).length, undated: undated.sort((a, b) => `${a.workspace}/${a.ticket}`.localeCompare(`${b.workspace}/${b.ticket}`)) },
      notes, budget_calibration: budget,
    };
  }

  // One landed Task from its jobs up to the landing (the landing job among them) and the
  // coordinator's receipts.
  async #ticket(jobs: JobFacts[], landing: JobFacts['landings'][number] & { facts: JobFacts }, receipts: readonly AnsweredQuestion[], notes: GoalsNotes): Promise<GoalsTicket> {
    const { workspace, ticket } = landing.facts;
    const firstStart = earliest(jobs.map((facts) => facts.created_at))!;
    let history: HistoryEvent[] = [];
    try {
      history = await this.#history.read(workspace, ticket);
    } catch { // an unreadable history: no first write, counted once
      notes.unreadable += 1;
    }
    const recordedWrite = earliest(history.filter((event) => (event.kind === 'written' || event.kind === 'edited') && timeMs(event.ts) < timeMs(firstStart)).map((event) => event.ts));
    const approvals = approvalTimes(history, landing.ts);
    const firstReady = earliest(jobs.flatMap((facts) => facts.ready));
    const checks = await this.records.checks(workspace, ticket);
    notes.unreadable += checks.unreadable;
    // Without a recorded write before the first Start, the earliest stored Task check's start stands
    // for the first write, estimated.
    const firstWrite = recordedWrite ?? checks.first_started_at;
    const estimated = recordedWrite === null && firstWrite !== null;
    const attempts = [...jobs.flatMap((facts) => facts.attempts), ...attemptsThrough(checks.attempts, landing.ts)];
    const actions = noActions();
    let partial = false;
    let findings = 0;
    let findingsUnknown = 0;
    for (const facts of jobs) {
      const users = userActionsOf(facts);
      const accepts = acceptsOf(facts);
      actions.say += users.say;
      actions.settle += users.settle;
      actions.accept += accepts.length;
      actions.quick_fix += facts.quick_fixes.length;
      findings += accepts.reduce((total, mark) => total + (mark.findings ?? 0), 0);
      findingsUnknown += accepts.filter((mark) => mark.findings === null).length;
      partial ||= !facts.user_actions || facts.actions_gap || users.legacy > 0 || facts.events !== 'read' || facts.malformed > 0;
    }
    return {
      workspace, ticket, points: landing.facts.points, engine: landing.facts.engine ?? 'classic', runs: jobs.length, first_write: firstWrite, first_write_estimated: estimated, first_start: firstStart, first_ready: firstReady, landed_at: landing.ts, landing: landing.how,
      merged_at: landingMergeTime(landing, landing.facts.mr),
      to_merge_s: interval(firstWrite, landing.ts), to_ready_s: interval(firstWrite, firstReady),
      claude_usd: measure(attempts.filter((attempt) => 'usd' in attempt).map(usdOf)),
      // The SDK result events of the jobs' sessions, and each Task check's and last review's attempt.
      claude_tokens: measure([...jobs.flatMap(claudeTokensOf), ...attempts.filter((attempt) => 'claude' in attempt).map((attempt) => tokensOf(attempt.claude))]),
      codex_tokens: measure(attempts.filter((attempt) => 'codex' in attempt).map((attempt) => tokensOf(attempt.codex))),
      actions, actions_partial: partial, findings_at_accept: findings, findings_unknown: findingsUnknown,
      question_responses: responsesOf(jobs.flatMap(implementerAnswers), coordinatorAnswers(receipts, workspace, ticket, landing.ts)),
      plan_approval_count: approvals.length, plan_approval_times: approvals,
    };
  }
}
