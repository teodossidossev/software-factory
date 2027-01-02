// The Stats page in stats-page.js and reports.js (SF-117, rebuilt by SF-430 and SF-654), run under
// node:vm against the fake page of test/support/fake-dom.ts: the bar and the page select open it, the
// period and the bar's workspace in its two reads (an older answer ignored), each part waiting,
// failing and read again apart, the older part read once more when the two are of different weeks, a
// workspace removed while it shows, Escape, the reads a new landing causes (seeded, deduplicated, at
// most one of each per 60 seconds with one at their end, dropped on leaving), the read times in the head,
// the order of the page, the row of the recurring findings in use and read apart from everything else (its
// words: dashboard-checks-client.test.ts), the tile of the cost with its share and its states and the table of its parts, the
// numbers of the jobs, the words of the reviews and the readers of plans, the warnings (a card for the open
// ones alone, newest first, the ones about archived tickets and the rules folded, in the card or beside the
// tables, labels and links), and the table of the runs (state chips with the landing proof, redrawn when
// the landings change, the archive's keys, the warning dots, every sort, eight rows then all), and the
// focus kept across redraws. The weekly tiles, the
// charts and the tables of the weekly delivery: dashboard-goals-client.test.ts; the explanations, read
// with every read of the jobs: dashboard-watcher-client.test.ts. Script checks, not
// browser acceptance: the layout is test/browser/stats-page.test.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type FakeElement, type FetchRequest, loadPage, type Page } from './support/fake-dom.js';

const STATIC_DIR = new URL('../../static/', import.meta.url);
process.env.TZ = 'Europe/Sofia';
const LANDING_MS = 60_000;

const ZERO_COST = { implementer: 0, claude_review: 0, simplify: 0, last_review: 0, task_check: 0, digest: 0, explanation: 0, watcher: 0 };

// A job row of the payload: live in app unless extra says otherwise.
function statsJob(ticket: string, extra: Record<string, unknown> = {}) {
  return {
    workspace: 'app', ticket, dir: ticket, archived: false, title: `Title ${ticket}`, state: 'working', created_at: '2026-11-06T08:00:00.000Z', iterations: 2, cost_usd: 1.5,
    cost_complete: true, codex_tokens: 1100, claude: { blocker: 0, major: 0, nit: 0 }, codex: { blocker: 0, major: 0, nit: 0 }, time_to_ready_s: null,
    plan_checks: 3, plan_check_usd: 0.75, plan_check_usd_complete: false, ...extra,
  };
}

const jobTarget = (workspace: string, ticket: string, archived: boolean) => ({ kind: 'job', workspace, ticket, archived });

// The warnings: five open (a targetless costly day the newest, two jobs of two workspaces, a plan
// check's ticket, a digest) and two about archived jobs (one off the table).
const WARNINGS = [
  { kind: 'job_unusual', text: 'T-1: cost $12.40 (usual $4.10).', at: '2026-11-07T10:00:00.000Z', target: jobTarget('app', 'T-1', false) },
  { kind: 'stage_failing', text: 'The plan check failed 3 times in a row, last on P-1.', at: '2026-11-06T12:02:00.000Z', target: { kind: 'ticket', workspace: 'app', ticket: 'P-1' } },
  { kind: 'review_churn', text: 'C-1: review churn, finding R4 was reopened 3 times.', at: '2026-11-05T10:00:00.000Z', target: jobTarget('app', 'C-1', true) },
  { kind: 'stage_failing', text: 'The digest failed 3 times in a row.', at: '2026-11-06T06:00:00.000Z', target: { kind: 'digest', id: '20261106T060000Z-scheduled' } },
  { kind: 'cost_spike', text: '2026-11-08 cost $38.20, more than twice the usual $11.00.', at: '2026-11-08T22:00:00.000Z', target: null },
  { kind: 'job_unusual', text: 'OLD-9: 12 iterations (usual 2.5).', at: '2026-11-07T11:00:00.000Z', target: jobTarget('app', 'OLD-9', true) },
  { kind: 'review_churn', text: 'P-2 stopped with review_churn.', at: '2026-11-07T09:00:00.000Z', target: jobTarget('web', 'P-2', false) },
];
// The two about archived jobs.
const FOLDED = [WARNINGS[2]!, WARNINGS[5]!];

// The jobs: two live T-1 of two workspaces (app's warned), web's pushed and warned P-2, and archived
// runs: C-1 pushed twice (the newer one landed, merged_at unknown), web's merged M-3, app's unmerged
// U-5, an aborted A-4 and an older T-1.
const JOBS = [
  statsJob('T-1', { cost_complete: false }),
  statsJob('T-1', { workspace: 'web', state: 'pushed', created_at: '2026-11-05T08:00:00.000Z', iterations: 3, cost_usd: 4, time_to_ready_s: 3600 }),
  statsJob('P-2', { workspace: 'web', state: 'pushed', created_at: '2026-11-04T08:00:00.000Z', iterations: 1, cost_usd: 2, time_to_ready_s: 1800 }),
  statsJob('C-1', { archived: true, state: 'pushed', created_at: '2026-11-01T10:00:00.000Z' }),
  statsJob('C-1', { archived: true, state: 'pushed', created_at: '2026-10-30T10:00:00.000Z' }),
  statsJob('M-3', { workspace: 'web', archived: true, state: 'pushed', created_at: '2026-10-29T10:00:00.000Z' }),
  statsJob('U-5', { archived: true, state: 'pushed', created_at: '2026-10-28T10:00:00.000Z' }),
  statsJob('A-4', { archived: true, state: 'aborted', created_at: '2026-10-27T10:00:00.000Z' }),
  statsJob('T-1', { archived: true, state: 'working', created_at: '2026-10-26T10:00:00.000Z' }),
];

// The landings of the jobs payload: C-1's newer run (merged_at unknown), web's M-3, and U-5 of
// another run than the table's.
const LANDINGS = [
  { workspace: 'app', ticket: 'C-1', title: 'C-1', created_at: '2026-11-01T10:00:00.000Z', merged_at: null, landing: null },
  { workspace: 'web', ticket: 'M-3', title: 'M-3', created_at: '2026-10-29T10:00:00.000Z', merged_at: '2026-10-30T10:00:00.000Z', landing: null },
  { workspace: 'app', ticket: 'U-5', title: 'U-5', created_at: '2026-10-20T10:00:00.000Z', merged_at: '2026-10-21T10:00:00.000Z', landing: null },
];

// A row of a review or of a reader of plans: no run, finding, comparison, amount or part unless extra
// says otherwise.
const NO_NUMBERS = { runs: 0, failed: 0, serious: 0, fixed: 0, inferred: 0, dropped: 0, open: 0, unknown: 0, only: null, usd: null, tokens: null, seconds: null, at_least: [] };
function checkRow(id: string, extra: Record<string, unknown> = {}) {
  return { id, ...NO_NUMBERS, by_size: [], by_week: [], ...extra };
}

function payload(extra: Record<string, unknown> = {}) {
  return {
    generated_at: '2026-11-07T12:05:00.000Z', days: null, weeks: 6, workspace: null, period: { from: '2026-09-28', to: '2026-11-07' }, workspaces: ['app', 'web'],
    now: { running: 2, waiting_for_you: 1, paused: 0, queued: null },
    totals: {
      cost_usd: 4037.2, codex_tokens: { input: 2_100_000, cached_input: 1_000_000, output: 40_000 }, jobs_started: 242,
      jobs_finished: { total: 228, pushed: 217, aborted: 4, failed: 7 }, median_time_to_ready_s: 5820, median_iterations: 2,
    },
    reviews_and_checks: [checkRow('codex_gate', { runs: 44, failed: 3, only: { low: 0, high: 0 }, tokens: 1_210_000, seconds: 7200 }), checkRow('claude_review', { runs: 31, only: { low: 0, high: 0 }, usd: 3.4, seconds: 1500 })],
    rounds_compared: 22, plan_checks_compared: 0,
    days_rows: [{ day: '2026-11-07', cost: ZERO_COST, codex_tokens: { input: 0, cached_input: 0, output: 0 }, started: 0 }],
    roles: [
      { role: 'implementer', cost_usd: 1.2, complete: false, tokens: { input: 340_000, output: 950 }, runs: 31 },
      { role: 'codex_gate', cost_usd: null, complete: true, tokens: { input: 1000, cached_input: 500, output: 100 }, runs: 12 },
    ],
    by_workspace: [], stages: [], task_check_modes: [],
    second_opinion: { codex_after_claude: { iterations: 4, caught: 1, findings: 2, fixed: 1, cases: [] }, claude_after_codex: { iterations: 0, caught: 0, findings: 0, fixed: 0, cases: [] } },
    arms: [], arms_fix_session: [], arms_findings_checklist: [], simplify: { offered: 2, taken: 1, skipped: 1 },
    jobs: JOBS, warnings: WARNINGS,
    notes: { truncated: 0, unreadable: 0, events_skipped: 0, digest_excluded: false },
    ...extra,
  };
}

const DAY_MS = 86_400_000;
const NO_SERIES = { sum: 0, points: 0, tasks: 0, per_point: null, covered: null, partial: 0, unknown: 0, unpointed: 0, estimated: 0 };
// An answer of api/goals read on day: landed factory tickets in its week, one in each of the other eleven.
function delivery(landed: number, day = '2026-11-07', extra: Record<string, unknown> = {}) {
  const at = Date.parse(`${day}T00:00:00.000Z`);
  const monday = at - ((new Date(at).getUTCDay() + 6) % 7) * DAY_MS;
  const weeks = Array.from({ length: 12 }, (_, index) => new Date(monday - index * 7 * DAY_MS).toISOString().slice(0, 10));
  const none = { actions: { say: 0, settle: 0, accept: 0, quick_fix: 0 }, actions_user: 0, actions_chat: 0, actions_partial: 0 };
  const answers = { answered: 0, duration: NO_SERIES, mean_s: null };
  const count = (index: number): number => (index === 0 ? landed : 1);
  return {
    generated_at: `${day}T12:06:00.000Z`, local_date: day, workspace: null, workspaces: ['app', 'web'],
    weeks: weeks.map((week, index) => ({
      week, completed: count(index), pointed: 0, points: 0, to_merge: NO_SERIES, to_ready: NO_SERIES, claude_usd: NO_SERIES, claude_tokens: NO_SERIES, codex_tokens: NO_SERIES, ...none,
      findings_at_accept: 0, findings_unknown: 0, question_responses: { implementer: answers, coordinator: answers }, plan_approval_count: 0,
      human_mr_findings: { findings: 0, covered: 0, pending: 0, gaps: 0 }, recorded_linked_bugs: { known: 0, merge_time_known: 0, link_gaps: 0, maturity: 'unknown' }, tickets: [],
    })).filter((week) => week.completed > 0),
    overview: {
      first_pointed_week: null,
      last_week_by_now: { completed: 1, actions_per_task: 0, cost_per_point: null, factory_median_start_to_landed_h: 2 },
      weeks: weeks.map((week, index) => ({
        week, factory: { completed: count(index), median_start_to_ready_h: 1, median_start_to_landed_h: 2 }, product: { completed: 0, median_start_to_ready_h: null, median_start_to_landed_h: null },
        ...none, actions_per_task: count(index) === 0 ? null : 0, claude_usd: NO_SERIES, to_ready: NO_SERIES, to_merge: NO_SERIES,
      })),
    },
    coverage: { completed: landed + 11, pointed: 0, undated: [] }, notes: { truncated: 0, unreadable: 0, events_skipped: 0 }, budget_calibration: null, ...extra,
  };
}

function job(ticket: string, state: string, workspace = 'app') {
  return {
    workspace, ticket, branch: `${ticket}-x`, base: 'main', state, iteration: 1, mr_attempts: 0, updated_at: '2026-11-05T10:00:00.000Z', created_at: '2026-11-05T10:00:00.000Z',
    error: null, prepared_commit: null, worktree: `/wt/${ticket}`, fixes: 0, gate_fixes: 0, gate_tokens: 0, files: 0, undeclared: 0, deleted: 0, title: `Ticket ${ticket}`,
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

const LIVE = [job('T-1', 'working'), job('T-1', 'pushed', 'web'), job('P-2', 'pushed', 'web')];
const workspaceRow = (name: string) => ({ name, path: `/srv/${name}`, liveJobs: 0, problem: null, handoff: null, color: 'teal' });
const landing = (workspace: string, ticket: string, createdAt = '2026-11-07T10:00:00.000Z') => ({ workspace, ticket, title: ticket, created_at: createdAt, merged_at: null, landing: null });

// The page at the hash, with the board's data: api/jobs answers landings when given (none: the
// field is absent), and the stream's first jobs event carries streamed (by default the same
// landings; none: no landings field).
// GETs of api/stats, api/goals and api/watcher stay pending for the test.
async function openPage(hash: string, options: { landings?: unknown[]; streamed?: unknown[]; archived?: unknown[] } = {}): Promise<Page> {
  const jobs = LIVE;
  const answer = options.landings === undefined ? { jobs } : { jobs, landings: options.landings };
  const streamed = options.streamed ?? options.landings;
  const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? answer : undefined));
  page.location.hash = hash;
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', streamed === undefined ? { jobs } : { jobs, landings: streamed });
  stream.emit('workspaces', { workspaces: [workspaceRow('app'), workspaceRow('web')] });
  stream.emit('tickets', { tickets: [ticketRow('P-1')], archived: options.archived ?? [{ workspace: 'app', ticket: 'C-1', title: 'C-1' }, { workspace: 'app', ticket: 'T-1', title: 'T-1' }] });
  await page.flush();
  return page;
}

