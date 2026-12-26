// The Stats page in static/reports.js (SF-117, rebuilt by SF-430), run under node:vm against the
// fake page of test/support/fake-dom.ts: the top bar it carries (More and the page select open it,
// it is marked current, leavePages takes the bar back), the period and the bar's workspace in each
// read (an older answer ignored), the loading, error and empty states, Escape, the reads a new
// landing causes (seeded, deduplicated, at most one per 60 seconds with one at their end, dropped on
// leaving), the four tiles, the warnings (open first, newest first, the ones about archived jobs
// folded, labels and links), and the jobs table (state chips with the landing proof, redrawn when
// the landings change, the archive's keys, the warning dots, every sort, 25 rows then all), and the
// focus kept across redraws. Script checks, not browser acceptance: the
// layout is test/browser/stats-page.test.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type FakeElement, type FetchRequest, loadPage, type Page } from './support/fake-dom.js';

const STATIC_DIR = new URL('../../static/', import.meta.url);
process.env.TZ = 'Europe/Sofia';
const LANDING_MS = 60_000;

const ZERO_COST = { implementer: 0, claude_review: 0, simplify: 0, last_review: 0, task_check: 0, digest: 0, explanation: 0 };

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

function payload(extra: Record<string, unknown> = {}) {
  return {
    generated_at: '2026-11-07T12:05:00.000Z', days: 30, workspace: null, period: { from: '2026-10-09', to: '2026-11-07' }, workspaces: ['app', 'web'],
    now: { running: 2, waiting_for_you: 1, paused: 0, queued: null },
    totals: {
      cost_usd: 4037.2, codex_tokens: { input: 2_100_000, cached_input: 1_000_000, output: 40_000 }, jobs_started: 242,
      jobs_finished: { total: 228, pushed: 217, aborted: 4, failed: 7 }, median_time_to_ready_s: 5820, median_iterations: 2,
    },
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
// GETs of api/stats stay pending for the test.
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
const readPaths = (page: Page): string[] => statsReads(page).map((request) => request.path);

// #stats opened and answered with data.
async function openStats(data: unknown = payload(), options: Parameters<typeof openPage>[1] = { landings: LANDINGS }): Promise<Page> {
  const page = await openPage('#stats', options);
  statsReads(page).at(-1)!.respond(200, data);
  await page.flush();
  return page;
}

const root = (page: Page): FakeElement => page.$('stats');
const view = (page: Page): FakeElement => page.$('stats-view');
const body = (page: Page): FakeElement => view(page).querySelector('.st-body')!;
const periodButton = (page: Page, days: number): FakeElement => view(page).querySelector(`[data-st="days-${days}"]`)!;
const cards = (page: Page): FakeElement[] => body(page).querySelectorAll('.st-card');
const card = (page: Page, title: string): FakeElement => cards(page).find((one) => one.querySelector('h3')!.textContent.startsWith(title))!;
const tiles = (page: Page): string[][] => body(page).querySelectorAll('.st-tile').map((tile) => ['.st-tile-label', '.st-tile-value', '.st-tile-sub'].map((part) => tile.querySelector(part)!.textContent));
const jobRows = (page: Page): FakeElement[] => card(page, 'Jobs').querySelectorAll('tbody tr');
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

test('stats client: More and the page select open #stats; the top bar moves into the page, marked Stats, and back to the board on Escape', async () => {
  const board = await openPage('');
  assert.equal(root(board).hidden, true);
  board.$('open-more').click();
  board.$('open-stats').click();
  await board.flush();
  assert.deepEqual([root(board).hidden, board.$('board').hidden, board.location.hash, readPaths(board)], [false, true, '#stats', ['api/stats?days=30']]);
  const bar = board.$('topbar');
  assert.equal(bar.parentElement, root(board));
  assert.deepEqual(root(board).children.map((child) => (child as FakeElement).id), ['topbar', 'stats-view']);
  assert.deepEqual(['open-home', 'open-board', 'open-more', 'open-stats'].map((id) => board.$(id).getAttribute('aria-current')), [null, null, 'page', 'page']);
  assert.equal(board.$('page-select').value, 'stats');
  // The period chosen has the focus; Escape goes back to the board with its bar.
  assert.equal(board.document.activeElement, periodButton(board, 30));
  board.key('Escape');
  await board.flush();
  assert.deepEqual([root(board).hidden, board.$('board').hidden, board.location.hash], [true, false, '#board']);
  assert.equal(bar.parentElement, board.$('board'));
  assert.equal(board.$('board').children.indexOf(bar) + 1, board.$('board').children.indexOf(board.$('board-hint')));
  assert.deepEqual(['open-board', 'open-more', 'open-stats'].map((id) => board.$(id).getAttribute('aria-current')), ['page', null, null]);
  assert.equal(board.$('page-select').value, 'board');

  const select = board.$('page-select');
  select.value = 'stats';
  select.dispatch('change');
  await board.flush();
  assert.deepEqual([root(board).hidden, board.location.hash, select.value, bar.parentElement === root(board)], [false, '#stats', 'stats', true]);
  // Another page takes the bar back too.
  board.location.hash = '#goals';
  board.window.dispatch('hashchange');
  await board.flush();
  assert.equal(bar.parentElement, board.$('board'));
});

test('stats client: #stats opens directly with 30 days focused; the period and the bar\'s workspace read at once; an older answer is ignored', async () => {
  const page = await openPage('#stats');
  assert.deepEqual([root(page).hidden, page.$('board').hidden, page.$('topbar').parentElement === root(page)], [false, true, true]);
  assert.deepEqual(readPaths(page), ['api/stats?days=30']);
  assert.equal(page.document.activeElement, periodButton(page, 30));
  assert.match(body(page).textContent, /Loading the stats…/);
  assert.deepEqual([7, 30, 90].map((days) => [periodButton(page, days).textContent, periodButton(page, days).getAttribute('aria-pressed')]),
    [['7 days', 'false'], ['30 days', 'true'], ['90 days', 'false']]);
  statsReads(page)[0]!.respond(200, payload());
  await page.flush();
  assert.equal(view(page).querySelector('.st-title')!.textContent, 'Stats');
  assert.equal(view(page).querySelector('.st-asof')!.textContent, '2026-10-09 to 2026-11-07 · as of 14:05');

  periodButton(page, 7).click();
  await page.flush();
  assert.deepEqual([periodButton(page, 7).getAttribute('aria-pressed'), periodButton(page, 30).getAttribute('aria-pressed')], ['true', 'false']);
  await filterTo(page, 'app');
  await filterTo(page, '');
  await filterTo(page, 'web');
  assert.deepEqual(readPaths(page), ['api/stats?days=30', 'api/stats?days=7', 'api/stats?days=7&workspace=app', 'api/stats?days=7', 'api/stats?days=7&workspace=web']);
  // The newest answer first, then an older one: the older is ignored.
  const reads = statsReads(page);
  reads[4]!.respond(200, payload({ period: { from: '2026-11-01', to: '2026-11-07' } }));
  await page.flush();
  reads[2]!.respond(200, payload({ period: { from: '2026-10-31', to: '2026-11-06' } }));
  await page.flush();
  assert.equal(view(page).querySelector('.st-asof')!.textContent, '2026-11-01 to 2026-11-07 · as of 14:05');
  // The bar's workspace select is the only one: the page has none of its own, nor Refresh, Back or What changed.
  assert.deepEqual(view(page).querySelectorAll('select'), []);
  assert.deepEqual(view(page).querySelectorAll('button').map((node) => node.textContent).filter((text) => /Refresh|Board|What changed|Esc/.test(text)), []);
  assert.doesNotMatch(view(page).textContent, /anonymi/);
});

test('stats client: loading, a failed read with Retry, "No jobs yet"; Escape goes back to the Board; the job, ticket, digest, Board and Home pages hide #stats', async () => {
  const page = await openPage('#stats');
  statsReads(page)[0]!.respond(500, '');
  await page.flush();
  assert.match(body(page).textContent, /The stats could not be read \(api\/stats\?days=30: HTTP 500\)\.Retry$/);
  view(page).querySelectorAll('button').find((node) => node.textContent === 'Retry')!.click();
  await page.flush();
  assert.equal(statsReads(page).length, 2);
  statsReads(page)[1]!.respond(200, payload({ workspaces: [], roles: payload().roles.map((row) => ({ ...row, runs: 0 })) }));
  await page.flush();
  assert.match(body(page).textContent, /No jobs yet\. The stats fill in once the factory has run a job\.$/);
  assert.deepEqual(cards(page), []);

  // Escape in the bar's workspace select only blurs it; on the page it goes back to the board.
  page.$('workspace-filter').focus();
  page.key('Escape');
  assert.equal(root(page).hidden, false);
  periodButton(page, 30).focus();
  page.key('Escape');
  assert.deepEqual([root(page).hidden, page.$('board').hidden, page.location.hash], [true, false, '#board']);

  for (const [hash, shown] of [['#app/T-1', 'job'], ['#app/P-1/ticket', 'ticket'], ['#digest', 'digest'], ['#board', 'cols'], ['', 'home']] as const) {
    page.location.hash = '#stats';
    page.window.dispatch('hashchange');
    await page.flush();
    assert.equal(root(page).hidden, false, hash);
    page.location.hash = hash;
    page.window.dispatch('hashchange');
    await page.flush();
    assert.deepEqual([root(page).hidden, page.$(shown).hidden, page.$('topbar').parentElement === page.$('board')], [true, false, true], hash);
  }
});

test('stats client: the landings seen at start read nothing; a new one reads at once, a reconnect\'s replay does not, another workspace\'s does not', async () => {
  // Seeded by the api/jobs answer: the stream's first list repeats it.
  const page = await openStats(payload(), { landings: LANDINGS, streamed: LANDINGS });
  assert.equal(statsReads(page).length, 1);
  const [window] = await emitJobs(page, [...LANDINGS, landing('app', 'N-1')]);
  assert.equal(statsReads(page).length, 2);
  assert.equal(statsReads(page)[1]!.path, 'api/stats?days=30');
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
  assert.deepEqual(readPaths(other).slice(2), ['api/stats?days=30&workspace=app']);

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
  periodButton(page, 7).click();
  await page.flush();
  assert.equal(statsReads(page).length, 3);
  await emitJobs(page, [...LANDINGS, landing('app', 'N-1'), landing('app', 'N-2')]);
  await emitJobs(page, [...LANDINGS, landing('app', 'N-1'), landing('app', 'N-2'), landing('web', 'N-3')]);
  assert.equal(statsReads(page).length, 3);
  // The filter moves to web before the end: web's landing still matches; the read has 7 days and web.
  await filterTo(page, 'web');
  assert.equal(statsReads(page).length, 4);
  const [second] = await started(page, () => first!.fire());
  assert.deepEqual(readPaths(page), ['api/stats?days=30', 'api/stats?days=30', 'api/stats?days=7', 'api/stats?days=7&workspace=web', 'api/stats?days=7&workspace=web']);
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

test('stats client: the four tiles with their exact lines (the Codex gate in input and output tokens, no run counts); the Warnings tile is amber and focuses the Warnings title', async () => {
  const page = await openStats();
  assert.deepEqual(tiles(page), [
    ['Cost', '$4037', 'As Claude\'s runs report it; the Codex gate in tokens: 2.1M'],
    ['Jobs finished', '228', '217 pushed, 4 aborted, 7 failed; 242 started'],
    ['Time to ready', '1.6h', 'Median from start to ready · 2 median review rounds'],
    ['Warnings', '5', 'Open warnings · 7 in all'],
  ]);
  assert.doesNotMatch(body(page).querySelector('.st-tiles')!.textContent, /runs?\b(?! report)/);
  const warn = body(page).querySelectorAll('.st-tile')[3]!;
  assert.deepEqual([warn.tagName, warn.className], ['BUTTON', 'st-tile st-tile-go st-tile-warn']);
  assert.deepEqual(body(page).querySelectorAll('.st-tile').slice(0, 3).map((tile) => tile.tagName), ['DIV', 'DIV', 'DIV']);
  warn.click();
  await page.flush();
  assert.equal(page.document.activeElement, view(page).querySelector('#st-warnings'));
  assert.equal(page.location.hash, '#stats');

  const calm = await openStats(payload({ warnings: FOLDED, totals: { ...payload().totals, median_time_to_ready_s: null, median_iterations: null } }));
  assert.deepEqual(tiles(calm).slice(2), [['Time to ready', '—', 'Median from start to ready · — median review rounds'], ['Warnings', '0', 'Open warnings · 2 in all']]);
  assert.equal(body(calm).querySelectorAll('.st-tile')[3]!.className, 'st-tile st-tile-go');
});

test('stats client: open warnings first, newest first, with labels, times and links; the archived jobs\' ones folded; the rules folded; disclosures stay open across a redraw', async () => {
  const page = await openStats();
  const warnings = card(page, 'Warnings');
  assert.equal(warnings.querySelector('h3')!.textContent, 'Warnings 7');
  assert.equal(warnings.querySelector('h3')!.id, 'st-warnings');
  assert.equal(warnings.querySelector('.st-card-head')!.textContent, 'Warnings 7Jobs and days far from the usual.');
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
  assert.deepEqual(disclosures.map((one) => [one.querySelector('summary')!.textContent, one.open]), [['Show the 2 about archived jobs', false], ['How warnings are found', false]]);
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

  const none = await openStats(payload({ warnings: [] }));
  assert.equal(card(none, 'Warnings').querySelector('h3')!.textContent, 'Warnings 0');
  assert.equal(card(none, 'Warnings').querySelector('p')!.textContent, 'No warnings: nothing is far from the usual.');
  assert.deepEqual(card(none, 'Warnings').querySelectorAll('summary').map((one) => one.textContent), ['How warnings are found']);
  const onlyArchived = await openStats(payload({ warnings: FOLDED }));
  assert.equal(card(onlyArchived, 'Warnings').querySelector('p')!.textContent, 'No open warnings.');
});

test('stats client: the jobs table: its columns and caption, state chips with the exact-run landing proof, the archive\'s keys, workspace lines and dots per workspace', async () => {
  const page = await openStats();
  const jobs = card(page, 'Jobs');
  assert.equal(jobs.querySelector('.st-card-head')!.textContent, 'Jobs 9Up to 200 jobs with the highest recorded cost.');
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

  const states = [['starting', 'Starting', 'run'], ['working', 'Working', 'run'], ['awaiting_review', 'In review', 'run'], ['preparing_mr', 'Preparing merge request', 'run'],
    ['waiting_limit', 'Waiting for limits', 'you'], ['paused', 'Paused', 'off'], ['needs_human', 'Needs you', 'you'], ['ready_for_human_review', 'Ready for you', 'you'],
    ['handed_over', 'Handed over', 'you'], ['pushed', 'Pushed', 'ok'], ['aborted', 'Aborted', 'bad'], ['failed', 'Failed', 'bad'],
    ['running_step', 'Running a workflow step', 'run'], ['completed', 'Workflow completed', 'ok']] as const;
  const all = await openStats(payload({ jobs: states.map(([state], index) => statsJob(`S-${index}`, { state })) }));
  assert.deepEqual(jobRows(all).map((row) => [row.querySelector('.st-chip')!.textContent, row.querySelector('.st-chip')!.className]),
    states.map(([, label, tone]) => [label, `st-chip st-chip-${tone}`]));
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
  // The Warnings title the tile focused, and a warning's link.
  body(page).querySelectorAll('.st-tile')[3]!.click();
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
  const table = (): FakeElement & { scrollLeft?: number } => card(page, 'Jobs').querySelector('.st-scroll')!;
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
  const table = (): FakeElement & { scrollLeft?: number } => card(page, 'Jobs').querySelector('.st-scroll')!;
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
  const sorts = (): Array<[string, string | null]> => card(page, 'Jobs').querySelectorAll('thead th').map((th) => [th.querySelector('button')!.dataset.st!.slice(5), th.getAttribute('aria-sort')]);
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

test('stats client: 25 of 26 jobs, then "Show all 26"; none of the removed sections, columns or charts', async () => {
  const many = Array.from({ length: 26 }, (_, index) => statsJob(`J-${index + 1}`, { created_at: `2026-11-${String(index + 1).padStart(2, '0')}T08:00:00.000Z` }));
  const page = await openStats(payload({ jobs: many }));
  assert.equal(jobRows(page).length, 25);
  assert.deepEqual(tickets(page).slice(0, 2), ['J-26', 'J-25']);
  const more = card(page, 'Jobs').querySelectorAll('button').find((node) => node.textContent === 'Show all 26')!;
  more.click();
  await page.flush();
  assert.equal(jobRows(page).length, 26);
  assert.equal(tickets(page).at(-1), 'J-1');
  assert.equal(card(page, 'Jobs').querySelectorAll('button').some((node) => node.textContent.startsWith('Show all')), false);

  const text = body(page).textContent;
  for (const gone of ['Now', 'Does a second model pay?', 'Claude review on/off', 'Fix session', 'Recurring findings checklist', 'Review stages', 'Spend', 'Load', 'Codex tokens', 'Claude B/M/N', 'Plan check', 'Cost per day']) {
    assert.equal(text.includes(gone), false, gone);
  }
  assert.deepEqual(cards(page).map((one) => one.querySelector('h3')!.textContent.replace(/ \d+$/, '')), ['Warnings', 'Jobs']);
  assert.deepEqual(view(page).querySelectorAll('svg, [data-chart], .st-chart'), []);
  assert.deepEqual(view(page).all().filter((node) => node.attributes.has('style')), []);
});

test('stats client: the notes of a truncated or partial read stay under the jobs', async () => {
  const page = await openStats(payload({ notes: { truncated: 4, unreadable: 2, events_skipped: 1, digest_excluded: true } }));
  const notes = body(page).querySelector('.st-notes')!;
  assert.equal(body(page).children.at(-1), notes);
  assert.deepEqual(notes.querySelectorAll('p').map((p) => p.textContent), [
    'Only the newest 1000 jobs are counted; 4 older ones are left out.', '2 files could not be read and are left out.',
    '1 event logs are too large to read; their tokens and time to ready are missing.', 'Digests have no workspace and are not counted here.',
  ]);
});

test('stats client: opening #stats from a job page leaves the job (its stream closes); from Settings it hides Settings and keeps the top bar', async () => {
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
  await page.flush();
  assert.deepEqual([page.$('settings').hidden, root(page).hidden, page.$('topbar').parentElement?.id], [false, true, 'settings']);
  page.location.hash = '#stats';
  page.window.dispatch('hashchange');
  await page.flush();
  assert.deepEqual([page.$('settings').hidden, root(page).hidden, page.$('topbar').parentElement?.id], [true, false, 'stats']);
});
