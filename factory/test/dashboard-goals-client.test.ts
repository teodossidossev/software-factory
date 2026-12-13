// The Goals page in goals.js, run under node:vm against the fake page of test/support/fake-dom.ts:
// #goals, the Goals tab and the page select below 1100 px open it and read api/goals; the workspace
// filter reads again and an older answer after a newer request is ignored; the weekly table with
// its per-point series, points, coverage, partial and unknown counts, the actions by kind and the
// findings at Accept (and the Accepts whose count is unknown); the usage series' partial and unknown
// counts and a Task's unknown subtotal; the weeks by engine, each cohort over its own Tasks; a
// week's Tasks with their engine and timestamps on a click
// ("Observed landing", then the exact host merge time verbatim or Unknown); the findings of human MR
// reviews and the recorded linked bugs per week; the coverage with the merges without a landing
// time and the scan's omissions, with no "Not measured yet" section; the loading, error and empty
// states; Escape, and the other pages hiding #goals. Script checks, not browser acceptance.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type FakeElement, type FetchRequest, loadPage, type Page } from './support/fake-dom.js';

const STATIC_DIR = new URL('../../static/', import.meta.url);
process.env.TZ = 'Europe/Sofia';

const series = (extra: Record<string, unknown> = {}) => ({ sum: 0, points: 0, tasks: 0, per_point: null, covered: null, partial: 0, unknown: 0, unpointed: 0, ...extra });
const measure = (value: number | null, known: number, unknown: number) => ({ value, known, unknown });

function ticket(name: string, extra: Record<string, unknown> = {}) {
  return {
    workspace: 'app', ticket: name, points: 3, engine: 'classic', runs: 2, first_write: '2026-11-02T07:00:00.000Z', first_start: '2026-11-02T08:00:00.000Z', first_ready: '2026-11-03T07:00:00.000Z',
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
    to_merge: series({ sum: 178200, points: 3, tasks: 1, per_point: 59400, covered: 1 }), to_ready: series({ unknown: 1, covered: 0 }),
    claude_usd: series({ sum: 4.5, points: 3, tasks: 1, per_point: 1.5, covered: 0.5, partial: 1, unknown: 1, unpointed: 1 }), claude_tokens: series({ sum: 1_500_000, points: 3, tasks: 1, per_point: 500_000, covered: 1 }),
    codex_tokens: series({ unknown: 1, covered: 0 }), actions: { say: 2, settle: 1, accept: 1, quick_fix: 0 }, actions_partial: 1, findings_at_accept: 2, findings_unknown: 0,
    question_responses: { implementer: answers(0, null, { covered: 0 }), coordinator: answers(0, null, { covered: 0 }) }, plan_approval_count: 0,
    human_mr_findings: { findings: 0, covered: 0, pending: 0, gaps: 0 }, recorded_linked_bugs: { known: 0, merge_time_known: 0, link_gaps: 0, maturity: 'unknown' }, tickets, ...extra,
  };
}

// A-2 first landed on the workflow engine.
const A2 = ticket('A-2', {
  engine: 'workflow', points: null, landing: 'merged_on_target', merged_at: null, first_write: null, to_merge_s: null, to_ready_s: null, actions_partial: false, findings_unknown: 1,
  question_responses: { implementer: { answered: 0, duration: measure(null, 0, 0) }, coordinator: { answered: 0, duration: measure(null, 0, 0) } }, plan_approval_count: 0, plan_approval_times: [],
});