const statsReads = (page: Page): FetchRequest[] => page.requests.filter((request) => request.path.startsWith('api/stats'));
const goalsReads = (page: Page): FetchRequest[] => page.requests.filter((request) => request.path.startsWith('api/goals'));
const readPaths = (page: Page): string[] => statsReads(page).map((request) => request.path);
// How often the delivery and the jobs were read. The explanations are read with every read of the jobs,
// for the same weeks and workspace.
const readCounts = (page: Page): [number, number] => {
  assert.deepEqual(page.requests.filter(({ path }) => path.startsWith('api/watcher')).map(({ path }) => path), readPaths(page).map((path) => path.replace('api/stats', 'api/watcher')));
  return [goalsReads(page).length, statsReads(page).length];
};
// Answers the newest read of a part.
async function answer(page: Page, part: 'delivery' | 'jobs', data: unknown, status = 200): Promise<void> {
  (part === 'delivery' ? goalsReads(page) : statsReads(page)).at(-1)!.respond(status, data);
  await page.flush();
}

// #stats opened, its jobs answered with data; the weekly delivery stays pending.
async function openStats(data: unknown = payload(), options: Parameters<typeof openPage>[1] = { landings: LANDINGS }): Promise<Page> {
  const page = await openPage('#stats', options);
  statsReads(page).at(-1)!.respond(200, data);
  await page.flush();
  return page;
}

const root = (page: Page): FakeElement => page.$('stats');
const view = (page: Page): FakeElement => page.$('stats-view');
const body = (page: Page): FakeElement => view(page).querySelector('.st-body')!;
const find = (page: Page, key: string): FakeElement => view(page).querySelector(`[data-st="${key}"]`)!;
const periodButton = (page: Page, weeks: number): FakeElement => find(page, `weeks-${weeks}`);
// How a part stands in words: its line, or the card of its failed read; nothing once it was read.
const standing = (page: Page, part: 'delivery' | 'jobs'): string => view(page).querySelectorAll('.st-status, .st-failed').find((node) => node.dataset.part === part)?.textContent ?? '';
// The period and the read times of the head.
const dates = (page: Page): string => view(page).querySelector('.st-dates')!.textContent;
const cards = (page: Page): FakeElement[] => body(page).querySelectorAll('.st-card');
const card = (page: Page, title: string): FakeElement => cards(page).find((one) => one.querySelector('h3')!.textContent.startsWith(title))!;
// The tiles of a section of the disclosure, and the first weekly tile (null while the weeks wait): the
// tile of the cost stands before it.
const tilesOf = (page: Page, title: string): string[] => body(page).querySelectorAll('.st-numbers-body section').find((section) => section.querySelector('h3')!.textContent === title)!.querySelectorAll('.st-tile').map((tile) => tile.textContent);
const landedTile = (page: Page): string | null => body(page).querySelectorAll('.gl-tiles .st-tile-value')[1]?.textContent ?? null;
// The first tile of the top grid: its label, its value, the line below and whether it is muted.
const costTile = (page: Page): [string, string, string, boolean] => {
  const tile = body(page).querySelector('.gl-tiles')!.children[0] as FakeElement;
  const [label, value, line] = ['.st-tile-label', '.st-tile-value', '.st-tile-sub'].map((part) => tile.querySelector(part)!.textContent) as [string, string, string];
  return [label, value, line, tile.classList.contains('gl-unknown')];
};
const jobRows = (page: Page): FakeElement[] => card(page, 'Tickets').querySelectorAll('tbody tr');
const hasFocus = (page: Page, key: string): void => assert.equal((page.document.activeElement as FakeElement | null)?.dataset.st, key);
const showAll = (page: Page): void => find(page, 'jobs-all').click();
// The closed lines that stand beside the tables when no warning is open.
const besideTables = (page: Page): string[] => (body(page).querySelector('.st-numbers')!.parentElement!.children as FakeElement[]).map((node) => node.querySelector('summary')!.textContent);
const tickets = (page: Page): string[] => jobRows(page).map((row) => row.querySelector('.st-tkey')!.textContent);
const sortButton = (page: Page, key: string): FakeElement => view(page).querySelector(`[data-st="sort-${key}"]`)!;
const filterTo = async (page: Page, workspace: string): Promise<void> => {
  const filter = page.$('workspace-filter');
  filter.value = workspace;
  filter.dispatch('change');
  await page.flush();
};
// Runs a step and answers the 60-second timers it started (a landing read's).
async function started(page: Page, step: () => void): Promise<Page['timers']> {
  const mark = page.timers.length;
  step();
  await page.flush();
  return page.timers.slice(mark).filter((timer) => timer.ms === LANDING_MS);
}
// A jobs event with these landings, and the 60-second timers it started.
const emitJobs = (page: Page, landings: unknown[]): Promise<Page['timers']> => started(page, () => page.streams.at(-1)!.emit('jobs', { jobs: LIVE, landings }));

const heading = (page: Page): FakeElement => root(page).querySelector('h2.st-title')!;

test('stats client: the top bar\'s Stats and the page select open #stats under the bar, marked Stats, with its workspace choice; Escape goes to the board', async () => {
  const board = await openPage('');
  assert.equal(root(board).hidden, true);
  const bar = board.$('topbar');
  const place = bar.parentElement;
  const current = (): Array<string | null> => ['open-board', 'open-stats'].map((id) => board.$(id).getAttribute('aria-current'));
  board.$('open-stats').click();
  await board.flush();
  assert.deepEqual([root(board).hidden, board.$('board').hidden, board.location.hash, readPaths(board)], [false, true, '#stats', ['api/stats?weeks=6']]);
  assert.deepEqual(root(board).children.map((child) => (child as FakeElement).id), ['stats-view']);
  assert.deepEqual([current(), board.$('page-select').value, board.$('workspace-filter').hidden], [[null, 'page'], 'stats', false]);
  assert.equal(board.document.activeElement, heading(board));
  // The count of what waits for the user stands at Board in the bar and in the tab here too.
  const shownCount = (): [boolean, string, string] => [board.$('board-count').hidden, board.$('board-count').textContent, board.document.title];
  assert.equal(board.$('board-count').closest('#open-board'), board.$('open-board'));
  assert.deepEqual([shownCount()[0], shownCount()[2]], [true, 'Stats · Software Factory']);
  board.streams.at(-1)!.emit('jobs', { jobs: [{ ...LIVE[0]!, ticket: 'N-1', state: 'needs_human', error: { code: 'max_turns', message: 'x' } }], landings: [] });
  assert.deepEqual(shownCount(), [false, '1', '(1) Stats · Software Factory']);
  board.streams.at(-1)!.emit('jobs', { jobs: LIVE, landings: [] });
  assert.equal(shownCount()[0], true);
  board.key('Escape');
  await board.flush();
  assert.deepEqual([root(board).hidden, board.$('board').hidden, board.location.hash], [true, false, '#board']);
  assert.deepEqual([current(), board.$('page-select').value], [['page', null], 'board']);

  const select = board.$('page-select');
  select.value = 'stats';
  select.dispatch('change');
  await board.flush();
  assert.deepEqual([root(board).hidden, board.location.hash, select.value, board.document.activeElement], [false, '#stats', 'stats', select]);
  assert.equal(bar.parentElement === place, true);
});

test('stats client: #stats opens with six weeks chosen and the focus on its heading, also after the data arrive; the period reads the jobs, the bar\'s workspace both parts; an older answer is ignored; Refresh reads both; the period stays for the next visit', async () => {
  const page = await openPage('#stats');
  assert.deepEqual([root(page).hidden, page.$('board').hidden], [false, true]);
  assert.deepEqual([goalsReads(page).map(({ path }) => path), readPaths(page)], [['api/goals'], ['api/stats?weeks=6']]);
  assert.equal(page.document.activeElement, heading(page));
  assert.deepEqual([standing(page, 'delivery'), standing(page, 'jobs')], ['Reading weekly delivery records…', 'Reading tickets and warnings…']);
  assert.deepEqual([6, 12].map((weeks) => [periodButton(page, weeks).textContent, periodButton(page, weeks).getAttribute('aria-pressed')]), [['Last 6 weeks', 'true'], ['Last 12 weeks', 'false']]);
  await answer(page, 'jobs', payload());
  assert.deepEqual([heading(page).textContent, page.document.activeElement, heading(page).getAttribute('tabindex')], ['Stats', heading(page), '-1']);
  assert.deepEqual([dates(page), standing(page, 'jobs')], ['28 Sep to 7 Nov 2026 · tickets read at 14:05', '']);
  // The head has no other words.
  assert.equal(view(page).querySelector('.st-head')!.textContent, 'Stats28 Sep to 7 Nov 2026 · tickets read at 14:05Last 6 weeksLast 12 weeksRefresh');

  periodButton(page, 12).click();
  await page.flush();
  assert.deepEqual([periodButton(page, 12).getAttribute('aria-pressed'), periodButton(page, 6).getAttribute('aria-pressed')], ['true', 'false']);
  // The chosen period again reads nothing.
  periodButton(page, 12).click();
  await filterTo(page, 'app');
  await filterTo(page, '');
  await filterTo(page, 'web');
  assert.deepEqual(readPaths(page), ['api/stats?weeks=6', 'api/stats?weeks=12', 'api/stats?weeks=12&workspace=app', 'api/stats?weeks=12', 'api/stats?weeks=12&workspace=web']);
  assert.deepEqual(goalsReads(page).map(({ path }) => path), ['api/goals', 'api/goals?workspace=app', 'api/goals', 'api/goals?workspace=web']);
  // The newest answer first, then an older one: the older is ignored.
  const reads = statsReads(page);
  reads[4]!.respond(200, payload({ period: { from: '2026-08-17', to: '2026-11-07' } }));
  await page.flush();
  reads[2]!.respond(200, payload({ period: { from: '2026-08-10', to: '2026-11-01' } }));
  await page.flush();
  assert.equal(dates(page), '17 Aug to 7 Nov 2026 · tickets read at 14:05');
  // The bar's workspace select is the only one: the page has none of its own, nor Back or What changed.
  assert.deepEqual(view(page).querySelectorAll('select'), []);
  assert.deepEqual(view(page).querySelectorAll('button').map((node) => node.textContent).filter((text) => /Refresh|Board|What changed|Esc/.test(text)), ['Refresh']);
  assert.doesNotMatch(view(page).textContent, /anonymi/);
  find(page, 'refresh').click();
  assert.deepEqual([goalsReads(page).at(-1)!.path, readPaths(page).at(-1), readCounts(page)], ['api/goals?workspace=web', 'api/stats?weeks=12&workspace=web', [5, 6]]);
  page.$('open-digest').click();
  page.$('open-stats').click();
  assert.deepEqual([readPaths(page).at(-1), periodButton(page, 12).getAttribute('aria-pressed')], ['api/stats?weeks=12&workspace=web', 'true']);
});

test('stats client: each part waits, shows and fails apart: Retry reads the failed one alone; a failed refresh keeps what the part showed, usable, with the time of that read, and the other part', async () => {
  const page = await openPage('#stats');
  // The delivery first: its tiles and charts beside the words of the other wait.
  await answer(page, 'delivery', delivery(4));
  assert.deepEqual([landedTile(page), standing(page, 'delivery'), standing(page, 'jobs'), cards(page).length], ['4', '', 'Reading tickets and warnings…', 0]);
  assert.equal(dates(page), '28 Sep to 7 Nov 2026 · weekly delivery read at 14:06');
  assert.equal(body(page).querySelectorAll('.gl-chart').length, 3);
  await answer(page, 'jobs', '', 500);
  assert.equal(standing(page, 'jobs'), 'Tickets and warnings could not be read (api/stats?weeks=6: HTTP 500).Retry');
  assert.equal(find(page, 'retry-jobs').getAttribute('aria-label'), 'Retry: Tickets and warnings');
  assert.equal(landedTile(page), '4');
  find(page, 'retry-jobs').focus();
  find(page, 'retry-jobs').click();
  assert.deepEqual([readCounts(page), standing(page, 'jobs')], [[1, 2], 'Tickets and warnings could not be read (api/stats?weeks=6: HTTP 500). Reading tickets and warnings…Retry']);
  await answer(page, 'jobs', payload());
  const read = '28 Sep to 7 Nov 2026 · weekly delivery read at 14:06 and tickets read at 14:05';
  assert.deepEqual([dates(page), standing(page, 'jobs'), jobRows(page).length, landedTile(page)], [read, '', 8, '4']);
  assert.equal(page.document.activeElement, view(page).querySelector('#st-warnings'), 'the focus of the Retry that went');

  // A refresh: both parts stay, marked in the head; the delivery fails, then the jobs. The times stay those
  // of what shows.
  find(page, 'refresh').click();
  assert.deepEqual([dates(page), standing(page, 'delivery'), standing(page, 'jobs'), landedTile(page), jobRows(page).length], [`${read} · updating…`, '', '', '4', 8]);
  await answer(page, 'delivery', '', 503);
  assert.equal(standing(page, 'delivery'), 'Weekly delivery could not be read (api/goals: HTTP 503). What shows is from the read before.Retry');
  assert.deepEqual([dates(page), landedTile(page), body(page).querySelectorAll('.gl-chart').length], [`${read} · updating tickets…`, '4', 3]);
  await answer(page, 'jobs', '', 500);
  assert.equal(standing(page, 'jobs'), 'Tickets and warnings could not be read (api/stats?weeks=6: HTTP 500). What shows is from the read before.Retry');
  assert.equal(dates(page), read);
  // What stands there still works: a sort and the twelve weeks of the charts.
  sortButton(page, 'cost').click();
  await page.flush();
  assert.equal(tickets(page)[0], 'T-1');
  find(page, 'retry-delivery').click();
  assert.deepEqual(readCounts(page), [3, 3]);
  assert.match(standing(page, 'delivery'), /from the read before\. Updating…Retry$/);
  await answer(page, 'delivery', delivery(5));
  assert.deepEqual([landedTile(page), standing(page, 'delivery')], ['5', '']);
  assert.match(standing(page, 'jobs'), /could not be read/);
  // Another period clears the jobs of the first one, with its failure; the delivery stays.
  periodButton(page, 12).click();
  assert.deepEqual([standing(page, 'jobs'), cards(page).length, landedTile(page), readCounts(page)], ['Reading tickets and warnings…', 0, '5', [3, 4]]);
});

