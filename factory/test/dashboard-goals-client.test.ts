// The Goals page in goals.js, run under node:vm against the fake page of test/support/fake-dom.ts:
// #goals, the top bar's Goals and the page select below 1100 px open it and read api/goals; the workspace
// filter reads again and an older answer after a newer request is ignored; the period (6 or 12
// weeks) changes locally without a read; the headline tiles of this week beside last week (the
// factory's left out for a product-only selection), the four charts oldest first, the measured
// and the not measured yet lists over the weeks shown (first-plan intervals with unpointed and
// estimated durations, cost per point with missing points or usage and a measured zero, budget
// calibration sparse or usable, findings of human reviews measured zero, linked bugs mature or
// incomplete); the closed tables of the weeks shown joined by week with the engine cohorts and
// their denominators; a week's Tasks in a labelled side panel (timestamps, estimated first writes,
// Close and Escape back to its toggle); the budget calibration and the coverage; the loading,
// error, Retry and empty states; Escape, and the other pages hiding #goals. Script checks, not
// browser acceptance.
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
    workspace: 'app', ticket: name, points: 3, engine: 'classic', runs: 2, first_write: '2026-11-02T07:00:00.000Z', first_write_estimated: false, first_start: '2026-11-02T08:00:00.000Z', first_ready: '2026-11-03T07:00:00.000Z',
    landed_at: '2026-11-04T08:30:00.000Z', landing: 'merge_request', merged_at: '2026-11-04T09:29:59.5+01:00', to_merge_s: 178200, to_ready_s: 86400,
    claude_usd: measure(4.5, 3, 1), claude_tokens: measure(1_500_000, 2, 0), codex_tokens: measure(null, 0, 1),
    actions: { say: 2, settle: 1, accept: 1, quick_fix: 0 }, actions_partial: true, findings_at_accept: 2, findings_unknown: 0,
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
    codex_tokens: series({ unknown: 1, covered: 0 }), actions: { say: 2, settle: 1, accept: 1, quick_fix: 0 }, actions_partial: 1, findings_at_accept: 2, findings_unknown: 0,
    question_responses: { implementer: answers(0, null, { covered: 0 }), coordinator: answers(0, null, { covered: 0 }) }, plan_approval_count: 0,
    human_mr_findings: { findings: 0, covered: 0, pending: 0, gaps: 0 }, recorded_linked_bugs: { known: 0, merge_time_known: 0, link_gaps: 0, maturity: 'unknown' }, tickets, ...extra,
  };
}

// The overview's 12 Mondays, newest first (the payload's generated_at is in the week of 2026-11-09).
const MONDAYS = ['2026-11-09', '2026-11-02', '2026-10-26', '2026-10-19', '2026-10-12', '2026-10-05', '2026-09-28', '2026-09-21', '2026-09-14', '2026-09-07', '2026-08-31', '2026-08-24'];
const group = (completed: number, ready: number | null = null, landed: number | null = null) => ({ completed, median_start_to_ready_h: ready, median_start_to_landed_h: landed });
function overviewWeek(day: string, extra: Record<string, unknown> = {}) {
  return { week: day, factory: group(0), product: group(0), actions: NO_ACTIONS, actions_partial: 0, actions_per_task: null, claude_usd: series(), to_ready: interval(), to_merge: interval(), ...extra };
}
// The 12 weeks, the given ones replaced.
const overview = (weeks: Record<string, Record<string, unknown>>, first: string | null = null) => ({ first_pointed_week: first, weeks: MONDAYS.map((day) => overviewWeek(day, weeks[day] ?? {})) });

// A-2 has a recorded workflow landing.
const A2 = ticket('A-2', {
  engine: 'workflow', points: null, landing: 'merged_on_target', merged_at: null, first_write: null, to_merge_s: null, to_ready_s: null, actions_partial: false, findings_unknown: 1,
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
    generated_at: '2026-11-12T12:05:00.000Z', workspace: null, workspaces: ['app', 'web'],
    // Each cohort over its own Tasks: A-1 classic with its 3 points, A-2 workflow without points.
    engines: {
      classic: [week('2026-11-09', []), week('2026-11-02', [ticket('A-1')], { human_mr_findings: { findings: 3, covered: 1, pending: 0, gaps: 0 } })],
      workflow: [week('2026-11-09', []), week('2026-11-02', [A2], {
        pointed: 0, points: 0, to_merge: interval({ unknown: 1, covered: 0 }), claude_usd: series({ covered: 0, partial: 0, unknown: 1, unpointed: 1 }),
        human_mr_findings: { findings: 0, covered: 0, pending: 0, gaps: 1 }, recorded_linked_bugs: { known: 0, merge_time_known: 0, link_gaps: 0, maturity: 'unknown' },
      })],
    },
    weeks: [week('2026-11-09', []), EARLY],
    // The same two app Tasks in the product group of 2026-11-02.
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

// The page at the hash, with the board's data; GETs of api/goals stay pending for the test.
async function openPage(hash: string): Promise<Page> {
  const jobs = [job('T-1', 'working')];
  const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs } : undefined));
  page.location.hash = hash;
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs });
  stream.emit('workspaces', { workspaces: [{ name: 'app', path: '/srv/app', liveJobs: 0, problem: null, handoff: null, color: 'teal' }] });
  stream.emit('tickets', { tickets: [ticketRow('P-1')], archived: [] });
  await page.flush();
  return page;
}