function payload(extra: Record<string, unknown> = {}) {
  return {
    generated_at: '2026-11-12T12:05:00.000Z', workspace: null, workspaces: ['app', 'web'],
    // Each cohort over its own Tasks: A-1 classic with its 3 points, A-2 workflow without points.
    engines: {
      classic: [week('2026-11-09', []), week('2026-11-02', [ticket('A-1')], { human_mr_findings: { findings: 3, covered: 1, pending: 0, gaps: 0 } })],
      workflow: [week('2026-11-09', []), week('2026-11-02', [A2], {
        pointed: 0, points: 0, to_merge: series({ unknown: 1, covered: 0 }), claude_usd: series({ covered: 0, partial: 0, unknown: 1, unpointed: 1 }),
        human_mr_findings: { findings: 0, covered: 0, pending: 0, gaps: 1 }, recorded_linked_bugs: { known: 0, merge_time_known: 0, link_gaps: 0, maturity: 'unknown' },
      })],
    },
    weeks: [week('2026-11-09', []), week('2026-11-02', [ticket('A-1'), A2], {
      findings_unknown: 1, plan_approval_count: 2,
      human_mr_findings: { findings: 3, covered: 1, pending: 0, gaps: 1 }, recorded_linked_bugs: { known: 1, merge_time_known: 1, link_gaps: 0, maturity: 'immature' },
      question_responses: {
        implementer: answers(2, 2700, { sum: 5400, points: 3, tasks: 1, per_point: 1800, covered: 0.5 }),
        coordinator: answers(1, null, { covered: 0, unknown: 1 }),
      },
    })],
    coverage: { completed: 2, pointed: 1, undated: [{ workspace: 'app', ticket: 'A-4' }] },
    notes: { truncated: 3, unreadable: 1, events_skipped: 0 },
    budget_calibration: null,
    ...extra,
  };
}