test('stats client: the head says one read time when both parts were read within one shown minute, whatever their seconds, both with their names across a minute, and with their days across midnight', async () => {
  for (const [weekly, tickets, words] of [
    ['2026-11-07T12:05:00.000Z', '2026-11-07T12:05:59.999Z', '28 Sep to 7 Nov 2026 · read at 14:05'],
    ['2026-11-07T12:05:59.999Z', '2026-11-07T12:06:00.000Z', '28 Sep to 7 Nov 2026 · weekly delivery read at 14:05 and tickets read at 14:06'],
    // The same time of another day is not the same time.
    ['2026-11-06T12:05:00.000Z', '2026-11-07T12:05:00.000Z', '28 Sep to 7 Nov 2026 · weekly delivery read on 6 Nov 2026 at 14:05 and tickets read on 7 Nov 2026 at 14:05'],
    ['2026-11-06T21:58:00.000Z', '2026-11-06T22:04:00.000Z', '28 Sep to 7 Nov 2026 · weekly delivery read on 6 Nov 2026 at 23:58 and tickets read on 7 Nov 2026 at 00:04'],
  ] as const) {
    const page = await openStats(payload({ generated_at: tickets }));
    await answer(page, 'delivery', delivery(4, '2026-11-07', { generated_at: weekly }));
    assert.equal(dates(page), words);
  }
});

test('stats client: a period changed while the delivery read waits keeps that read, and its answer draws the new period; late answers after both filters changed, or after the page was left, are dropped', async () => {
  const page = await openPage('#stats');
  periodButton(page, 12).click();
  await page.flush();
  assert.deepEqual(readCounts(page), [1, 2]);
  await answer(page, 'delivery', delivery(4));
  assert.equal(body(page).querySelectorAll('.gl-chart')[0]!.querySelectorAll('title').length, 12);
  // The first period's jobs come late.
  statsReads(page)[0]!.respond(200, payload({ jobs: [] }));
  await page.flush();
  assert.equal(standing(page, 'jobs'), 'Reading tickets and warnings…');

  // The workspace and the period change: nothing of the old choice shows, and its answers are dropped.
  await filterTo(page, 'app');
  periodButton(page, 6).click();
  assert.deepEqual([landedTile(page), cards(page).length, body(page).querySelector('details.st-numbers')], [null, 0, null]);
  const [oldJobs, wrongPeriod] = statsReads(page).slice(1);
  oldJobs!.respond(200, payload());
  wrongPeriod!.respond(500, '');
  await page.flush();
  assert.deepEqual([standing(page, 'jobs'), cards(page).length], ['Reading tickets and warnings…', 0]);
  await answer(page, 'jobs', payload({ jobs: [JOBS[0]] }));
  await answer(page, 'delivery', delivery(7));
  assert.deepEqual([tickets(page), landedTile(page)], [['T-1'], '7']);

  // The page closes over two reads: their answers draw and start nothing, and the next visit reads anew.
  find(page, 'refresh').click();
  const late = [goalsReads(page).at(-1)!, statsReads(page).at(-1)!];
  page.$('open-digest').click();
  const timers = page.timers.length;
  late[0]!.respond(200, delivery(99, '2026-11-09'));
  late[1]!.respond(200, payload({ jobs: [] }));
  await page.flush();
  assert.equal(page.timers.slice(timers).some((timer) => timer.ms === 11_000), false);
  const before = readCounts(page);
  page.$('open-stats').click();
  assert.deepEqual([readCounts(page), landedTile(page), tickets(page)], [[before[0] + 1, before[1] + 1], '7', ['T-1']]);
  assert.match(dates(page), / · updating…$/);
});

test('stats client: a page that stood open over a Monday reads the older part once more by itself, eleven seconds later: also when the period changes and the first answer is still Sunday\'s; a newer read, a filter or leaving takes that wait away', async () => {
  const [SUNDAY, MONDAY] = ['2026-11-08', '2026-11-09'];
  const jobsOf = (day: string) => payload({ generated_at: `${day}T12:05:00.000Z`, period: { from: day === SUNDAY ? '2026-09-28' : '2026-10-05', to: day } });
  const waits = (page: Page) => page.timers.filter((timer) => timer.ms === 11_000 && !timer.cleared && !timer.fired);
  const page = await openPage('#stats');
  await answer(page, 'delivery', delivery(4, SUNDAY));
  await answer(page, 'jobs', jobsOf(SUNDAY));
  assert.equal(waits(page).length, 0);
  // After midnight the period changes: the jobs are of the new week, the delivery of the old one.
  periodButton(page, 12).click();
  await answer(page, 'jobs', { ...jobsOf(MONDAY), weeks: 12, period: { from: '2026-08-24', to: MONDAY } });
  assert.deepEqual([standing(page, 'delivery'), standing(page, 'jobs')], ['', '']);
  assert.equal(dates(page), '24 Aug to 9 Nov 2026 · weekly delivery read on 8 Nov 2026 at 14:06 and tickets read on 9 Nov 2026 at 14:05');
  assert.deepEqual([waits(page).length, readCounts(page)], [1, [1, 2]]);
  waits(page)[0]!.fire();
  await page.flush();
  assert.deepEqual([readCounts(page), landedTile(page)], [[2, 2], '4']);
  await answer(page, 'delivery', delivery(0, MONDAY));
  assert.deepEqual([landedTile(page), waits(page).length], ['0', 0]);

  // The first answer after the change is still Sunday's, of a service that kept it: the next read finds the difference.
  const kept = await openPage('#stats');
  await answer(kept, 'delivery', delivery(4, SUNDAY));
  await answer(kept, 'jobs', jobsOf(SUNDAY));
  periodButton(kept, 12).click();
  await answer(kept, 'jobs', jobsOf(SUNDAY));
  assert.equal(waits(kept).length, 0);
  find(kept, 'refresh').click();
  await answer(kept, 'delivery', delivery(0, MONDAY));
  assert.equal(waits(kept).length, 0, 'the jobs still wait');
  await answer(kept, 'jobs', jobsOf(SUNDAY));
  assert.equal(waits(kept).length, 1);
  waits(kept)[0]!.fire();
  assert.deepEqual(readCounts(kept), [2, 4]);
  // Once only: an answer that is still the old one starts no other wait, until the weeks agree again.
  await answer(kept, 'jobs', jobsOf(SUNDAY));
  assert.deepEqual([waits(kept).length, readCounts(kept)], [0, [2, 4]]);
  find(kept, 'refresh').click();
  await answer(kept, 'delivery', delivery(0, MONDAY));
  await answer(kept, 'jobs', jobsOf(MONDAY));
  assert.equal(waits(kept).length, 0);

  // A newer read, another workspace and leaving each cancel the wait.
  for (const [name, step] of [
    ['refresh', (of: Page) => find(of, 'refresh').click()], ['period', (of: Page) => periodButton(of, 12).click()], ['filter', (of: Page) => void filterTo(of, 'app')], ['leaving', (of: Page) => of.$('open-digest').click()],
  ] as const) {
    const open = await openPage('#stats');
    await answer(open, 'delivery', delivery(4, SUNDAY));
    await answer(open, 'jobs', jobsOf(MONDAY));
    assert.equal(waits(open).length, 1, name);
    step(open);
    await open.flush();
    assert.equal(waits(open).length, 0, name);
  }
});

test('stats client: the chosen workspace is removed while Stats shows it: the bar goes to All workspaces, both parts are read for it and a late answer of the old one is dropped; a week\'s panel closes and its focus goes to the bar\'s choice, or to the heading without one; the bar offers no removed workspace, and All workspaces counts its landings', async () => {
  const workspaces = async (page: Page, names: string[]): Promise<void> => {
    page.streams.at(-1)!.emit('workspaces', { workspaces: names.map(workspaceRow) });
    await page.flush();
  };
  const offered = (page: Page): string[] => page.$('workspace-filter').querySelectorAll('option').map((option) => option.getAttribute('value') ?? '');
  const page = await openPage('#stats');
  await filterTo(page, 'web');
  assert.deepEqual([goalsReads(page).at(-1)!.path, readPaths(page).at(-1)], ['api/goals?workspace=web', 'api/stats?weeks=6&workspace=web']);
  const old = [goalsReads(page).at(-1)!, statsReads(page).at(-1)!];
  await workspaces(page, ['app', 'api']);
  assert.deepEqual([page.$('workspace-filter').value, offered(page)], ['', ['', 'app', 'api']]);
  assert.deepEqual([goalsReads(page).at(-1)!.path, readPaths(page).at(-1), readCounts(page)], ['api/goals', 'api/stats?weeks=6', [3, 3]]);
  old[0]!.respond(200, delivery(99));
  old[1]!.respond(200, payload({ jobs: [] }));
  await page.flush();
  assert.deepEqual([landedTile(page), cards(page).length], [null, 0]);
  await answer(page, 'delivery', delivery(6));
  await answer(page, 'jobs', payload());
  // The records still have web's jobs and landings: they count here.
  assert.deepEqual([landedTile(page), jobRows(page).some((row) => row.querySelector('.st-ws')!.textContent === 'web')], ['6', true]);
  // Another snapshot of the same workspaces reads nothing.
  await workspaces(page, ['app', 'api']);
  assert.deepEqual(readCounts(page), [3, 3]);

  // With a week's panel open and the focus in it.
  for (const [left, focus] of [[['app', 'api'], 'workspace-filter'], [[], null]] as const) {
    const open = await openPage('#stats');
    await filterTo(open, 'web');
    const week = (delivery(1) as { weeks: Array<Record<string, unknown>> }).weeks;
    week[0]!.tickets = [{
      workspace: 'web', ticket: 'W-1', points: null, runs: 1, first_write: null, first_write_estimated: false, first_start: '2026-11-05T08:00:00.000Z', first_ready: null, landed_at: '2026-11-06T08:00:00.000Z', landing: 'merge_request', merged_at: null,
      to_merge_s: null, to_ready_s: null, claude_usd: { value: null, known: 0, unknown: 1 }, claude_tokens: { value: null, known: 0, unknown: 1 }, codex_tokens: { value: null, known: 0, unknown: 1 }, actions: { say: 0, settle: 0, accept: 0, quick_fix: 0 }, actions_user: 0, actions_chat: 0, actions_partial: false,
      findings_at_accept: 0, findings_unknown: 0, question_responses: { implementer: { answered: 0, duration: { value: null, known: 0, unknown: 0 } }, coordinator: { answered: 0, duration: { value: null, known: 0, unknown: 0 } } }, plan_approval_count: 0, plan_approval_times: [],
    }];
    await answer(open, 'delivery', delivery(1, '2026-11-07', { workspace: 'web', weeks: week }));
    const details = view(open).querySelector('details.st-numbers')!;
    details.open = true;
    details.dispatch('toggle');
    find(open, 'week-2026-11-02').click();
    assert.equal(open.document.activeElement, find(open, 'panel-close'));
    await workspaces(open, [...left]);
    assert.equal(view(open).querySelector('.gl-panel'), null);
    assert.deepEqual([open.$('workspace-filter').hidden, open.document.activeElement], [focus === null, focus === null ? heading(open) : open.$(focus)]);
  }
});

test('stats client: "No tickets yet"; Escape goes back to the Board; the job, ticket, digest and Board pages hide #stats, the Board also at no address', async () => {
  const page = await openPage('#stats');
  await answer(page, 'jobs', payload({ jobs: [], warnings: [], workspaces: [], roles: payload().roles.map((row) => ({ ...row, runs: 0 })) }));
  assert.equal(card(page, 'Tickets').querySelectorAll('p').at(-1)!.textContent, 'No tickets yet. The list fills in once the factory has run one.');

  // Escape in the bar's workspace select only blurs it; on the page it goes back to the board.
  page.$('workspace-filter').focus();
  page.key('Escape');
  assert.equal(root(page).hidden, false);
  periodButton(page, 6).focus();
  page.key('Escape');
  assert.deepEqual([root(page).hidden, page.$('board').hidden, page.location.hash], [true, false, '#board']);

  for (const [hash, shown] of [['#app/T-1', 'job'], ['#app/P-1/ticket', 'ticket'], ['#digest', 'digest'], ['#board', 'board'], ['', 'board'], ['#home', 'board']] as const) {
    page.location.hash = '#stats';
    page.window.dispatch('hashchange');
    await page.flush();
    assert.equal(root(page).hidden, false, hash);
    page.location.hash = hash;
    page.window.dispatch('hashchange');
    await page.flush();
    assert.deepEqual([root(page).hidden, page.$(shown).hidden, page.location.hash], [true, false, shown === 'board' ? '#board' : hash], hash);
  }
});

