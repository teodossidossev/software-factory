// Goals groups delivered Tasks by the local week of their first recorded landing.
// A workspace and ticket count once. Only archived or terminal runs enter the calculation.
// Confirmed merges without a dated landing appear in coverage.
import type { AnsweredQuestion } from './coordinator.js';
import { approvalTimes, coordinatorAnswers, implementerAnswers, interval, measure, responsesOf, seriesOf, weekResponses } from './goals-decisions.js';
import type { BudgetCalibration } from './budget-calibration.js';
import { readBudgetCalibration, scanBudgetRecords } from './budget-calibration-records.js';
import { type GoalsHumanFindings, type GoalsLinkedBugs, type TicketBugs, ticketBugs, type TicketFindings, ticketFindings, weekBugs, weekFindings } from './goals-delivery.js';
import { type AcceptMark, GoalsRecords, type JobFacts, sameTime, type TokenRole, usdOf } from './goals-records.js';
import { attemptsThrough, tokensOf } from './goals-usage.js';
import type { RequestSender } from './job-events.js';
import { type JobStore, sameMr, type TaskPoints } from './jobs.js';
import { firstLanding, landingMergeTime } from './landings.js';
import { dateOf, firstMonday, mondayOf } from './local-time.js';
import { STATS_CACHE_MS, STATS_MAX_JOBS } from './stats.js';
import { type HistoryEvent, TicketHistory } from './ticket-history.js';
import { FACTORY_WORKSPACE } from './workspace-engine.js';

export { mondayOf };

export interface GoalsQuery {
  // Null selects all workspaces.
  workspace: string | null;
}

export interface GoalsMeasure {
  value: number | null; // Null when no measurement is known.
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
  // Counts runs created through the landing.
  runs: number;
  first_write: string | null;
  first_write_estimated: boolean;
  first_start: string;
  first_ready: string | null;
  landed_at: string;
  landing: 'merge_request' | 'merged_on_target';
  // The host's merge time. Use landed_at to assign the week and time the landing.
  merged_at: string | null;
  // Both intervals start at first_write. Missing or reversed endpoints give null.
  to_merge_s: number | null;
  to_ready_s: number | null;
  claude_usd: GoalsMeasure;
  claude_tokens: GoalsMeasure;
  codex_tokens: GoalsMeasure;
  actions: GoalsActions;
  // How many of the actions are the user's and the coordinator's. The log does not say of the rest.
  actions_user: number;
  actions_chat: number;
  // May be incomplete due to legacy records, a gap marker or an incomplete event log.
  actions_partial: boolean;
  findings_at_accept: number;
  findings_unknown: number; // Counts Accepts with no findings count.
  // Only answers about this Task through its landing count.
  question_responses: GoalsResponses;
  // One approval per revision through the landing.
  plan_approval_count: number;
  plan_approval_times: string[];
}

// Duration is in seconds, with missing or reversed endpoints counted as unknown.
export interface GoalsResponseSource {
  answered: number;
  duration: GoalsMeasure;
}

export interface GoalsResponses {
  implementer: GoalsResponseSource;
  coordinator: GoalsResponseSource;
}

export interface GoalsWeekResponseSource {
  answered: number;
  duration: GoalsSeries;
  mean_s: number | null; // Mean over timed answers, including Tasks without points.
}

export interface GoalsWeekResponses {
  implementer: GoalsWeekResponseSource;
  coordinator: GoalsWeekResponseSource;
}

export interface GoalsSeries {
  sum: number;
  points: number;
  tasks: number;
  per_point: number | null; // Uses Tasks with both points and a known value.
  covered: number | null; // Their share of all completed Tasks. Null when none landed.
  // Count pointed Tasks with both known and unknown measurements.
  partial: number;
  // Count missing measurements across all completed Tasks, including unpointed Tasks.
  unknown: number;
  // Count Tasks with a known value and no points.
  unpointed: number;
}

export interface GoalsIntervalSeries extends GoalsSeries {
  estimated: number;
}

