// The weekly delivery on Stats, in goals.js, run under node:vm against the fake page of
// test/support/fake-dom.ts: #goals opens Stats in the same history entry; api/goals is read with the
// workspace of the top bar, and an older answer after a newer request is ignored; the period (6 or 12
// weeks) reads it no second time; the four weekly tiles of this week beside the last one up to the same
// time, a dash for what is not known; the three charts oldest first, the actions in parts by who sent them;
// the closed disclosure with the tables
// of the weeks shown joined by week, what the tiles are made of or what would supply a missing measure, the
// measured and the not measured yet
// lists (first-plan intervals with unpointed and estimated durations, cost per point with missing
// points or usage and a measured zero, budget calibration sparse or usable, findings of human reviews
// measured zero, linked bugs mature or incomplete), the coverage and the budget calibration; a week's
// tickets in a labelled side panel (timestamps, estimated first writes, what closes it and where the
// focus goes then); a failed read, Retry and an empty selection. Script checks, not browser
// acceptance. The page itself, its two reads, the tile of the cost and the jobs:
// dashboard-stats-client.test.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type FakeElement, type FetchRequest, loadPage, type Page } from './support/fake-dom.js';

const STATIC_DIR = new URL('../../static/', import.meta.url);
process.env.TZ = 'Europe/Sofia';

const series = (extra: Record<string, unknown> = {}) => ({ sum: 0, points: 0, tasks: 0, per_point: null, covered: null, partial: 0, unknown: 0, unpointed: 0, ...extra });
const interval = (extra: Record<string, unknown> = {}) => series({ estimated: 0, ...extra });
const measure = (value: number | null, known: number, unknown: number) => ({ value, known, unknown });
const NO_ACTIONS = { say: 0, settle: 0, accept: 0, quick_fix: 0 };

function ticket(name: string, extra: Record<string, unknown> = {}) {
  return {
    workspace: 'app', ticket: name, points: 3, runs: 2, first_write: '2026-11-02T07:00:00.000Z', first_write_estimated: false, first_start: '2026-11-02T08:00:00.000Z', first_ready: '2026-11-03T07:00:00.000Z',
    landed_at: '2026-11-04T08:30:00.000Z', landing: 'merge_request', merged_at: '2026-11-04T09:29:59.5+01:00', to_merge_s: 178200, to_ready_s: 86400,
    claude_usd: measure(4.5, 3, 1), claude_tokens: measure(1_500_000, 2, 0), codex_tokens: measure(null, 0, 1),
    actions: { say: 2, settle: 1, accept: 1, quick_fix: 0 }, actions_user: 1, actions_chat: 2, actions_partial: true, findings_at_accept: 2, findings_unknown: 0,
    question_responses: { implementer: { answered: 2, duration: measure(5400, 2, 0) }, coordinator: { answered: 1, duration: measure(null, 0, 1) } },
    plan_approval_count: 2, plan_approval_times: ['2026-11-02T07:30:00.000Z', '2026-11-03T06:00:00.000Z'], ...extra,
  };
}

// A week's answers of one source.
const answers = (answered: number, meanS: number | null, extra: Record<string, unknown> = {}) => ({ answered, duration: series(extra), mean_s: meanS });

function week(day: string, tickets: unknown[], extra: Record<string, unknown> = {}) {
  return {
    week: day, completed: tickets.length, pointed: tickets.length, points: 3 * tickets.length,
    to_merge: interval({ sum: 178200, points: 3, tasks: 1, per_point: 59400, covered: 1 }), to_ready: interval({ unknown: 1, covered: 0 }),
    claude_usd: series({ sum: 4.5, points: 3, tasks: 1, per_point: 1.5, covered: 0.5, partial: 1, unknown: 1, unpointed: 1 }), claude_tokens: series({ sum: 1_500_000, points: 3, tasks: 1, per_point: 500_000, covered: 1 }),
    codex_tokens: series({ unknown: 1, covered: 0 }), actions: { say: 2, settle: 1, accept: 1, quick_fix: 0 }, actions_user: 1, actions_chat: 2, actions_partial: 1, findings_at_accept: 2, findings_unknown: 0,
    question_responses: { implementer: answers(0, null, { covered: 0 }), coordinator: answers(0, null, { covered: 0 }) }, plan_approval_count: 0,
    human_mr_findings: { findings: 0, covered: 0, pending: 0, gaps: 0 }, recorded_linked_bugs: { known: 0, merge_time_known: 0, link_gaps: 0, maturity: 'unknown' }, tickets, ...extra,
  };
}

// The overview's 12 Mondays, newest first (the payload's generated_at is in the week of 2026-11-09).
const MONDAYS = ['2026-11-09', '2026-11-02', '2026-10-26', '2026-10-19', '2026-10-12', '2026-10-05', '2026-09-28', '2026-09-21', '2026-09-14', '2026-09-07', '2026-08-31', '2026-08-24'];
const group = (completed: number, ready: number | null = null, landed: number | null = null) => ({ completed, median_start_to_ready_h: ready, median_start_to_landed_h: landed });
function overviewWeek(day: string, extra: Record<string, unknown> = {}) {
  return { week: day, factory: group(0), product: group(0), actions: NO_ACTIONS, actions_user: 0, actions_chat: 0, actions_partial: 0, actions_per_task: null, claude_usd: series(), to_ready: interval(), to_merge: interval(), ...extra };
}
// The last week up to the same time: nothing landed in it.
const NOTHING_BY_NOW: { completed: number; actions_per_task: number | null; cost_per_point: number | null; factory_median_start_to_landed_h: number | null } = { completed: 0, actions_per_task: null, cost_per_point: null, factory_median_start_to_landed_h: null };
// The 12 weeks, the given ones replaced.
const overview = (weeks: Record<string, Record<string, unknown>>, first: string | null = null, byNow = NOTHING_BY_NOW) => ({ first_pointed_week: first, last_week_by_now: byNow, weeks: MONDAYS.map((day) => overviewWeek(day, weeks[day] ?? {})) });

// A-2 landed on the target, without points or a first write.
const A2 = ticket('A-2', {
  points: null, landing: 'merged_on_target', merged_at: null, first_write: null, to_merge_s: null, to_ready_s: null, actions_partial: false, findings_unknown: 1,
  question_responses: { implementer: { answered: 0, duration: measure(null, 0, 0) }, coordinator: { answered: 0, duration: measure(null, 0, 0) } }, plan_approval_count: 0, plan_approval_times: [],
});

const EARLY = week('2026-11-02', [ticket('A-1'), A2], {
  findings_unknown: 1, plan_approval_count: 2,
  human_mr_findings: { findings: 3, covered: 1, pending: 0, gaps: 1 }, recorded_linked_bugs: { known: 1, merge_time_known: 1, link_gaps: 0, maturity: 'immature' },
  question_responses: {
    implementer: answers(2, 2700, { sum: 5400, points: 3, tasks: 1, per_point: 1800, covered: 0.5 }),
    coordinator: answers(1, null, { covered: 0, unknown: 1 }),
  },
});

function payload(extra: Record<string, unknown> = {}) {
  return {
    generated_at: '2026-11-12T12:05:00.000Z', local_date: '2026-11-12', workspace: null, workspaces: ['app', 'web'],
    weeks: [week('2026-11-09', []), EARLY],
    // The same two app tickets in the product group of 2026-11-02.
    overview: overview({ '2026-11-02': { product: group(2, 23, 24.5), actions: EARLY.actions, actions_partial: 1, actions_per_task: 2, claude_usd: EARLY.claude_usd, to_merge: EARLY.to_merge, to_ready: EARLY.to_ready } }),
    coverage: { completed: 2, pointed: 1, undated: [{ workspace: 'app', ticket: 'A-4' }] },
    notes: { truncated: 3, unreadable: 1, events_skipped: 0 },
    budget_calibration: null,
    ...extra,
  };
}