test('stats client: the landings seen at start read nothing; a new one reads at once, a reconnect\'s replay does not, another workspace\'s does not', async () => {
  // Seeded by the api/jobs answer: the stream's first list repeats it.
  const page = await openStats(payload(), { landings: LANDINGS, streamed: LANDINGS });
  assert.equal(statsReads(page).length, 1);
  const [window] = await emitJobs(page, [...LANDINGS, landing('app', 'N-1')]);
  assert.equal(statsReads(page).length, 2);
  assert.equal(statsReads(page)[1]!.path, 'api/stats?weeks=6');
  // Both parts are read again.
  assert.deepEqual(readCounts(page), [2, 2]);
  // A reconnect replays the list: nothing new, nothing waits for the window's end.
  const lost = page.streams.at(-1)!;
  lost.emit('error');
  await page.flush();
  page.timers.filter((timer) => !timer.fired && !timer.cleared && timer.ms !== LANDING_MS).forEach((timer) => timer.fire());
  await page.flush();
  assert.notEqual(page.streams.at(-1), lost);
  assert.deepEqual(await emitJobs(page, [...LANDINGS, landing('app', 'N-1')]), []);
  window!.fire();
  await page.flush();
  assert.equal(statsReads(page).length, 2);

  // Seeded by the stream's first list when api/jobs has no landings.
  const late = await openStats(payload(), { streamed: LANDINGS });
  assert.equal(statsReads(late).length, 1);
  await emitJobs(late, LANDINGS);
  assert.equal(statsReads(late).length, 1);
  await emitJobs(late, [...LANDINGS, landing('app', 'N-2')]);
  assert.equal(statsReads(late).length, 2);

  // The same ticket's other run is new; another workspace's landing reads nothing while the bar shows app.
  const other = await openStats(payload(), { landings: LANDINGS });
  await filterTo(other, 'app');
  assert.equal(statsReads(other).length, 2);
  assert.deepEqual(await emitJobs(other, [...LANDINGS, landing('web', 'W-1')]), []);
  assert.equal(statsReads(other).length, 2);
  await emitJobs(other, [...LANDINGS, landing('web', 'W-1'), landing('app', 'C-1', '2026-11-07T11:00:00.000Z')]);
  assert.deepEqual(readPaths(other).slice(2), ['api/stats?weeks=6&workspace=app']);

  // A landing while another page is shown reads nothing, and is not new when Stats opens.
  const away = await openPage('', { landings: LANDINGS });
  await emitJobs(away, [...LANDINGS, landing('app', 'N-3')]);
  assert.equal(statsReads(away).length, 0);
  away.$('open-stats').click();
  await away.flush();
  await emitJobs(away, [...LANDINGS, landing('app', 'N-3')]);
  assert.equal(statsReads(away).length, 1);
});

test('stats client: a landing read at once, the next ones in 60 seconds wait for their end and read once with the current period and filter; a user read keeps the window', async () => {
  const page = await openStats(payload(), { landings: LANDINGS });
  const [first] = await emitJobs(page, [...LANDINGS, landing('app', 'N-1')]);
  assert.equal(statsReads(page).length, 2);
  // A user read inside the window keeps it: the next landings wait.
  periodButton(page, 12).click();
  await page.flush();
  assert.equal(statsReads(page).length, 3);
  await emitJobs(page, [...LANDINGS, landing('app', 'N-1'), landing('app', 'N-2')]);
  await emitJobs(page, [...LANDINGS, landing('app', 'N-1'), landing('app', 'N-2'), landing('web', 'N-3')]);
  assert.equal(statsReads(page).length, 3);
  // The filter moves to web before the end: web's landing still matches; the reads have twelve weeks and web.
  await filterTo(page, 'web');
  assert.equal(statsReads(page).length, 4);
  const [second] = await started(page, () => first!.fire());
  assert.deepEqual(readPaths(page), ['api/stats?weeks=6', 'api/stats?weeks=6', 'api/stats?weeks=12', 'api/stats?weeks=12&workspace=web', 'api/stats?weeks=12&workspace=web']);
  // The delivery with each of them, but not for the period.
  assert.deepEqual(goalsReads(page).map(({ path }) => path), ['api/goals', 'api/goals', 'api/goals?workspace=web', 'api/goals?workspace=web']);
  // That read starts another window: a landing in it waits; at its end nothing else waits.
  assert.ok(second !== undefined);
  assert.deepEqual(await emitJobs(page, [...LANDINGS, landing('app', 'N-1'), landing('app', 'N-2'), landing('web', 'N-3'), landing('web', 'N-4')]), []);
  assert.equal(statsReads(page).length, 5);
  const [third] = await started(page, () => second.fire());
  assert.equal(statsReads(page).length, 6);
  assert.deepEqual(await started(page, () => third!.fire()), []);
  assert.equal(statsReads(page).length, 6);
  // The window over, a landing reads at once again.
  await emitJobs(page, [...LANDINGS, landing('app', 'N-1'), landing('app', 'N-2'), landing('web', 'N-3'), landing('web', 'N-4'), landing('web', 'N-5')]);
  assert.equal(statsReads(page).length, 7);

  // Waiting landings no longer shown by the filter read nothing at the end.
  const moved = await openStats(payload(), { landings: LANDINGS });
  const [movedWindow] = await emitJobs(moved, [...LANDINGS, landing('app', 'N-1')]);
  await emitJobs(moved, [...LANDINGS, landing('app', 'N-1'), landing('app', 'N-2')]);
  await filterTo(moved, 'web');
  assert.equal(statsReads(moved).length, 3);
  assert.deepEqual(await started(moved, () => movedWindow!.fire()), []);
  assert.equal(statsReads(moved).length, 3);
});

test('stats client: leaving the page drops the read waiting for the end of the 60 seconds; the window itself goes on', async () => {
  const page = await openStats(payload(), { landings: LANDINGS });
  const [window] = await emitJobs(page, [...LANDINGS, landing('app', 'N-1')]);
  await emitJobs(page, [...LANDINGS, landing('app', 'N-1'), landing('app', 'N-2')]);
  assert.equal(statsReads(page).length, 2);
  page.key('Escape');
  await page.flush();
  assert.equal(root(page).hidden, true);
  // Back on Stats within the window: the open reads; a new landing waits for the window's end.
  page.$('open-stats').click();
  await page.flush();
  assert.equal(statsReads(page).length, 3);
  await emitJobs(page, [...LANDINGS, landing('app', 'N-1'), landing('app', 'N-2'), landing('app', 'N-3')]);
  assert.equal(statsReads(page).length, 3);
  // Left again: at the window's end nothing reads.
  page.key('Escape');
  await page.flush();
  assert.deepEqual(await started(page, () => window!.fire()), []);
  assert.equal(statsReads(page).length, 3);
});

test('stats client: the order of the page: the tiles, the parts that wait, the open warnings, the charts, the closed tables, the explanations, the row of the recurring findings, Tickets, the notes; without an open warning no card and its closed lines beside the tables', async () => {
  const page = await openPage('#stats', { landings: LANDINGS });
  const order = (of: Page): string[] => (body(of).children as FakeElement[]).map((node) => node.dataset.part ?? (node.querySelector('h3') === null || node.classList.contains('st-folds') ? node.className : node.querySelector('h3')!.textContent));
  assert.deepEqual(order(page), ['st-head', 'st-tiles gl-tiles', 'delivery', 'jobs', 'watcher', 'st-findings']);
  await answer(page, 'jobs', payload({ notes: { truncated: 1, unreadable: 0, events_skipped: 0, digest_excluded: false } }));
  await answer(page, 'delivery', delivery(4));
  // The words of the wait stand where the card comes.
  assert.deepEqual(order(page), ['st-head', 'st-tiles gl-tiles', 'Warnings 5', 'st-charts gl-charts', 'st-folds', 'watcher', 'st-findings', 'Tickets 9', 'Notes']);
  const nothing = { usd: null, complete: true };
  page.requests.findLast(({ path }) => path.startsWith('api/watcher'))!.respond(200, { generated_at: payload().generated_at, period: payload().period, on: true, cost: nothing, job: nothing, readings: [], proposals: null });
  await page.flush();
  assert.deepEqual(order(page), ['st-head', 'st-tiles gl-tiles', 'Warnings 5', 'st-charts gl-charts', 'st-folds', 'Expensive and stopped tickets 0', 'st-findings', 'Tickets 9', 'Notes']);
  assert.deepEqual([besideTables(page), body(page).querySelector('details.st-numbers')!.open], [['All the numbers as tables'], false]);
  // Nothing repeats the count of the open warnings.
  assert.doesNotMatch(body(page).textContent, /open warning/);
  for (const [warnings, folds] of [[FOLDED, ['2 more, about archived tickets', 'How warnings are found']], [FOLDED.slice(1), ['1 more, about an archived ticket', 'How warnings are found']], [[], ['How warnings are found']]] as const) {
    const calm = await openStats(payload({ warnings }));
    await answer(calm, 'delivery', delivery(4));
    assert.deepEqual([order(calm), besideTables(calm)], [['st-head', 'st-tiles gl-tiles', 'st-charts gl-charts', 'st-folds', 'watcher', 'st-findings', 'Tickets 9'], ['All the numbers as tables', ...folds]]);
    assert.equal(body(calm).querySelectorAll('details').some((details) => details.open), false);
  }
});

test('stats client: the row of the recurring findings leads to them while the other parts wait and after they failed; its count is that of all workspaces, whatever is chosen; it is read on entry and with Refresh, not for a period, a workspace, a Retry or a new landing', async () => {
  const kind = { id: 'kind-1', sentence: 'One.', check: 'rule', findings: 3, tickets: 2, examples: [] };
  const report = [
    { workspace: 'app', state: 'kinds', date: '2026-11-07', findings: 12, tickets: 5, kinds: [kind, { ...kind, id: 'kind-2' }] },
    { workspace: 'web', state: 'kinds', date: '2026-11-06', findings: 11, tickets: 4, kinds: [kind] },
  ];
  const page = await openPage('#stats', { landings: LANDINGS });
  const findingsReads = (): FetchRequest[] => page.requests.filter(({ path }) => path.startsWith('api/checks'));
  const row = (): Array<string | null> => {
    const node = body(page).querySelector('.st-findings')!;
    return [node.querySelector('a')!.getAttribute('href'), node.querySelector('.st-findings-count')!.textContent, node.querySelector('.st-findings-scope')!.textContent];
  };
  const shows = (count: string): string[] => ['#settings/checks', count, 'All workspaces · 30 days at each workspace’s last grouping'];
  assert.deepEqual(row(), shows('Loading…'));
  findingsReads()[0]!.respond(200, report);
  await page.flush();
  const counted = shows('3 kinds that the reviews keep finding');
  assert.deepEqual(row(), counted);
  // Each of the others fails in turn.
  await answer(page, 'delivery', '', 500);
  assert.deepEqual(row(), counted);
  await answer(page, 'jobs', '', 500);
  page.requests.findLast(({ path }) => path.startsWith('api/watcher'))!.respond(500, '');
  await page.flush();
  assert.deepEqual([row(), view(page).querySelectorAll('.st-failed').length], [counted, 3]);
  find(page, 'retry-jobs').click();
  await answer(page, 'jobs', payload());
  assert.deepEqual([row(), findingsReads().length], [counted, 1]);

  periodButton(page, 12).click();
  await page.flush();
  assert.deepEqual([row(), findingsReads().length], [counted, 1]);
  await filterTo(page, 'web');
  assert.deepEqual([row(), findingsReads().length], [counted, 1]);
  const before = statsReads(page).length;
  await emitJobs(page, [...LANDINGS, landing('web', 'N-1')]);
  assert.deepEqual([statsReads(page).length, row(), findingsReads().length], [before + 1, counted, 1], 'the landing read the page');
  find(page, 'refresh').click();
  assert.deepEqual([row(), findingsReads().map(({ path }) => path)], [counted, ['api/checks', 'api/checks']]);
  // The answer draws the row again with the focus on its link.
  find(page, 'findings').focus();
  findingsReads()[1]!.respond(200, report.slice(1));
  await page.flush();
  assert.deepEqual(row(), shows('1 kind that the reviews keep finding'));
  hasFocus(page, 'findings');
});

// The roles of an answer: each that costs has a cost of its own, unless costs gives another.
const COSTS = { implementer: 5258.4, claude_review: 1200, simplify: 30, last_review: 99, task_check: 2055.4, digest: 20.12, explanation: 3, watcher: 2 };
const rolesOf = (costs: Partial<typeof COSTS> = COSTS, incomplete: readonly string[] = []) => [
  ...Object.entries(costs).map(([role, usd]) => ({ role, cost_usd: usd, complete: !incomplete.includes(role), tokens: null, runs: 3 })),
  { role: 'codex_gate', cost_usd: null, complete: true, tokens: { input: 1000, cached_input: 500, output: 100 }, runs: 12 },
];
const totalsOf = (cost: number) => ({ ...payload().totals, cost_usd: cost });
const SHARE = 'in 6 weeks · Implement 61%';
// The rows of the table with the parts of the cost, after its head.
const costParts = (page: Page): string[][] => find(page, 'scroll-cost').querySelectorAll('tbody tr').map((row) => (row.children as FakeElement[]).map((cell) => cell.textContent));