export interface GoalsWeek {
  // Local Monday as YYYY-MM-DD.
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
  actions_user: number;
  actions_chat: number;
  actions_partial: number;
  findings_at_accept: number;
  findings_unknown: number;
  question_responses: GoalsWeekResponses;
  plan_approval_count: number;
  human_mr_findings: GoalsHumanFindings;
  recorded_linked_bugs: GoalsLinkedBugs;
  // In landing order.
  tickets: GoalsTicket[];
}

export interface GoalsTicketRef {
  workspace: string;
  ticket: string;
}

export interface GoalsNotes {
  truncated: number;
  unreadable: number;
  events_skipped: number;
}

export interface GoalsGroupWeek {
  completed: number;
  median_start_to_ready_h: number | null;
  median_start_to_landed_h: number | null;
}

// The product group includes every workspace outside the factory, even removed ones.
export interface GoalsOverviewWeek {
  week: string;
  factory: GoalsGroupWeek;
  product: GoalsGroupWeek;
  actions: GoalsActions;
  actions_user: number;
  actions_chat: number;
  actions_partial: number;
  // Null in a week with no landings.
  actions_per_task: number | null;
  claude_usd: GoalsSeries;
  to_ready: GoalsWeek['to_ready'];
  to_merge: GoalsWeek['to_merge'];
}

export interface GoalsOverview {
  // The first landing week with a pointed Task can predate the overview window.
  first_pointed_week: string | null;
  // Twelve Mondays through the current week, newest first.
  weeks: GoalsOverviewWeek[];
  // The measures of the week before, from its Monday through the weekday and wall-clock time of
  // generated_at. A landing at that moment counts. Null means that nothing supplies the measure.
  last_week_by_now: { completed: number; actions_per_task: number | null; cost_per_point: number | null; factory_median_start_to_landed_h: number | null };
}

export interface GoalsPayload {
  generated_at: string;
  // The local day of generated_at.
  local_date: string;
  workspace: string | null;
  workspaces: string[];
  // Newest first, from the later of the current or latest landing week to the first landing.
  // Empty when there are no dated landings.
  weeks: GoalsWeek[];
  overview: GoalsOverview;
  coverage: { completed: number; pointed: number; undated: GoalsTicketRef[] };
  notes: GoalsNotes;
  // Null when all workspaces are selected.
  budget_calibration: BudgetCalibration | null;
}

export interface GoalsOptions {
  now?: () => Date;
  maxJobs?: number;
}

const TOKEN_ROLES: readonly TokenRole[] = ['implementer', 'claude_review', 'simplify'];
const timeMs = (ts: string): number => Date.parse(ts);
const earliest = (times: ReadonlyArray<string | null>): string | null =>
  times.reduce<string | null>((found, ts) => (ts !== null && Number.isFinite(timeMs(ts)) && (found === null || timeMs(ts) < timeMs(found)) ? ts : found), null);

// Inclusive, newest first.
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

// Fall back to job.json only when the landing names the same MR.
export function hostMergeTime(landing: JobFacts['landings'][number] & { facts: Pick<JobFacts, 'mr'> }): string | null {
  if (landing.merged_at !== null) {
    return landing.merged_at;
  }
  const { mr } = landing.facts;
  const named = landing.mr;
  return mr !== null && named !== null && sameMr(mr, named) ? mr.merged_at : null;
}

// A damaged line has no reliable time, so keep the full log's coverage flags.
export function factsThrough(facts: JobFacts, landing: string): JobFacts {
  const upTo = (ts: string): boolean => timeMs(ts) <= timeMs(landing);
  return {
    ...facts, ready: facts.ready.filter(upTo), results: facts.results.filter((result) => upTo(result.ts)), prompts: facts.prompts.filter(upTo),
    says: facts.says.filter(upTo), question_stops: facts.question_stops.filter((stop) => upTo(stop.ts)), linked_says: facts.linked_says.filter((say) => upTo(say.ts)), settles: facts.settles.filter((settle) => upTo(settle.ts)), quick_fixes: facts.quick_fixes.filter(upTo), acted: facts.acted.filter((record) => upTo(record.ts)),
    accept_events: facts.accept_events.filter((mark) => upTo(mark.ts)), accept_files: facts.accept_files.filter((mark) => upTo(mark.ts)),
    attempts: attemptsThrough(facts.attempts, landing), ledger_settlements: facts.ledger_settlements.filter((entry) => upTo(entry.at)), say_decisions: facts.say_decisions.filter(upTo),
  };
}