// A workspace's budget calibration: every cohort empty but the 3-point one (Claude with thresholds,
// Codex with a zero median).
function calibration(workspace: string, coverage: Record<string, unknown> = {}) {
  const rows = [1, 2, 3, 5, 8, 13].flatMap((points) => (['claude', 'codex'] as const).map((provider) => ({
    points, provider, unit: provider === 'claude' ? 'usd' : 'tokens', observed: 0, measured: 0, partial: 0, without_usable_measurements: 0,
    measured_share: null as number | null, median: null as number | null, proposed_warning: null as number | null, proposed_stop: null as number | null, reason: 'insufficient_samples' as string | null,
  })));
  rows[4] = { ...rows[4]!, observed: 6, measured: 5, partial: 1, measured_share: 5 / 6, median: 1.125, proposed_warning: 2.25, proposed_stop: 3.375, reason: null };
  rows[5] = { ...rows[5]!, observed: 6, measured: 5, without_usable_measurements: 1, measured_share: 5 / 6, median: 0, reason: 'unusable_median' };
  rows[6] = { ...rows[6]!, observed: 2, measured: 2, measured_share: 1 };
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
const sectionOf = (page: Page, title: string): FakeElement => (body(page).children as FakeElement[]).find((child) => child.tagName === 'SECTION' && child.querySelector('h3')!.textContent === title)!;
const rowsOf = (table: FakeElement): string[][] => table.querySelectorAll('tbody > tr').map((row) => (row.children as FakeElement[]).map((cell) => cell.textContent));

async function openGoals(data: unknown = payload()): Promise<Page> {
  const page = await openPage('#goals');
  goalsReads(page).at(-1)!.respond(200, data);
  await page.flush();
  return page;
}

test('goals client: #goals, the Goals tab and the page select open the page and read api/goals; a workspace reads again; an older answer after a newer request is ignored', async () => {
  const page = await openPage('#goals');
  assert.deepEqual([root(page).hidden, page.$('board').hidden, page.$('stats').hidden], [false, true, true]);
  assert.deepEqual(goalsReads(page).map((request) => request.path), ['api/goals']);
  assert.match(body(page).textContent, /Loading the goals…/);

  // The tab, right after Stats, and the page select's option (a phone's menu) open the same page.
  const tabs = page.document.querySelectorAll('.topbar .tabs button').map((tab) => tab.id);
  assert.equal(tabs.indexOf('open-goals'), tabs.indexOf('open-stats') + 1);
  const board = await openPage('');
  assert.equal(root(board).hidden, true);
  board.$('open-goals').click();
  await board.flush();
  assert.deepEqual([root(board).hidden, board.location.hash, goalsReads(board).map((request) => request.path)], [false, '#goals', ['api/goals']]);
  const phone = await openPage('');
  const pages = phone.$('page-select');
  const options = (pages.children as FakeElement[]).map((option) => option.getAttribute('value'));
  assert.equal(options.indexOf('goals'), options.indexOf('stats') + 1);
  pages.value = 'goals';
  pages.dispatch('change');
  await phone.flush();
  assert.deepEqual([root(phone).hidden, phone.location.hash, pages.value, goalsReads(phone).length], [false, '#goals', 'board', 1]);

  goalsReads(page)[0]!.respond(200, payload());
  await page.flush();
  const pick = root(page).querySelector('select')!;
  assert.equal(pick.getAttribute('aria-label'), 'Workspace');
  assert.deepEqual(pick.querySelectorAll('option').map((option) => option.textContent), ['All workspaces', 'app', 'web']);
  pick.value = 'web';
  pick.dispatch('change');
  await page.flush();
  // The page is drawn anew: the select is a new one.
  root(page).querySelector('select')!.value = 'app';
  root(page).querySelector('select')!.dispatch('change');
  await page.flush();
  const reads = goalsReads(page);
  assert.deepEqual(reads.map((request) => request.path), ['api/goals', 'api/goals?workspace=web', 'api/goals?workspace=app']);
  // The newer answer first, then the older one: the older is ignored.
  reads[2]!.respond(200, payload({ workspace: 'app', weeks: [] }));
  await page.flush();
  reads[1]!.respond(200, payload({ workspace: 'web' }));
  await page.flush();
  assert.match(root(page).querySelector('header .t2')!.textContent, /^app · as of 14:05$/);
  assert.match(body(page).textContent, /No data yet: no Task has an observed landing\./);
  root(page).querySelectorAll('header button').find((node) => node.textContent === 'Refresh')!.click();
  await page.flush();
  assert.equal(goalsReads(page).at(-1)!.path, 'api/goals?workspace=app');
});

test('goals client: the weekly table, newest first, with per-point series, points, coverage and what is missing, actions by kind and findings; a week\'s Tasks with their timestamps on a click', async () => {
  const page = await openGoals();
  const weekly = sectionOf(page, 'Weekly delivery');
  assert.match(weekly.textContent, /Weeks start on Monday, local time/);
  assert.match(weekly.textContent, /Claude USD is the SDK's API-equivalent cost; Codex USD is not available\./);
  const table = weekly.querySelector('table')!;
  assert.deepEqual(table.querySelectorAll('thead th').map((th) => th.textContent), [
    'Week', 'Tasks', 'Points', 'Write → landing', 'Write → ready', 'Claude USD', 'Claude tokens', 'Codex tokens', 'Say / Settle / Accept / Quick fix', 'Findings at Accept',
    'Implementer answers', 'Coordinator answers', 'Plan approvals', 'Findings of human MR reviews', 'Recorded linked bugs', '',
  ]);
  assert.match(weekly.textContent, /Answers: the Implementer's questions timed from its stop to your message that answered it, the coordinator's questions about the Task from the ask to its answer \(general questions left out\)/);
  const [late, early] = rowsOf(table);
  assert.deepEqual(late!.slice(0, 2), ['2026-11-09', '0']);
  // A week without answers: its means unavailable, no approvals; without Tasks, nothing covered and
  // its bugs' maturity unknown.
  assert.deepEqual(late!.slice(10, 15), [
    '0 · mean unavailable—0 pt · 0% covered', '0 · mean unavailable—0 pt · 0% covered', '0',
    '0 known · 0/0 covered · 0 pending · 0 gaps', '0 known · 0/0 merge times known · 0 link gaps · unknown',
  ]);
  assert.deepEqual(early, [
    '2026-11-02', '2', '6 (2 of 2 pointed)', '16.5h / pt3 pt · 100% covered', '—0 pt · 0% covered · 1 unknown',
    '$1.50 / pt3 pt · 50% covered · 1 partial · 1 unknown · 1 without points', '500k / pt3 pt · 100% covered', '—0 pt · 0% covered · 1 unknown',
    '2 / 1 / 1 / 01 with partial counts', '2 (partial, 1 unknown)',
    '2 · mean 45m30m / pt3 pt · 50% covered', '1 · mean unavailable—0 pt · 0% covered · 1 unknown', '2',
    '3 known · 1/2 covered · 0 pending · 1 gaps', '1 known · 1/2 merge times known · 0 link gaps · immature', 'Show 2 Tasks',
  ]);
  // A week without Tasks has no toggle.
  assert.equal(late!.at(-1), '');

  const toggle = table.querySelectorAll('button').find((node) => node.textContent === 'Show 2 Tasks')!;
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  toggle.click();
  await page.flush();
  const opened = sectionOf(page, 'Weekly delivery').querySelector('table')!;
  const detail = opened.querySelector('tr.gl-detail')!;
  assert.equal(detail.querySelector('td')!.getAttribute('colspan'), '16');
  assert.deepEqual(detail.querySelectorAll('thead th').map((th) => th.textContent), [
    'Task', 'Engine', 'Points', 'Runs', 'First Task write', 'First ready', 'Observed landing', 'Exact host merge time', 'Write → ready', 'Write → landing', 'Claude USD', 'Claude tokens', 'Codex tokens', 'Say / Settle / Accept / Quick fix', 'Findings at Accept',
    'Implementer answers', 'Coordinator answers', 'Plan approvals',
  ]);
  // The host's merge time as the host wrote it, not in local time; Unknown without one.
  assert.deepEqual(rowsOf(detail.querySelector('table')!), [
    ['app/A-1', 'Classic', '3', '2', '2026-11-02 09:00', '2026-11-03 09:00', '2026-11-04 10:30 (merge request)', '2026-11-04T09:29:59.5+01:00', '1.0d', '2.1d', '$4.50 (partial, 1 unknown)', '1.5M', 'unknown', '2 / 1 / 1 / 0 (partial)', '2',
      '2 · 1.5h', '1 · time unavailable', '2 (2026-11-02 09:30, 2026-11-03 08:00)'],
    ['app/A-2', 'Workflow', 'no points', '2', 'unknown', '2026-11-03 09:00', '2026-11-04 10:30 (on the target)', 'Unknown', 'unknown', 'unknown', '$4.50 (partial, 1 unknown)', '1.5M', 'unknown', '2 / 1 / 1 / 0', '2 (partial, 1 unknown)',
      '0 · time unavailable', '0 · time unavailable', '0'],
  ]);
  const hide = opened.querySelectorAll('button').find((node) => node.textContent === 'Hide Tasks')!;
  assert.equal(hide.getAttribute('aria-expanded'), 'true');
  hide.click();
  await page.flush();
  assert.equal(sectionOf(page, 'Weekly delivery').querySelector('tr.gl-detail'), null);
});

test('goals client: the estimated first writes: a positive count in each interval\'s cell of both tables, none for zero; a Task\'s estimated first write labelled; the elapsed time explained', async () => {
  const estimated = ticket('A-1', { first_write_estimated: true, to_ready_s: null });
  const recorded = ticket('A-3', { first_write_estimated: false });
  const intervals = {
    to_merge: series({ sum: 356400, points: 6, tasks: 2, per_point: 59400, covered: 1, estimated: 3 }),
    to_ready: series({ sum: 86400, points: 3, tasks: 1, per_point: 28800, covered: 0.5, unknown: 1, estimated: 0 }),
  };
  const day = '2026-11-02';
  const page = await openGoals(payload({
    weeks: [week(day, [estimated, recorded], intervals)],
    // A-4, workflow, without points: its estimated time to landing counted, its time to ready unknown.
    engines: {
      classic: [week(day, [estimated, recorded], intervals)],
      workflow: [week(day, [ticket('A-4', { engine: 'workflow', points: null, first_write_estimated: true, to_ready_s: null })], {
        to_merge: series({ covered: 0, unpointed: 1, estimated: 1 }), to_ready: series({ covered: 0, unknown: 1, estimated: 0 }),
      })],
    },
  }));
  const weekly = sectionOf(page, 'Weekly delivery');
  assert.match(weekly.textContent, /Elapsed time runs from the first recorded Task write before the first Start \(writes outside the factory included\); without one, from the start of the first stored Task check, counted as estimated\./);
  const [row] = rowsOf(weekly.querySelector('table')!);
  assert.deepEqual(row!.slice(3, 5), ['16.5h / pt6 pt · 100% covered · 3 estimated', '8.0h / pt3 pt · 50% covered · 1 unknown']);
  assert.deepEqual(rowsOf(sectionOf(page, 'By engine').querySelector('table')!).map((cells) => cells.slice(4, 6)), [
    ['16.5h / pt6 pt · 100% covered · 3 estimated', '8.0h / pt3 pt · 50% covered · 1 unknown'],
    ['—0 pt · 0% covered · 1 estimated · 1 without points', '—0 pt · 0% covered · 1 unknown'],
  ]);
  weekly.querySelectorAll('button').find((node) => node.textContent === 'Show 2 Tasks')!.click();
  await page.flush();
  const detail = sectionOf(page, 'Weekly delivery').querySelector('tr.gl-detail')!;
  assert.deepEqual(rowsOf(detail.querySelector('table')!).map((cells) => cells[4]), ['2026-11-02 09:00 (estimated: first Task check)', '2026-11-02 09:00']);
});

test('goals client: the usage series with the Task checks\' and last reviews\' attempts: coverage, partial and unknown counts per week; a Task\'s partial and entirely unknown subtotals', async () => {
  const usage = week('2026-11-02', [
    ticket('A-1', { claude_usd: measure(0, 2, 0), claude_tokens: measure(12_000, 3, 2) }),
    ticket('A-2', { claude_usd: measure(null, 0, 3), claude_tokens: measure(null, 0, 2) }),
  ], {
    claude_usd: series({ sum: 0, points: 3, tasks: 1, per_point: 0, covered: 0.5, unknown: 3 }),
    claude_tokens: series({ sum: 12_000, points: 3, tasks: 1, per_point: 4_000, covered: 0.5, partial: 1, unknown: 4 }),
  });
  const page = await openGoals(payload({ weeks: [usage] }));
  const table = sectionOf(page, 'Weekly delivery').querySelector('table')!;
  const [row] = rowsOf(table);
  assert.deepEqual(row!.slice(5, 7), ['$0.00 / pt3 pt · 50% covered · 3 unknown', '4k / pt3 pt · 50% covered · 1 partial · 4 unknown']);
  table.querySelectorAll('button').find((node) => node.textContent === 'Show 2 Tasks')!.click();
  await page.flush();
  const detail = sectionOf(page, 'Weekly delivery').querySelector('tr.gl-detail')!;
  assert.deepEqual(rowsOf(detail.querySelector('table')!).map((cells) => cells.slice(10, 12)), [['$0.00', '12k (partial, 2 unknown)'], ['unknown', 'unknown']]);
});

test('goals client: the weeks by engine, a classic and a workflow row per week, each over its own Tasks; weeks the cohorts do not hold are left out', async () => {
  const page = await openGoals();
  const section = sectionOf(page, 'By engine');
  assert.match(section.textContent, /Each Task counts under the engine of the run that first landed it/);
  const table = section.querySelector('table')!;
  assert.deepEqual(table.querySelectorAll('thead th').map((th) => th.textContent), [
    'Week', 'Engine', 'Tasks', 'Points', 'Write → landing', 'Write → ready', 'Claude USD', 'Claude tokens', 'Codex tokens', 'Findings of human MR reviews', 'Recorded linked bugs',
  ]);
  const rows = rowsOf(table);
  assert.deepEqual(rows.map((cells) => cells.slice(0, 4)), [
    ['2026-11-09', 'Classic', '0', '0 (0 of 0 pointed)'], ['2026-11-09', 'Workflow', '0', '0 (0 of 0 pointed)'],
    ['2026-11-02', 'Classic', '1', '3 (1 of 1 pointed)'], ['2026-11-02', 'Workflow', '1', '0 (0 of 1 pointed)'],
  ]);
  // The workflow cohort's own denominators: its one Task without points, nothing per point.
  assert.deepEqual(rows[3]!.slice(4, 7), ['—0 pt · 0% covered · 1 unknown', '—0 pt · 0% covered · 1 unknown', '—0 pt · 0% covered · 1 unknown · 1 without points']);
  assert.deepEqual(rows[2]!.slice(9), ['3 known · 1/1 covered · 0 pending · 0 gaps', '0 known · 0/1 merge times known · 0 link gaps · unknown']);
  assert.deepEqual(rows[3]!.slice(9), ['0 known · 0/1 covered · 0 pending · 1 gaps', '0 known · 0/1 merge times known · 0 link gaps · unknown']);
  // A payload whose cohorts hold another week list shows none of their rows.
  const other = await openGoals(payload({ engines: { classic: [], workflow: [week('2026-10-26', [])] } }));
  assert.deepEqual(rowsOf(sectionOf(other, 'By engine').querySelector('table')!), []);
});

test('goals client: the findings of human MR reviews and the recorded linked bugs per week: zero, pending, partial, immature and mature rows', async () => {
  const one = [ticket('A-1')];
  const two = [ticket('A-1'), ticket('A-2')];
  const weeks = [
    week('2026-11-09', two, { human_mr_findings: { findings: 0, covered: 0, pending: 2, gaps: 0 }, recorded_linked_bugs: { known: 0, merge_time_known: 2, link_gaps: 0, maturity: 'immature' } }),
    week('2026-11-02', two, { human_mr_findings: { findings: 4, covered: 1, pending: 0, gaps: 1 }, recorded_linked_bugs: { known: 2, merge_time_known: 1, link_gaps: 1, maturity: 'unknown' } }),
    week('2026-10-26', one, { human_mr_findings: { findings: 0, covered: 1, pending: 0, gaps: 0 }, recorded_linked_bugs: { known: 0, merge_time_known: 1, link_gaps: 0, maturity: 'mature' } }),
  ];
  const page = await openGoals(payload({ weeks }));
  const rows = rowsOf(sectionOf(page, 'Weekly delivery').querySelector('table')!);
  assert.deepEqual(rows.map((cells) => cells.slice(13, 15)), [
    ['0 known · 0/2 covered · 2 pending · 0 gaps', '0 known · 2/2 merge times known · 0 link gaps · immature'],
    ['4 known · 1/2 covered · 0 pending · 1 gaps', '2 known · 1/2 merge times known · 1 link gaps · unknown'],
    ['0 known · 1/1 covered · 0 pending · 0 gaps', '0 known · 1/1 merge times known · 0 link gaps · mature'],
  ]);
});

test('goals client: the coverage with the merges without a landing time, the scan\'s omissions; no "Not measured yet"; nothing but identifiers, counts and times', async () => {
  const page = await openGoals();
  const coverage = sectionOf(page, 'Coverage');
  assert.deepEqual(coverage.querySelectorAll('.st-tile').map((tile) => tile.textContent), ['Tasks landed2', 'With points1', 'Merged, landing time unknown1outside the weeks']);
  assert.match(coverage.textContent, /Merged without an observed landing time: app\/A-4\./);
  assert.match(coverage.textContent, /Scan: 3 older jobs left out \(scan limit\); 1 file could not be read\./);
  // Every metric is measured now: no section of metrics without data.
  assert.equal(sectionOf(page, 'Not measured yet'), undefined);
  assert.doesNotMatch(body(page).textContent, /Not measured yet|No data yet/);
  const clean = await openGoals(payload({ notes: { truncated: 0, unreadable: 0, events_skipped: 2 }, coverage: { completed: 2, pointed: 1, undated: [] } }));
  assert.match(sectionOf(clean, 'Coverage').textContent, /Scan: 2 event logs too large to read\./);
  assert.doesNotMatch(sectionOf(clean, 'Coverage').textContent, /Merged without/);
  // No element of the page has a style attribute (the CSP has no unsafe-inline).
  assert.deepEqual(root(page).querySelectorAll('[style]'), []);
});

test('goals client: the budget calibration: the prompt for every workspace; the chosen workspace\'s window, minimum, units, thresholds, reasons and coverage; a pending or older answer never shows another workspace\'s report; an incomplete scan said', async () => {
  const page = await openGoals();
  const prompt = sectionOf(page, 'Budget calibration');
  assert.equal(prompt.querySelector('p')!.textContent, 'Select a workspace to see budget calibration.');
  assert.equal(prompt.querySelector('table'), null);

  // web, then app: while app's read is pending the shown payload is every workspace's, so no report.
  const pick = (name: string): void => {
    const select = root(page).querySelector('select')!;
    select.value = name;
    select.dispatch('change');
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
  const rows = rowsOf(table);
  assert.equal(rows.length, 12);
  assert.deepEqual(rows.slice(0, 2), [
    ['1', 'Claude', 'USD', '0', '0', '—', '0', '0', '—', '—', '—', 'Insufficient samples'],
    ['1', 'Codex', 'tokens', '0', '0', '—', '0', '0', '—', '—', '—', 'Insufficient samples'],
  ]);
  assert.deepEqual(rows.slice(4, 7), [
    // Plain numbers with their fractions, as sf budget prints them.
    ['3', 'Claude', 'USD', '6', '5', String(5 / 6), '1', '0', '1.125', '2.25', '3.375', '—'],
    ['3', 'Codex', 'tokens', '6', '5', String(5 / 6), '0', '1', '0', '—', '—', 'Unusable median'],
    ['5', 'Claude', 'USD', '2', '2', '1', '0', '0', '—', '—', '—', 'Insufficient samples'],
  ]);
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
  assert.equal(rowsOf(incomplete.querySelector('table')!)[4]![9], '2.25');
  // A payload of the chosen workspace without its report (a mismatched one) shows none.
  pick('app');
  await page.flush();
  goalsReads(page).at(-1)!.respond(200, payload({ workspace: 'app', budget_calibration: calibration('web') }));
  await page.flush();
  assert.equal(sectionOf(page, 'Budget calibration').querySelector('table'), null);
  // Back to every workspace: the prompt, whatever the shown payload holds.
  pick('');
  await page.flush();
  assert.equal(sectionOf(page, 'Budget calibration').querySelector('p')!.textContent, 'Select a workspace to see budget calibration.');
  assert.deepEqual(root(page).querySelectorAll('[style]'), []);
});

test('goals client: loading, a failed read with Retry; Escape goes back to the board; the board, job, ticket, digest and Stats pages hide #goals', async () => {
  const page = await openPage('#goals');
  goalsReads(page)[0]!.respond(500, '');
  await page.flush();
  assert.match(body(page).textContent, /^The goals could not be read \(api\/goals: HTTP 500\)\.Retry$/);
  root(page).querySelectorAll('button').find((node) => node.textContent === 'Retry')!.click();
  await page.flush();
  assert.equal(goalsReads(page).length, 2);
  goalsReads(page)[1]!.respond(200, payload({ weeks: [], coverage: { completed: 0, pointed: 0, undated: [] }, notes: { truncated: 0, unreadable: 0, events_skipped: 0 } }));
  await page.flush();
  assert.match(body(page).textContent, /^No data yet: no Task has an observed landing\./);

  // Escape in the select only blurs it; on the page it goes back to the board.
  const pick = root(page).querySelector('select')!;
  pick.focus();
  page.key('Escape');
  assert.equal(root(page).hidden, false);
  root(page).querySelector('[data-back]')!.focus();
  page.key('Escape');
  assert.deepEqual([root(page).hidden, page.$('board').hidden, page.location.hash], [true, false, '#']);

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