test('stats client: the tile of the cost has the sum and the share of Implement; the closed table "What the cost went on" its four parts, each of its own roles, with grouped thousands and cents under $100; an incomplete role says "At least" at the sum and at its own part alone, and the share is a dash; a role without a row counts as nothing', async () => {
  const label = 'Cost at API prices';
  const page = await openStats(payload({ totals: totalsOf(8667.92), roles: rolesOf() }));
  assert.deepEqual(costTile(page), [label, '$8,668', SHARE, false]);
  assert.deepEqual(costParts(page), [['Implement', '$5,258'], ['Plan checks', '$2,055'], ['Reviews and own steps', '$1,299'], ['Other costs', '$55.12']]);
  // The table stands closed at the end of the tables.
  const fold = body(page).querySelector('.st-numbers-body')!.children.at(-1) as FakeElement;
  assert.deepEqual([fold.tagName, fold.open, fold.querySelector('summary')!.textContent, fold.querySelector('p')!.textContent], ['DETAILS', false, 'What the cost went on', 'Codex has no price and is not counted.']);
  await answer(page, 'delivery', delivery(4));
  assert.equal((body(page).querySelector('.st-numbers-body')!.children.at(-1) as FakeElement).querySelector('summary')!.textContent, 'What the cost went on');

  // Each role alone, whole and incomplete, in its part.
  for (const [role, part] of [['implementer', 0], ['task_check', 1], ['claude_review', 2], ['last_review', 2], ['simplify', 3], ['digest', 3], ['explanation', 3], ['watcher', 3]] as const) {
    const parts = (word: string): string[][] => ['Implement', 'Plan checks', 'Reviews and own steps', 'Other costs'].map((name, index) => [name, index === part ? `${word}$55.00` : '$0.00']);
    const alone = await openStats(payload({ totals: totalsOf(55), roles: rolesOf({ [role]: 55 }) }));
    assert.deepEqual([costTile(alone), costParts(alone)], [[label, '$55.00', `in 6 weeks · Implement ${part === 0 ? 100 : 0}%`, false], parts('')], role);
    const partial = await openStats(payload({ totals: totalsOf(55), roles: rolesOf({ [role]: 55 }, [role]) }));
    assert.deepEqual([costTile(partial), costParts(partial)], [[label, 'At least $55.00', 'in 6 weeks · Implement –', false], parts('At least ')], role);
  }
  // What the gate left out is no price. Nothing has no share.
  const gate = rolesOf().map((row) => (row.role === 'codex_gate' ? { ...row, complete: false } : row));
  assert.deepEqual(costTile(await openStats(payload({ totals: totalsOf(8667.92), roles: gate }))), [label, '$8,668', SHARE, false]);
  assert.deepEqual(costTile(await openStats(payload({ totals: totalsOf(0), roles: rolesOf({}) }))), [label, '$0.00', 'in 6 weeks · Implement –', false]);

  // No job in the period, but plan checks.
  const none = { cost_usd: 12.4, codex_tokens: { input: 0, cached_input: 0, output: 0 }, jobs_started: 0, jobs_finished: { total: 0, pushed: 0, aborted: 0, failed: 0 }, median_time_to_ready_s: null, median_iterations: null };
  const planned = await openStats(payload({ jobs: [], warnings: [], totals: none, roles: rolesOf({ task_check: 12.4 }) }));
  assert.deepEqual(costTile(planned), [label, '$12.40', 'in 6 weeks · Implement 0%', false]);
  assert.match(body(planned).querySelector('.st-numbers-body')!.textContent, /No jobs in this period: their tokens and times show once one has run\./);
});

test('stats client: the tile of the cost stands first in every state: before either answer, with the jobs first and with the weeks first; "Not read" after a failed first read until its Retry; a later read, also a failed one, keeps the amount; another period or workspace takes it away at once', async () => {
  const label = 'Cost at API prices';
  const [reading, amount] = [[label, 'Reading…', 'in 6 weeks', true], [label, '$8,668', SHARE, false]];
  const answered = (extra: Record<string, unknown> = {}) => payload({ totals: totalsOf(8667.92), roles: rolesOf(), ...extra });
  const count = (page: Page): number => body(page).querySelectorAll('.gl-tiles .st-tile').length;

  const jobsFirst = await openPage('#stats');
  assert.deepEqual([costTile(jobsFirst), count(jobsFirst)], [reading, 1]);
  await answer(jobsFirst, 'jobs', answered());
  assert.deepEqual([costTile(jobsFirst), count(jobsFirst)], [amount, 1]);
  await answer(jobsFirst, 'delivery', delivery(4));
  assert.deepEqual([costTile(jobsFirst), count(jobsFirst), landedTile(jobsFirst)], [amount, 5, '4']);

  const page = await openPage('#stats');
  await answer(page, 'delivery', delivery(4));
  assert.deepEqual([costTile(page), count(page), landedTile(page)], [reading, 5, '4']);
  await answer(page, 'jobs', '', 500);
  assert.deepEqual([costTile(page), landedTile(page)], [[label, 'Not read', 'in 6 weeks', true], '4']);
  find(page, 'retry-jobs').click();
  assert.deepEqual(costTile(page), reading);
  await answer(page, 'jobs', answered());
  assert.deepEqual(costTile(page), amount);

  // A later read that waits, and one that fails.
  find(page, 'refresh').click();
  assert.deepEqual(costTile(page), amount);
  await answer(page, 'jobs', '', 500);
  assert.match(standing(page, 'jobs'), /could not be read/);
  assert.deepEqual(costTile(page), amount);

  // Another period, another workspace: the old amount is gone, also when its answer comes late.
  periodButton(page, 12).click();
  assert.deepEqual(costTile(page), [label, 'Reading…', 'in 12 weeks', true]);
  await answer(page, 'jobs', answered({ weeks: 12 }));
  assert.deepEqual(costTile(page), [label, '$8,668', SHARE.replace('6 weeks', '12 weeks'), false]);
  await filterTo(page, 'web');
  assert.deepEqual([costTile(page), landedTile(page)], [[label, 'Reading…', 'in 12 weeks', true], null]);
  const late = statsReads(page).at(-1)!;
  await filterTo(page, 'app');
  late.respond(200, answered({ weeks: 12 }));
  await page.flush();
  assert.deepEqual(costTile(page), [label, 'Reading…', 'in 12 weeks', true]);
  await answer(page, 'jobs', answered({ weeks: 12, totals: totalsOf(1234.5), roles: rolesOf({ implementer: 1234.5 }) }));
  assert.deepEqual(costTile(page), [label, '$1,235', 'in 12 weeks · Implement 100%', false]);
});

test('stats client: "Jobs in the period" begins the disclosure with its exact lines (the Codex gate in input and output tokens, no run counts, no cost, which stands at the top); a median without a job and an empty period say so in words', async () => {
  const page = await openStats();
  assert.deepEqual(tilesOf(page, 'Jobs in the period'), [
    'Codex gate tokens2.1MInput and output', 'Jobs started242', 'Jobs finished228217 pushed, 4 aborted, 7 failed',
    'Median time to ready1.6hFrom start to ready', 'Median review rounds2Of the pushed jobs',
  ]);
  await answer(page, 'delivery', delivery(4));
  assert.equal(body(page).querySelector('.st-numbers-body')!.querySelector('h3')!.textContent, 'Jobs in the period');
  const early = await openStats(payload({ totals: { ...payload().totals, median_time_to_ready_s: null, median_iterations: null } }));
  assert.deepEqual(tilesOf(early, 'Jobs in the period').slice(3), ['Median time to readyNone yetNo job became ready in this period', 'Median review roundsNone yetNo job was pushed in this period']);

  const none = { cost_usd: 0, codex_tokens: { input: 0, cached_input: 0, output: 0 }, jobs_started: 0, jobs_finished: { total: 0, pushed: 0, aborted: 0, failed: 0 }, median_time_to_ready_s: null, median_iterations: null };
  const empty = await openStats(payload({ jobs: [], warnings: [], totals: none }));
  assert.match(body(empty).querySelector('.st-numbers-body')!.textContent, /No jobs in this period: their tokens and times show once one has run\./);
  assert.equal(card(empty, 'Tickets').querySelectorAll('p').at(-1)!.textContent, 'No tickets in this period.');
});

test('stats client: the card counts and lists the open warnings alone, newest first, with labels, times and links; those about archived tickets and the rules folded in it; disclosures stay open across a redraw', async () => {
  const page = await openStats();
  const warnings = card(page, 'Warnings');
  assert.equal(warnings.querySelector('h3')!.textContent, 'Warnings 5');
  assert.equal(warnings.querySelector('h3')!.id, 'st-warnings');
  assert.equal(warnings.querySelector('.st-card-head')!.textContent, 'Warnings 5Jobs and days far from the usual.');
  const [open, folded] = warnings.querySelectorAll('.st-warn');
  const rowOf = (row: FakeElement) => [row.querySelector('.st-wlabel')!.textContent, row.querySelector('.st-warn-text')!.textContent.slice(0, 10), row.querySelector('.st-when')!.textContent,
    row.querySelector('a')?.textContent ?? null, row.querySelector('a')?.href ?? null];
  assert.deepEqual(open!.querySelectorAll('li').map(rowOf), [
    ['Costly day', '2026-11-08', '2026-11-09 00:00', null, null],
    ['Unusual job', 'T-1: cost ', '2026-11-07 12:00', 'Open the job', '#app/T-1'],
    ['Review churn', 'P-2 stoppe', '2026-11-07 11:00', 'Open the job', '#web/P-2'],
    ['Stage failing', 'The plan c', '2026-11-06 14:02', 'Open the ticket', '#app/P-1/ticket'],
    ['Stage failing', 'The digest', '2026-11-06 08:00', 'Open the Digest', '#digest/20261106T060000Z-scheduled'],
  ]);
  const disclosures = warnings.querySelectorAll('details');
  assert.deepEqual(disclosures.map((one) => [one.querySelector('summary')!.textContent, one.open]), [['2 more, about archived tickets', false], ['How warnings are found', false]]);
  assert.equal(folded!.parentElement, disclosures[0]);
  assert.deepEqual(folded!.querySelectorAll('li').map(rowOf), [
    ['Unusual job', 'OLD-9: 12 ', '2026-11-07 13:00', null, null],
    ['Review churn', 'C-1: revie', '2026-11-05 12:00', null, null],
  ]);
  assert.equal(disclosures[1]!.querySelectorAll('li').length, 8);
  // Opened, both stay open when the page draws again (a sort).
  for (const one of disclosures) {
    one.open = true;
    one.dispatch('toggle');
  }
  sortButton(page, 'cost').click();
  await page.flush();
  assert.deepEqual(card(page, 'Warnings').querySelectorAll('details').map((one) => one.open), [true, true]);

  const mixed = await openStats(payload({ warnings: [...WARNINGS.slice(0, 2), FOLDED[0]!] }));
  assert.deepEqual([card(mixed, 'Warnings').querySelector('h3')!.textContent, card(mixed, 'Warnings').querySelectorAll('summary').map((one) => one.textContent)],
    ['Warnings 2', ['1 more, about an archived ticket', 'How warnings are found']]);
  const none = await openStats(payload({ warnings: WARNINGS.slice(0, 1) }));
  assert.deepEqual([card(none, 'Warnings').querySelector('h3')!.textContent, card(none, 'Warnings').querySelectorAll('summary').map((one) => one.textContent)], ['Warnings 1', ['How warnings are found']]);
});

test('stats client: when the last open warning goes, an open fold moves beside the tables, stays open and keeps the focus; the focus of a warning, of the heading, of a fold that went and of a Retry that succeeded goes to "How warnings are found"', async () => {
  const again = async (page: Page, warnings: unknown[]): Promise<void> => {
    find(page, 'refresh').click();
    await answer(page, 'jobs', payload({ warnings }));
  };
  for (const key of ['archived', 'rules']) {
    const page = await openStats();
    const fold = find(page, key).closest('details')!;
    fold.open = true;
    fold.dispatch('toggle');
    find(page, key).focus();
    // Beside the tables, back into the card with the next open warning, and out again.
    for (const [warnings, beside] of [[FOLDED, true], [WARNINGS, false], [FOLDED, true]] as const) {
      await again(page, [...warnings]);
      hasFocus(page, key);
      const moved = find(page, key).closest('details')!;
      assert.deepEqual([moved.open, moved.parentElement!.querySelector('.st-numbers') !== null], [true, beside], key);
    }
  }
  for (const [selector, before, after] of [['.st-warn a', WARNINGS, FOLDED], ['#st-warnings', WARNINGS, []], ['[data-st="archived"]', FOLDED, []]] as const) {
    const page = await openStats(payload({ warnings: before }));
    find(page, 'refresh').click();
    view(page).querySelector(selector)!.focus();
    await answer(page, 'jobs', payload({ warnings: after }));
    hasFocus(page, 'rules');
  }
  const failed = await openPage('#stats');
  await answer(failed, 'jobs', '', 500);
  find(failed, 'retry-jobs').focus();
  find(failed, 'retry-jobs').click();
  hasFocus(failed, 'retry-jobs');
  await answer(failed, 'jobs', payload({ warnings: [] }));
  hasFocus(failed, 'rules');
});

