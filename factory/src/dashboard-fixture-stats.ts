// The sample answers of three of the four reads of Stats: the weekly delivery (api/goals), the jobs with
// their warnings (api/stats) and why jobs were expensive or had stopped, with what to change (api/watcher).
// They follow the asked workspace, and the second and third also the asked weeks. The proposals follow
// neither. The recurring findings (api/checks) are apart, in dashboard-fixture-checks.ts.
/// <reference path="../web/types.d.ts" />
import { PUSHED_EXPLANATION } from './dashboard-fixture-causes.js';
import { at, DAY } from './dashboard-fixture-streams.js';
import { completedRuns } from './stats-completed.js';
import { FACTORY_WORKSPACE } from './workspace-engine.js';

export const FIXTURE_WORKSPACE = 'fixture';
const WS = FIXTURE_WORKSPACE;
const GENERATED = at('11:00');

const DAY_MS = 86_400_000;
const dayPlus = (day: string, days: number): string => new Date(Date.parse(`${day}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);
// The current Monday and the eleven before it, newest first.
const MONDAYS = Array.from({ length: 12 }, (_, index) => dayPlus('2026-12-07', -7 * index));

const measure = (value: number): GoalsMeasure => ({ value, known: 1, unknown: 0 });
const series = (sum: number, points: number, tasks: number): GoalsSeries => ({ sum, points, tasks, per_point: points === 0 ? null : sum / points, covered: 1, partial: 0, unknown: 0, unpointed: 0 });
const interval = (sum: number, points: number, tasks: number): GoalsIntervalSeries => ({ ...series(sum, points, tasks), estimated: 0 });

// A Task that started at 09:00 of its day, was ready hours later and landed after landed hours. Of its
// messages, yours are the user's and the others the coordinator's.
function goalsTicket(ticket: string, workspace: string, points: number, day: string, usd: number, hours: number, landed: number, say = 1, yours = 0): GoalsTicket {
  const after = (count: number): string => new Date(Date.parse(at('09:00', day)) + count * 3_600_000).toISOString();
  return {
    workspace, ticket, points, runs: 1, first_write: at('08:00', day), first_write_estimated: false, first_start: at('09:00', day), first_ready: after(hours),
    landed_at: after(landed), landing: 'merge_request', merged_at: after(landed), to_merge_s: (landed + 1) * 3600, to_ready_s: (hours + 1) * 3600,
    claude_usd: measure(usd), claude_tokens: measure(usd * 100_000), codex_tokens: measure(40_000), actions: { say, settle: 0, accept: 0, quick_fix: 0 }, actions_user: yours, actions_chat: say - yours, actions_partial: false, findings_at_accept: 0, findings_unknown: 0,
    question_responses: { implementer: { answered: 0, duration: measure(0) }, coordinator: { answered: 0, duration: measure(0) } }, plan_approval_count: 1, plan_approval_times: [at('08:30', day)],
  };
}

// The landed Tasks of the twelve weeks. Two weeks have none.
const LANDED: readonly GoalsTicket[] = [
  goalsTicket('SF-3', WS, 3, '2026-12-09', 4.5, 3, 9), goalsTicket('SF-92', FACTORY_WORKSPACE, 2, '2026-12-08', 1.9, 2, 5, 1, 1),
  goalsTicket('SF-90', FACTORY_WORKSPACE, 5, '2026-12-02', 7.25, 5, 9), goalsTicket('SF-91', WS, 2, '2026-12-03', 2.1, 2, 9),
  goalsTicket('SF-86', FACTORY_WORKSPACE, 3, '2026-11-24', 4.2, 4, 11), goalsTicket('SF-87', FACTORY_WORKSPACE, 2, '2026-11-26', 2.6, 3, 7), goalsTicket('SF-82', WS, 5, '2026-11-25', 6.8, 9, 26, 3, 1),
  goalsTicket('SF-80', FACTORY_WORKSPACE, 8, '2026-11-10', 13.4, 10, 20, 2, 1), goalsTicket('SF-79', WS, 3, '2026-11-11', 3.9, 6, 30, 2),
  goalsTicket('SF-76', FACTORY_WORKSPACE, 2, '2026-11-03', 3.1, 5, 12, 2), goalsTicket('SF-77', FACTORY_WORKSPACE, 3, '2026-11-05', 4.8, 7, 16, 2, 1),
  goalsTicket('SF-70', FACTORY_WORKSPACE, 5, '2026-10-27', 9.2, 9, 22, 3), goalsTicket('SF-71', WS, 2, '2026-10-28', 2.7, 5, 34, 2),
  goalsTicket('SF-66', FACTORY_WORKSPACE, 3, '2026-10-20', 5.4, 8, 24, 3),
  goalsTicket('SF-60', FACTORY_WORKSPACE, 5, '2026-10-06', 10.1, 12, 28, 4, 2), goalsTicket('SF-61', FACTORY_WORKSPACE, 2, '2026-10-07', 3.6, 6, 18, 2), goalsTicket('SF-62', WS, 3, '2026-10-08', 5.2, 10, 40, 3),
  goalsTicket('SF-55', FACTORY_WORKSPACE, 8, '2026-09-29', 17.5, 14, 36, 5, 3),
  goalsTicket('SF-50', FACTORY_WORKSPACE, 3, '2026-09-22', 6.6, 11, 30, 4), goalsTicket('SF-51', WS, 1, '2026-09-23', 2.4, 8, 44, 3, 3),
];

function goalsWeek(week: string, tickets: GoalsTicket[]): GoalsWeek {
  const points = tickets.reduce((sum, ticket) => sum + (ticket.points ?? 0), 0);
  const total = (pick: (ticket: GoalsTicket) => number | null): number => tickets.reduce((sum, ticket) => sum + (pick(ticket) ?? 0), 0);
  const of = (sum: number): GoalsSeries => series(sum, points, tickets.length);
  const responses: GoalsWeekResponseSource = { answered: 0, duration: of(0), mean_s: null };
  return {
    week, completed: tickets.length, pointed: tickets.length, points,
    to_merge: interval(total((ticket) => ticket.to_merge_s), points, tickets.length), to_ready: interval(total((ticket) => ticket.to_ready_s), points, tickets.length),
    claude_usd: of(total((ticket) => ticket.claude_usd.value)), claude_tokens: of(total((ticket) => ticket.claude_tokens.value)), codex_tokens: of(total((ticket) => ticket.codex_tokens.value)),
    actions: { say: total((ticket) => ticket.actions.say), settle: 0, accept: 0, quick_fix: 0 },
    actions_user: total((ticket) => ticket.actions_user), actions_chat: total((ticket) => ticket.actions_chat), actions_partial: 0, findings_at_accept: 0, findings_unknown: 0,
    question_responses: { implementer: responses, coordinator: responses }, plan_approval_count: tickets.length,
    human_mr_findings: { findings: 1, covered: tickets.length, pending: 0, gaps: 0 },
    // Bugs count for thirty days after the week.
    recorded_linked_bugs: { known: 0, merge_time_known: tickets.length, link_gaps: 0, maturity: dayPlus(week, 7 + 30) <= DAY ? 'mature' : 'immature' }, tickets,
  };
}

function goalsGroup(tickets: readonly GoalsTicket[]): GoalsGroupWeek {
  const hours = (end: (ticket: GoalsTicket) => string | null): number | null => median(tickets.flatMap((ticket) => {
    const ts = end(ticket);
    return ts === null ? [] : [(Date.parse(ts) - Date.parse(ticket.first_start)) / 3_600_000];
  }));
  return { completed: tickets.length, median_start_to_ready_h: hours((ticket) => ticket.first_ready), median_start_to_landed_h: hours((ticket) => ticket.landed_at) };
}

function median(values: readonly number[]): number | null {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length === 0 ? null : sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function calibration(workspace: string): BudgetCalibration {
  const row = (points: BudgetCalibrationRow['points'], provider: BudgetCalibrationRow['provider'], runs: number, middle: number): BudgetCalibrationRow => ({
    points, provider, unit: provider === 'claude' ? 'usd' : 'tokens', observed: runs, measured: runs, partial: 0, without_usable_measurements: 0, measured_share: runs === 0 ? null : 1,
    ...(runs < 5 ? { median: null, proposed_warning: null, proposed_stop: null, reason: 'insufficient_samples' } : { median: middle, proposed_warning: middle * 2, proposed_stop: provider === 'codex' ? null : middle * 3, reason: null }),
  });
  return {
    workspace, window_start: '2026-09-11T11:00:00.000Z', window_end: GENERATED, minimum_samples: 5,
    rows: ([[1, 2, 0, 0], [2, 9, 2.4, 41_000], [3, 7, 4.6, 78_000], [5, 6, 8.1, 122_000], [8, 2, 0, 0], [13, 0, 0, 0]] as const).flatMap(([points, runs, usd, tokens]) => [row(points, 'claude', runs, usd), row(points, 'codex', runs, tokens)]),
    coverage: { unpointed_runs: 0, undated_landings: 0, truncated: 0, unreadable: 0, events_skipped: 0, scan_incomplete: false },
  };
}

// workspace: the asked one, null for all of them.
export function goalsAnswer(workspace: string | null): GoalsPayload {
  const tickets = LANDED.filter((ticket) => workspace === null || ticket.workspace === workspace);
  const mondayOf = (ticket: GoalsTicket): string => MONDAYS.find((monday) => ticket.landed_at.slice(0, 10) >= monday)!;
  const weeks = MONDAYS.flatMap((monday) => {
    const landed = tickets.filter((ticket) => mondayOf(ticket) === monday);
    return landed.length === 0 ? [] : [goalsWeek(monday, landed)];
  });
  // The sample's days are of UTC, so a week before is seven times 24 hours.
  const cutoff = Date.parse(GENERATED) - 7 * DAY_MS;
  const byNow = tickets.filter((ticket) => mondayOf(ticket) === MONDAYS[1] && Date.parse(ticket.landed_at) <= cutoff);
  const lastWeek = goalsWeek(MONDAYS[1]!, byNow);
  return {
    generated_at: GENERATED, local_date: DAY, workspace, workspaces: [WS, FACTORY_WORKSPACE], weeks,
    overview: {
      first_pointed_week: weeks.at(-1)?.week ?? null,
      weeks: MONDAYS.map((monday) => {
        const week = weeks.find((row) => row.week === monday);
        const landed = week?.tickets ?? [];
        return {
          week: monday, factory: goalsGroup(landed.filter((ticket) => ticket.workspace === FACTORY_WORKSPACE)), product: goalsGroup(landed.filter((ticket) => ticket.workspace !== FACTORY_WORKSPACE)),
          actions: week?.actions ?? { say: 0, settle: 0, accept: 0, quick_fix: 0 }, actions_user: week?.actions_user ?? 0, actions_chat: week?.actions_chat ?? 0, actions_partial: 0, actions_per_task: week === undefined ? null : week.actions.say / landed.length,
          claude_usd: week?.claude_usd ?? series(0, 0, 0), to_ready: week?.to_ready ?? interval(0, 0, 0), to_merge: week?.to_merge ?? interval(0, 0, 0),
        };
      }),
      last_week_by_now: {
        completed: byNow.length, actions_per_task: byNow.length === 0 ? null : lastWeek.actions.say / byNow.length, cost_per_point: lastWeek.claude_usd.per_point,
        factory_median_start_to_landed_h: goalsGroup(byNow.filter((ticket) => ticket.workspace === FACTORY_WORKSPACE)).median_start_to_landed_h,
      },
    },
    coverage: { completed: tickets.length, pointed: tickets.length, undated: workspace === FACTORY_WORKSPACE ? [] : [{ workspace: WS, ticket: 'SF-52' }] },
    notes: { truncated: 0, unreadable: 0, events_skipped: 0 }, budget_calibration: workspace === null ? null : calibration(workspace),
  };
}

const findings = (blocker: number, major: number, nit: number): StatsFindings => ({ blocker, major, nit });
function statsJob(ticket: string, workspace: string, title: string, state: JobState, created: string, iterations: number, usd: number, codexTokens: number, readyHours: number | null, archived = false): StatsJobRow {
  return {
    workspace, ticket, archived, title, state, created_at: created, iterations, cost_usd: usd, cost_complete: true, codex_tokens: codexTokens,
    claude: findings(0, iterations - 1, 1), codex: findings(0, iterations > 2 ? 1 : 0, 2), time_to_ready_s: readyHours === null ? null : readyHours * 3600, plan_checks: 1, plan_check_usd: 0.4, plan_check_usd_complete: true,
  };
}

// The last one is older than twelve weeks and has not ended, so both periods list it.
const STATS_JOBS: readonly StatsJobRow[] = [
  statsJob('SF-5', WS, 'Hold the run queue while it updates', 'needs_human', at('09:00'), 9, 12.4, 96_000, null),
  // The archived run of own steps, whose results have a page (dashboard-fixture-archive.ts).
  { ...statsJob('SF-36', WS, 'Compare three ways to greet', 'completed', at('09:00'), 0, 0.8, 0, null, true), completed_at: at('09:25'), claude: findings(0, 0, 0), codex: findings(0, 0, 0) },
  statsJob('SF-3', WS, 'Say goodbye', 'pushed', at('10:00', '2026-12-09'), 2, 4.5, 40_000, 3),
  statsJob('SF-92', FACTORY_WORKSPACE, 'Name the step that waits', 'pushed', at('09:00', '2026-12-08'), 1, 1.9, 22_000, 2, true),
  statsJob('SF-91', WS, 'Greet in the chosen language', 'pushed', at('09:00', '2026-12-03'), 2, 2.1, 31_000, 2, true),
  statsJob('SF-90', FACTORY_WORKSPACE, 'Count the rounds of a gate', 'pushed', at('09:00', '2026-12-02'), 4, 7.25, 64_000, 5, true),
  statsJob('SF-82', WS, 'Open a project without an error', 'pushed', at('09:00', '2026-11-25'), 3, 6.8, 58_000, 9, true),
  statsJob('SF-80', FACTORY_WORKSPACE, 'Keep evidence of every run', 'pushed', at('09:00', '2026-11-10'), 5, 13.4, 118_000, 10, true),
  statsJob('SF-78', FACTORY_WORKSPACE, 'Try a second reviewer', 'aborted', at('09:00', '2026-11-06'), 2, 3.3, 27_000, null, true),
  statsJob('SF-70', FACTORY_WORKSPACE, 'Land after a test pass', 'pushed', at('09:00', '2026-10-27'), 4, 9.2, 83_000, 9, true),
  statsJob('SF-60', FACTORY_WORKSPACE, 'Read the plan before the start', 'pushed', at('09:00', '2026-10-06'), 6, 10.1, 104_000, 12, true),
  statsJob('SF-55', FACTORY_WORKSPACE, 'Run a workflow of its own', 'pushed', at('09:00', '2026-09-29'), 7, 17.5, 142_000, 14, true),
  statsJob('SF-15', WS, 'An older idea', 'paused', at('09:00', '2026-09-02'), 1, 0.9, 0, null),
];
const ENDED: ReadonlySet<JobState> = new Set<JobState>(['pushed', 'aborted', 'completed']);

const jobTarget = (ticket: string, workspace: string, archived: boolean): StatsTarget => ({ kind: 'job', workspace, ticket, archived });
const STATS_WARNINGS: StatsPayload['warnings'] = [
  { kind: 'job_unusual', text: 'SF-5: cost $12.40 (usual $4.00); 9 iterations (usual 2) — compared with the last 10 finished jobs of 3 points of fixture.', at: at('09:00'), target: jobTarget('SF-5', WS, false) },
  { kind: 'review_churn', text: 'SF-90: review churn, finding R3 was reopened 2 times.', at: at('09:00', '2026-12-04'), target: jobTarget('SF-90', FACTORY_WORKSPACE, true) },
  { kind: 'cost_spike', text: '2026-11-10 cost $13.80, more than twice the usual $5.20 (median of the 30 days before).', at: at('22:00', '2026-11-09'), target: null },
  { kind: 'cost_spike', text: '2026-09-29 cost $17.90, more than twice the usual $7.00 (median of the 30 days before).', at: at('21:00', '2026-09-28'), target: null },
];

const COST_ROLES: readonly StatsCostRole[] = ['implementer', 'claude_review', 'simplify', 'last_review', 'task_check', 'digest', 'explanation', 'watcher'];
// The newest first: the pushed job, and an archived one that nobody could explain.
const READINGS: readonly WatcherReading[] = [
  { ...PUSHED_EXPLANATION, workspace: WS, ticket: 'SF-3', title: 'Say goodbye', archived: false },
  {
    workspace: FACTORY_WORKSPACE, ticket: 'SF-80', title: 'Keep evidence of every run', archived: true, run: at('09:00', '2026-11-10'), round: 5, expensive: true, stopped: true, job: { usd: 13.4, complete: true },
    model: PUSHED_EXPLANATION.model, read_at: at('05:10', '2026-11-11'), cost: { usd: 0.31, complete: true }, summary: null, claims: [], error: 'no claim had a proof',
  },
];
const readingsOf = (from: string, workspace: string | null): WatcherReading[] => READINGS.filter((one) => one.read_at.slice(0, 10) >= from && (workspace === null || workspace === one.workspace));
// What the last renewal of the proposals cost. It belongs to no workspace.
const RENEWED_AT = at('05:20');
const RENEWAL_USD = 0.32;
const sampleProof = (job: { workspace: string; ticket: string; title: string; run: string; archived: boolean }, claim: WatcherClaim): WatcherProof => {
  const { archived, ...of } = job;
  return { ...of, ...claim, standing: archived ? 'archived' : 'current' };
};
const SF_90 = { workspace: FACTORY_WORKSPACE, ticket: 'SF-90', title: 'Count the rounds of a gate', run: at('09:00', '2026-12-02'), archived: true };
const SF_82 = { workspace: WS, ticket: 'SF-82', title: 'Open a project without an error', run: at('09:00', '2026-11-25'), archived: true };
const SF_3 = { workspace: WS, ticket: 'SF-3', title: 'Say goodbye', run: PUSHED_EXPLANATION.run, archived: false };
// The one that could have saved most first: one with jobs of two workspaces, one of waiting alone, and one
// whose job has no saving that was counted.
const PROPOSALS: WatcherProposals = {
  tried_at: RENEWED_AT, error: null, renewed_at: RENEWED_AT, model: PUSHED_EXPLANATION.model, jobs: 3, cost: { usd: RENEWAL_USD, complete: true },
  proposals: [
    {
      id: '3f0c5a1be27d4968', open: true,
      title: 'Show which tests a change needs before it is handed over',
      change: 'Add a list of the tests that cover the changed files to the first message of a job. The job can then run them before the review begins. Next time a missing test is found at once and not by the third review.',
      where: 'ticket', workspace: FACTORY_WORKSPACE, place: null, usd: 7.7, complete: true, waited_ms: 7_800_000, last_seen: at('14:20', '2026-12-04'),
      proof: [
        sampleProof(SF_90, { kind: 'repeated_work', text: 'Three rounds went into tests that the review asked for one after the other.', quote: 'R3 is open again: the second gate still has no test.', guess: false, round: 4, at: at('12:40', '2026-12-02') }),
        sampleProof(SF_82, { kind: 'repeated_work', text: 'The same test failed twice, because it was not run before the review.', quote: 'The project test fails: expected 0 errors, found 1.', guess: false, round: 2, at: at('13:05', '2026-11-25') }),
      ],
    },
    {
      id: '91d7e4b2c80a6f35', open: true,
      title: 'Say in each Task what happens when a value is missing',
      change: 'Add one line to the instructions for writing Tasks: “For every input, say what happens when it is empty.” The question is then answered before the job begins.',
      where: 'setting', workspace: null, place: 'the instructions for writing Tasks', usd: 0, complete: true, waited_ms: 4_200_000, last_seen: at('16:00', '2026-12-09'),
      proof: [sampleProof(SF_3, PUSHED_EXPLANATION.claims[0]!)],
    },
    {
      id: 'c4a86f1d05e3b729', open: true,
      title: 'Install a browser where the tests run',
      change: 'Add a browser to the setup of the workspace. A test that needs one runs at its first try.',
      where: 'ticket', workspace: WS, place: null, usd: 0, complete: true, waited_ms: 0, last_seen: at('16:00', '2026-12-09'),
      proof: [sampleProof(SF_3, PUSHED_EXPLANATION.claims[2]!)],
    },
  ],
  // Of an earlier renewal: a yes whose ticket was made, and a no.
  answered: [
    {
      id: '5be19c70d3a4f286', answer: 'yes', at: at('08:10', '2026-12-08'), ticket: { workspace: FACTORY_WORKSPACE, ticket: 'SF-92', standing: 'archived' },
      title: 'Say which gate a review comes from',
      change: 'Name the gate in the first line of each finding. The Implementer then knows at once which check has to pass again.',
      where: 'ticket', workspace: FACTORY_WORKSPACE, place: null, usd: 3.4, complete: true, waited_ms: 0, last_seen: at('14:20', '2026-12-04'),
      proof: [sampleProof(SF_90, { kind: 'repeated_work', text: 'A round went into a finding of the second gate that was taken for one of the first.', quote: 'This is the finding of the second gate, not of the first.', guess: true, round: 3, at: at('11:15', '2026-12-02') })],
    },
    {
      id: 'e80d2f6794b1ca53', answer: 'no', at: at('08:05', '2026-12-08'), ticket: null,
      title: 'Allow the setup to read the whole home folder',
      change: 'Let the setup of the workspace read every folder of the user. It then finds its settings without a question.',
      where: 'setting', workspace: WS, place: 'the folders that the workspace may read', usd: 0, complete: true, waited_ms: 5_400_000, last_seen: at('13:05', '2026-11-25'),
      proof: [sampleProof(SF_82, { kind: 'refused_tool', text: 'The setup could not read its settings outside the project.', quote: 'Read refused: the folder is outside the project.', guess: false, round: 1, at: at('10:20', '2026-11-25') })],
    },
  ],
};
const readingsUsd = (readings: readonly WatcherReading[]): number => readings.reduce((total, { cost }) => total + (cost.usd ?? 0), 0);
const gateTokens = (tokens: number): StatsGateTokens => ({ input: tokens * 0.9, cached_input: tokens * 0.3, output: tokens * 0.1 });
const sum = (rows: readonly StatsJobRow[], pick: (row: StatsJobRow) => number): number => rows.reduce((total, row) => total + pick(row), 0);
const jobsUsd = (rows: readonly StatsJobRow[]): number => sum(rows, (row) => row.cost_usd);
const checksUsd = (rows: readonly StatsJobRow[]): number => sum(rows, (row) => row.plan_check_usd);
// Four fifths of a job's cost are the Implementer's, the rest the review's. Its plan checks and the
// readings come on top.
const costOf = (rows: readonly StatsJobRow[], readings: readonly WatcherReading[] = []): Record<StatsCostRole, number> => ({
  ...Object.fromEntries(COST_ROLES.map((role) => [role, 0])), implementer: jobsUsd(rows) * 0.8, claude_review: jobsUsd(rows) * 0.2, task_check: checksUsd(rows), watcher: readingsUsd(readings),
}) as Record<StatsCostRole, number>;
const arm = (name: 'on' | 'off'): StatsArmRow => ({ arm: name, jobs: 2, delivered: 2, aborted: 0, cost_usd: 8, cost_complete: true, usd_per_delivered: 4, median_iterations: 2, codex_findings: 3, codex_findings_per_job: 1.5 });
// What the sample Tasks name as their size. The others name none.
const TASK_SIZES: Readonly<Record<string, 'small' | 'medium' | 'complex'>> = {
  'SF-3': 'small', 'SF-91': 'small', 'SF-92': 'small', 'SF-70': 'medium', 'SF-82': 'medium', 'SF-90': 'medium', 'SF-5': 'complex', 'SF-55': 'complex', 'SF-60': 'complex', 'SF-80': 'complex',
};
// What one reader did for a job: its attempts, the failed ones among them, and its serious findings.
interface SampleReads {
  runs: number;
  failed?: number;
  serious: number;
  open?: number;
  usd?: number;
  tokens?: number;
}
// All of a job stands in the week in which it started. A fifth of the serious findings was dropped and a
// quarter of the others is inferred. Only this reader saw between one and two thirds of them. The parts
// add up to the row, because each finding has its end before the findings are grouped.
function sampleCheck(id: StatsReviewCheckRow['id'], started: readonly StatsJobRow[], minutes: number, readsOf: (job: StatsJobRow, index: number) => SampleReads): StatsReviewCheckRow[] {
  let count = 0;
  const all = started.map((job, index) => {
    const reads = readsOf(job, index);
    const findings = Array.from({ length: reads.serious }, (_, ofJob) => {
      const overall = count;
      count += 1;
      return { end: ofJob < (reads.open ?? 0) ? 'open' : overall % 5 === 4 ? 'dropped' : overall % 4 === 3 ? 'inferred' : 'fixed', surely: overall % 3 === 2, perhaps: overall % 3 === 1 };
    });
    return { ...reads, findings, size: TASK_SIZES[job.ticket] ?? null, week: MONDAYS.find((monday) => job.created_at.slice(0, 10) >= monday)! };
  }).filter(({ runs }) => runs > 0);
  const numbers = (part: typeof all): Omit<StatsReviewCheckRow, 'id' | 'by_size' | 'by_week'> => {
    const total = (pick: (reads: SampleReads) => number | undefined): number => part.reduce((value, reads) => value + (pick(reads) ?? 0), 0);
    const findings = part.flatMap((reads) => reads.findings);
    const ends = (...wanted: string[]): number => findings.filter(({ end }) => wanted.includes(end)).length;
    const low = findings.filter(({ surely }) => surely).length;
    return {
      runs: total(({ runs }) => runs), failed: total(({ failed }) => failed), serious: findings.length, fixed: ends('fixed', 'inferred'), inferred: ends('inferred'), dropped: ends('dropped'), open: ends('open'), unknown: 0,
      only: { low, high: low + findings.filter(({ perhaps }) => perhaps).length }, usd: part[0]!.usd === undefined ? null : total(({ usd }) => usd), tokens: part[0]!.tokens === undefined ? null : total(({ tokens }) => tokens),
      seconds: total(({ runs }) => runs * minutes * 60), at_least: [],
    };
  };
  const parts = <Key>(keys: readonly Key[], keyOf: (reads: (typeof all)[number]) => Key): Array<[Key, typeof all]> => keys.map((key): [Key, typeof all] => [key, all.filter((reads) => keyOf(reads) === key)]).filter(([, part]) => part.length > 0);
  return all.length === 0 ? [] : [{
    id, ...numbers(all), by_size: parts(['small', 'medium', 'complex', null] as const, ({ size }) => size).map(([size, part]) => ({ ...numbers(part), size })), by_week: parts(MONDAYS, ({ week }) => week).map(([week, part]) => ({ ...numbers(part), week })),
  }];
}
// One attempt of the Codex gate failed. A finding of each job that waits for the user is still open. Both
// plan checks and one own step read each plan. The step cost a quarter of the dollars. Every plan has a
// job, so none of their findings is still open.
function sampleChecks(started: readonly StatsJobRow[]): StatsReviewCheckRow[] {
  const review = ({ major }: StatsFindings, job: StatsJobRow): SampleReads => ({ runs: job.iterations, serious: major, open: job.state === 'needs_human' ? Math.min(major, 1) : 0 });
  return [
    ...sampleCheck('codex_gate', started, 6, (job, index) => {
      const failed = index === 0 ? 1 : 0;
      return { ...review(job.codex, job), runs: job.iterations + failed, failed, tokens: job.codex_tokens };
    }),
    ...sampleCheck('claude_review', started, 9, (job) => ({ ...review(job.claude, job), usd: costOf([job]).claude_review })),
    ...sampleCheck('claude_plan_check', started, 4, (job) => ({ runs: job.plan_checks, serious: 2, usd: job.plan_check_usd * 0.75 })),
    ...sampleCheck('codex_plan_check', started, 5, (job) => ({ runs: job.plan_checks, serious: 1, tokens: 21_000 })),
    ...sampleCheck('plan_step:blast_radius:claude', started, 2, (job) => ({ runs: job.plan_checks, serious: 1, usd: job.plan_check_usd * 0.25 })),
  ];
}
const opinion: StatsSecondOpinion = { iterations: 4, caught: 1, findings: 2, fixed: 2, cases: [] };

export function watcherAnswer(weeks: 6 | 12, workspace: string | null): WatcherPayload {
  const from = MONDAYS[weeks - 1]!;
  const readings = readingsOf(from, workspace);
  return {
    generated_at: GENERATED, period: { from, to: DAY }, on: true, cost: { usd: readingsUsd(readings), complete: true }, job: { usd: readings.reduce((total, { job }) => total + (job.usd ?? 0), 0), complete: true }, readings,
    proposals: PROPOSALS,
  };
}

// workspace: the asked one, null for all of them.
export function statsAnswer(weeks: 6 | 12, workspace: string | null): StatsPayload & { days: null; weeks: 6 | 12 } {
  const from = MONDAYS[weeks - 1]!;
  const shows = (name: string | undefined): boolean => workspace === null || workspace === name;
  const jobs = STATS_JOBS.filter((job) => shows(job.workspace) && (!ENDED.has(job.state) || job.created_at.slice(0, 10) >= from));
  const started = jobs.filter((job) => job.created_at.slice(0, 10) >= from);
  const ended = started.filter((job) => ENDED.has(job.state));
  const pushed = ended.filter((job) => job.state === 'pushed');
  const completed = ended.flatMap(({ completed_at: end, created_at, cost_usd }) => (end === undefined ? [] : [{ created_at, completed_at: end, cost: { usd: cost_usd, complete: true } }]));
  const completedNumbers = completedRuns(completed, Array.from({ length: weeks * 7 }, (_, index) => dayPlus(from, index)));
  const readings = readingsOf(from, workspace);
  const renewals = workspace === null ? [{ ...costOf([]), watcher: RENEWAL_USD }] : [];
  const cost = costOf(started, readings);
  renewals.forEach(({ watcher }) => {
    cost.watcher += watcher;
  });
  const checks = { runs: sum(started, (job) => job.plan_checks), usd: checksUsd(started) };
  const overTwo = started.filter((job) => job.iterations > 2).length;
  const tokens = sum(started, (job) => job.codex_tokens);
  const ready = (rows: readonly StatsJobRow[]): number | null => median(rows.flatMap((job) => (job.time_to_ready_s === null ? [] : [job.time_to_ready_s])));
  const runs = sum(started, (job) => job.iterations);
  const all = (pick: (job: StatsJobRow) => StatsFindings): StatsFindings => findings(sum(started, (job) => pick(job).blocker), sum(started, (job) => pick(job).major), sum(started, (job) => pick(job).nit));
  return {
    generated_at: GENERATED, days: null, weeks, period: { from, to: DAY }, workspaces: [WS, FACTORY_WORKSPACE].filter(shows), now: { running: 1, waiting_for_you: 1, paused: 1, queued: 0 },
    totals: {
      cost_usd: jobsUsd(started) + checks.usd + cost.watcher, codex_tokens: gateTokens(tokens), jobs_started: started.length, jobs_finished: {
        total: ended.length, pushed: pushed.length, aborted: ended.length - pushed.length - completed.length, failed: 0, ...(completed.length === 0 ? {} : { completed: completed.length }),
      },
      median_time_to_ready_s: ready(started), median_iterations: median(pushed.map((job) => job.iterations)),
    },
    ...(completedNumbers === undefined ? {} : { completed_runs: completedNumbers }),
    reviews_and_checks: sampleChecks(started),
    rounds_compared: runs, plan_checks_compared: checks.runs,
    days_rows: [
      ...started.map((job) => ({ day: job.created_at.slice(0, 10), cost: costOf([job]), codex_tokens: gateTokens(job.codex_tokens), started: 1 })),
      ...readings.map((one) => ({ day: one.read_at.slice(0, 10), cost: costOf([], [one]), codex_tokens: gateTokens(0), started: 0 })),
      ...renewals.map((renewal) => ({ day: RENEWED_AT.slice(0, 10), cost: renewal, codex_tokens: gateTokens(0), started: 0 })),
    ].sort((a, b) => a.day.localeCompare(b.day)),
    roles: [
      { role: 'implementer', cost_usd: cost.implementer, complete: true, tokens: { input: 900_000, output: 60_000 }, runs },
      { role: 'claude_review', cost_usd: cost.claude_review, complete: true, tokens: { input: 300_000, output: 20_000 }, runs },
      { role: 'codex_gate', cost_usd: null, complete: true, tokens: gateTokens(tokens), runs },
      { role: 'task_check', cost_usd: cost.task_check, complete: true, tokens: null, runs: checks.runs },
      { role: 'watcher', cost_usd: cost.watcher, complete: true, tokens: null, runs: readings.length + renewals.length },
    ],
    by_workspace: [WS, FACTORY_WORKSPACE].filter(shows).map((name) => {
      const own = started.filter((job) => job.workspace === name);
      const { digest: _digest, ...ownCost } = costOf(own, readingsOf(from, name));
      return { workspace: name, cost: ownCost, total_usd: jobsUsd(own) + checksUsd(own) + ownCost.watcher, codex_tokens: sum(own, (job) => job.codex_tokens), jobs_started: own.length, median_time_to_ready_s: ready(own) };
    }),
    stages: [
      { stage: 'claude_review', runs, failed: 0, findings: all((job) => job.claude), fixed: 2, tickets: started.length, cost_usd: cost.claude_review, tokens: { input: 300_000, output: 20_000 } },
      { stage: 'codex_gate', runs, failed: 0, findings: all((job) => job.codex), fixed: 4, tickets: started.length, cost_usd: null, tokens: gateTokens(tokens) },
    ],
    task_check_modes: [{
      mode: 'full', runs: checks.runs, failed: 0, cost_usd: checks.usd, cost_complete: true, usd_per_run: checks.runs === 0 ? null : checks.usd / checks.runs,
      started: started.length, over_two: overTwo, over_two_share: started.length === 0 ? null : overTwo / started.length,
    }],
    second_opinion: { codex_after_claude: opinion, claude_after_codex: opinion },
    arms: [arm('on'), arm('off')],
    arms_fix_session: [{ ...arm('on'), arm: 'fresh', mean_iterations: 2, fix_round_usd: 1.5, fix_round_complete: true }],
    arms_findings_checklist: [{ ...arm('on'), arm: 'with', codex_fix_verdicts: 2, codex_fix_verdicts_per_job: 1, mean_iterations: 2, implementer_usd: 6, implementer_complete: true, implementer_usd_per_delivered: 3 }],
    simplify: { offered: 1, taken: 1, skipped: 0 },
    jobs,
    // A spike of all workspaces together has no job, so it shows with every workspace chosen only.
    warnings: STATS_WARNINGS.filter((warning) => warning.at.slice(0, 10) >= from && (warning.target?.kind === 'job' ? shows(warning.target.workspace) : workspace === null)),
    notes: { truncated: 0, unreadable: 0, events_skipped: 0, digest_excluded: workspace !== null },
  };
}