const goalsReads = (page: Page): FetchRequest[] => page.requests.filter((request) => request.path.startsWith('api/goals'));
const root = (page: Page): FakeElement => page.$('goals');
const body = (page: Page): FakeElement => root(page).querySelector('.st-body')!;
const tables = (page: Page): FakeElement => root(page).querySelector('details.gl-tables')!;
const sectionOf = (page: Page, title: string): FakeElement => (tables(page).querySelector('.gl-tables-body')!.children as FakeElement[]).find((child) => child.tagName === 'SECTION' && child.querySelector('h3')!.textContent === title)!;
const rowsOf = (table: FakeElement): string[][] => table.querySelectorAll('tbody > tr').map((row) => (row.children as FakeElement[]).map((cell) => cell.textContent));
const tiles = (page: Page): string[] => body(page).querySelectorAll('.gl-tiles .st-tile').map((tile) => tile.textContent);
const chart = (page: Page, id: string): FakeElement | undefined => body(page).querySelectorAll('.gl-chart').find((box) => box.dataset.chart === id);
const tips = (box: FakeElement): string[] => box.querySelectorAll('title').map((title) => title.textContent);
const labels = (box: FakeElement): string[] => box.querySelectorAll('text').filter((text) => text.getAttribute('class') === 'gl-value').map((text) => text.textContent);
const listOf = (page: Page, title: string): string[] | undefined => body(page).querySelectorAll('.gl-list').find((card) => card.querySelector('h4')!.textContent === title)?.querySelectorAll('li').map((item) => item.textContent);
const select = (page: Page, label: string): FakeElement => root(page).querySelectorAll('select').find((node) => node.getAttribute('aria-label') === label)!;
const buttonOf = (page: Page, text: string): FakeElement => root(page).querySelectorAll('button').find((node) => node.textContent === text)!;