test('stats client: the table Tickets: its columns and caption, state chips with the exact-run landing proof, the archive\'s keys, workspace lines and dots per workspace', async () => {
  const page = await openStats();
  showAll(page);
  const jobs = card(page, 'Tickets');
  assert.equal(jobs.querySelector('.st-card-head')!.textContent, 'Tickets 9Counts runs in the period and all unfinished runs, up to 200 by recorded cost.');
  assert.deepEqual(jobs.querySelectorAll('thead th').map((th) => th.textContent), ['Ticket', 'State', 'Started ↓', 'Rounds', 'Cost', 'Time to ready']);
  const cells = jobRows(page).map((row) => (row.children as FakeElement[]).map((cell) => cell.textContent));
  assert.deepEqual(cells, [
    ['T-1Title T-1app', 'Working', '2026-11-06 10:00', '2', 'at least $1.50', '—'],
    ['T-1Title T-1web', 'Pushed', '2026-11-05 10:00', '3', '$4.00', '1.0h'],
    ['P-2Title P-2web', 'Pushed', '2026-11-04 10:00', '1', '$2.00', '30m'],
    ['C-1Title C-1app', 'Landed', '2026-11-01 12:00', '2', '$1.50', '—'],
    ['C-1Title C-1app', 'Pushed', '2026-10-30 12:00', '2', '$1.50', '—'],
    ['M-3Title M-3web', 'Landed', '2026-10-29 12:00', '2', '$1.50', '—'],
    ['U-5Title U-5app', 'Pushed', '2026-10-28 12:00', '2', '$1.50', '—'],
    ['A-4Title A-4app', 'Archived', '2026-10-27 12:00', '2', '$1.50', '—'],
    ['T-1Title T-1app', 'Archived', '2026-10-26 12:00', '2', '$1.50', '—'],
  ]);
  assert.deepEqual(jobRows(page).map((row) => row.querySelector('.st-chip')!.className.replace('st-chip st-chip-', '')), ['run', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'off', 'off']);
  // The dots: app's T-1 and web's P-2 (live, warned); not web's T-1 nor the archived C-1.
  assert.deepEqual(jobRows(page).map((row) => row.querySelector('.st-dot') !== null), [true, false, true, false, false, false, false, false, false]);
  assert.equal(jobRows(page)[0]!.querySelector('.st-dot')!.getAttribute('aria-label'), 'Open warning');
  // Live keys open the Stream; archived ones the archived Task when the archive has it, else plain text.
  const keyOf = (row: FakeElement) => {
    const key = row.querySelector('.st-tkey')!;
    return [key.tagName, key.tagName === 'A' ? key.href : key.dataset.task ?? null];
  };
  assert.deepEqual(jobRows(page).map(keyOf), [
    ['A', '#app/T-1'], ['A', '#web/T-1'], ['A', '#web/P-2'], ['BUTTON', 'app/C-1'], ['BUTTON', 'app/C-1'], ['SPAN', null], ['SPAN', null], ['SPAN', null], ['BUTTON', 'app/T-1'],
  ]);
  // The archived T-1, though a newer live T-1 shares its key, opens the archived Task.
  jobRows(page)[8]!.querySelector('.st-tkey')!.click();
  await page.flush();
  assert.equal(page.$('drawer').hidden, false);
  assert.equal(page.requests.at(-1)!.path, 'api/tickets/app/T-1/task?archived=1');
  assert.equal(page.location.hash, '#stats');

  // One workspace in the bar: no workspace line.
  await filterTo(page, 'app');
  statsReads(page).at(-1)!.respond(200, payload());
  await page.flush();
  assert.deepEqual(jobRows(page).map((row) => row.querySelector('.st-ws')), Array(9).fill(null));
});

test('stats client: the tickets snapshot updates the archived keys; every live state has its label and tone', async () => {
  const page = await openStats(payload(), { landings: LANDINGS, archived: [] });
  assert.equal(jobRows(page)[3]!.querySelector('.st-tkey')!.tagName, 'SPAN');
  page.streams.at(-1)!.emit('tickets', { tickets: [ticketRow('P-1')], archived: [{ workspace: 'web', ticket: 'M-3', title: 'M-3' }, { workspace: 'app', ticket: 'C-1', title: 'C-1' }] });
  await page.flush();
  assert.deepEqual(jobRows(page).slice(3, 7).map((row) => row.querySelector('.st-tkey')!.dataset.task ?? null), ['app/C-1', 'app/C-1', 'web/M-3', null]);

  const states = [['starting', 'Working', 'run'], ['working', 'Working', 'run'], ['awaiting_review', 'Working', 'run'], ['preparing_mr', 'Working', 'run'],
    ['waiting_limit', 'Waiting for limits', 'you'], ['paused', 'Paused', 'off'], ['needs_human', 'Needs you', 'you'], ['ready_for_human_review', 'Review', 'you'],
    ['handed_over', 'In your checkout', 'you'], ['pushed', 'Pushed', 'ok'], ['aborted', 'Aborted', 'bad'], ['failed', 'Failed', 'bad'],
    ['running_step', 'Working', 'run'], ['completed', 'Results', 'ok']] as const;
  const all = await openStats(payload({ jobs: states.map(([state], index) => statsJob(`S-${index}`, { state })) }));
  showAll(all);
  assert.deepEqual(jobRows(all).map((row) => [row.querySelector('.st-chip')!.textContent, row.querySelector('.st-chip')!.className]),
    states.map(([, label, tone]) => [label, `st-chip st-chip-${tone}`]));
});

test('stats client: each archived completed row has a real link to the results of its own run beside its ticket; no other row has one; it keeps the focus across a redraw and opens the page of that run', async () => {
  const completed = (ticket: string, extra: Record<string, unknown>) => statsJob(ticket, { state: 'completed', archived: true, completed_at: '2026-11-06T22:40:00.000Z', ...extra });
  const [newer, older] = ['2026-11-05T10:00:00.000Z', '2026-11-04T10:00:00.000Z'];
  const page = await openStats(payload({
    jobs: [
      completed('C-1', { created_at: newer }), completed('C-1', { created_at: older }), completed('C-1', { workspace: 'web', created_at: older }), completed('D-1', { archived: false }),
      statsJob('A-1', { archived: true, state: 'aborted' }), statsJob('P-1', { archived: true, state: 'pushed' }),
    ],
  }));
  const links = (): FakeElement[] => jobRows(page).flatMap((row) => row.querySelectorAll('a').filter((link) => link.textContent === 'View results'));
  const hash = (workspace: string, run: string): string => `#archive/${workspace}/C-1/${encodeURIComponent(run)}/mr`;
  assert.deepEqual(links().map((link) => link.href).sort(), [hash('app', newer), hash('app', older), hash('web', older)].sort());
  // The archived Task keeps its button beside the link.
  const row = jobRows(page).find((each) => each.querySelectorAll('a').some((link) => link.href === hash('app', older)))!;
  assert.deepEqual([row.querySelector('.st-tkey')!.tagName, row.querySelector('.st-tkey')!.dataset.task], ['BUTTON', 'app/C-1']);
  const link = (): FakeElement => links().find((each) => each.href === hash('app', older))!;
  link().focus();
  page.streams.at(-1)!.emit('tickets', { tickets: [ticketRow('P-1')], archived: [] });
  await page.flush();
  assert.equal(page.document.activeElement, link());

  page.location.hash = link().href;
  page.window.dispatch('hashchange');
  await page.flush();
  assert.deepEqual([page.$('archived-mr').hidden, page.$('stats').hidden, page.requests.at(-1)!.path], [false, true, `api/jobs/app/C-1/archived-mr?run=${encodeURIComponent(older)}`]);
});

test('stats client: a run completed without a change says so with its end, active and archived; another row has no end', async () => {
  const completed = (ticket: string, extra: Record<string, unknown>) => statsJob(ticket, { state: 'completed', completed_at: '2026-11-06T22:40:00.000Z', ...extra });
  const page = await openStats(payload({ jobs: [completed('D-1', {}), completed('D-2', { archived: true }), statsJob('A-1', { archived: true, state: 'aborted' })] }));
  assert.deepEqual(jobRows(page).map((row) => [row.children[1]!.textContent, row.querySelector('.st-chip')!.className]), [
    ['ResultsEnded 2026-11-07 00:40', 'st-chip st-chip-ok'], ['ResultsEnded 2026-11-07 00:40', 'st-chip st-chip-ok'], ['Archived', 'st-chip st-chip-off'],
  ]);
});

test('stats client: the runs completed without a change stand in Jobs finished and in a section after it, in both periods, from the answer of the jobs alone; a period without one has neither', async () => {
  const finished = { total: 230, pushed: 217, aborted: 4, failed: 7 };
  const totals = (completed?: number) => ({ ...payload().totals, jobs_finished: { ...finished, ...(completed === undefined ? {} : { completed }) } });
  const sections = (page: Page): string[] => body(page).querySelectorAll('.st-numbers-body section').map((section) => section.querySelector('h3')!.textContent);
  const section = (page: Page): FakeElement => body(page).querySelectorAll('.st-numbers-body section').find((one) => one.querySelector('h3')!.textContent === 'Completed without a change')!;
  const runs = { weeks: [{ week: '2026-11-02', count: 2 }, { week: '2026-10-26', count: 0 }], median_elapsed_s: 5820, cost_usd: 3.5, cost_complete: true };
  // The delivery's read is still out.
  const page = await openStats(payload({ totals: totals(2), completed_runs: runs }));
  assert.deepEqual(sections(page), ['Jobs in the period', 'Reviews and checks', 'Completed without a change']);
  assert.equal(tilesOf(page, 'Jobs in the period')[2], 'Jobs finished230217 pushed, 4 aborted, 7 failed, 2 completed without a change');
  assert.equal(section(page).querySelector('p')!.textContent, '2 runs completed without a change. Median time from Start to completion was 1.6h. Measured cost was $3.50.');
  assert.deepEqual(section(page).querySelectorAll('thead th').map((node) => node.textContent), ['Week starting', 'Completed runs']);
  assert.deepEqual(section(page).querySelectorAll('tbody tr').map((row) => (row.children as FakeElement[]).map((cell) => cell.textContent)), [['2026-11-02', '2'], ['2026-10-26', '0']]);
  await answer(page, 'delivery', delivery(4));
  assert.deepEqual(sections(page).slice(0, 4), ['Jobs in the period', 'Reviews and checks', 'Completed without a change', 'Weekly delivery']);

  // Twelve weeks: that answer's own numbers.
  periodButton(page, 12).click();
  await page.flush();
  await answer(page, 'jobs', payload({ weeks: 12, totals: totals(1), completed_runs: { weeks: [{ week: '2026-11-02', count: 1 }], median_elapsed_s: null, cost_usd: 0, cost_complete: false } }));
  assert.equal(section(page).querySelector('p')!.textContent, '1 run completed without a change. No completion time could be measured. Measured cost was at least $0.00.');
  const free = await openStats(payload({ totals: totals(1), completed_runs: { ...runs, weeks: [{ week: '2026-11-02', count: 1 }], cost_usd: null, cost_complete: false } }));
  assert.match(section(free).querySelector('p')!.textContent, / No cost was recorded\.$/);

  for (const weeks of [6, 12]) {
    const none = await openStats(payload({ weeks, totals: totals() }));
    assert.deepEqual([sections(none), tilesOf(none, 'Jobs in the period')[2]], [['Jobs in the period', 'Reviews and checks'], 'Jobs finished230217 pushed, 4 aborted, 7 failed']);
  }
});

const CHECK_HEAD = ['Check', 'Runs', 'Serious findings', 'Fixed', 'Dropped or left', 'Cost', 'Time', 'Cost per fix'];
const ONLY_HEAD = [...CHECK_HEAD.slice(0, 5), 'Only this one saw', ...CHECK_HEAD.slice(5)];
const CHECK_WORDS = 'Serious means blocker or major. Inferred means that a later version was read and nobody raised the finding again.';
const NO_PLANS = 'No records in this period: Claude plan check, Codex plan check.';
const NOTHING_COMPARED = 'Nothing in this period was read by more than one reader, so what only one of them saw is not known.';
const comparedWords = (read: string): string => `${read} The lower number counts findings at places where the others found nothing serious, the higher one adds those that they may have described in other words.`;
const DEFECTS = 'Defects found after a landing stand under Weekly delivery, in the column Recorded linked bugs. Only those count that somebody linked with a ticket, and they do not say which check missed them.';
interface ChecksSection {
  table: string[][] | null;
  lines: string[];
}
// The section "Reviews and checks": its table with the head first (null without one), and its lines.
async function checksShown(rows: unknown[], rounds = 0, plans = 0): Promise<ChecksSection> {
  return checksOn(await openStats(payload({ reviews_and_checks: rows, rounds_compared: rounds, plan_checks_compared: plans })));
}
function checksOn(page: Page): ChecksSection {
  const section = body(page).querySelectorAll('.st-numbers-body section').find((one) => one.querySelector('h3')!.textContent === 'Reviews and checks')!;
  const table = section.querySelectorAll('tr').map((row) => (row.children as FakeElement[]).map((cell) => cell.textContent));
  return { table: section.querySelector('table') === null ? null : table, lines: section.querySelectorAll('p').map((line) => line.textContent) };
}