// A workspace's budget calibration: every cohort empty but the 3-point one (Claude with thresholds,
// Codex with a zero median), the 5-point Claude one (two runs) and the 8-point Codex one (a warning
// and no stop); usable false leaves Claude's short of samples and the 8-point one empty too.
function calibration(workspace: string, coverage: Record<string, unknown> = {}, usable = true) {
  const rows = [1, 2, 3, 5, 8, 13].flatMap((points) => (['claude', 'codex'] as const).map((provider) => ({
    points, provider, unit: provider === 'claude' ? 'usd' : 'tokens', observed: 0, measured: 0, partial: 0, without_usable_measurements: 0,
    measured_share: null as number | null, median: null as number | null, proposed_warning: null as number | null, proposed_stop: null as number | null, reason: 'insufficient_samples' as string | null,
  })));
  rows[4] = usable
    ? { ...rows[4]!, observed: 6, measured: 5, partial: 1, measured_share: 5 / 6, median: 1.125, proposed_warning: 2.25, proposed_stop: 3.375, reason: null }
    : { ...rows[4]!, observed: 4, measured: 4, measured_share: 1 };
  rows[5] = { ...rows[5]!, observed: 6, measured: 5, without_usable_measurements: 1, measured_share: 5 / 6, median: 0, reason: 'unusable_median' };
  rows[6] = { ...rows[6]!, observed: 2, measured: 2, measured_share: 1 };
  if (usable) {
    rows[9] = { ...rows[9]!, observed: 5, measured: 5, measured_share: 1, median: 1_250_000, proposed_warning: 2_500_000, reason: null };
  }
  return {
    workspace, window_start: '2026-08-14T12:05:00.000Z', window_end: '2026-11-12T12:05:00.000Z', minimum_samples: 5, rows,
    coverage: { unpointed_runs: 2, undated_landings: 1, truncated: 0, unreadable: 0, events_skipped: 0, scan_incomplete: false, ...coverage },
  };
}

function job(ticketName: string, state: string) {
  return {
    workspace: 'app', ticket: ticketName, branch: `${ticketName}-x`, base: 'main', state, iteration: 1, mr_attempts: 0, updated_at: '2026-11-05T10:00:00.000Z', created_at: '2026-11-05T10:00:00.000Z',
    error: null, prepared_commit: null, worktree: `/wt/${ticketName}`, fixes: 0, gate_fixes: 0, gate_tokens: 0, files: 0, undeclared: 0, deleted: 0, title: `Ticket ${ticketName}`,
    cost_usd: null, review: null, review_ended_at: null, gate: null, now: null, tool_calls: 0, stop: null,
  };
}

function ticketRow(name: string) {
  return {
    workspace: 'app', ticket: name, title: `Ticket ${name}`, base: 'main', draft: false, request: null, job: null, lands_after: [],
    conversation: { message: 'Plan.', url: 'https://chatgpt.com/?q=Plan.' },
    check: { state: 'none', check_reason: null, stale: false, running: false, blockers: 0, majors: 0, nits: 0, ended_at: null, start_note: 'not checked' },
  };
}

const workspaceRow = (name: string) => ({ name, path: `/srv/${name}`, liveJobs: 0, problem: null, handoff: null, color: 'teal' });

// The page at the hash, with the board's data; GETs of api/goals and api/stats stay pending for the test.
async function openPage(hash: string): Promise<Page> {
  const jobs = [job('T-1', 'working')];
  const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs } : undefined));
  page.location.hash = hash;
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs });
  stream.emit('workspaces', { workspaces: [workspaceRow('app'), workspaceRow('web')] });
  stream.emit('tickets', { tickets: [ticketRow('P-1')], archived: [] });
  await page.flush();
  return page;
}

const goalsReads = (page: Page): FetchRequest[] => page.requests.filter((request) => request.path.startsWith('api/goals'));
const root = (page: Page): FakeElement => page.$('stats');
const body = (page: Page): FakeElement => root(page).querySelector('.st-body')!;
const find = (page: Page, key: string): FakeElement => root(page).querySelector(`[data-st="${key}"]`)!;
const tables = (page: Page): FakeElement => root(page).querySelector('details.st-numbers')!;
const sectionOf = (page: Page, title: string): FakeElement => (tables(page).querySelector('.st-numbers-body')!.children as FakeElement[]).find((child) => child.tagName === 'SECTION' && child.querySelector('h3')!.textContent === title)!;
const rowsOf = (table: FakeElement): string[][] => table.querySelectorAll('tbody > tr').map((row) => (row.children as FakeElement[]).map((cell) => cell.textContent));
// The weekly tiles, without the tile of the cost before them, which belongs to the jobs.
const tiles = (page: Page): string[] => body(page).querySelectorAll('.gl-tiles .st-tile').map((tile) => tile.textContent).filter((text) => !text.startsWith('Cost at API prices'));
const chart = (page: Page, id: string): FakeElement | undefined => body(page).querySelectorAll('.gl-chart').find((box) => box.dataset.chart === id);
const plot = (page: Page, group: 'factory' | 'product'): FakeElement => chart(page, 'time')!.querySelectorAll('.gl-plot').find((box) => box.dataset.plot === group)!;
const tips = (box: FakeElement): string[] => box.querySelectorAll('title').map((title) => title.textContent);
// The lower and the upper edge of each bar or part of one.
const edges = (bars: FakeElement[]): number[][] => bars.map((bar) => [...bar.getAttribute('d')!.matchAll(/[\d.]+,([\d.]+)|V([\d.]+)/g)].map((match) => Number(match[1] ?? match[2]))).map((ys) => [Math.max(...ys), Math.min(...ys)]);
const labels = (box: FakeElement): string[] => box.querySelectorAll('text').filter((text) => text.getAttribute('class') === 'gl-value').map((text) => text.textContent);
const listOf = (page: Page, title: string): string[] | undefined => body(page).querySelectorAll('.gl-list').find((card) => card.querySelector('h4')!.textContent === title)?.querySelectorAll('li').map((item) => item.textContent);
const buttonOf = (page: Page, text: string): FakeElement => root(page).querySelectorAll('button').find((node) => node.textContent === text)!;
// The workspace of the top bar, chosen as a person does.
const pick = async (page: Page, workspace: string): Promise<void> => {
  const filter = page.$('workspace-filter');
  filter.value = workspace;
  filter.dispatch('change');
  await page.flush();
};
const period = async (page: Page, weeks: 6 | 12): Promise<void> => {
  find(page, `weeks-${weeks}`).click();
  await page.flush();
};

async function openGoals(data: unknown = payload()): Promise<Page> {
  const page = await openPage('#stats');
  goalsReads(page).at(-1)!.respond(200, data);
  await page.flush();
  return page;
}

// Opens the tables' disclosure as a click on its summary does.
async function openTables(page: Page): Promise<void> {
  const details = tables(page);
  details.open = true;
  details.dispatch('toggle');
  await page.flush();
}

test('goals client: #goals opens Stats with #stats in its place (no new history entry), on load and on a hashchange, the focus on the heading; nothing of a page of Goals is left; the workspace of the bar reads again, and an older answer after a newer request is ignored', async () => {
  const heading = (of: Page): FakeElement => root(of).querySelector('h2.st-title')!;
  const page = await openPage('#goals');
  assert.deepEqual([root(page).hidden, page.$('board').hidden, page.location.hash, page.$('open-stats').getAttribute('aria-current')], [false, true, '#stats', 'page']);
  assert.deepEqual(goalsReads(page).map((request) => request.path), ['api/goals']);
  assert.match(body(page).textContent, /Reading weekly delivery records…/);
  assert.deepEqual(['goals', 'open-goals', 'goals-view'].map((id) => page.document.getElementById(id)), [null, null, null]);
  assert.equal(page.$('page-select').querySelectorAll('option').some((option) => option.getAttribute('value') === 'goals'), false);
  const board = await openPage('#board');
  const pushed = board.pushed.length;
  board.location.hash = '#goals';
  board.window.dispatch('hashchange');
  await board.flush();
  assert.deepEqual([root(board).hidden, board.location.hash, board.pushed.length, board.document.activeElement], [false, '#stats', pushed, heading(board)]);

  assert.equal(page.document.activeElement, heading(page));
  goalsReads(page)[0]!.respond(200, payload());
  await page.flush();
  assert.deepEqual([page.document.activeElement, heading(page).getAttribute('tabindex'), heading(page).textContent], [heading(page), '-1', 'Stats']);
  // The choice of a workspace is the bar's alone.
  assert.deepEqual(root(page).querySelectorAll('select'), []);
  await pick(page, 'web');
  await pick(page, 'app');
  const reads = goalsReads(page);
  assert.deepEqual(reads.map((request) => request.path), ['api/goals', 'api/goals?workspace=web', 'api/goals?workspace=app']);
  // The newer answer first, then the older one: the older is ignored.
  reads[2]!.respond(200, payload({ workspace: 'app', weeks: [], overview: overview({}) }));
  await page.flush();
  reads[1]!.respond(200, payload({ workspace: 'web' }));
  await page.flush();
  assert.match(body(page).textContent, /No recorded landings in app yet: the charts fill in once a ticket lands\./);
  buttonOf(page, 'Refresh').click();
  await page.flush();
  assert.equal(goalsReads(page).at(-1)!.path, 'api/goals?workspace=app');
});