async function openGoals(data: unknown = payload()): Promise<Page> {
  const page = await openPage('#goals');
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

test('goals client: #goals, the top bar\'s Goals and the page select open the page and read api/goals; the heading has the focus, also after the data arrive; a workspace reads again; an older answer after a newer request is ignored; Refresh reads again', async () => {
  const page = await openPage('#goals');
  assert.deepEqual([root(page).hidden, page.$('board').hidden, page.$('stats').hidden], [false, true, true]);
  assert.deepEqual(goalsReads(page).map((request) => request.path), ['api/goals']);
  assert.match(body(page).textContent, /Loading the goals…/);

  // The entry of the top bar and the page select's option after Board (a phone's menu) open the same
  // page. The heading takes the focus, but not from the select.
  const heading = (of: Page): FakeElement => root(of).querySelector('h2.gl-title')!;
  const board = await openPage('');
  assert.equal(root(board).hidden, true);
  assert.deepEqual([board.$('open-goals').textContent, board.$('open-goals').getAttribute('href')], ['Goals', '#goals']);
  board.$('open-goals').click();
  await board.flush();
  assert.deepEqual([root(board).hidden, board.location.hash, goalsReads(board).map((request) => request.path)], [false, '#goals', ['api/goals']]);
  assert.deepEqual([board.$('open-goals').getAttribute('aria-current'), board.document.activeElement], ['page', heading(board)]);
  assert.equal(root(board).querySelector('[data-back]'), null, 'the bar leads to the Board');
  const phone = await openPage('');
  const pages = phone.$('page-select');
  const options = pages.querySelectorAll('option').map((option) => option.getAttribute('value'));
  assert.equal(options.indexOf('goals'), options.indexOf('board') + 1);
  pages.value = 'goals';
  pages.dispatch('change');
  await phone.flush();
  assert.deepEqual([root(phone).hidden, phone.location.hash, pages.value, goalsReads(phone).length, phone.document.activeElement], [false, '#goals', 'goals', 1, pages]);

  assert.equal(page.document.activeElement, heading(page));
  goalsReads(page)[0]!.respond(200, payload());
  await page.flush();
  assert.deepEqual([page.document.activeElement, heading(page).getAttribute('tabindex')], [heading(page), '-1']);
  // One title, a one-line lede, the controls at the top right.
  assert.equal(root(page).querySelector('h2')!.textContent, 'How the factory is doing');
  assert.equal(root(page).querySelector('.gl-head .gl-lede')!.textContent, 'Tasks landed in the last six weeks, in every workspace. A week starts on Monday; the current one runs up to today.');
  assert.deepEqual(select(page, 'Workspace').querySelectorAll('option').map((option) => option.textContent), ['All workspaces', 'app', 'web']);
  assert.deepEqual([select(page, 'Period').value, select(page, 'Period').querySelectorAll('option').map((option) => option.textContent)], ['6', ['Last 6 weeks', 'Last 12 weeks']]);
  select(page, 'Workspace').value = 'web';
  select(page, 'Workspace').dispatch('change');
  await page.flush();
  // The page is drawn anew: the select is a new one.
  select(page, 'Workspace').value = 'app';
  select(page, 'Workspace').dispatch('change');
  await page.flush();
  const reads = goalsReads(page);
  assert.deepEqual(reads.map((request) => request.path), ['api/goals', 'api/goals?workspace=web', 'api/goals?workspace=app']);
  // The newer answer first, then the older one: the older is ignored.
  reads[2]!.respond(200, payload({ workspace: 'app', weeks: [], overview: overview({}) }));
  await page.flush();
  reads[1]!.respond(200, payload({ workspace: 'web' }));
  await page.flush();
  assert.match(root(page).querySelector('.gl-head .gl-lede')!.textContent, /in app\./);
  assert.match(body(page).textContent, /No data yet: no Task has an observed landing\./);
  buttonOf(page, 'Refresh').click();
  await page.flush();
  assert.equal(goalsReads(page).at(-1)!.path, 'api/goals?workspace=app');
});

// This week: 44 factory and 2 product landings; last week 41 factory ones.
const HEADLINE = overview({
  '2026-11-09': {
    factory: group(44, 1.2, 1.7), product: group(2, 1, 6.9), actions: { say: 24, settle: 15, accept: 26, quick_fix: 0 }, actions_partial: 3, actions_per_task: 65 / 46,
    claude_usd: series({ sum: 895, points: 150, tasks: 29, per_point: 895 / 150, covered: 29 / 46, unpointed: 17 }),
  },
  '2026-11-02': { factory: group(41, 2, 2.7), actions: { say: 27, settle: 0, accept: 0, quick_fix: 0 }, actions_per_task: 27 / 41, claude_usd: series({ sum: 15, points: 3, tasks: 1, per_point: 5, covered: 1 / 41 }) },
  '2026-10-26': { factory: group(10, null, 3) },
  '2026-10-19': { factory: group(20, 0.5, 2) },
  '2026-09-21': { factory: group(5, 1, 1), product: group(1, 4, 40) },
}, '2026-11-09');

test('goals client: the headline tiles, this week beside last week where measured: landings by group, the factory median, actions per Task with their breakdown and partial counts, Claude USD per point and the first week with points', async () => {
  const page = await openGoals(payload({ overview: HEADLINE }));
  assert.deepEqual(tiles(page), [
    'Landed this week4644 in the factory, 2 in products; last week 41',
    'Start to landed, factory median1.7 hlast week 2.7 h; to ready 1.2 h',
    'Your actions per Task1.4165 in all: 24 messages, 15 settled, 26 accepts; 3 of 46 Tasks with partial counts; last week 0.66',
    'Claude cost per story point$5.97$895 for 29 Tasks with 150 points; the first week with points',
  ]);
  // The group counts in bold.
  assert.deepEqual(body(page).querySelectorAll('.st-tile-sub b').map((node) => node.textContent), ['44', '2']);
  // An earlier first week with points: last week's cost instead; a quick fix said once there is one.
  const later = structuredClone(HEADLINE);
  later.first_pointed_week = '2026-11-02';
  later.weeks[0]!.actions = { say: 24, settle: 15, accept: 25, quick_fix: 1 };
  const again = await openGoals(payload({ overview: later }));
  assert.equal(tiles(again)[3], 'Claude cost per story point$5.97$895 for 29 Tasks with 150 points; last week $5.00');
  assert.equal(tiles(again)[2], 'Your actions per Task1.4165 in all: 24 messages, 15 settled, 25 accepts, 1 quick fixes; 3 of 46 Tasks with partial counts; last week 0.66');
  // A week without a measured value: its tile left out, never a dash; nothing to compare with a
  // last week without a landing.
  const bare = overview({ '2026-11-09': { product: group(1, null, null), actions_per_task: 0 } });
  const sparse = await openGoals(payload({ overview: bare }));
  assert.deepEqual(tiles(sparse), ['Landed this week10 in the factory, 1 in products; last week 0', 'Your actions per Task0.000 in all: 0 messages, 0 settled, 0 accepts']);
  assert.doesNotMatch(body(sparse).querySelector('.gl-tiles')!.textContent, /—|unknown/);
});

test('goals client: a product-only selection has no factory tile and no factory time chart; All workspaces keeps both groups\' charts', async () => {
  const productOnly = overview({ '2026-11-09': { product: group(2, 1, 6.9), actions_per_task: 1 }, '2026-11-02': { product: group(1, 2, 30), actions_per_task: 0 } });
  const page = await openGoals(payload({ workspace: 'app', overview: productOnly }));
  assert.deepEqual(tiles(page).map((tile) => tile.split(/\d/)[0]), ['Landed this week', 'Your actions per Task']);
  assert.deepEqual(body(page).querySelectorAll('.gl-chart').map((box) => box.dataset.chart), ['landed', 'actions', 'time-product']);
  assert.match(chart(page, 'time-product')!.textContent, /Product Tasks wait for your review and merge, so they land later\./);
  // Every workspace: both groups drawn, the one without a landing said so.
  const all = await openGoals(payload({ overview: productOnly }));
  assert.deepEqual(body(all).querySelectorAll('.gl-chart').map((box) => box.dataset.chart), ['landed', 'actions', 'time-factory', 'time-product']);
  assert.match(chart(all, 'time-factory')!.textContent, /No factory Task landed in these weeks with a valid time from its first Start\./);
});

test('goals client: the charts oldest first with weekly tooltips: Factory beneath Product with only the latest total labelled, actions as bars, each group\'s lines with gaps and their latest values; 12 weeks without a new read', async () => {
  const page = await openGoals(payload({ overview: HEADLINE }));
  const landed = chart(page, 'landed')!;
  assert.match(landed.querySelector('.st-legend')!.textContent, /^FactoryProduct workspaces$/);
  assert.deepEqual(tips(landed), [
    'Week of 5 Oct: 0 landed, 0 factory, 0 product', 'Week of 12 Oct: 0 landed, 0 factory, 0 product', 'Week of 19 Oct: 20 landed, 20 factory, 0 product',
    'Week of 26 Oct: 10 landed, 10 factory, 0 product', 'Week of 2 Nov: 41 landed, 41 factory, 0 product', 'Week of 9 Nov: 46 landed, 44 factory, 2 product',
  ]);
  assert.deepEqual(labels(landed), ['46']);
  // The latest week: Factory first (beneath), then Product on top; earlier weeks Factory alone.
  const groups = landed.querySelectorAll('g');
  assert.deepEqual(groups.at(-1)!.querySelectorAll('path').map((path) => path.getAttribute('class')), ['gl-factory', 'gl-product']);
  assert.deepEqual(groups[2]!.querySelectorAll('path').map((path) => path.getAttribute('class')), ['gl-factory']);
  assert.deepEqual(groups[0]!.querySelectorAll('path'), []);

  const actions = chart(page, 'actions')!;
  assert.deepEqual(tips(actions).slice(-2), [
    'Week of 2 Nov: 0.66 per landed Task · 27 actions: 27 messages, 0 settled, 0 accepts, 0 quick fixes',
    'Week of 9 Nov: 1.41 per landed Task · 65 actions: 24 messages, 15 settled, 26 accepts, 0 quick fixes · 3 Tasks with partial counts',
  ]);
  assert.equal(tips(actions)[0], 'Week of 5 Oct: no Task landed');
  assert.deepEqual([actions.querySelectorAll('path').map((path) => path.getAttribute('class')), labels(actions)], [['gl-actions', 'gl-actions'], ['1.41']]);
  assert.match(actions.textContent, /3 Tasks of these weeks have partial counts/);

  // The factory: to landed measured in four of the six weeks, with a gap at 26 Oct for readiness.
  const factory = chart(page, 'time-factory')!;
  const lines = factory.querySelectorAll('path');
  assert.deepEqual(lines.map((path) => path.getAttribute('class')), ['gl-line gl-factory gl-landed', 'gl-line gl-factory gl-ready']);
  assert.equal((lines[0]!.getAttribute('d')!.match(/M/g) ?? []).length, 1);
  assert.equal((lines[1]!.getAttribute('d')!.match(/M/g) ?? []).length, 2);
  assert.equal(factory.querySelectorAll('circle').length, 4 + 3);
  assert.deepEqual(labels(factory), ['1.7 h to landed', '1.2 h to ready']);
  assert.equal(tips(factory)[3], 'Week of 26 Oct: 10 factory Tasks · median 3.0 h to landed, unknown to ready');
  assert.deepEqual(labels(chart(page, 'time-product')!), ['6.9 h to landed', '1.0 h to ready']);

  // Twelve weeks: drawn from the same payload, no new read.
  select(page, 'Period').value = '12';
  select(page, 'Period').dispatch('change');
  await page.flush();
  assert.equal(goalsReads(page).length, 1);
  assert.equal(select(page, 'Period').value, '12');
  assert.match(root(page).querySelector('.gl-head .gl-lede')!.textContent, /in the last twelve weeks/);
  assert.equal(tips(chart(page, 'landed')!).length, 12);
  assert.equal(tips(chart(page, 'landed')!)[0], 'Week of 24 Aug: 0 landed, 0 factory, 0 product');
  assert.deepEqual(labels(chart(page, 'time-product')!), ['6.9 h to landed', '1.0 h to ready']);
  assert.equal(chart(page, 'time-product')!.querySelectorAll('circle').length, 4);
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

test('goals client: measured over the weeks shown: unpointed usable and estimated durations, a measured zero cost per point with Codex in tokens, findings of human reviews measured zero, linked bugs of the mature weeks with the open ones\' partial count', async () => {
  const page = await openGoals(measuredPayload());
  assert.deepEqual(listOf(page, 'Measured over these weeks'), [
    'Time from the first plan to landing. 40m per point over 1 Task with points; 2 usable durations, 1 estimated from the first Task check; 1 Task without a recorded first Task write or a stored Task check (the factory records a write of the Task file; a Task check stands in for an older one).',
    'Time from the first plan to ready. 40m per point over 1 Task with points; 1 usable duration; 1 Task without a recorded first Task write or a stored Task check (the factory records a write of the Task file; a Task check stands in for an older one); 1 Task never ready.',
    'Claude cost per story point. $0.00 over 1 Task with 3 points; 2 unknown measurements; Codex tokens not measured for a Task with points yet.',
    'Findings from human reviews. 0 on 1 of 3 merged Tasks; 1 pending (recorded once the merge request is merged and archived).',
    'Recorded linked bugs. 0 in 1 week whose 30-day windows have closed; 1 week whose 30-day bug window is still open; 1 known so far in those weeks.',
  ]);
  assert.deepEqual(listOf(page, 'Not measured yet'), ['Budget calibration. Select a workspace: thresholds are computed for one workspace at a time.']);
  // An unpointed duration alone is usable: measured, with no time per point yet.
  const unpointed = await openGoals(measuredPayload({ earlier: { to_merge: interval({ unpointed: 1, estimated: 1, covered: 0 }) } }));
  assert.match(listOf(unpointed, 'Measured over these weeks')![0]!, /^Time from the first plan to landing\. no Task with points has one yet; 2 usable durations, 2 estimated from the first Task check;/);
  // Points recorded only from 2026-11-09: the earlier week's cost per point is not measured.
  const before = await openGoals(measuredPayload({}, { overview: { ...measuredPayload().overview, first_pointed_week: '2026-11-09' } }));
  assert.ok(listOf(before, 'Not measured yet')!.includes('Cost per story point before 9 Nov. Points are recorded from this week; 2 of 3 Tasks in these weeks have them.'));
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
    'Time from the first plan to landing. No Task of these weeks has a usable duration: 1 Task without a recorded first Task write or a stored Task check (the factory records a write of the Task file; a Task check stands in for an older one); 2 Tasks whose first write comes after its end.',
    'Time from the first plan to ready. No Task of these weeks has a usable duration: 1 Task without a recorded first Task write or a stored Task check (the factory records a write of the Task file; a Task check stands in for an older one); 1 Task never ready; 1 Task whose first write comes after its end.',
    'Cost per story point. No Task of these weeks has points: a job freezes the points of its Task file when it starts.',
    'Budget calibration. Select a workspace: thresholds are computed for one workspace at a time.',
    'Findings from human reviews. No merged Task of these weeks has its review threads recorded yet: 1 pending (recorded once the merge request is merged and archived); 1 without a readable record.',
    'Recorded linked bugs. A week counts once every Task has a host merge time, readable links and a closed 30-day window: 1 Task without a host merge time; 1 links file that could not be read; 1 week whose 30-day bug window is still open; 2 known so far in those weeks.',
  ]);
  // Points without usage.
  const unused = await openGoals(measuredPayload({ earlier: { claude_usd: series({ covered: 0, unknown: 1 }) } }));
  assert.ok(listOf(unused, 'Not measured yet')!.includes('Cost per story point. No Task with points has recorded Claude usage: the SDK reports the cost of each run.'));

  // The chosen workspace's calibration: a usable cohort measured, its zero median kept in the table.
  const usable = await openGoals(measuredPayload({}, { workspace: 'app', budget_calibration: calibration('app') }));
  const pickApp = async (page: Page, data: unknown): Promise<void> => {
    select(page, 'Workspace').value = 'app';
    select(page, 'Workspace').dispatch('change');
    await page.flush();
    goalsReads(page).at(-1)!.respond(200, data);
    await page.flush();
  };
  await pickApp(usable, measuredPayload({}, { workspace: 'app', budget_calibration: calibration('app') }));
  assert.ok(listOf(usable, 'Measured over these weeks')!.includes('Budget calibration. 3 pt Claude: median $1.13, warning $2.25, stop $3.38 (5 of 6 runs measured); 8 pt Codex: median 1.3M tokens, warning 2.5M tokens, warning only (5 of 5 runs measured).'));
  // Sparse: no cohort with enough measured runs.
  const sparse = await openGoals(measuredPayload());
  await pickApp(sparse, measuredPayload({}, { workspace: 'app', budget_calibration: calibration('app', {}, false) }));
  assert.ok(listOf(sparse, 'Not measured yet')!.includes('Budget calibration. It needs 5 measured runs of one point size and provider landed in the last 90 days; the most so far is 5 (3 pt Codex); 1 cohort with a zero median.'));
});

test('goals client: the tables, closed at first, of the Mondays shown newest first joined by week: zero for an empty Monday, nothing unavailable; the cohorts with their own denominators; open across a period change', async () => {
  const page = await openGoals();
  assert.equal(tables(page).open, false);
  assert.equal(tables(page).querySelector('summary')!.textContent, 'Show the numbers as a table');
  await openTables(page);
  const weekly = sectionOf(page, 'Weekly delivery');
  assert.match(weekly.textContent, /Weeks start on Monday, local time/);
  assert.match(weekly.textContent, /Claude USD is the SDK's API-equivalent cost; Codex usage is in tokens\./);
  assert.match(weekly.textContent, /Elapsed time runs from the first recorded Task write before the first Start \(writes outside the factory included\); without one, from the start of the first stored Task check, counted as estimated\./);
  const table = weekly.querySelector('table')!;
  assert.deepEqual(table.querySelectorAll('thead th').map((th) => th.textContent), [
    'Week', 'Tasks', 'Points', 'Write → landing', 'Write → ready', 'Claude USD', 'Claude tokens', 'Codex tokens', 'Say / Settle / Accept / Quick fix', 'Findings at Accept',
    'Implementer answers', 'Coordinator answers', 'Plan approvals', 'Findings of human MR reviews', 'Recorded linked bugs',
  ]);
  const rows = rowsOf(table);
  // The six Mondays: 2026-11-09 without Tasks and four before the payload's first week show zero.
  assert.deepEqual(rows.map((cells) => cells.slice(0, 2)), [['2026-11-09', '0'], ['2026-11-02', '2Show 2 Tasks'], ['2026-10-26', '0'], ['2026-10-19', '0'], ['2026-10-12', '0'], ['2026-10-05', '0']]);
  assert.ok(rows[0]!.slice(2).every((cell) => cell === ''));
  assert.deepEqual(rows[1]!.slice(2), [
    '6 (2 of 2 pointed)', '16.5h / pt3 pt · 100% covered', '0 pt · 0% covered · 1 unknown',
    '$1.50 / pt3 pt · 50% covered · 1 partial · 1 unknown · 1 without points', '500k / pt3 pt · 100% covered', '0 pt · 0% covered · 1 unknown',
    '2 / 1 / 1 / 01 with partial counts', '2 (partial, 1 unknown)',
    '2 · mean 45m30m / pt3 pt · 50% covered', '1 · mean unavailable0 pt · 0% covered · 1 unknown', '2',
    '3 known · 1/2 covered · 0 pending · 1 gaps', '1 known · 1/2 merge times known · 0 link gaps · immature',
  ]);

  const engines = sectionOf(page, 'By engine');
  assert.match(engines.textContent, /Each Task counts under the engine of the run that first landed it/);
  const cohorts = rowsOf(engines.querySelector('table')!);
  assert.equal(cohorts.length, 12);
  assert.deepEqual(cohorts.slice(0, 4).map((cells) => cells.slice(0, 4)), [
    ['2026-11-09', 'Classic', '0', ''], ['2026-11-09', 'Workflow', '0', ''],
    ['2026-11-02', 'Classic', '1', '3 (1 of 1 pointed)'], ['2026-11-02', 'Workflow', '1', '0 (0 of 1 pointed)'],
  ]);
  // The workflow cohort's own denominators: its one Task without points, nothing per point.
  assert.deepEqual(cohorts[3]!.slice(4, 7), ['0 pt · 0% covered · 1 unknown', '0 pt · 0% covered · 1 unknown', '0 pt · 0% covered · 1 unknown · 1 without points']);
  assert.deepEqual(cohorts[2]!.slice(9), ['3 known · 1/1 covered · 0 pending · 0 gaps', '0 known · 0/1 merge times known · 0 link gaps · unknown']);
  assert.deepEqual(cohorts[3]!.slice(9), ['0 known · 0/1 covered · 0 pending · 1 gaps', '0 known · 0/1 merge times known · 0 link gaps · unknown']);

  // Twelve weeks: the tables stay open and follow the period.
  select(page, 'Period').value = '12';
  select(page, 'Period').dispatch('change');
  await page.flush();
  assert.equal(tables(page).open, true);
  assert.equal(rowsOf(sectionOf(page, 'Weekly delivery').querySelector('table')!).length, 12);
  assert.equal(rowsOf(sectionOf(page, 'By engine').querySelector('table')!).length, 24);
});

test('goals client: the estimated first writes: a positive count in each interval\'s cell of both tables, none for zero; the usage series\' partial and unknown counts', async () => {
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
    engines: {
      classic: [week(day, [estimated, recorded], intervals)],
      workflow: [week(day, [ticket('A-4', { engine: 'workflow', points: null, first_write_estimated: true, to_ready_s: null })], {
        to_merge: interval({ covered: 0, unpointed: 1, estimated: 1 }), to_ready: interval({ covered: 0, unknown: 1, estimated: 0 }),
      })],
    },
    overview: overview({ [day]: { product: group(2), actions_per_task: 2 } }),
  }));
  await openTables(page);
  const [row] = rowsOf(sectionOf(page, 'Weekly delivery').querySelector('table')!);
  assert.deepEqual(row!.slice(3, 5), ['16.5h / pt6 pt · 100% covered · 3 estimated', '8.0h / pt3 pt · 50% covered · 1 unknown']);
  assert.equal(row![6], '4k / pt3 pt · 50% covered · 1 partial · 4 unknown');
  assert.deepEqual(rowsOf(sectionOf(page, 'By engine').querySelector('table')!).slice(0, 2).map((cells) => cells.slice(4, 6)), [
    ['16.5h / pt6 pt · 100% covered · 3 estimated', '8.0h / pt3 pt · 50% covered · 1 unknown'],
    ['0 pt · 0% covered · 1 estimated · 1 without points', '0 pt · 0% covered · 1 unknown'],
  ]);
});