// Missing SDK results count as unknown. Compare Implementer results with the larger of prompt
// and Implementer attempt counts. Compare review and simplification counts within each iteration.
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

// Match event and file Accepts by kind, iteration and millisecond. Use the file's findings
// count if the matching event has none.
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

// A state-changing Say shares its decision row's time. A Settle shares the ledger's ID and time.
// Count unmatched rows and settlements as fallback actions.
export function userActionsOf(facts: Pick<JobFacts, 'says' | 'settles' | 'say_decisions' | 'ledger_settlements'>): { say: number; settle: number; legacy: number } {
  const legacySays = facts.say_decisions.filter((ts) => !facts.says.some((say) => sameTime(say, ts))).length;
  const legacySettles = facts.ledger_settlements.filter((entry) => !facts.settles.some((settle) => settle.id === entry.id && sameTime(settle.ts, entry.at))).length;
  return { say: facts.says.length + legacySays, settle: facts.settles.length + legacySettles, legacy: legacySays + legacySettles };
}

// The commands whose sender Goals counts: each makes a message, a settled finding or an Accept.
const SENDER_COMMANDS: readonly string[] = ['say', 'settle', 'accept'];

// Split a run's messages, settled findings and Accepts by who sent them. A skipped simplification is
// none of these commands, so its sender stays unknown. The log can name more senders than there are
// actions, because each is recorded apart. What is over comes off the coordinator's.
function sendersOf(acted: JobFacts['acted'], users: { say: number; settle: number }, accepts: readonly AcceptMark[]): { user: number; chat: number } {
  const room = users.say + users.settle + accepts.filter((mark) => mark.kind !== 'simplify_skip').length;
  const sent = (by: RequestSender): number => acted.filter((record) => record.by === by && SENDER_COMMANDS.includes(record.command)).length;
  const user = Math.min(sent('user'), room);
  return { user, chat: Math.min(sent('chat'), room - user) };
}

const elapsed = (value: number | null): { value: number | null; unknown: number } => ({ value, unknown: value === null ? 1 : 0 });
// Estimated intervals include unpointed Tasks.
const intervalSeries = (tickets: readonly GoalsTicket[], read: (ticket: GoalsTicket) => number | null): GoalsIntervalSeries => ({
  ...seriesOf(tickets, (ticket) => elapsed(read(ticket))),
  estimated: tickets.filter((ticket) => ticket.first_write_estimated && read(ticket) !== null).length,
});
const noActions = (): GoalsActions => ({ say: 0, settle: 0, accept: 0, quick_fix: 0 });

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
    codex_tokens: seriesOf(tickets, (ticket) => ticket.codex_tokens), actions,
    actions_user: tickets.reduce((total, ticket) => total + ticket.actions_user, 0), actions_chat: tickets.reduce((total, ticket) => total + ticket.actions_chat, 0), actions_partial: tickets.filter((ticket) => ticket.actions_partial).length,
    findings_at_accept: tickets.reduce((total, ticket) => total + ticket.findings_at_accept, 0), findings_unknown: tickets.reduce((total, ticket) => total + ticket.findings_unknown, 0),
    question_responses: weekResponses(tickets), plan_approval_count: tickets.reduce((total, ticket) => total + ticket.plan_approval_count, 0),
    human_mr_findings: weekFindings(rows.map((row) => row.findings)), recorded_linked_bugs: weekBugs(rows.map((row) => row.bugs), generatedAt), tickets,
  };
}

export const OVERVIEW_WEEKS = 12;
const HOUR_S = 3600;