// This week: 44 factory and 2 product landings; last week 41 factory ones, 30 of them up to the same time.
const HEADLINE = overview({
  '2026-11-09': {
    factory: group(44, 1.2, 1.7), product: group(2, 1, 6.9), actions: { say: 24, settle: 15, accept: 26, quick_fix: 0 }, actions_user: 3, actions_chat: 60, actions_partial: 3, actions_per_task: 65 / 46,
    claude_usd: series({ sum: 895, points: 150, tasks: 29, per_point: 895 / 150, covered: 29 / 46, unpointed: 17 }),
  },
  '2026-11-02': { factory: group(41, 2, 2.7), actions: { say: 27, settle: 0, accept: 0, quick_fix: 0 }, actions_per_task: 27 / 41, claude_usd: series({ sum: 15, points: 3, tasks: 1, per_point: 5, covered: 1 / 41 }) },
  '2026-10-26': { factory: group(10, null, 3) },
  '2026-10-19': { factory: group(20, 0.5, 2) },
  '2026-09-21': { factory: group(5, 1, 1), product: group(1, 4, 40) },
}, '2026-11-09', { completed: 30, actions_per_task: 0.5, cost_per_point: 4.8, factory_median_start_to_landed_h: 9 });
const CURRENT = 'This week so far';
// The cell "Claude USD" of this week.
const costCell = (page: Page): string => rowsOf(sectionOf(page, 'Weekly delivery').querySelector('table')!)[0]![5]!;

test('goals client: the four weekly tiles, this week beside the last one up to the same time and not beside the whole of it, in both periods; what they are made of stands in the weekly details: landings by group, the actions with their partial counts, the subtotal, tickets and points of the cost with the note of the first week, the median to Review', async () => {
  const weeks = [week('2026-11-09', [ticket('T-1')], { claude_usd: HEADLINE.weeks[0]!.claude_usd }), EARLY];
  const page = await openGoals(payload({ weeks, overview: HEADLINE }));
  const shown = [
    'Landed tickets46this week · 30 last week by now', 'Actions per landed ticket1.41this week · 0.50 last week', 'Cost per point$5.97this week · $4.80 last week', 'From Start to landing1.7 hthis week · 9.0 h last week',
  ];
  assert.deepEqual(tiles(page), shown);
  const details = [
    'Landed tickets. 44 in software-factory, 2 in other workspaces.',
    'Actions per landed ticket. 65 in all: 3 yours, 60 the coordinator\'s, 2 not recorded; 24 messages, 15 settled, 26 accepts; 3 of 46 tickets with partial counts.',
    'From Start to landing. The median of the tickets in software-factory; to Review 1.2 h.',
  ];
  assert.deepEqual(listOf(page, CURRENT), details);
  assert.match(costCell(page), /^\$5\.97 \/ pt.*\$895 for 29 tickets with 150 points; the first week with points$/);
  await period(page, 12);
  assert.deepEqual([tiles(page), listOf(page, CURRENT)], [shown, details]);
  // The note goes with the first week; another week's cell has no subtotal.
  const again = await openGoals(payload({ weeks, overview: { ...HEADLINE, first_pointed_week: '2026-11-02' } }));
  assert.match(costCell(again), /\$895 for 29 tickets with 150 points$/);
  assert.doesNotMatch(rowsOf(sectionOf(again, 'Weekly delivery').querySelector('table')!)[1]![5]!, / for /);
});

test('goals client: a tile without its measure shows a dash and the weekly details say what would supply it; a comparison that is not known is a dash alone, also when a ticket landed later in that week; a measured zero shows as zero', async () => {
  // Nothing landed this week, but in the last one.
  const before = structuredClone(HEADLINE);
  before.weeks[0] = overviewWeek('2026-11-09');
  const idle = await openGoals(payload({ overview: before }));
  assert.deepEqual(tiles(idle), ['Landed tickets0this week · 30 last week by now', 'Actions per landed ticket–this week · 0.50 last week', 'Cost per point–this week · $4.80 last week', 'From Start to landing–this week · 9.0 h last week']);
  assert.deepEqual(listOf(idle, CURRENT), [
    'Landed tickets. 0 in software-factory, 0 in other workspaces.',
    'Actions per landed ticket. No ticket has landed this week so far: the first one supplies this.',
    'Cost per point. No ticket has landed this week so far: the first one with points and a recorded cost supplies this.',
    'From Start to landing. No ticket has landed in software-factory this week so far: the first one supplies this.',
  ]);
  // A ticket of another workspace alone, without points: zero actions are measured, the rest says what it needs.
  const zero = await openGoals(payload({
    weeks: [week('2026-11-09', [ticket('A-1')], { pointed: 0, claude_usd: series({ covered: 0, unpointed: 1 }) })],
    overview: overview({ '2026-11-09': { product: group(1, null, null), actions_per_task: 0 } }, null, { completed: 1, actions_per_task: 0, cost_per_point: 0, factory_median_start_to_landed_h: 0 }),
  }));
  assert.deepEqual(tiles(zero), ['Landed tickets1this week · 1 last week by now', 'Actions per landed ticket0.00this week · 0.00 last week', 'Cost per point–this week · $0.00 last week', 'From Start to landing–this week · 0.0 h last week']);
  assert.deepEqual(listOf(zero, CURRENT)!.slice(1), [
    'Actions per landed ticket. 0 in all: 0 yours, 0 the coordinator\'s; 0 messages, 0 settled, 0 accepts.',
    'Cost per point. No ticket that landed this week so far has points: points in its plan at Start supply this.',
    'From Start to landing. No ticket has landed in software-factory this week so far: the first one supplies this.',
  ]);
  // Points without a cost, a factory ticket without a valid time.
  const bare = await openGoals(payload({ weeks: [week('2026-11-09', [ticket('A-1')], { claude_usd: series({ covered: 0, unknown: 1 }) })], overview: overview({ '2026-11-09': { factory: group(1), actions_per_task: 1 } }) }));
  assert.deepEqual(tiles(bare).slice(2), ['Cost per point–this week · – last week', 'From Start to landing–this week · – last week']);
  assert.deepEqual(listOf(bare, CURRENT)!.slice(2), [
    'Cost per point. No ticket with points that landed this week so far has a recorded cost: the usage of its runs supplies this.',
    'From Start to landing. No ticket that landed in software-factory this week so far has a valid time from its first Start: one that has supplies this.',
  ]);
  assert.doesNotMatch(costCell(bare), / for /);
  // Everything of this week is known, a cost of zero too. Last week had two landings on its Friday, after this
  // time of its Thursday.
  const measured = (tasks: number) => ({ actions: { ...NO_ACTIONS, say: tasks }, claude_usd: series({ sum: 0, points: 3 * tasks, tasks, per_point: 0, covered: 1 }) });
  const once = { claude_usd: measure(0, 1, 0), actions: { ...NO_ACTIONS, say: 1 }, actions_partial: false };
  const friday = {
    ...once, first_write: '2026-11-05T07:00:00.000Z', first_start: '2026-11-05T08:00:00.000Z', first_ready: '2026-11-06T07:00:00.000Z', landed_at: '2026-11-06T08:30:00.000Z',
    merged_at: '2026-11-06T09:29:59.5+01:00', to_merge_s: 91_800, to_ready_s: 86_400, plan_approval_count: 0, plan_approval_times: [],
  };
  const late = { ...measured(2), to_merge: interval({ sum: 183_600, points: 6, tasks: 2, per_point: 30_600, covered: 1 }), to_ready: interval({ sum: 172_800, points: 6, tasks: 2, per_point: 28_800, covered: 1 }) };
  const monday = { ...once, first_start: '2026-11-09T08:00:00.000Z', first_ready: '2026-11-09T08:00:00.000Z', landed_at: '2026-11-09T08:00:00.000Z', merged_at: '2026-11-09T08:00:00Z' };
  const free = await openGoals(payload({
    weeks: [week('2026-11-09', [ticket('A-1', monday)], measured(1)), week('2026-11-02', [ticket('A-5', friday), ticket('A-6', friday)], { ...late, actions_partial: 0 })],
    overview: overview({ '2026-11-09': { factory: group(1, 0, 0), actions_per_task: 1, ...measured(1) }, '2026-11-02': { factory: group(2, 23, 24.5), actions_per_task: 1, ...late } }),
  }));
  assert.deepEqual(tiles(free), ['Landed tickets1this week · 0 last week by now', 'Actions per landed ticket1.00this week · – last week', 'Cost per point$0.00this week · – last week', 'From Start to landing0.0 hthis week · – last week']);
  assert.match(costCell(free), /\$0\.00 for 1 ticket with 3 points$/);
  assert.doesNotMatch(tables(free).textContent, /supplies this|supply this/);
  assert.deepEqual(rowsOf(sectionOf(free, 'Weekly delivery').querySelector('table')!)[1]![1], '2Show 2 tickets');
});