test('goals client: "Show N Tasks" opens a labelled side panel of the week\'s Tasks with their fields as labelled values (estimated first write, host merge time verbatim); Close and Escape restore the toggle\'s focus; a second Escape goes back to the board', async () => {
  const page = await openGoals(payload({ weeks: [week('2026-11-09', []), { ...EARLY, tickets: [ticket('A-1', { first_write_estimated: true, claude_usd: measure(0, 2, 0) }), A2] }] }));
  await openTables(page);
  assert.equal(root(page).querySelector('.gl-panel'), null);
  const toggle = root(page).querySelectorAll('button').find((node) => node.textContent === 'Show 2 Tasks')!;
  assert.equal(toggle.getAttribute('aria-haspopup'), 'dialog');
  toggle.click();
  await page.flush();
  const panel = root(page).querySelector('.gl-panel')!;
  assert.deepEqual([panel.tagName, panel.getAttribute('role'), panel.getAttribute('aria-labelledby')], ['ASIDE', 'dialog', 'gl-panel-title']);
  assert.equal(panel.querySelector('h3')!.id, 'gl-panel-title');
  assert.equal(panel.querySelector('h3')!.textContent, '2 Tasks landed in the week of 2 Nov 2026');
  assert.equal(page.document.activeElement?.textContent, 'Close');
  const items = panel.querySelectorAll('article');
  assert.deepEqual(items.map((item) => item.querySelector('h4')!.textContent), ['app/A-1', 'app/A-2']);
  const fields = (item: FakeElement): Array<[string, string]> => {
    const terms = item.querySelectorAll('dt').map((node) => node.textContent);
    const values = item.querySelectorAll('dd').map((node) => node.textContent);
    return terms.map((term, index) => [term, values[index]!]);
  };
  assert.deepEqual(fields(items[0]!), [
    ['Engine', 'Classic'], ['Points', '3'], ['Runs', '2'], ['First Task write', '2026-11-02 09:00 (estimated: first Task check)'], ['First Start', '2026-11-02 10:00'], ['First ready', '2026-11-03 09:00'],
    ['Observed landing', '2026-11-04 10:30 (merge request)'], ['Exact host merge time', '2026-11-04T09:29:59.5+01:00'], ['Write → ready', '1.0d'], ['Write → landing', '2.1d'],
    ['Claude USD', '$0.00'], ['Claude tokens', '1.5M'], ['Codex tokens', 'unknown'], ['Say / Settle / Accept / Quick fix', '2 / 1 / 1 / 0 (partial)'], ['Findings at Accept', '2'],
    ['Implementer answers', '2 · 1.5h'], ['Coordinator answers', '1 · time unavailable'], ['Plan approvals', '2 (2026-11-02 09:30, 2026-11-03 08:00)'],
  ]);
  assert.deepEqual(fields(items[1]!).filter(([term]) => ['Engine', 'Points', 'First Task write', 'Observed landing', 'Exact host merge time', 'Write → landing', 'Findings at Accept'].includes(term)), [
    ['Engine', 'Workflow'], ['Points', 'no points'], ['First Task write', 'unknown'], ['Observed landing', '2026-11-04 10:30 (on the target)'], ['Exact host merge time', 'Unknown'],
    ['Write → landing', 'unknown'], ['Findings at Accept', '2 (partial, 1 unknown)'],
  ]);
  // Close: the panel goes, the focus back on the toggle.
  buttonOf(page, 'Close').click();
  await page.flush();
  assert.equal(root(page).querySelector('.gl-panel'), null);
  assert.equal(page.document.activeElement?.dataset.gl, 'week-2026-11-02');
  // Escape closes it first, the page stays; the next Escape goes back to the board.
  page.document.activeElement!.click();
  await page.flush();
  assert.notEqual(root(page).querySelector('.gl-panel'), null);
  page.key('Escape');
  await page.flush();
  assert.deepEqual([root(page).querySelector('.gl-panel'), root(page).hidden, page.document.activeElement?.dataset.gl], [null, false, 'week-2026-11-02']);
  page.key('Escape');
  assert.deepEqual([root(page).hidden, page.$('board').hidden, page.location.hash], [true, false, '#board']);
  // The page left with a week open, by the bar, opens again without it, the focus on the heading.
  page.$('open-goals').click();
  await openTables(page);
  root(page).querySelector('[data-gl="week-2026-11-02"]')!.click();
  assert.notEqual(root(page).querySelector('.gl-panel'), null);
  page.$('open-digest').click();
  page.$('open-goals').click();
  assert.deepEqual([root(page).querySelector('.gl-panel'), page.document.activeElement], [null, root(page).querySelector('h2.gl-title')]);
});