test('stats client: "Reviews and checks" has a row for the Codex gate in tokens and one for the Claude review in dollars, with what is failed, open, unknown and inferred in words', async () => {
  const codex = checkRow('codex_gate', { runs: 44, failed: 3, serious: 14, fixed: 9, inferred: 4, dropped: 2, open: 2, unknown: 1, tokens: 1_210_000, seconds: 5400 });
  const claude = checkRow('claude_review', { runs: 31, serious: 3, fixed: 2, dropped: 1, usd: 2.4, seconds: 1440 });
  assert.deepEqual(await checksShown([codex, claude]), {
    table: [
      CHECK_HEAD,
      ['Codex gate', '44 (3 failed)', '14, 2 still open, 1 with an unknown end', '9, 4 of them inferred', '2', '1.2M tokens', '1.5h', '134k tokens · 10m'],
      ['Claude review', '31', '3', '2', '1', '$2.40', '24m', '$1.20 · 12m'],
    ],
    lines: [NO_PLANS, CHECK_WORDS, NOTHING_COMPARED, DEFECTS],
  });
});

test('stats client: "Reviews and checks" says as a range what only one review saw, right after what was dropped, and in how many rounds; without a compared round the column is left out', async () => {
  const codex = checkRow('codex_gate', { runs: 44, serious: 14, fixed: 9, dropped: 5, only: { low: 3, high: 9 }, tokens: 9000, seconds: 5400 });
  const claude = checkRow('claude_review', { runs: 31, serious: 3, fixed: 3, only: { low: 3, high: 3 }, usd: 2.4, seconds: 1440 });
  const { table, lines } = await checksShown([codex, claude], 22);
  assert.deepEqual([table!.map((cells) => cells.slice(0, 7)), lines], [
    [ONLY_HEAD.slice(0, 7), ['Codex gate', '44', '14', '9', '5', '3 to 9', '9k tokens'], ['Claude review', '31', '3', '3', '0', '3', '$2.40']],
    [NO_PLANS, CHECK_WORDS, comparedWords('Both reviews read 22 rounds.'), DEFECTS],
  ]);
  assert.deepEqual(table!.map((cells) => cells.length), [9, 9, 9]);
  assert.deepEqual((await checksShown([codex, claude], 1)).lines, [NO_PLANS, CHECK_WORDS, comparedWords('Both reviews read 1 round.'), DEFECTS]);
  const none = await checksShown([{ ...codex, only: null }, { ...claude, only: null }]);
  assert.deepEqual([none.table!.map((cells) => cells.slice(4, 6)), none.lines], [[['Dropped or left', 'Cost'], ['5', '9k tokens'], ['0', '$2.40']], [NO_PLANS, CHECK_WORDS, NOTHING_COMPARED, DEFECTS]]);
});

test('stats client: "Reviews and checks" has a row for each reader of plans under its plain name, in the order of the answer, Codex in tokens; the line counts rounds and plan checks, and a row without a comparison says so', async () => {
  const range = { low: 1, high: 4 };
  const rows = [
    checkRow('claude_review', { runs: 2, usd: 1, seconds: 60 }), checkRow('claude_plan_check', { runs: 40, serious: 5, fixed: 5, only: range, usd: 8, seconds: 600 }),
    checkRow('codex_plan_check', { runs: 1, tokens: 2000, seconds: 60 }), checkRow('plan_step:blast_radius:claude', { runs: 3, serious: 2, fixed: 1, dropped: 1, only: { low: 2, high: 2 }, usd: 0.5, seconds: 60 }),
    checkRow('plan_step:blast_radius:codex', { runs: 1, only: { low: 0, high: 0 }, tokens: 7000, seconds: 60 }),
  ];
  const { table, lines } = await checksShown(rows, 0, 1);
  assert.deepEqual([table![0], table!.slice(1).map((cells) => [cells[0], cells[5], cells[6]])], [ONLY_HEAD, [
    ['Claude review', 'Not compared', '$1.00'], ['Claude plan check', '1 to 4', '$8.00'], ['Codex plan check', 'Not compared', '2k tokens'], ['Blast radius (plan)', '2', '$0.50'], ['Blast radius (plan, Codex)', '0', '7k tokens'],
  ]]);
  assert.deepEqual(lines, ['No records in this period: Codex gate.', CHECK_WORDS, comparedWords('1 plan check had more than one reader.'), DEFECTS]);
  assert.deepEqual((await checksShown(rows, 22, 40)).lines.at(-2), comparedWords('Both reviews read 22 rounds. 40 plan checks had more than one reader.'));
});

test('stats client: "Reviews and checks": an amount with an unknown part begins with "At least", also for one fix; one of which nothing is known says so; without a fixed finding nothing is fixed', async () => {
  const cells = async (row: unknown): Promise<string[]> => (await checksShown([row])).table![1]!;
  assert.deepEqual(await cells(checkRow('claude_review', { runs: 2, failed: 1, serious: 1, fixed: 1, inferred: 1, usd: 2, seconds: 600, at_least: ['usd'] })),
    ['Claude review', '2 (1 failed)', '1', '1, 1 of them inferred', '0', 'At least $2.00', '10m', 'At least $2.00 · 10m']);
  // The cost for one fix divides by the inferred ones too.
  assert.deepEqual((await cells(checkRow('claude_review', { runs: 2, serious: 2, fixed: 2, inferred: 1, usd: 2.4, seconds: 1440 }))).slice(3), ['2, 1 of them inferred', '0', '$2.40', '24m', '$1.20 · 12m']);
  assert.deepEqual((await cells(checkRow('codex_gate', { runs: 2, fixed: 2, serious: 2, tokens: 3000, seconds: 240, at_least: ['tokens', 'seconds'] }))).slice(5), ['At least 3k tokens', 'At least 4m', 'At least 1.5k tokens · At least 2m']);
  assert.deepEqual((await cells(checkRow('codex_gate', { runs: 1, failed: 1, seconds: 20, at_least: ['tokens'] }))).slice(1), ['1 (1 failed)', '0', '0', '0', 'Not known', '20s', 'Nothing fixed']);
  assert.deepEqual((await cells(checkRow('codex_gate', { runs: 1, serious: 1, fixed: 1, seconds: 20, at_least: ['tokens'] }))).slice(5), ['Not known', '20s', 'Not known · 20s']);
  // A finding of a round whose attempt file could not be read.
  assert.deepEqual((await cells(checkRow('claude_review', { serious: 1, fixed: 1 }))).slice(1), ['0', '1', '1', '0', 'Not known', 'Not known', 'Not known']);
  assert.deepEqual((await cells(checkRow('claude_review', { usd: 0.4, seconds: 60 }))).slice(1), ['0', '0', '0', '0', '$0.40', '1m', 'Nothing fixed']);
});

test('stats client: "Reviews and checks" names the reviews and the plan checks without records under the table, never a step; without any record it is one sentence', async () => {
  const names = { codex_gate: 'Codex gate', claude_review: 'Claude review', claude_plan_check: 'Claude plan check', codex_plan_check: 'Codex plan check' };
  for (const [id, name] of Object.entries(names)) {
    const { table, lines } = await checksShown([checkRow(id, { runs: 1, seconds: 60 })]);
    const missing = Object.values(names).filter((other) => other !== name).join(', ');
    assert.deepEqual([table![0], table!.slice(1).map((cells) => cells[0]), lines], [CHECK_HEAD, [name], [`No records in this period: ${missing}.`, CHECK_WORDS, NOTHING_COMPARED, DEFECTS]]);
  }
  assert.deepEqual((await checksShown(Object.keys(names).map((id) => checkRow(id, { runs: 1 })))).lines, [CHECK_WORDS, NOTHING_COMPARED, DEFECTS]);
  assert.deepEqual(await checksShown([]), { table: null, lines: ['No review or check has a record in this period.'] });
});

// One size or week of a check.
const part = (key: Record<string, unknown>, extra: Record<string, unknown>) => ({ ...NO_NUMBERS, ...key, ...extra });
// The Codex gate with all four sizes and with numbers that every cell has words for, and the Claude review
// with one size. Both have these weeks.
function partedRows(runs: number, weeks: readonly string[]) {
  const codex = { runs, failed: 1, serious: 5, fixed: 3, inferred: 1, dropped: 1, open: 1, only: { low: 1, high: 4 }, tokens: 9000, seconds: 5400, at_least: ['tokens'] };
  const claude = { runs, usd: 2.4, seconds: 60 };
  return [
    checkRow('codex_gate', { ...codex, by_size: [part({ size: 'small' }, codex), part({ size: 'medium' }, { runs: 1 }), part({ size: 'complex' }, { runs: 2 }), part({ size: null }, { runs: 3 })], by_week: weeks.map((week) => part({ week }, codex)) }),
    checkRow('claude_review', { ...claude, by_size: [part({ size: 'complex' }, claude)], by_week: weeks.map((week) => part({ week }, claude)) }),
  ];
}
const checkButton = (page: Page, id: string): FakeElement => find(page, `check-${id}`);
const firstCells = (page: Page): string[] => checksOn(page).table!.slice(1).map((cells) => cells[0]!);

test('stats client: "Reviews and checks": a click on a check opens the rows of its sizes and weeks right under it with the words of its own row, and keeps the focus; they stay after Refresh; a second click takes them away', async () => {
  const answered = payload({ reviews_and_checks: partedRows(4, ['2026-12-28', '2026-12-21']) });
  const page = await openStats(answered);
  const button = (): FakeElement => checkButton(page, 'codex_gate');
  assert.deepEqual([firstCells(page), button().tagName, button().getAttribute('aria-expanded')], [['Codex gate', 'Claude review'], 'BUTTON', 'false']);
  button().click();
  const open = ['Codex gate', 'Small tickets', 'Medium tickets', 'Complex tickets', 'No size recorded', 'Week of 28 Dec', 'Week of 21 Dec', 'Claude review'];
  assert.deepEqual([firstCells(page), button().getAttribute('aria-expanded'), page.document.activeElement, checkButton(page, 'claude_review').getAttribute('aria-expanded')], [open, 'true', button(), 'false']);
  const table = checksOn(page).table!;
  const words = ['4 (1 failed)', '5, 1 still open', '3, 1 of them inferred', '1', '1 to 4', 'At least 9k tokens', '1.5h', 'At least 3k tokens · 30m'];
  assert.deepEqual([table[0], table[1], table[2], table[6]], [ONLY_HEAD, ['Codex gate', ...words], ['Small tickets', ...words], ['Week of 28 Dec', ...words]]);
  // A part without a comparison, and the unit of the check in one without any amount.
  assert.deepEqual(table[3], ['Medium tickets', '1', '0', '0', '0', 'Not compared', 'Not known', 'Not known', 'Nothing fixed']);

  find(page, 'refresh').click();
  await page.flush();
  assert.deepEqual(firstCells(page), open);
  await answer(page, 'jobs', answered);
  assert.deepEqual([firstCells(page), button().getAttribute('aria-expanded')], [open, 'true']);
  button().click();
  assert.deepEqual([firstCells(page), button().getAttribute('aria-expanded'), page.document.activeElement], [['Codex gate', 'Claude review'], 'false', button()]);
});

test('stats client: "Reviews and checks": two checks are open together, also with another period and another workspace, each with the parts of that answer; after a visit to another page they are still open', async () => {
  const page = await openStats(payload({ reviews_and_checks: partedRows(4, ['2026-11-02']), rounds_compared: 0 }));
  for (const id of ['claude_review', 'codex_gate']) {
    checkButton(page, id).click();
  }
  const sizes = ['Small tickets', 'Medium tickets', 'Complex tickets', 'No size recorded'];
  const shown = (...weeks: string[]): string[] => ['Codex gate', ...sizes, ...weeks, 'Claude review', 'Complex tickets', ...weeks];
  assert.deepEqual(firstCells(page), shown('Week of 2 Nov'));
  // Without anything compared the column is left out of the rows under a check too.
  assert.deepEqual(new Set(checksOn(page).table!.map((cells) => cells.length)), new Set([CHECK_HEAD.length]));

  periodButton(page, 12).click();
  await page.flush();
  await answer(page, 'jobs', payload({ weeks: 12, reviews_and_checks: partedRows(9, ['2026-11-02', '2026-09-07']) }));
  assert.deepEqual([firstCells(page), checksOn(page).table![2]!.slice(0, 2)], [shown('Week of 2 Nov', 'Week of 7 Sep'), ['Small tickets', '9 (1 failed)']]);

  await filterTo(page, 'web');
  // An answer without the Codex gate, and then one that has it again.
  await answer(page, 'jobs', payload({ weeks: 12, reviews_and_checks: partedRows(2, ['2026-10-05']).slice(1) }));
  assert.deepEqual(firstCells(page), ['Claude review', 'Complex tickets', 'Week of 5 Oct']);
  page.$('open-digest').click();
  page.$('open-stats').click();
  await page.flush();
  await answer(page, 'jobs', payload({ weeks: 12, reviews_and_checks: partedRows(2, ['2026-10-05']) }));
  assert.deepEqual([firstCells(page), checksOn(page).table![2]!.slice(0, 2)], [shown('Week of 5 Oct'), ['Small tickets', '2 (1 failed)']]);
});

test('stats client: "Reviews and checks": the focus on a check that a new answer no longer has goes to the summary of the numbers', async () => {
  const page = await openStats(payload({ reviews_and_checks: partedRows(4, ['2026-11-02']) }));
  checkButton(page, 'codex_gate').click();
  find(page, 'refresh').click();
  checkButton(page, 'codex_gate').focus();
  await answer(page, 'jobs', payload({ reviews_and_checks: partedRows(4, ['2026-11-02']).slice(1) }));
  assert.equal(page.document.activeElement, find(page, 'tables'));
});