function median(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function groupWeek(tickets: readonly GoalsTicket[]): GoalsGroupWeek {
  const hours = (end: (ticket: GoalsTicket) => string | null): number | null =>
    median(tickets.map((ticket) => interval(ticket.first_start, end(ticket))).filter((seconds): seconds is number => seconds !== null).map((seconds) => seconds / HOUR_S));
  return { completed: tickets.length, median_start_to_ready_h: hours((ticket) => ticket.first_ready), median_start_to_landed_h: hours((ticket) => ticket.landed_at) };
}

const factoryWeek = (tickets: readonly GoalsTicket[]): GoalsGroupWeek => groupWeek(tickets.filter((ticket) => ticket.workspace === FACTORY_WORKSPACE));
const actionsPerTask = ({ actions, completed }: Pick<GoalsWeek, 'actions' | 'completed'>): number | null =>
  (completed === 0 ? null : (actions.say + actions.settle + actions.accept + actions.quick_fix) / completed);

// The same local weekday and wall-clock time a week before. Of a repeated local time a Date takes the
// earlier instant, and a time in a clock gap moves on by the length of the gap.
const weekBefore = (now: Date): Date =>
  new Date(now.getFullYear(), now.getMonth(), now.getDate() - 7, now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds());

// week makes the numbers of the given Tasks of a Monday.
function overviewOf(now: Date, byWeek: ReadonlyMap<string, GoalsTicket[]>, week: (monday: string, tickets: GoalsTicket[]) => GoalsWeek): GoalsOverview {
  const mondays = weeksBetween(firstMonday(now, OVERVIEW_WEEKS), mondayOf(now));
  const pointed = [...byWeek.entries()].filter(([, tickets]) => tickets.some((ticket) => ticket.points !== null)).map(([monday]) => monday).sort();
  const last = firstMonday(now, 2);
  const cutoff = weekBefore(now).getTime();
  const byNow = week(last, (byWeek.get(last) ?? []).filter((ticket) => timeMs(ticket.landed_at) <= cutoff));
  return {
    first_pointed_week: pointed[0] ?? null,
    weeks: mondays.map((monday) => {
      const tickets = byWeek.get(monday) ?? [];
      const all = week(monday, tickets);
      return {
        week: monday,
        factory: factoryWeek(tickets),
        product: groupWeek(tickets.filter((ticket) => ticket.workspace !== FACTORY_WORKSPACE)),
        actions: all.actions, actions_user: all.actions_user, actions_chat: all.actions_chat, actions_partial: all.actions_partial, actions_per_task: actionsPerTask(all),
        claude_usd: all.claude_usd, to_ready: all.to_ready, to_merge: all.to_merge,
      };
    }),
    last_week_by_now: {
      completed: byNow.completed, actions_per_task: actionsPerTask(byNow), cost_per_point: byNow.claude_usd.per_point,
      factory_median_start_to_landed_h: factoryWeek(byNow.tickets).median_start_to_landed_h,
    },
  };
}

export class Goals {
  readonly #jobs: JobStore;
  readonly #now: () => Date;
  readonly #maxJobs: number;
  readonly #history: TicketHistory;
  readonly records: GoalsRecords;
  readonly #payloads = new Map<string, { at: number | null; payload: Promise<GoalsPayload> }>();
  // Serialize scans so they cannot prune or replace each other's cached records.
  #chain: Promise<unknown> = Promise.resolve();

  constructor(stateDir: string, jobs: JobStore, options: GoalsOptions = {}) {
    this.#jobs = jobs;
    this.#now = options.now ?? (() => new Date());
    this.#maxJobs = options.maxJobs ?? STATS_MAX_JOBS;
    this.#history = new TicketHistory(stateDir);
    this.records = new GoalsRecords(jobs);
  }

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
    const scan = await scanBudgetRecords(this.#jobs, this.records, workspace, this.#maxJobs);
    const notes: GoalsNotes = { ...scan.notes };
    const tasks = new Map<string, JobFacts[]>();
    for (const { facts } of scan.runs) {
      const key = `${facts.workspace}/${facts.ticket}`;
      tasks.set(key, [...(tasks.get(key) ?? []), facts]);
    }
    // Calibration uses run and checkpoint coverage only.
    const budget = workspace === null ? null : await readBudgetCalibration(this.#jobs, scan, workspace, now);

    const tickets: GoalsTicket[] = [];
    const undated: GoalsTicketRef[] = [];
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
    const overview = overviewOf(now, byWeek, (monday, landed) => weekOf(monday, landed, delivery, now));
    return {
      generated_at: now.toISOString(), local_date: dateOf(now), workspace, workspaces: await this.#jobs.workspaceNames(), weeks, overview,
      coverage: { completed: tickets.length, pointed: tickets.filter((ticket) => ticket.points !== null).length, undated: undated.sort((a, b) => `${a.workspace}/${a.ticket}`.localeCompare(`${b.workspace}/${b.ticket}`)) },
      notes, budget_calibration: budget,
    };
  }

  async #ticket(jobs: JobFacts[], landing: JobFacts['landings'][number] & { facts: JobFacts }, receipts: readonly AnsweredQuestion[], notes: GoalsNotes): Promise<GoalsTicket> {
    const { workspace, ticket } = landing.facts;
    const firstStart = earliest(jobs.map((facts) => facts.created_at))!;
    let history: HistoryEvent[] = [];
    try {
      history = await this.#history.read(workspace, ticket);
    } catch { // unreadable history: count a gap and use the check fallback
      notes.unreadable += 1;
    }
    // Creating the Task skeleton does not count as writing the plan.
    const recordedWrite = earliest(history.filter((event) => (event.kind === 'written' || event.kind === 'edited') && timeMs(event.ts) < timeMs(firstStart)).map((event) => event.ts));
    const approvals = approvalTimes(history, landing.ts);
    const firstReady = earliest(jobs.flatMap((facts) => facts.ready));
    const checks = await this.records.checks(workspace, ticket);
    notes.unreadable += checks.unreadable;
    // Use a stored check's start as an estimate when there is no write before Start.
    const firstWrite = recordedWrite ?? checks.first_started_at;
    const estimated = recordedWrite === null && firstWrite !== null;
    const attempts = [...jobs.flatMap((facts) => facts.attempts), ...attemptsThrough(checks.attempts, landing.ts)];
    const actions = noActions();
    const senders = { user: 0, chat: 0 };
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
      const sent = sendersOf(facts.acted, users, accepts);
      senders.user += sent.user;
      senders.chat += sent.chat;
      findings += accepts.reduce((total, mark) => total + (mark.findings ?? 0), 0);
      findingsUnknown += accepts.filter((mark) => mark.findings === null).length;
      partial ||= !facts.user_actions || facts.actions_gap || users.legacy > 0 || facts.events !== 'read' || facts.malformed > 0;
    }
    return {
      workspace, ticket, points: landing.facts.points, runs: jobs.length, first_write: firstWrite, first_write_estimated: estimated, first_start: firstStart, first_ready: firstReady, landed_at: landing.ts, landing: landing.how,
      merged_at: landingMergeTime(landing, landing.facts.mr),
      to_merge_s: interval(firstWrite, landing.ts), to_ready_s: interval(firstWrite, firstReady),
      claude_usd: measure(attempts.filter((attempt) => 'usd' in attempt).map(usdOf)),
      claude_tokens: measure([...jobs.flatMap(claudeTokensOf), ...attempts.filter((attempt) => 'claude' in attempt).map((attempt) => tokensOf(attempt.claude))]),
      codex_tokens: measure(attempts.filter((attempt) => 'codex' in attempt).map((attempt) => tokensOf(attempt.codex))),
      actions, actions_user: senders.user, actions_chat: senders.chat, actions_partial: partial, findings_at_accept: findings, findings_unknown: findingsUnknown,
      question_responses: responsesOf(jobs.flatMap(implementerAnswers), coordinatorAnswers(receipts, workspace, ticket, landing.ts)),
      plan_approval_count: approvals.length, plan_approval_times: approvals,
    };
  }
}