test('goals client: the coverage with the merges without a landing time and the scan\'s omissions; nothing but identifiers, counts and times', async () => {
  const page = await openGoals();
  await openTables(page);
  const coverage = sectionOf(page, 'Coverage');
  assert.deepEqual(coverage.querySelectorAll('.st-tile').map((tile) => tile.textContent), ['Tasks landed2', 'With points1', 'Merged, landing time unknown1outside the weeks']);
  assert.match(coverage.textContent, /Merged without an observed landing time: app\/A-4\./);
  assert.match(coverage.textContent, /Scan: 3 older jobs left out \(scan limit\); 1 file could not be read\./);
  const clean = await openGoals(payload({ notes: { truncated: 0, unreadable: 0, events_skipped: 2 }, coverage: { completed: 2, pointed: 1, undated: [] } }));
  assert.match(sectionOf(clean, 'Coverage').textContent, /Scan: 2 event logs too large to read\./);
  assert.doesNotMatch(sectionOf(clean, 'Coverage').textContent, /Merged without/);
  assert.deepEqual(root(page).querySelectorAll('[style]'), []);
});

test('goals client: the budget calibration: the prompt for every workspace; the chosen workspace\'s window, minimum, units, thresholds, reasons and coverage; a pending or older answer never shows another workspace\'s report; an incomplete scan said', async () => {
  const page = await openGoals();
  await openTables(page);
  const prompt = sectionOf(page, 'Budget calibration');
  assert.equal(prompt.querySelector('p')!.textContent, 'Select a workspace to see budget calibration.');
  assert.equal(prompt.querySelector('table'), null);

  // web, then app: while app's read is pending the shown payload is every workspace's, so no report.
  const pick = (name: string): void => {
    select(page, 'Workspace').value = name;
    select(page, 'Workspace').dispatch('change');
  };
  pick('web');
  await page.flush();
  pick('app');
  await page.flush();
  assert.equal(sectionOf(page, 'Budget calibration').querySelector('p')!.textContent, 'Loading the budget calibration of app…');
  const [, webRead, appRead] = goalsReads(page);
  appRead!.respond(200, payload({ workspace: 'app', budget_calibration: calibration('app') }));
  await page.flush();
  // web's older answer after app's is ignored.
  webRead!.respond(200, payload({ workspace: 'web', budget_calibration: calibration('web') }));
  await page.flush();
  const section = sectionOf(page, 'Budget calibration');
  assert.match(section.textContent, /Landing window \(UTC\): 2026-08-14T12:05:00\.000Z to 2026-11-12T12:05:00\.000Z\. Minimum measured runs: 5\./);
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
  pick('web');
  await page.flush();
  assert.equal(sectionOf(page, 'Budget calibration').querySelector('table'), null);
  assert.equal(sectionOf(page, 'Budget calibration').querySelector('p')!.textContent, 'Loading the budget calibration of web…');
  goalsReads(page).at(-1)!.respond(200, payload({ workspace: 'web', budget_calibration: calibration('web', { truncated: 4, unreadable: 1, events_skipped: 2, scan_incomplete: true }) }));
  await page.flush();
  const incomplete = sectionOf(page, 'Budget calibration');
  assert.match(incomplete.textContent, /4 older jobs left out \(scan limit\) · 1 file could not be read · 2 event logs too large to read/);
  assert.match(incomplete.textContent, /Scan incomplete: the thresholds come from the runs that could be read\./);
  assert.equal(rowsOf(incomplete.querySelector('table')!)[0]![9], '2.25');
  // A payload of the chosen workspace without its report (a mismatched one) shows none.
  pick('app');
  await page.flush();
  goalsReads(page).at(-1)!.respond(200, payload({ workspace: 'app', budget_calibration: calibration('web') }));
  await page.flush();
  assert.equal(sectionOf(page, 'Budget calibration').querySelector('table'), null);
  // No observed run in any cohort: no table of zeros, but what is missing and how to get it, and the coverage.
  pick('web');
  await page.flush();
  const none = calibration('web');
  none.rows = none.rows.map((row) => ({ ...row, observed: 0, measured: 0, partial: 0, without_usable_measurements: 0, measured_share: null, median: null, proposed_warning: null, proposed_stop: null, reason: 'insufficient_samples' }));
  goalsReads(page).at(-1)!.respond(200, payload({ workspace: 'web', budget_calibration: none }));
  await page.flush();
  const empty = sectionOf(page, 'Budget calibration');
  assert.equal(empty.querySelector('table'), null);
  assert.match(empty.textContent, /No run of web with story points landed in this window: give its Tasks points \(points: in the Task file\) and land them to fill this table\./);
  assert.match(empty.textContent, /2 runs without points · 1 merged run without a landing time/);
  assert.match(empty.textContent, /Scan complete\./);
  // Back to every workspace: the prompt, whatever the shown payload holds.
  pick('');
  await page.flush();
  assert.equal(sectionOf(page, 'Budget calibration').querySelector('p')!.textContent, 'Select a workspace to see budget calibration.');
  assert.deepEqual(root(page).querySelectorAll('[style]'), []);
});