test('stats client: the chips follow the landing evidence without a read: seeded by the stream after the answer, replayed, then gone', async () => {
  // No landings in api/jobs nor in the stream's first list: the archived pushed runs show Pushed.
  const page = await openStats(payload(), {});
  const chips = (): string[] => jobRows(page).slice(3, 7).map((row) => row.querySelector('.st-chip')!.textContent);
  assert.deepEqual(chips(), ['Pushed', 'Pushed', 'Pushed', 'Pushed']);
  // The first list with landings (only a seed: no read) turns the proven runs Landed at once.
  assert.deepEqual(await emitJobs(page, LANDINGS), []);
  assert.deepEqual(chips(), ['Landed', 'Pushed', 'Landed', 'Pushed']);
  // A replay of the same list draws the same; C-1's landing gone takes its proof away.
  await emitJobs(page, LANDINGS);
  assert.deepEqual(chips(), ['Landed', 'Pushed', 'Landed', 'Pushed']);
  assert.deepEqual(await emitJobs(page, LANDINGS.slice(1)), []);
  assert.deepEqual(chips(), ['Pushed', 'Pushed', 'Landed', 'Pushed']);
  // A list with no landings field at all takes every proof away.
  page.streams.at(-1)!.emit('jobs', { jobs: LIVE });
  await page.flush();
  assert.deepEqual(chips(), ['Pushed', 'Pushed', 'Pushed', 'Pushed']);
  assert.equal(statsReads(page).length, 1);
});

test('stats client: the focus stays on a job\'s link, an archived Task button, a warning\'s link and the Warnings title across redraws', async () => {
  const page = await openStats();
  const key = (index: number): FakeElement => jobRows(page)[index]!.querySelector('.st-tkey')!;
  const snapshot = async (): Promise<void> => {
    page.streams.at(-1)!.emit('tickets', { tickets: [ticketRow('P-1')], archived: [{ workspace: 'app', ticket: 'C-1', title: 'C-1' }, { workspace: 'app', ticket: 'T-1', title: 'T-1' }] });
    await page.flush();
  };
  // web's live T-1 (app's live T-1 shares the ticket): its own link keeps the focus.
  key(1).focus();
  await snapshot();
  assert.equal(page.document.activeElement, key(1));
  assert.equal(key(1).href, '#web/T-1');
  // The older C-1 run's Task button (the newer run has one too), over a read's answer.
  key(4).focus();
  await emitJobs(page, [...LANDINGS, landing('app', 'N-1')]);
  assert.equal(statsReads(page).length, 2);
  statsReads(page).at(-1)!.respond(200, payload());
  await page.flush();
  assert.equal(page.document.activeElement, key(4));
  assert.equal(jobRows(page)[4]!.children[2]!.textContent, '2026-10-30 12:00');
  // The Warnings title, and a warning's link.
  find(page, 'st-warnings').focus();
  await snapshot();
  assert.equal(page.document.activeElement, view(page).querySelector('#st-warnings'));
  const digest = (): FakeElement => card(page, 'Warnings').querySelectorAll('.st-link').find((link) => link.textContent === 'Open the Digest')!;
  digest().focus();
  await snapshot();
  assert.equal(page.document.activeElement, digest());
});

test('stats client: the jobs table stays scrolled sideways across a tickets snapshot, a sort and a read\'s answer', async () => {
  const page = await openStats();
  // The fake DOM has no scrollLeft of its own; the page reads and sets it like a browser's.
  const table = (): FakeElement & { scrollLeft?: number } => card(page, 'Tickets').querySelector('.st-scroll')!;
  const before = table();
  before.scrollLeft = 137;
  page.streams.at(-1)!.emit('tickets', { tickets: [ticketRow('P-1')], archived: [] });
  await page.flush();
  assert.notEqual(table(), before);
  assert.equal(table().scrollLeft, 137);
  table().scrollLeft = 42;
  sortButton(page, 'cost').click();
  await page.flush();
  assert.equal(table().scrollLeft, 42);
  await emitJobs(page, [...LANDINGS, landing('app', 'N-1')]);
  statsReads(page).at(-1)!.respond(200, payload());
  await page.flush();
  assert.equal(statsReads(page).length, 2);
  assert.equal(table().scrollLeft, 42);
});

test('stats client: a redraw with the focus on a control out of the scrolled table\'s view keeps scrollLeft and moves the focus to the new control without scrolling', async () => {
  const page = await openStats();
  const table = (): FakeElement & { scrollLeft?: number } => card(page, 'Tickets').querySelector('.st-scroll')!;
  // The fake DOM's focus does not scroll; record how the page calls it instead.
  const proto = Object.getPrototypeOf(table()) as { focus: (this: FakeElement, options?: FocusOptions) => void };
  const original = proto.focus;
  const calls: Array<{ node: FakeElement; options: FocusOptions | undefined }> = [];
  proto.focus = function (this: FakeElement, options?: FocusOptions): void {
    calls.push({ node: this, options });
    original.call(this);
  };
  try {
    // The Ticket header sits at the table's left edge, out of view once it is scrolled to the right.
    const before = sortButton(page, 'ticket');
    before.focus();
    table().scrollLeft = 480;
    calls.length = 0;
    page.streams.at(-1)!.emit('tickets', { tickets: [ticketRow('P-1')], archived: [] });
    await page.flush();
    const after = sortButton(page, 'ticket');
    assert.notEqual(after, before);
    assert.equal(page.document.activeElement, after);
    assert.equal(table().scrollLeft, 480);
    // The options object comes from the page's own realm: compare its flag, not the object.
    assert.deepEqual(calls.map(({ node, options }) => [node === after, options?.preventScroll]), [[true, true]]);
  } finally {
    proto.focus = original;
  }
});

test('stats client: every column sorts both ways by its header button, missing times last, ties in the payload\'s order, aria-sort on the column sorted', async () => {
  const rows = [
    statsJob('SF-385-2', { created_at: '2026-11-03T08:00:00.000Z', iterations: 4, cost_usd: 65.59, time_to_ready_s: null, state: 'working' }),
    statsJob('SF-41', { created_at: '2026-11-05T08:00:00.000Z', iterations: 2, cost_usd: 9.53, time_to_ready_s: 3600, state: 'pushed' }),
    statsJob('SF-100', { created_at: 'not a time', iterations: 2, cost_usd: 12, time_to_ready_s: 1800, state: 'aborted' }),
    statsJob('SF-9', { created_at: '2026-11-05T08:00:00.000Z', iterations: 7, cost_usd: 9.53, time_to_ready_s: 3600, state: 'needs_human' }),
  ];
  const page = await openStats(payload({ jobs: rows, warnings: [] }));
  const sorts = (): Array<[string, string | null]> => card(page, 'Tickets').querySelectorAll('thead th').map((th) => [th.querySelector('button')!.dataset.st!.slice(5), th.getAttribute('aria-sort')]);
  assert.deepEqual(tickets(page), ['SF-41', 'SF-9', 'SF-385-2', 'SF-100']);
  assert.deepEqual(sorts().filter(([, sort]) => sort !== null), [['started', 'descending']]);
  assert.equal(jobRows(page)[3]!.children[2]!.textContent, '—');
  const click = async (key: string): Promise<string[]> => {
    sortButton(page, key).click();
    await page.flush();
    return tickets(page);
  };
  assert.deepEqual(await click('started'), ['SF-385-2', 'SF-41', 'SF-9', 'SF-100']);
  assert.deepEqual(sorts().find(([key]) => key === 'started'), ['started', 'ascending']);
  assert.equal(sortButton(page, 'started').textContent, 'Started ↑');
  assert.deepEqual(await click('ticket'), ['SF-9', 'SF-41', 'SF-100', 'SF-385-2']);
  assert.deepEqual(sorts().filter(([, sort]) => sort !== null), [['ticket', 'ascending']]);
  assert.deepEqual(await click('ticket'), ['SF-385-2', 'SF-100', 'SF-41', 'SF-9']);
  assert.deepEqual(await click('state'), ['SF-100', 'SF-9', 'SF-41', 'SF-385-2']);
  assert.deepEqual(await click('state'), ['SF-385-2', 'SF-41', 'SF-9', 'SF-100']);
  assert.deepEqual(await click('rounds'), ['SF-9', 'SF-385-2', 'SF-41', 'SF-100']);
  assert.deepEqual(sorts().filter(([, sort]) => sort !== null), [['rounds', 'descending']]);
  assert.deepEqual(await click('rounds'), ['SF-41', 'SF-100', 'SF-385-2', 'SF-9']);
  assert.deepEqual(await click('cost'), ['SF-385-2', 'SF-100', 'SF-41', 'SF-9']);
  assert.deepEqual(await click('cost'), ['SF-41', 'SF-9', 'SF-100', 'SF-385-2']);
  assert.deepEqual(await click('ready'), ['SF-41', 'SF-9', 'SF-100', 'SF-385-2']);
  assert.deepEqual(await click('ready'), ['SF-100', 'SF-41', 'SF-9', 'SF-385-2']);
  // The focus stays on the header button across the redraw.
  sortButton(page, 'cost').focus();
  sortButton(page, 'cost').click();
  await page.flush();
  assert.equal(page.document.activeElement, sortButton(page, 'cost'));
});

test('stats client: the eight newest of nine runs, then "Show all 9", with the focus on the heading; a sort takes its first eight and stays for all; none of the removed sections, columns or charts', async () => {
  // The oldest run is the most expensive one.
  const many = Array.from({ length: 9 }, (_, index) => statsJob(`J-${index + 1}`, { created_at: `2026-11-0${index + 1}T08:00:00.000Z`, cost_usd: 90 - index }));
  const newest = ['J-9', 'J-8', 'J-7', 'J-6', 'J-5', 'J-4', 'J-3', 'J-2'];
  const page = await openStats(payload({ jobs: many }));
  assert.deepEqual(tickets(page), newest);
  sortButton(page, 'cost').click();
  assert.deepEqual(tickets(page), ['J-1', ...newest.slice(1).reverse()]);
  const more = card(page, 'Tickets').querySelectorAll('button').find((node) => node.textContent === 'Show all 9')!;
  more.focus();
  more.click();
  await page.flush();
  assert.deepEqual([tickets(page), page.document.activeElement], [['J-1', ...[...newest].reverse()], find(page, 'st-jobs')]);
  assert.equal(card(page, 'Tickets').querySelectorAll('button').some((node) => node.textContent.startsWith('Show all')), false);
  const few = await openStats(payload({ jobs: many.slice(1) }));
  assert.deepEqual([tickets(few), find(few, 'jobs-all')], [newest, null]);

  // The count of the recurring findings read too, so that its "Loading…" is not taken for the section "Load".
  page.requests.findLast(({ path }) => path === 'api/checks')!.respond(200, []);
  await page.flush();
  const text = body(page).textContent;
  for (const gone of ['Now', 'Does a second model pay?', 'Claude review on/off', 'Fix session', 'Recurring findings checklist', 'Review stages', 'Spend', 'Load', 'Codex tokens', 'Claude B/M/N', 'Cost per day']) {
    assert.equal(text.includes(gone), false, gone);
  }
  assert.deepEqual(cards(page).map((one) => one.querySelector('h3')!.textContent.replace(/ \d+$/, '')), ['Warnings', 'Tickets']);
  assert.deepEqual(view(page).querySelectorAll('svg, [data-chart], .st-chart'), []);
  assert.deepEqual(view(page).all().filter((node) => node.attributes.has('style')), []);
});

test('stats client: the notes of a truncated or partial read stay under the tickets', async () => {
  const page = await openStats(payload({ notes: { truncated: 4, unreadable: 2, events_skipped: 1, digest_excluded: true } }));
  const notes = body(page).querySelector('.st-notes')!;
  assert.equal(body(page).children.at(-1), notes);
  assert.deepEqual(notes.querySelectorAll('p').map((p) => p.textContent), [
    'What the whole scan of the jobs left out, whatever the period:', 'Only the newest 1000 jobs are counted; 4 older ones are left out.', '2 files could not be read and are left out.',
    '1 event logs are too large to read; their tokens and time to ready are missing.', 'Digests and the watcher\'s proposals have no workspace and are not counted here.',
  ]);
});

test('stats client: opening #stats from a job page leaves the job (its stream closes); from Settings it hides Settings', async () => {
  const page = await openPage('#app/T-1');
  assert.equal(page.$('job').hidden, false);
  const jobStream = page.streams.at(-1)!;
  assert.match(jobStream.url, /job=app%2FT-1/);
  page.location.hash = '#stats';
  page.window.dispatch('hashchange');
  await page.flush();
  assert.equal(jobStream.closed, true);
  assert.equal(page.streams.at(-1)!.url, 'api/stream?');
  assert.deepEqual([page.$('job').hidden, root(page).hidden], [true, false]);
  page.$('open-settings').click();
  page.$('menu-workspaces').closest('a')!.click();
  await page.flush();
  assert.deepEqual([page.$('settings').hidden, root(page).hidden, page.$('open-settings').getAttribute('aria-current')], [false, true, 'page']);
  page.location.hash = '#stats';
  page.window.dispatch('hashchange');
  await page.flush();
  assert.deepEqual([page.$('settings').hidden, root(page).hidden, page.$('open-settings').getAttribute('aria-current')], [true, false, null]);
});