test('goals client: who sent the actions: yours and the coordinator\'s are named also with 0, what is not recorded and the quick fixes only above 0, in the chart\'s title, the tile\'s line, the week\'s row and a ticket; the legend keeps its three entries', async () => {
  const day = '2026-11-09';
  const open = async (actions: Record<string, number>, user: number, chat: number) => {
    const numbers = { actions: { ...NO_ACTIONS, ...actions }, actions_user: user, actions_chat: chat };
    const page = await openGoals(payload({
      weeks: [week(day, [ticket('A-1', { ...numbers, actions_partial: false })], { ...numbers, actions_partial: 0 })],
      overview: overview({ [day]: { product: group(1), ...numbers, actions_per_task: Object.values(actions).reduce((sum, count) => sum + count, 0) } }),
    }));
    await openTables(page);
    const box = chart(page, 'actions')!;
    const said = {
      title: tips(box).at(-1), line: listOf(page, CURRENT)![1], row: rowsOf(sectionOf(page, 'Weekly delivery').querySelector('table')!)[0]!.slice(8, 10),
      parts: box.querySelectorAll('path').map((path) => path.getAttribute('class')), legend: box.querySelectorAll('.st-key').map((key) => key.textContent),
    };
    buttonOf(page, 'Show 1 ticket').click();
    const panel = root(page).querySelector('.gl-panel')!;
    const values = panel.querySelectorAll('dd').map((node) => node.textContent);
    const fields = panel.querySelectorAll('dt').flatMap((node, index) => (/^(Say|Yours) \//.test(node.textContent) ? [[node.textContent, values[index]!]] : []));
    return { ...said, fields, page };
  };
  const said = async (...week: Parameters<typeof open>) => {
    const { page: _page, ...words } = await open(...week);
    return words;
  };
  const legend = ['The coordinator\'s', 'Yours', 'Not recorded'];
  const fields = (kinds: string, senders: string): string[][] => [['Say / Settle / Accept', kinds], ['Yours / Coordinator\'s', senders]];
  // Every action has a sender.
  assert.deepEqual(await said({ say: 1 }, 0, 1), {
    title: 'Week of 9 Nov: 1.00 per landed ticket · 1 actions: 0 yours, 1 the coordinator\'s · 1 messages, 0 settled, 0 accepts',
    line: 'Actions per landed ticket. 1 in all: 0 yours, 1 the coordinator\'s; 1 messages, 0 settled, 0 accepts.',
    row: ['1 / 0 / 0', '0 / 1'], parts: ['gl-by-chat'], legend, fields: fields('1 / 0 / 0', '0 / 1'),
  });
  // The same week with two quick fixes, and with one.
  assert.deepEqual(await said({ say: 1, quick_fix: 2 }, 0, 1), {
    title: 'Week of 9 Nov: 3.00 per landed ticket · 3 actions: 0 yours, 1 the coordinator\'s, 2 not recorded · 1 messages, 0 settled, 0 accepts, 2 quick fixes',
    line: 'Actions per landed ticket. 3 in all: 0 yours, 1 the coordinator\'s, 2 not recorded; 1 messages, 0 settled, 0 accepts, 2 quick fixes.',
    row: ['1 / 0 / 0 · 2 quick fixes', '0 / 1 · 2 not recorded'], parts: ['gl-by-chat', 'gl-by-unrecorded'], legend, fields: fields('1 / 0 / 0 · 2 quick fixes', '0 / 1 · 2 not recorded'),
  });
  const one = await open({ accept: 2, quick_fix: 1 }, 2, 0);
  assert.deepEqual([one.row, one.parts], [['0 / 0 / 2 · 1 quick fix', '2 / 0 · 1 not recorded'], ['gl-by-user', 'gl-by-unrecorded']]);
  // A part too small for its share still shows, and the bar ends at the week's value, here the top of the axis.
  const small = await open({ say: 2000 }, 1, 1998);
  assert.deepEqual([small.parts, edges(chart(small.page, 'actions')!.querySelectorAll('path'))], [['gl-by-chat', 'gl-by-user', 'gl-by-unrecorded'], [[196, 32], [30, 29], [27, 26]]]);
});

test('goals client: the bar of a small week ends at its value in one, two and three parts beside a much larger week, and every part of it shows', async () => {
  const sent = (say: number, user: number, chat: number, tickets: number) => ({ product: group(tickets), actions: { ...NO_ACTIONS, say }, actions_user: user, actions_chat: chat, actions_per_task: say / tickets });
  const page = await openGoals(payload({ overview: overview({
    '2026-11-09': sent(300, 0, 300, 30), '2026-11-02': sent(3, 1, 1, 30), '2026-10-26': sent(9, 0, 9, 30), '2026-10-19': sent(3, 1, 2, 30), '2026-10-12': sent(100, 1, 98, 250), '2026-10-05': sent(1, 0, 1, 50),
  }) }));
  const drawn = chart(page, 'actions')!.querySelectorAll('g').map((one) => edges(one.querySelectorAll('path')));
  // The axis goes to 10 and is 170 high, so 0.02 per landed ticket is 0.3, 0.10 is 1.7, 0.30 is 5.1 and 0.40 is 6.8.
  assert.deepEqual(drawn.map((parts) => [parts.length, parts.at(-1)?.[1]]), [[1, 195.7],[3, 189.2], [2, 194.3], [1, 190.9], [3, 194.3], [1, 26]]);
  // Three equal parts stay equal but for the gaps.
  assert.deepEqual(drawn[4], [[196, 195.4], [195.2, 194.9], [194.7, 194.3]]);
  for (const parts of drawn) {
    parts.forEach(([bottom, top], place) => assert.ok(bottom! > top! && bottom! <= (parts[place - 1]?.[1] ?? 196), `${JSON.stringify(parts)}: each part shows, above the one below it`));
  }
});

test('goals client: three charts for every selection,the median hours in a plot for each group; a group without a landing says so in words', async () => {
  const productOnly = overview({ '2026-11-09': { product: group(2, 1, 6.9), actions_per_task: 1 }, '2026-11-02': { product: group(1, 2, 30), actions_per_task: 0 } });
  for (const workspace of ['app', null]) {
    const page = await openGoals(payload({ workspace, overview: productOnly }));
    assert.equal(tiles(page).length, 4);
    assert.deepEqual(body(page).querySelectorAll('.gl-chart').map((box) => box.dataset.chart), ['landed', 'actions', 'time']);
    assert.deepEqual(chart(page, 'time')!.querySelectorAll('h5').map((node) => node.textContent), ['software-factory', 'Other workspaces']);
    assert.match(plot(page, 'product').textContent, /They wait for your review and merge, so they land later\./);
    assert.match(plot(page, 'factory').textContent, /No ticket landed in software-factory in these weeks with a valid time from its first Start\./);
    assert.deepEqual([plot(page, 'factory').querySelector('svg'), plot(page, 'product').querySelector('svg') === null], [null, false]);
  }
});

test('goals client: the charts oldest first with weekly tooltips: software-factory beneath the other workspaces with only the latest total labelled, actions as bars, each group\'s lines with gaps and their latest values; 12 weeks without a new read', async () => {
  const page = await openGoals(payload({ overview: HEADLINE }));
  const landed = chart(page, 'landed')!;
  assert.deepEqual([...body(page).querySelectorAll('.gl-chart h4').map((node) => node.textContent), landed.querySelector('.st-legend')!.textContent], ['Landed tickets per week', 'Actions per landed ticket', 'Median hours from Start', 'software-factoryOther workspaces']);
  assert.deepEqual(tips(landed), [['5 Oct', 0, 0], ['12 Oct', 0, 0], ['19 Oct', 20, 0], ['26 Oct', 10, 0], ['2 Nov', 41, 0], ['9 Nov', 44, 2]]
    .map(([day, own, other]) => `Week of ${day}: ${Number(own) + Number(other)} landed, ${own} in software-factory, ${other} in other workspaces`));
  assert.deepEqual(labels(landed), ['46']);
  // The latest week: software-factory first (beneath), then the others on top; earlier weeks software-factory alone.
  const groups = landed.querySelectorAll('g');
  assert.deepEqual(groups.at(-1)!.querySelectorAll('path').map((path) => path.getAttribute('class')), ['gl-factory', 'gl-product']);
  assert.deepEqual(groups[2]!.querySelectorAll('path').map((path) => path.getAttribute('class')), ['gl-factory']);
  assert.deepEqual(groups[0]!.querySelectorAll('path'), []);

  const actions = chart(page, 'actions')!;
  assert.deepEqual(tips(actions).slice(-2), [
    'Week of 2 Nov: 0.66 per landed ticket · 27 actions: 0 yours, 0 the coordinator\'s, 27 not recorded · 27 messages, 0 settled, 0 accepts',
    'Week of 9 Nov: 1.41 per landed ticket · 65 actions: 3 yours, 60 the coordinator\'s, 2 not recorded · 24 messages, 15 settled, 26 accepts · 3 tickets with partial counts',
  ]);
  assert.equal(tips(actions)[0], 'Week of 5 Oct: no ticket landed');
  // Last week no action has a sender: one part. This week has three: the coordinator's at the bottom, a
  // gap of two between the parts, and the last one ends at the week's 1.41 of an axis that goes to 1.5.
  const [lastWeek, thisWeek] = actions.querySelectorAll('g').slice(-2).map((one) => one.querySelectorAll('path')) as [FakeElement[], FakeElement[]];
  const classes = (paths: FakeElement[]): Array<string | null> => paths.map((path) => path.getAttribute('class'));
  assert.deepEqual([classes(lastWeek), classes(thisWeek), labels(actions)], [['gl-by-unrecorded'], ['gl-by-chat', 'gl-by-user', 'gl-by-unrecorded'], ['1.41']]);
  assert.deepEqual(edges(thisWeek), [[196, 48.2], [46.2, 40.8], [38.8, 35.9]]);
  assert.deepEqual(actions.querySelectorAll('.st-key').map((key) => [(key.children as FakeElement[])[0]!.className, key.textContent]), [
    ['gl-swatch gl-by-chat', 'The coordinator\'s'], ['gl-swatch gl-by-user', 'Yours'], ['gl-swatch gl-by-unrecorded', 'Not recorded'],
  ]);
  assert.equal(actions.querySelector('.gl-lede')!.textContent, 'Messages, settled findings and accepts. 3 tickets of these weeks have partial counts: actions before they were recorded one by one.');

  // The factory: to landed measured in four of the six weeks, with a gap at 26 Oct for readiness.
  const factory = plot(page, 'factory');
  const lines = factory.querySelectorAll('path');
  assert.deepEqual(lines.map((path) => path.getAttribute('class')), ['gl-line gl-factory gl-landed', 'gl-line gl-factory gl-ready']);
  assert.equal((lines[0]!.getAttribute('d')!.match(/M/g) ?? []).length, 1);
  assert.equal((lines[1]!.getAttribute('d')!.match(/M/g) ?? []).length, 2);
  assert.equal(factory.querySelectorAll('circle').length, 4 + 3);
  assert.deepEqual([labels(factory), factory.querySelector('.st-legend')!.textContent], [['1.7 h to landed', '1.2 h to Review'], 'to landedto Review']);
  assert.equal(tips(factory)[3], 'Week of 26 Oct: 10 tickets in software-factory · median 3.0 h to landed, unknown to Review');
  assert.deepEqual(tips(plot(page, 'product')).slice(-2), ['Week of 2 Nov: no ticket landed in other workspaces', 'Week of 9 Nov: 2 tickets in other workspaces · median 6.9 h to landed, 1.0 h to Review']);
  assert.deepEqual(labels(plot(page, 'product')), ['6.9 h to landed', '1.0 h to Review']);
  const dates = (box: FakeElement): string[] => box.querySelectorAll('text').filter((text) => (text.getAttribute('class') ?? '').includes('gl-date')).map((text) => text.textContent);
  assert.deepEqual(dates(landed), ['5 Oct', '12 Oct', '19 Oct', '26 Oct', '2 Nov', '9 Nov']);

  // Twelve weeks: drawn from the same payload, no new read; every week has its mark, every second one its date.
  await period(page, 12);
  assert.equal(goalsReads(page).length, 1);
  assert.deepEqual([find(page, 'weeks-6').getAttribute('aria-pressed'), find(page, 'weeks-12').getAttribute('aria-pressed')], ['false', 'true']);
  assert.equal(root(page).querySelector('.st-dates')!.textContent, '24 Aug to 12 Nov 2026 · weekly delivery read at 14:05');
  assert.equal(tips(chart(page, 'landed')!).length, 12);
  assert.equal(tips(chart(page, 'landed')!)[0], 'Week of 24 Aug: 0 landed, 0 in software-factory, 0 in other workspaces');
  assert.deepEqual(dates(chart(page, 'landed')!), ['31 Aug', '14 Sep', '28 Sep', '12 Oct', '26 Oct', '9 Nov']);
  assert.deepEqual(labels(plot(page, 'product')), ['6.9 h to landed', '1.0 h to Review']);
  assert.equal(plot(page, 'product').querySelectorAll('circle').length, 4);
  // No element of the page has a style attribute (the CSP has no unsafe-inline).
  assert.deepEqual(root(page).querySelectorAll('[style]'), []);
});

// Two weeks with landings: 2026-11-09 with T-1 (no first write) and T-2 (estimated, no points,
// never ready); 2026-11-02 with T-3 (measured, 3 points, a measured zero USD).
type Parts = 'later' | 'earlier' | 'late' | 'early' | 't2' | 't3';
function measuredPayload(extra: Partial<Record<Parts, Record<string, unknown>>> = {}, rest: Record<string, unknown> = {}) {
  const t1 = ticket('T-1', { first_write: null, to_merge_s: null, to_ready_s: null });
  const t2 = ticket('T-2', { points: null, first_write_estimated: true, to_merge_s: 3600, first_ready: null, to_ready_s: null, ...extra.t2 });
  const t3 = ticket('T-3', { to_merge_s: 7200, to_ready_s: 7200, ...extra.t3 });
  return payload({
    weeks: [
      week('2026-11-09', [t1, t2], { pointed: 1, codex_tokens: series({ covered: 0 }), human_mr_findings: { findings: 0, covered: 1, pending: 1, gaps: 0 }, recorded_linked_bugs: { known: 1, merge_time_known: 2, link_gaps: 0, maturity: 'immature' }, ...extra.late }),
      week('2026-11-02', [t3], { codex_tokens: series({ covered: 0 }), human_mr_findings: { findings: 0, covered: 0, pending: 0, gaps: 0 }, recorded_linked_bugs: { known: 0, merge_time_known: 1, link_gaps: 0, maturity: 'mature' }, ...extra.early }),
    ],
    overview: overview({
      '2026-11-09': { product: group(2), actions_per_task: 1, to_merge: interval({ unpointed: 1, estimated: 1, unknown: 1, covered: 0 }), to_ready: interval({ unknown: 2, covered: 0 }), claude_usd: series({ covered: 0, unknown: 2 }), ...extra.later },
      '2026-11-02': {
        product: group(1), actions_per_task: 1, to_merge: interval({ sum: 7200, points: 3, tasks: 1, per_point: 2400, covered: 1 }), to_ready: interval({ sum: 7200, points: 3, tasks: 1, per_point: 2400, covered: 1 }),
        claude_usd: series({ sum: 0, points: 3, tasks: 1, per_point: 0, covered: 1 }), ...extra.earlier,
      },
    }, '2026-11-02'),
    ...rest,
  });
}

const NO_WRITE = '1 ticket without a recorded first plan write or a stored plan check (the factory records a write of the plan; a plan check stands in for an older one)';

test('goals client: measured over the weeks shown: unpointed usable and estimated durations, a measured zero cost per point with Codex in tokens, findings of human reviews measured zero, linked bugs of the mature weeks with the open ones\' partial count', async () => {
  const page = await openGoals(measuredPayload());
  assert.deepEqual(listOf(page, 'Measured over these weeks'), [
    `Time from the first plan to landing. 40m per point over 1 ticket with points; 2 usable durations, 1 estimated from the first plan check; ${NO_WRITE}.`,
    `Time from the first plan to ready. 40m per point over 1 ticket with points; 1 usable duration; ${NO_WRITE}; 1 ticket never ready.`,
    'Claude cost per story point. $0.00 over 1 ticket with 3 points; 2 unknown measurements; Codex tokens not measured for a ticket with points yet.',
    'Findings from human reviews. 0 on 1 of 3 merged tickets; 1 pending (recorded once the merge request is merged and archived).',
    'Recorded linked bugs. 0 in 1 week whose 30-day windows have closed; 1 week whose 30-day bug window is still open; 1 known so far in those weeks.',
  ]);
  assert.deepEqual(listOf(page, 'Not measured yet'), ['Budget calibration. Choose a workspace in the top bar: thresholds are computed for one workspace at a time.']);
  // An unpointed duration alone is usable: measured, with no time per point yet.
  const unpointed = await openGoals(measuredPayload({ earlier: { to_merge: interval({ unpointed: 1, estimated: 1, covered: 0 }) } }));
  assert.match(listOf(unpointed, 'Measured over these weeks')![0]!, /^Time from the first plan to landing\. no ticket with points has one yet; 2 usable durations, 2 estimated from the first plan check;/);
  // Points recorded only from 2026-11-09: the earlier week's cost per point is not measured.
  const before = await openGoals(measuredPayload({}, { overview: { ...measuredPayload().overview, first_pointed_week: '2026-11-09' } }));
  assert.ok(listOf(before, 'Not measured yet')!.includes('Cost per story point before 9 Nov. Points are recorded from this week; 2 of 3 tickets in these weeks have them.'));
});

test('goals client: not measured yet with what is missing and how to get it: no usable first-plan duration, no points or no usage, no covered review, no mature week; budget calibration sparse or usable for the chosen workspace', async () => {
  const none = interval({ unknown: 1, covered: 0 });
  // T-2's and T-3's ends come before their first writes (runs backwards); T-2 was never ready.
  const missing = await openGoals(measuredPayload({
    t2: { to_merge_s: null }, t3: { to_merge_s: null, to_ready_s: null },
    later: { to_merge: none, to_ready: none, claude_usd: series({ covered: 0, unknown: 2 }) },
    earlier: { to_merge: none, to_ready: none, claude_usd: series({ covered: 0, unknown: 1 }) },
    late: { pointed: 0, human_mr_findings: { findings: 0, covered: 0, pending: 1, gaps: 1 }, recorded_linked_bugs: { known: 2, merge_time_known: 1, link_gaps: 1, maturity: 'unknown' } },
    early: { pointed: 0, recorded_linked_bugs: { known: 0, merge_time_known: 1, link_gaps: 0, maturity: 'immature' } },
  }));
  assert.equal(listOf(missing, 'Measured over these weeks'), undefined);
  assert.deepEqual(listOf(missing, 'Not measured yet'), [
    `Time from the first plan to landing. No ticket of these weeks has a usable duration: ${NO_WRITE}; 2 tickets whose first write comes after its end.`,
    `Time from the first plan to ready. No ticket of these weeks has a usable duration: ${NO_WRITE}; 1 ticket never ready; 1 ticket whose first write comes after its end.`,
    'Cost per story point. No ticket of these weeks has points: a job freezes the points of its plan when it starts.',
    'Budget calibration. Choose a workspace in the top bar: thresholds are computed for one workspace at a time.',
    'Findings from human reviews. No merged ticket of these weeks has its review threads recorded yet: 1 pending (recorded once the merge request is merged and archived); 1 without a readable record.',
    'Recorded linked bugs. A week counts once every ticket has a host merge time, readable links and a closed 30-day window: 1 ticket without a host merge time; 1 links file that could not be read; 1 week whose 30-day bug window is still open; 2 known so far in those weeks.',
  ]);
  // Points without usage.
  const unused = await openGoals(measuredPayload({ earlier: { claude_usd: series({ covered: 0, unknown: 1 }) } }));
  assert.ok(listOf(unused, 'Not measured yet')!.includes('Cost per story point. No ticket with points has recorded Claude usage: the SDK reports the cost of each run.'));

  // The chosen workspace's calibration: a usable cohort measured, its zero median kept in the table.
  const usable = await openGoals(measuredPayload());
  const pickApp = async (page: Page, data: unknown): Promise<void> => {
    await pick(page, 'app');
    goalsReads(page).at(-1)!.respond(200, data);
    await page.flush();
  };
  await pickApp(usable, measuredPayload({}, { workspace: 'app', budget_calibration: calibration('app') }));
  // It stands under its own window in both periods, never among the measures of the shown weeks.
  for (const weeks of [6, 12] as const) {
    await period(usable, weeks);
    assert.deepEqual(listOf(usable, 'Measured over the landings of the last 90 days (UTC)'), ['Budget calibration. 3 pt Claude: median $1.13, warning $2.25, stop $3.38 (5 of 6 runs measured); 8 pt Codex: median 1.3M tokens, warning 2.5M tokens, warning only (5 of 5 runs measured).']);
    assert.equal(listOf(usable, 'Measured over these weeks')!.some((item) => item.startsWith('Budget calibration')), false);
  }
  // Sparse: no cohort with enough measured runs.
  const sparse = await openGoals(measuredPayload());
  await pickApp(sparse, measuredPayload({}, { workspace: 'app', budget_calibration: calibration('app', {}, false) }));
  assert.ok(listOf(sparse, 'Not measured yet')!.includes('Budget calibration. It needs 5 measured runs of one point size and provider landed in its own window, the last 90 days (UTC); the most so far is 5 (3 pt Codex); 1 cohort with a zero median.'));
  assert.equal(listOf(sparse, 'Measured over the landings of the last 90 days (UTC)'), undefined);
});

test('goals client: the tables, closed at first, of the Mondays shown newest first joined by week: an empty Monday says so, nothing unavailable; no table by engine; open across a period change', async () => {
  const page = await openGoals();
  assert.equal(tables(page).open, false);
  assert.equal(tables(page).querySelector('summary')!.textContent, 'All the numbers as tables');
  await openTables(page);
  const weekly = sectionOf(page, 'Weekly delivery');
  assert.match(weekly.textContent, /Weeks start on Monday, local time/);
  assert.match(weekly.textContent, /Claude USD is the SDK's API-equivalent cost; Codex usage is in tokens\./);
  assert.match(weekly.textContent, /Elapsed time runs from the first recorded plan write before the first Start \(writes outside the factory included\); without one, from the start of the first stored plan check, counted as estimated\./);
  const table = weekly.querySelector('table')!;
  assert.deepEqual(table.querySelectorAll('thead th').map((th) => th.textContent), [
    'Week', 'Tickets', 'Points', 'Write → landing', 'Write → ready', 'Claude USD', 'Claude tokens', 'Codex tokens', 'Say / Settle / Accept', 'Yours / Coordinator\'s', 'Findings at Accept',
    'Implementer answers', 'Coordinator answers', 'Plan approvals', 'Findings of human MR reviews', 'Recorded linked bugs',
  ]);
  const rows = rowsOf(table);
  // The six Mondays: 2026-11-09 without tickets and four before the payload's first week.
  const none = 'No tickets landed';
  assert.deepEqual(rows.map((cells) => cells.slice(0, 2)), [['2026-11-09', none], ['2026-11-02', '2Show 2 tickets'], ['2026-10-26', none], ['2026-10-19', none], ['2026-10-12', none], ['2026-10-05', none]]);
  assert.equal(rows[0]!.length, 2);
  assert.equal((table.querySelectorAll('tbody > tr')[0]!.children as FakeElement[])[1]!.getAttribute('colspan'), '15');
  assert.deepEqual(rows[1]!.slice(2), [
    '6 (2 of 2 pointed)', '16.5h / pt3 pt · 100% covered', '0 pt · 0% covered · 1 unknown',
    '$1.50 / pt3 pt · 50% covered · 1 partial · 1 unknown · 1 without points', '500k / pt3 pt · 100% covered', '0 pt · 0% covered · 1 unknown',
    '2 / 1 / 11 with partial counts', '1 / 2 · 1 not recorded', '2 (partial, 1 unknown)',
    '2 · mean 45m30m / pt3 pt · 50% covered', '1 · mean unavailable0 pt · 0% covered · 1 unknown', '2',
    '3 known · 1/2 covered · 0 pending · 1 gaps', '1 known · 1/2 merge times known · 0 link gaps · immature',
  ]);

  assert.deepEqual(tables(page).querySelectorAll('.st-numbers-body section > h3').map((node) => node.textContent), ['Weekly delivery', 'Coverage', 'Budget calibration']);
  assert.doesNotMatch(tables(page).textContent, /engine/i);

  // Twelve weeks: the tables stay open and follow the period.
  await period(page, 12);
  assert.equal(tables(page).open, true);
  assert.equal(rowsOf(sectionOf(page, 'Weekly delivery').querySelector('table')!).length, 12);
});

test('goals client: the estimated first writes: a positive count in each interval\'s cell, none for zero; the usage series\' partial and unknown counts', async () => {
  const estimated = ticket('A-1', { first_write_estimated: true, to_ready_s: null });
  const recorded = ticket('A-3', { first_write_estimated: false });
  const intervals = {
    to_merge: interval({ sum: 356400, points: 6, tasks: 2, per_point: 59400, covered: 1, estimated: 3 }),
    to_ready: interval({ sum: 86400, points: 3, tasks: 1, per_point: 28800, covered: 0.5, unknown: 1, estimated: 0 }),
    claude_tokens: series({ sum: 12_000, points: 3, tasks: 1, per_point: 4_000, covered: 0.5, partial: 1, unknown: 4 }),
  };
  const day = '2026-11-09';
  const page = await openGoals(payload({
    weeks: [week(day, [estimated, recorded], intervals)],
    overview: overview({ [day]: { product: group(2), actions_per_task: 2 } }),
  }));
  await openTables(page);
  const [row] = rowsOf(sectionOf(page, 'Weekly delivery').querySelector('table')!);
  assert.deepEqual(row!.slice(3, 5), ['16.5h / pt6 pt · 100% covered · 3 estimated', '8.0h / pt3 pt · 50% covered · 1 unknown']);
  assert.equal(row![6], '4k / pt3 pt · 50% covered · 1 partial · 4 unknown');
  // No ticket with points among the usable ones: the count of the estimates stands without a value per point.
  const bare = await openGoals(payload({
    weeks: [week(day, [ticket('A-4', { points: null, first_write_estimated: true, to_ready_s: null })], {
      to_merge: interval({ covered: 0, unpointed: 1, estimated: 1 }), to_ready: interval({ covered: 0, unknown: 1, estimated: 0 }),
    })],
    overview: overview({ [day]: { product: group(1), actions_per_task: 2 } }),
  }));
  assert.deepEqual(rowsOf(sectionOf(bare, 'Weekly delivery').querySelector('table')!)[0]!.slice(3, 5), ['0 pt · 0% covered · 1 estimated · 1 without points', '0 pt · 0% covered · 1 unknown']);
});

test('goals client: "Show N tickets" opens a labelled side panel of the week\'s tickets with their fields as labelled values (estimated first write, host merge time verbatim); Close and Escape restore the toggle\'s focus; a second Escape goes back to the board', async () => {
  const page = await openGoals(payload({ weeks: [week('2026-11-09', []), { ...EARLY, tickets: [ticket('A-1', { first_write_estimated: true, claude_usd: measure(0, 2, 0) }), A2] }] }));
  await openTables(page);
  assert.equal(root(page).querySelector('.gl-panel'), null);
  const toggle = root(page).querySelectorAll('button').find((node) => node.textContent === 'Show 2 tickets')!;
  assert.equal(toggle.getAttribute('aria-haspopup'), 'dialog');
  toggle.click();
  await page.flush();
  const panel = root(page).querySelector('.gl-panel')!;
  assert.deepEqual([panel.tagName, panel.getAttribute('role'), panel.getAttribute('aria-labelledby')], ['ASIDE', 'dialog', 'gl-panel-title']);
  assert.equal(panel.querySelector('h3')!.id, 'gl-panel-title');
  assert.equal(panel.querySelector('h3')!.textContent, '2 tickets landed in the week of 2 Nov 2026');
  assert.equal(page.document.activeElement?.textContent, 'Close');
  const items = panel.querySelectorAll('article');
  assert.deepEqual(items.map((item) => item.querySelector('h4')!.textContent), ['app/A-1', 'app/A-2']);
  const fields = (item: FakeElement): Array<[string, string]> => {
    const terms = item.querySelectorAll('dt').map((node) => node.textContent);
    const values = item.querySelectorAll('dd').map((node) => node.textContent);
    return terms.map((term, index) => [term, values[index]!]);
  };
  assert.deepEqual(fields(items[0]!), [
    ['Points', '3'], ['Runs', '2'], ['First plan write', '2026-11-02 09:00 (estimated: first plan check)'], ['First Start', '2026-11-02 10:00'], ['First ready', '2026-11-03 09:00'],
    ['Observed landing', '2026-11-04 10:30 (merge request)'], ['Exact host merge time', '2026-11-04T09:29:59.5+01:00'], ['Write → ready', '1.0d'], ['Write → landing', '2.1d'],
    ['Claude USD', '$0.00'], ['Claude tokens', '1.5M'], ['Codex tokens', 'unknown'], ['Say / Settle / Accept', '2 / 1 / 1 (partial)'], ['Yours / Coordinator\'s', '1 / 2 · 1 not recorded'], ['Findings at Accept', '2'],
    ['Implementer answers', '2 · 1.5h'], ['Coordinator answers', '1 · time unavailable'], ['Plan approvals', '2 (2026-11-02 09:30, 2026-11-03 08:00)'],
  ]);
  assert.deepEqual(fields(items[1]!).filter(([term]) => ['Points', 'First plan write', 'Observed landing', 'Exact host merge time', 'Write → landing', 'Findings at Accept'].includes(term)), [
    ['Points', 'no points'], ['First plan write', 'unknown'], ['Observed landing', '2026-11-04 10:30 (on the target)'], ['Exact host merge time', 'Unknown'],
    ['Write → landing', 'unknown'], ['Findings at Accept', '2 (partial, 1 unknown)'],
  ]);
  assert.doesNotMatch(panel.textContent, /engine/i);
  // Close: the panel goes, the focus back on the toggle.
  buttonOf(page, 'Close').click();
  await page.flush();
  assert.equal(root(page).querySelector('.gl-panel'), null);
  assert.equal(page.document.activeElement?.dataset.st, 'week-2026-11-02');
  // Escape closes it first, the page stays; the next Escape goes back to the board.
  page.document.activeElement!.click();
  await page.flush();
  assert.notEqual(root(page).querySelector('.gl-panel'), null);
  page.key('Escape');
  await page.flush();
  assert.deepEqual([root(page).querySelector('.gl-panel'), root(page).hidden, page.document.activeElement?.dataset.st], [null, false, 'week-2026-11-02']);
  page.key('Escape');
  assert.deepEqual([root(page).hidden, page.$('board').hidden, page.location.hash], [true, false, '#board']);
  // The page left with a week open, by the bar, opens again without it, the focus on the heading; the disclosure stays open.
  page.$('open-stats').click();
  assert.equal(tables(page).open, true);
  find(page, 'week-2026-11-02').click();
  assert.notEqual(root(page).querySelector('.gl-panel'), null);
  page.$('open-digest').click();
  page.$('open-stats').click();
  assert.deepEqual([root(page).querySelector('.gl-panel'), page.document.activeElement], [null, root(page).querySelector('h2.st-title')]);
});

test('goals client: the week\'s panel closes when its week leaves the period, the workspace changes or the disclosure closes: the focus stays on what was chosen, and goes to the summary with the disclosure; a redraw keeps the panel, its focus and its scroll', async () => {
  // 2026-09-07 is in the twelve weeks alone.
  const old = week('2026-09-07', [ticket('A-9')]);
  const data = payload({ weeks: [week('2026-11-09', []), EARLY, old], overview: overview({ '2026-11-02': { product: group(2, 23, 24.5), actions_per_task: 2 }, '2026-09-07': { product: group(1, 2, 3), actions_per_task: 1 } }) });
  const page = await openGoals(data);
  await openTables(page);
  const panel = (): FakeElement | null => root(page).querySelector('.gl-panel');
  assert.equal(root(page).querySelector('[data-st="week-2026-09-07"]'), null);
  await period(page, 12);
  find(page, 'week-2026-09-07').click();
  await page.flush();
  assert.equal(panel()!.dataset.week, '2026-09-07');
  // A redraw (a refresh's answer) keeps it open with the focus on Close and the place in its text.
  const scroller = panel()!.querySelector('.gl-panel-body')!;
  scroller.scrollTop = 70;
  root(page).querySelector('.form2')!.scrollTop = 900;
  buttonOf(page, 'Refresh').click();
  await page.flush();
  goalsReads(page).at(-1)!.respond(200, data);
  await page.flush();
  assert.notEqual(panel()!.querySelector('.gl-panel-body'), scroller);
  assert.deepEqual([panel()!.querySelector('.gl-panel-body')!.scrollTop, root(page).querySelector('.form2')!.scrollTop, page.document.activeElement?.textContent], [70, 900, 'Close']);
  // Its week leaves the period: the focus is on the period that was chosen.
  find(page, 'weeks-6').focus();
  await period(page, 6);
  assert.deepEqual([panel(), page.document.activeElement?.dataset.st], [null, 'weeks-6']);
  // A period that keeps the week keeps the panel.
  find(page, 'week-2026-11-02').click();
  await period(page, 12);
  assert.equal(panel()!.dataset.week, '2026-11-02');
  // Another workspace: the focus stays on the choice of the bar, and the panel does not come back with the answer.
  page.$('workspace-filter').focus();
  await pick(page, 'app');
  assert.deepEqual([panel(), page.document.activeElement], [null, page.$('workspace-filter')]);
  goalsReads(page).at(-1)!.respond(200, data);
  await page.flush();
  assert.equal(panel(), null);
  // The disclosure closed over its panel: the focus on its summary.
  find(page, 'week-2026-11-02').click();
  assert.notEqual(panel(), null);
  const details = tables(page);
  details.open = false;
  details.dispatch('toggle');
  await page.flush();
  assert.deepEqual([panel(), tables(page).open, page.document.activeElement?.dataset.st], [null, false, 'tables']);
});

test('goals client: the coverage counts the landings of the shown weeks; the merges without a landing time and the scan\'s omissions are facts of the whole scan; nothing but identifiers, counts and times', async () => {
  const page = await openGoals(payload({ weeks: [EARLY, week('2026-09-07', [ticket('A-9')])], coverage: { completed: 3, pointed: 2, undated: [{ workspace: 'app', ticket: 'A-4' }] } }));
  await openTables(page);
  const counts = (): string[] => sectionOf(page, 'Coverage').querySelectorAll('.st-tile').map((tile) => tile.textContent);
  assert.deepEqual(counts(), ['Tickets landed2in these six weeks', 'With points2in these six weeks', 'Merged, landing time unknown1in the whole scan, outside the weeks']);
  await period(page, 12);
  assert.deepEqual(counts(), ['Tickets landed3in these twelve weeks', 'With points3in these twelve weeks', 'Merged, landing time unknown1in the whole scan, outside the weeks']);
  const coverage = sectionOf(page, 'Coverage');
  assert.match(coverage.textContent, /Merged without an observed landing time, in the whole scan: app\/A-4\./);
  assert.match(coverage.textContent, /The whole scan, of every week: 3 older jobs left out \(scan limit\); 1 file could not be read\./);
  const clean = await openGoals(payload({ notes: { truncated: 0, unreadable: 0, events_skipped: 2 }, coverage: { completed: 2, pointed: 1, undated: [] } }));
  assert.match(sectionOf(clean, 'Coverage').textContent, /The whole scan, of every week: 2 event logs too large to read\./);
  assert.doesNotMatch(sectionOf(clean, 'Coverage').textContent, /Merged without/);
  assert.deepEqual(root(page).querySelectorAll('[style]'), []);
});

test('goals client: the budget calibration: the prompt for every workspace; the chosen workspace\'s window, minimum, units, thresholds, reasons and coverage; a pending or older answer never shows another workspace\'s report; an incomplete scan said', async () => {
  const page = await openGoals();
  await openTables(page);
  const prompt = sectionOf(page, 'Budget calibration');
  assert.equal(prompt.querySelector('p')!.textContent, 'Choose a workspace in the top bar to see its budget calibration.');
  assert.equal(prompt.querySelector('table'), null);

  // web, then app: while app's read is pending nothing of the other workspaces shows.
  await pick(page, 'web');
  await pick(page, 'app');
  assert.deepEqual([root(page).querySelector('details.st-numbers'), tiles(page)], [null, []]);
  assert.match(body(page).textContent, /Reading weekly delivery records…/);
  const [, webRead, appRead] = goalsReads(page);
  appRead!.respond(200, payload({ workspace: 'app', budget_calibration: calibration('app') }));
  await page.flush();
  // web's older answer after app's is ignored.
  webRead!.respond(200, payload({ workspace: 'web', budget_calibration: calibration('web') }));
  await page.flush();
  const section = sectionOf(page, 'Budget calibration');
  assert.match(section.textContent, /Its own landing window of 90 days in UTC, whatever the period above: 2026-08-14T12:05:00\.000Z to 2026-11-12T12:05:00\.000Z\. Minimum measured runs: 5\./);
  const table = section.querySelector('table')!;
  assert.deepEqual(table.querySelectorAll('thead th').map((th) => th.textContent), [
    'Points', 'Provider', 'Unit', 'Observed', 'Measured', 'Measured share', 'Partial', 'Without usable measurements', 'Median', 'Warning', 'Stop', 'Reason',
  ]);
  // Only the cohorts with an observed run: the nine empty ones are left out.
  assert.deepEqual(rowsOf(table), [
    // Plain numbers with their fractions, as sf budget prints them; a zero median kept.
    ['3', 'Claude', 'USD', '6', '5', String(5 / 6), '1', '0', '1.125', '2.25', '3.375', ''],
    ['3', 'Codex', 'tokens', '6', '5', String(5 / 6), '0', '1', '0', '', '', 'Unusable median'],
    ['5', 'Claude', 'USD', '2', '2', '1', '0', '0', '', '', '', 'Insufficient samples'],
    // A usable Codex cohort warns and has no stop: its cell is empty.
    ['8', 'Codex', 'tokens', '5', '5', '1', '0', '0', '1250000', '2500000', '', ''],
  ]);
  assert.match(section.textContent, /\. Codex usage only warns, at 2× the median; Claude cost warns at 2× and stops at 3×\./);
  assert.doesNotMatch(section.textContent, /nothing is enforced/);
  assert.match(section.textContent, /2 runs without points · 1 merged run without a landing time · 0 older jobs left out \(scan limit\) · 0 files could not be read · 0 event logs too large to read/);
  assert.match(section.textContent, /Scan complete\./);
  assert.doesNotMatch(section.textContent, /web/);

  // Choosing web again: app's report is not web's; then web's answer with an incomplete scan.
  await pick(page, 'web');
  assert.equal(root(page).querySelector('details.st-numbers'), null);
  goalsReads(page).at(-1)!.respond(200, payload({ workspace: 'web', budget_calibration: calibration('web', { truncated: 4, unreadable: 1, events_skipped: 2, scan_incomplete: true }) }));
  await page.flush();
  const incomplete = sectionOf(page, 'Budget calibration');
  assert.match(incomplete.textContent, /4 older jobs left out \(scan limit\) · 1 file could not be read · 2 event logs too large to read/);
  assert.match(incomplete.textContent, /Scan incomplete: the thresholds come from the runs that could be read\./);
  assert.equal(rowsOf(incomplete.querySelector('table')!)[0]![9], '2.25');
  // No observed run in any cohort: no table of zeros, but what is missing and how to get it, and the coverage.
  await pick(page, 'app');
  await pick(page, 'web');
  const none = calibration('web');
  none.rows = none.rows.map((row) => ({ ...row, observed: 0, measured: 0, partial: 0, without_usable_measurements: 0, measured_share: null, median: null, proposed_warning: null, proposed_stop: null, reason: 'insufficient_samples' }));
  goalsReads(page).at(-1)!.respond(200, payload({ workspace: 'web', budget_calibration: none }));
  await page.flush();
  const empty = sectionOf(page, 'Budget calibration');
  assert.equal(empty.querySelector('table'), null);
  assert.match(empty.textContent, /No run of web with story points landed in this window: give its tickets points \(points: in the plan\) and land them to fill this table\./);
  assert.match(empty.textContent, /2 runs without points · 1 merged run without a landing time/);
  assert.match(empty.textContent, /Scan complete\./);
  // Back to every workspace: the prompt.
  await pick(page, '');
  goalsReads(page).at(-1)!.respond(200, payload());
  await page.flush();
  assert.equal(sectionOf(page, 'Budget calibration').querySelector('p')!.textContent, 'Choose a workspace in the top bar to see its budget calibration.');
  assert.deepEqual(root(page).querySelectorAll('[style]'), []);
});

test('goals client: a failed read with Retry; without a recorded landing the tiles stay, one line stands for the charts and every table keeps its place; six empty weeks before older landings say so', async () => {
  const page = await openPage('#stats');
  goalsReads(page)[0]!.respond(500, '');
  await page.flush();
  assert.match(body(page).textContent, /Weekly delivery could not be read \(api\/goals: HTTP 500\)\.Retry/);
  buttonOf(page, 'Retry').click();
  await page.flush();
  assert.equal(goalsReads(page).length, 2);
  goalsReads(page)[1]!.respond(200, payload({ weeks: [], overview: overview({}), coverage: { completed: 0, pointed: 0, undated: [] }, notes: { truncated: 0, unreadable: 0, events_skipped: 0 } }));
  await page.flush();
  assert.match(body(page).textContent, /No recorded landings yet: the charts fill in once a ticket lands\./);
  assert.deepEqual([tiles(page).length, body(page).querySelector('.gl-chart')], [4, null]);
  await openTables(page);
  assert.deepEqual((tables(page).querySelector('.st-numbers-body')!.children as FakeElement[]).map((child) => (child.querySelector('h3') ?? child.querySelector('h4'))!.textContent),
    ['Weekly delivery', CURRENT, 'Not measured yet', 'Coverage', 'Budget calibration']);
  assert.match(sectionOf(page, 'Weekly delivery').querySelector('.gl-empty')!.textContent, /^No ticket has a recorded landing yet: a week fills in once one lands\.$/);
  assert.equal(rowsOf(sectionOf(page, 'Weekly delivery').querySelector('table')!).every((cells) => cells[1] === 'No tickets landed'), true);

  const older = await openGoals(payload({ weeks: [week('2026-09-07', [ticket('A-9')])], overview: overview({ '2026-09-07': { product: group(1, 2, 3), actions_per_task: 1 } }) }));
  const empty = (): string[] => body(older).querySelectorAll('.gl-empty').map((node) => node.textContent);
  assert.deepEqual(empty(), Array(2).fill('No tickets landed in these six weeks: the last twelve weeks have some.'));
  assert.equal(body(older).querySelectorAll('.gl-chart').length, 3);
  await period(older, 12);
  assert.deepEqual(empty(), []);
});