test('goals client: loading, a failed read with Retry; an empty selection says no data yet and keeps the controls, budget and coverage; Escape goes back to the board; the board, job, ticket, digest and Stats pages hide #goals', async () => {
  const page = await openPage('#goals');
  goalsReads(page)[0]!.respond(500, '');
  await page.flush();
  assert.match(body(page).textContent, /The goals could not be read \(api\/goals: HTTP 500\)\.Retry$/);
  buttonOf(page, 'Retry').click();
  await page.flush();
  assert.equal(goalsReads(page).length, 2);
  goalsReads(page)[1]!.respond(200, payload({ weeks: [], engines: { classic: [], workflow: [] }, overview: overview({}), coverage: { completed: 0, pointed: 0, undated: [] }, notes: { truncated: 0, unreadable: 0, events_skipped: 0 } }));
  await page.flush();
  assert.match(body(page).textContent, /No data yet: no Task has an observed landing\./);
  assert.deepEqual([body(page).querySelector('.gl-tiles'), body(page).querySelector('.gl-chart'), body(page).querySelector('.gl-list')], [null, null, null]);
  assert.deepEqual([select(page, 'Workspace') !== undefined, select(page, 'Period') !== undefined, buttonOf(page, 'Refresh') !== undefined], [true, true, true]);
  await openTables(page);
  assert.deepEqual((tables(page).querySelector('.gl-tables-body')!.children as FakeElement[]).map((child) => child.querySelector('h3')!.textContent), ['Budget calibration', 'Coverage']);

  // Escape in the select only blurs it; on the page it goes back to the board.
  const pick = select(page, 'Workspace');
  pick.focus();
  page.key('Escape');
  assert.equal(root(page).hidden, false);
  root(page).querySelector('h2')!.focus();
  page.key('Escape');
  assert.deepEqual([root(page).hidden, page.$('board').hidden, page.location.hash], [true, false, '#board']);

  for (const [hash, shown] of [['#app/T-1', 'job'], ['#app/P-1/ticket', 'ticket'], ['#digest', 'digest'], ['#stats', 'stats'], ['', 'board']] as const) {
    page.location.hash = '#goals';
    page.window.dispatch('hashchange');
    await page.flush();
    assert.equal(root(page).hidden, false, hash);
    page.location.hash = hash;
    page.window.dispatch('hashchange');
    await page.flush();
    assert.deepEqual([root(page).hidden, page.$(shown).hidden], [true, false], hash);
  }
  // From the Goals page, the Stats tab opens Stats and hides it.
  page.location.hash = '#goals';
  page.window.dispatch('hashchange');
  await page.flush();
  page.$('open-stats').click();
  await page.flush();
  assert.deepEqual([root(page).hidden, page.$('stats').hidden, page.location.hash], [true, false, '#stats']);
});
