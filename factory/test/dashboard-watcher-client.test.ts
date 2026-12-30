// Why a job was expensive or had stopped, as watcher.js draws it, run under node:vm against the fake page
// of test/support/fake-dom.ts: the explanation on top of "Rounds and waiting" of the job page (its claims
// with their proof, who read it, when the part opens by itself and when it stays as the user left it), the
// card "Expensive and stopped tickets" of Stats (its rows, "Show all", the line about the price under them,
// its own read with its Retry, what goes when the period or the workspace changes, and what it says about the
// proposals while none is open), and the card "Proposals" above it, which is there with an open one (what
// each says, where its tickets lead, and what stays when the period, the workspace or the renewal changes;
// No, the line of Yes, Answered in either card, and when their buttons are off). Script
// checks, not browser acceptance: the layout is in the page pictures of #stats and #fixture/SF-3.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { goalsAnswer } from '../src/dashboard-fixture-stats.js';
import type { RoundCauses } from '../src/round-causes.js';
import type { ShownAnswer, ShownProof, ShownProposal, ShownProposals, WatcherAnswer } from '../src/watcher-proposals.js';
import type { WatcherClaim, WatcherReading, WatcherShown } from '../src/watcher-records.js';
import { served, servedDetail } from './support/dashboard-client.js';
import { type FakeElement, type FetchRequest, loadPage, type Page } from './support/fake-dom.js';

const STATIC_DIR = new URL('../../static/', import.meta.url);
// The page shows local time: UTC+2 in November.
process.env.TZ = 'Europe/Sofia';

const RUN = '2026-11-01T10:00:00.000Z';
const claimOf = (extra: Partial<WatcherClaim> = {}): WatcherClaim => ({ kind: 'repeated_work', text: 'The tests were written twice.', quote: 'Write the tests again.', guess: false, round: 2, at: '2026-11-01T11:05:00.000Z', rounds: [], stops: [], ...extra });
const shownOf = (extra: Partial<WatcherShown> = {}): WatcherShown => ({
  run: RUN, round: 3, expensive: true, stopped: false, job: { usd: 12, complete: true }, model: 'claude-sonnet-5-5', read_at: '2026-11-01T12:00:00.000Z', cost: { usd: 0.12, complete: true },
  summary: 'The tests were written twice. That cost a round.', claims: [claimOf()], error: null, ...extra,
});
const FAILED: Pick<WatcherShown, 'summary' | 'claims' | 'error'> = { summary: null, claims: [], error: 'no claim had a proof' };

// The page of a job

const CAUSES: RoundCauses = { rounds: [{ number: 1, cause: 'first', note: null, usd: 1, complete: true }], before: null, outside: null, stops: [] };
function jobRow(ticket = 'T-1', extra: Record<string, unknown> = {}) {
  return served({
    workspace: 'app', ticket, branch: `${ticket}-demo`, base: 'main', state: 'pushed', iteration: 3, mr_attempts: 0, updated_at: '2026-11-01T11:30:00.000Z', created_at: RUN, error: null,
    prepared_commit: 'a'.repeat(40), worktree: null, fixes: 0, gate_fixes: 0, gate_tokens: 0, files: 0, undeclared: 0, deleted: 0, title: 'Demo', ...extra,
  });
}
const detailOf = (watcher: WatcherShown | null, extra: Record<string, unknown> = {}, row = jobRow()) =>
  servedDetail({ job: row, iterations: [], mr: false, gate: true, history: [{ ts: RUN, from: null, to: 'starting' }], round_causes: CAUSES, ...(watcher === null ? {} : { watcher }), ...extra });
type Detail = ReturnType<typeof detailOf>;

async function openJob(shown: Detail): Promise<Page> {
  const jobs = [jobRow(), jobRow('T-2')];
  const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs } : undefined));
  page.location.hash = '#app/T-1';
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  page.streams.at(-1)!.emit('open');
  page.streams.at(-1)!.emit('jobs', { jobs });
  await show(page, shown);
  return page;
}
async function show(page: Page, shown: Detail): Promise<void> {
  page.streams.at(-1)!.emit('job', shown);
  await page.flush();
}
async function goTo(page: Page, ticket: string, shown: Detail): Promise<void> {
  page.location.hash = `#app/${ticket}`;
  page.window.dispatch('hashchange');
  await page.flush();
  page.streams.at(-1)!.emit('open');
  await show(page, shown);
}

const part = (page: Page): FakeElement => page.$('round-causes');
const explained = (page: Page): FakeElement | null => page.$('round-causes-body').querySelector('.wt');
const readBy = (node: FakeElement): string => node.querySelectorAll('p').at(-1)!.textContent;
const claimsOf = (node: FakeElement): Array<[string[], string, string | null]> => node.querySelectorAll('.wt-claim').map((claim) => [
  claim.querySelector('.wt-cause')!.querySelectorAll('span').map((child) => child.textContent), claim.querySelector('.wt-quote')!.textContent, claim.querySelector('.wt-from')?.textContent ?? null,
]);

test('watcher client: the page of the job opens with its explanation on top of Rounds and waiting: the summary, each claim with its kind, a guess, its quote as text and the round and time of the quote, then who read it and for how much', async () => {
  const claims: WatcherClaim[] = [
    claimOf({ kind: 'new_request', text: 'You asked for a second colour.', quote: 'Add <b>blue</b> <img src=x onerror=alert(1)>', round: 1 }), claimOf(), claimOf({ kind: 'refused_tool', text: 'A write was refused.', guess: true, at: null }),
    claimOf({ kind: 'missing_in_text', text: 'The name was left open.', round: null }), claimOf({ kind: 'other', text: 'The service was slow.', round: null, at: null }),
  ];
  const page = await openJob(detailOf(shownOf({ claims })));
  assert.deepEqual([part(page).hidden, part(page).open], [false, true]);
  const explanation = explained(page)!;
  assert.equal(page.$('round-causes-body').children[0], explanation);
  assert.equal(explanation.querySelector('.wt-summary')!.textContent, 'The tests were written twice. That cost a round.');
  assert.deepEqual(claimsOf(explanation), [
    [['New request', 'You asked for a second colour.'], 'Add <b>blue</b> <img src=x onerror=alert(1)>', 'Round 1 · 2026-11-01 13:05'],
    [['Repeated work', 'The tests were written twice.'], 'Write the tests again.', 'Round 2 · 2026-11-01 13:05'],
    [['Refused tool', 'Guess', 'A write was refused.'], 'Write the tests again.', 'Round 2'],
    [['Missing in the text', 'The name was left open.'], 'Write the tests again.', '2026-11-01 13:05'],
    [['Other cause', 'The service was slow.'], 'Write the tests again.', null],
  ]);
  assert.deepEqual(explanation.querySelectorAll('img, b'), []);
  assert.equal(readBy(explanation), 'Read by claude-sonnet-5-5 after round 3 · $0.12');
  // The table of the rounds stands below it as before.
  assert.equal(page.$('round-causes-body').children[1], page.$('round-causes-body').querySelector('table'));
  for (const [extra, words] of [
    [{ cost: { usd: 0.12, complete: false } }, 'Read by claude-sonnet-5-5 after round 3 · at least $0.12'], [{ cost: { usd: null, complete: false } }, 'Read by claude-sonnet-5-5 after round 3 · price not known'],
    [{ round: 0 }, 'Read by claude-sonnet-5-5 · $0.12'],
  ] as const) {
    await show(page, detailOf(shownOf(extra)));
    assert.equal(readBy(explained(page)!), words);
  }
});

test('watcher client: a reading that failed says why and opens nothing; without an explanation the part is as before, and without a round and a stop there is none', async () => {
  const page = await openJob(detailOf(shownOf(FAILED)));
  assert.deepEqual([part(page).hidden, part(page).open], [false, false]);
  assert.deepEqual([explained(page)!.querySelector('.wt-summary')!.textContent, claimsOf(explained(page)!), readBy(explained(page)!)], ['No explanation: no claim had a proof', [], 'Read by claude-sonnet-5-5 after round 3 · $0.12']);
  const without = await openJob(detailOf(null));
  assert.deepEqual([part(without).hidden, part(without).open, explained(without)], [false, false, null]);
  const nothing = await openJob(detailOf(shownOf(), { round_causes: undefined }));
  assert.deepEqual([part(nothing).hidden, explained(nothing)], [true, null]);
});

test('watcher client: an explanation that comes while the page is open shows and leaves the part as the user left it; another job and another run begin open with theirs', async () => {
  const page = await openJob(detailOf(null));
  await show(page, detailOf(shownOf()));
  assert.deepEqual([part(page).open, explained(page) !== null], [false, true], 'it stays closed');
  // Read again after another round, while it is closed by the user, then while it is open.
  const opened = await openJob(detailOf(shownOf()));
  part(opened).open = false;
  await show(opened, detailOf(shownOf({ round: 4, summary: 'A fourth round came.' })));
  assert.deepEqual([part(opened).open, explained(opened)!.querySelector('.wt-summary')!.textContent], [false, 'A fourth round came.']);
  part(opened).open = true;
  await show(opened, detailOf(shownOf(FAILED)));
  assert.equal(part(opened).open, true);
  // Another run of the ticket, one that failed to be read, and another job.
  const later = '2026-11-02T10:00:00.000Z';
  await show(opened, detailOf(shownOf({ ...FAILED, run: later }), {}, jobRow('T-1', { created_at: later })));
  assert.equal(part(opened).open, false);
  await goTo(opened, 'T-2', detailOf(shownOf(), {}, jobRow('T-2')));
  assert.equal(part(opened).open, true);
  // Back at the first job, which has no explanation.
  await goTo(opened, 'T-1', detailOf(null));
  assert.deepEqual([part(opened).open, explained(opened)], [false, null]);
});

// The card on Stats

const readingOf = (ticket: string, extra: Partial<WatcherReading> = {}): WatcherReading => ({ ...shownOf(), workspace: 'app', ticket, title: `Title ${ticket}`, state: 'pushed', archived: false, ...extra });
// Twelve readings, the newest first; the third failed.
const TWELVE = Array.from({ length: 12 }, (_, index) => readingOf(`R-${index + 1}`, index === 2 ? { ...FAILED, stopped: true, cost: { usd: 0.31, complete: true } } : {}));
const viewOf = (readings: WatcherReading[], extra: Partial<WatcherAnswer> = {}): WatcherAnswer => ({
  generated_at: '2026-11-07T12:07:00.000Z', period: { from: '2026-09-28', to: '2026-11-07' }, on: true,
  cost: { usd: readings.reduce((sum, { cost }) => sum + cost.usd!, 0), complete: true }, job: { usd: readings.reduce((sum, { job }) => sum + job.usd!, 0), complete: true }, readings, proposals: null, ...extra,
});
const statsPayload = (weeks = 6) => ({
  generated_at: '2026-11-07T12:05:00.000Z', days: null, weeks, workspace: null, period: { from: '2026-09-28', to: '2026-11-07' }, workspaces: ['app', 'web'], now: { running: 0, waiting_for_you: 0, paused: 0, queued: null },
  totals: { cost_usd: 1.5, codex_tokens: { input: 0, cached_input: 0, output: 0 }, jobs_started: 1, jobs_finished: { total: 1, pushed: 1, aborted: 0, failed: 0 }, median_time_to_ready_s: null, median_iterations: null },
  reviews_and_checks: [], rounds_compared: 0, plan_checks_compared: 0, days_rows: [], roles: [], by_workspace: [], stages: [], task_check_modes: [],
  second_opinion: { codex_after_claude: { iterations: 0, caught: 0, findings: 0, fixed: 0, cases: [] }, claude_after_codex: { iterations: 0, caught: 0, findings: 0, fixed: 0, cases: [] } },
  arms: [], arms_fix_session: [], arms_findings_checklist: [], simplify: { offered: 0, taken: 0, skipped: 0 },
  jobs: [{
    workspace: 'app', ticket: 'T-1', dir: 'T-1', archived: false, title: 'Demo', state: 'pushed', created_at: RUN, iterations: 2, cost_usd: 1.5, cost_complete: true, codex_tokens: 0,
    claude: { blocker: 0, major: 0, nit: 0 }, codex: { blocker: 0, major: 0, nit: 0 }, time_to_ready_s: null, plan_checks: 0, plan_check_usd: 0, plan_check_usd_complete: true,
  }],
  warnings: [{ kind: 'job_unusual', text: 'T-1: cost $12.40 (usual $4.10).', at: '2026-11-07T10:00:00.000Z', target: { kind: 'job', workspace: 'app', ticket: 'T-1', archived: false } }],
  notes: { truncated: 0, unreadable: 0, events_skipped: 0, digest_excluded: false },
});

const readsOf = (page: Page, path: string): FetchRequest[] => page.requests.filter((request) => request.path.startsWith(path));
async function answer(page: Page, path: string, data: unknown, status = 200): Promise<void> {
  readsOf(page, path).at(-1)!.respond(status, data);
  await page.flush();
}
// Stats with its jobs read; the weeks and, without data, the explanations stay pending. The workspace jira
// plans in Jira.
async function openStats(data?: WatcherAnswer, clipboard?: { writeText(text: string): Promise<void> }): Promise<Page> {
  const jobs = [jobRow()];
  const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs, landings: [] } : undefined), clipboard);
  page.location.hash = '#stats';
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs, landings: [] });
  stream.emit('workspaces', { workspaces: ['app', 'web', 'jira'].map((name) => ({ name, path: `/srv/${name}`, liveJobs: 0, problem: null, handoff: null, color: 'teal', planning_source: name === 'jira' ? 'jira' : 'planner' })) });
  stream.emit('tickets', { tickets: [], archived: [{ workspace: 'app', ticket: 'R-2', title: 'Title R-2' }] });
  await page.flush();
  await answer(page, 'api/stats', statsPayload());
  if (data !== undefined) {
    await answer(page, 'api/watcher', data);
  }
  return page;
}
const view = (page: Page): FakeElement => page.$('stats-view');
const find = (page: Page, key: string): FakeElement | null => view(page).querySelectorAll('[data-st]').find((node) => node.dataset.st === key) ?? null;
const cardOf = (page: Page, title: string): FakeElement | null => view(page).querySelectorAll('.st-card').find((one) => one.querySelector('h3')!.textContent.startsWith(title)) ?? null;
const card = (page: Page): FakeElement | null => cardOf(page, 'Expensive and stopped tickets');
const rows = (page: Page): FakeElement[] => view(page).querySelectorAll('.wt-rows > li');
const ticketsOf = (page: Page): string[] => rows(page).map((row) => row.querySelector('.st-tkey')!.textContent);
// How the part stands in words, with the time of its read.
const standing = (page: Page): string => view(page).querySelectorAll('.st-status, .st-failed').find((node) => node.dataset.part === 'watcher')!.textContent;
// The line right under the readings and "Show all", or in their place.
const price = (page: Page): string => {
  const parts = card(page)!.children as FakeElement[];
  const above = parts.findLastIndex((node) => node.className === 'wt-rows' || node.dataset.st === 'watch-all');
  return parts.slice(above + 1).find((node) => node.tagName === 'P' && !node.classList.contains('st-status'))!.textContent;
};
const WAITING = 'Reading why tickets were expensive or had stopped…';
const READ = 'Expensive and stopped tickets, read through 7 Nov 2026 at 14:07';
const YET = 'No proposals yet. They come once a day, after an expensive or stopped job was read.';

test('watcher client: twelve readings, one of them failed: what they cost and its share, ten closed rows each with ticket, title, workspace, why it was read, cost and the first sentence, then "Show all 12"; the failed one says why and counts; an opened row stays open across a redraw', async () => {
  const page = await openStats(viewOf(TWELVE));
  assert.equal(card(page)!.querySelector('.st-card-head')!.textContent, 'Expensive and stopped tickets 12Why tickets cost far more than usual, or had to wait for a person.');
  // Eleven at $0.12 and the failed one at $0.31, of twelve jobs at $12.
  assert.deepEqual([standing(page), price(page)], [READ, 'Reading 12 jobs cost $1.63, 1.1% of the $144.00 that they cost.']);
  assert.deepEqual(ticketsOf(page), TWELVE.slice(0, 10).map(({ ticket }) => ticket));
  const lineOf = (row: FakeElement): string[] => (row.querySelector('.wt-line')!.children as FakeElement[]).map((child) => child.textContent);
  assert.deepEqual([lineOf(rows(page)[0]!), lineOf(rows(page)[2]!)], [['R-1', 'Title R-1', 'app', 'Expensive', '$12.00'], ['R-3', 'Title R-3', 'app', 'Expensive', 'Stopped', '$12.00']]);
  const disclosure = (index: number): FakeElement => rows(page)[index]!.querySelector('details')!;
  const summaryOf = (index: number): string => disclosure(index).querySelector('summary')!.textContent;
  assert.deepEqual([summaryOf(0), summaryOf(2), rows(page).some((row) => row.querySelector('details')!.open)], ['The tests were written twice.', 'No explanation: no claim had a proof', false]);

  // The row opens to what the page of its job shows, and stays open when the page is drawn again.
  disclosure(1).open = true;
  disclosure(1).dispatch('toggle');
  assert.deepEqual([claimsOf(disclosure(1)), readBy(disclosure(1))], [[[['Repeated work', 'The tests were written twice.'], 'Write the tests again.', 'Round 2 · 2026-11-01 13:05']], 'Read by claude-sonnet-5-5 after round 3 · $0.12']);
  const more = find(page, 'watch-all')!;
  assert.equal(more.textContent, 'Show all 12');
  more.click();
  await page.flush();
  assert.deepEqual([rows(page).length, find(page, 'watch-all'), disclosure(1).open, disclosure(0).open], [12, null, true, false]);
  find(page, 'refresh')!.click();
  await answer(page, 'api/watcher', viewOf(TWELVE));
  assert.deepEqual([rows(page).length, disclosure(1).open], [12, true]);
});

test('watcher client: the line of the price and what stands in place of rows: at least, not known, no share when a sum is incomplete, one job, none in the period, and the explanations turned off above what there is', async () => {
  const two = TWELVE.slice(0, 2);
  const complete = (usd: number | null) => ({ usd, complete: true });
  const partial = (usd: number | null) => ({ usd, complete: false });
  const page = await openStats();
  assert.deepEqual([card(page), standing(page)], [null, WAITING]);
  for (const [data, words] of [
    [viewOf(two, { cost: complete(0.43), job: complete(17.9) }), 'Reading 2 jobs cost $0.43, 2.4% of the $17.90 that they cost.'],
    [viewOf(two, { cost: complete(0.002), job: complete(17.9) }), /, less than 0\.1% of the \$17\.90 that they cost\.$/],
    [viewOf(two, { cost: partial(0.43), job: complete(17.9) }), 'Reading 2 jobs cost at least $0.43. The jobs cost $17.90.'],
    [viewOf(two, { cost: complete(0.43), job: partial(17.9) }), 'Reading 2 jobs cost $0.43. The jobs cost at least $17.90.'],
    [viewOf(two, { cost: complete(0.43), job: partial(null) }), 'Reading 2 jobs cost $0.43.'],
    [viewOf(two, { cost: partial(null) }), 'What reading 2 jobs cost is not known.'],
    [viewOf(two.slice(0, 1), { job: complete(12) }), 'Reading 1 job cost $0.12, 1% of the $12.00 that it cost.'],
    [viewOf([], { cost: complete(null), job: complete(null) }), 'No expensive or stopped job was read in this period.'],
  ] as const) {
    await answer(page, 'api/watcher', data);
    assert.match(price(page), typeof words === 'string' ? new RegExp(`^${words.replace(/[$.]/g, '\\$&')}$`, 'u') : words);
    assert.equal(rows(page).length, data.readings.length);
    find(page, 'refresh')!.click();
  }
  await answer(page, 'api/watcher', viewOf(two, { on: false }));
  assert.deepEqual((card(page)!.children as FakeElement[]).slice(1).map((node) => (node.tagName === 'UL' ? rows(page).length : node.textContent)), [READ, 'Explanations are turned off.', 2, 'Reading 2 jobs cost $0.24, 1% of the $24.00 that they cost.', YET]);
});

test('watcher client: a row leads where the table Tickets leads: to the job, to an archived ticket\'s plan, or nowhere when the archive has it no more; two runs of a ticket are two rows', async () => {
  const older = readingOf('R-1', { archived: true, run: '2026-10-01T10:00:00.000Z', title: null });
  const page = await openStats(viewOf([readingOf('R-1'), readingOf('R-2', { archived: true }), older]));
  const keys = rows(page).map((row) => row.querySelector('.st-tkey')!);
  assert.deepEqual(keys.map((key) => [key.tagName, key.tagName === 'A' ? key.href : null, key.dataset.task ?? null]), [['A', '#app/R-1', null], ['BUTTON', null, 'app/R-2'], ['SPAN', null, null]]);
  const details = rows(page).map((row) => row.querySelector('details')!);
  details[0]!.open = true;
  details[0]!.dispatch('toggle');
  find(page, 'refresh')!.click();
  assert.deepEqual(rows(page).map((row) => row.querySelector('details')!.open), [true, false, false]);
});

test('watcher client: the card stands between the proposals, when one is open, and the link of the recurring findings, which comes before the tickets.A failed read of it leaves the weeks, the warnings and the jobs in use and keeps its rows with the time of their read; its Retry reads it alone', async () => {
  const page = await openStats(viewOf(TWELVE.slice(0, 2)));
  // The weekly delivery of the page pictures: its charts stand from here on.
  await answer(page, 'api/goals', goalsAnswer(null));
  const charts = (): number => view(page).querySelectorAll('.gl-chart').length;
  assert.equal(charts(), 3);
  const cards = (of: Page): string[] => view(of).querySelectorAll('.st-card, .st-findings').map((one) => one.querySelector('h3, a')!.textContent);
  assert.deepEqual(cards(page), ['Warnings 1', 'Expensive and stopped tickets 2', 'Recurring findings', 'Tickets 1']);
  assert.deepEqual(cards(await openStats(viewOf(TWELVE.slice(0, 2), { proposals: proposalsOf([proposalOf('One')]) }))), ['Warnings 1', 'Proposals 1', 'Expensive and stopped tickets 2', 'Recurring findings', 'Tickets 1']);
  find(page, 'refresh')!.click();
  assert.equal(standing(page), `${READ} · Updating…`);
  await answer(page, 'api/stats', statsPayload());
  await answer(page, 'api/watcher', '', 500);
  assert.equal(standing(page), 'Expensive and stopped tickets could not be read (api/watcher?weeks=6: HTTP 500). What shows was read at 2026-11-07 14:07, through 7 Nov 2026.Retry');
  assert.deepEqual([ticketsOf(page), price(page)], [['R-1', 'R-2'], 'Reading 2 jobs cost $0.24, 1% of the $24.00 that they cost.']);
  assert.deepEqual([charts(), cardOf(page, 'Warnings') !== null, cardOf(page, 'Tickets')!.querySelectorAll('tbody tr').length, view(page).querySelectorAll('.st-failed').length], [3, true, 1, 1]);
  const count = (): number[] => ['api/goals', 'api/stats', 'api/watcher'].map((path) => readsOf(page, path).length);
  assert.deepEqual(count(), [2, 2, 2]);
  find(page, 'retry-watcher')!.focus();
  find(page, 'retry-watcher')!.click();
  assert.deepEqual([count(), rows(page).length], [[2, 2, 3], 2]);
  await answer(page, 'api/watcher', viewOf(TWELVE.slice(0, 3)));
  assert.deepEqual([standing(page), rows(page).length, page.document.activeElement?.id], [READ, 3, 'st-watcher']);

  // The jobs that fail leave the card as it is, and a first read that fails has its own Retry in its place.
  find(page, 'refresh')!.click();
  await answer(page, 'api/watcher', viewOf(TWELVE.slice(0, 2)));
  await answer(page, 'api/stats', '', 500);
  assert.deepEqual([standing(page), rows(page).length], [READ, 2]);
  const first = await openStats();
  await answer(first, 'api/watcher', '', 503);
  assert.deepEqual([card(first), standing(first)], [null, 'Expensive and stopped tickets could not be read (api/watcher?weeks=6: HTTP 503).Retry']);
});

test('watcher client: another period and another workspace take the rows and the time of their read away at once, also when the new answer fails, and a late answer of the choice before is dropped', async () => {
  const choices: Array<[string, (page: Page) => void]> = [
    ['weeks=12', (page) => find(page, 'weeks-12')!.click()],
    ['weeks=6&workspace=web', (page) => {
      page.$('workspace-filter').value = 'web';
      page.$('workspace-filter').dispatch('change');
    }],
  ];
  for (const [query, choose] of choices) {
    const page = await openStats(viewOf(TWELVE));
    assert.deepEqual([standing(page), rows(page).length], [READ, 10], query);
    // A read of the first choice is under way.
    find(page, 'refresh')!.click();
    const late = readsOf(page, 'api/watcher').at(-1)!;
    choose(page);
    // Nothing of the first choice is left: no count, no row, no price and no time in the words of the part.
    // What was read about the proposals is the same for every choice.
    const gone = (words: string): void => assert.deepEqual([(card(page)!.children as FakeElement[]).slice(1).map((node) => node.textContent), card(page)!.querySelector('h3')!.textContent, standing(page)], [[words, YET], 'Expensive and stopped tickets', words], query);
    gone(WAITING);
    await page.flush();
    late.respond(200, viewOf(TWELVE));
    await page.flush();
    gone(WAITING);
    assert.equal(readsOf(page, 'api/watcher').at(-1)!.path, `api/watcher?${query}`);
    await answer(page, 'api/watcher', '', 500);
    gone(`Expensive and stopped tickets could not be read (api/watcher?${query}: HTTP 500).Retry`);
    assert.doesNotMatch(standing(page), /14:07|What shows was read/);
    find(page, 'retry-watcher')!.click();
    await answer(page, 'api/watcher', viewOf(TWELVE.slice(0, 1)));
    assert.deepEqual([standing(page), ticketsOf(page)], [READ, ['R-1']], query);
    // With a workspace chosen, its name does not stand in every row.
    assert.equal(rows(page)[0]!.querySelector('.st-ws') === null, query.includes('workspace'), query);
  }
});

test('watcher client: an answer that comes after the page was left draws nothing, and the next visit shows ten rows again', async () => {
  const page = await openStats(viewOf(TWELVE));
  find(page, 'watch-all')!.click();
  find(page, 'refresh')!.click();
  const late = readsOf(page, 'api/watcher').at(-1)!;
  page.$('open-digest').click();
  late.respond(200, viewOf([]));
  await page.flush();
  page.$('open-stats').click();
  assert.deepEqual([rows(page).length, find(page, 'watch-all')!.textContent], [10, 'Show all 12']);
});

// The proposals on Stats

const proofOf = (ticket: string, extra: Partial<ShownProof> = {}): ShownProof => ({
  workspace: 'app', ticket, title: `Title ${ticket}`, run: RUN, kind: 'repeated_work', guess: false, text: `Cause of ${ticket}.`, quote: 'Write the tests again.', round: 2, at: '2026-11-01T11:05:00.000Z', standing: 'current', ...extra,
});
const idOf = (title: string): string => Buffer.from(title.padEnd(8)).toString('hex').slice(0, 16);
const proposalOf = (title: string, extra: Partial<ShownProposal> = {}): ShownProposal => ({
  id: idOf(title), open: true, title, change: `Change of ${title}.`, where: 'ticket', workspace: 'app', place: null, usd: 15, complete: true, waited_ms: 0, last_seen: '2026-11-05T23:30:00.000Z', proof: [proofOf('R-1')], ...extra,
});
const proposalsOf = (proposals: ShownProposal[] | null, extra: Partial<ShownProposals> = {}): ShownProposals => ({
  tried_at: '2026-11-07T04:05:00.000Z', error: null, renewed_at: '2026-11-07T04:05:00.000Z', model: 'claude-sonnet-5-5', jobs: 14, cost: { usd: 0.32, complete: true }, proposals, answered: [], ...extra,
});
const answeredOf = (title: string, answered: 'yes' | 'no', extra: Partial<ShownAnswer> = {}): ShownAnswer => {
  const { open: _open, ...proposal } = proposalOf(title);
  return { ...proposal, answer: answered, at: '2026-11-06T22:30:00.000Z', ticket: null, ...extra };
};
const NEVER: Partial<ShownProposals> = { renewed_at: null, model: null, jobs: null, cost: null };
const withProposals = (proposals: WatcherAnswer['proposals']): WatcherAnswer => viewOf([], { proposals });
const board = (page: Page): FakeElement | null => cardOf(page, 'Proposals');
const items = (page: Page): FakeElement[] => board(page)?.querySelectorAll('.wt-proposals > li') ?? [];
const titles = (page: Page): string[] => items(page).map((item) => item.querySelector('.wt-title')!.textContent);
const proofIn = (item: FakeElement): FakeElement => item.querySelector('details')!;
// The words of the card outside the proposals: the line at the heading, then the others.
const wordsOf = (page: Page): string[] => [board(page)!.querySelector('.st-card-head')!, ...(board(page)!.children as FakeElement[]).filter((node) => node.tagName === 'P')].map((node) => node.textContent);
// What the card of the explanations says about the proposals while none is open: all of it under what it
// says about the readings, of which there are none here.
const NO_READING = 'No expensive or stopped job was read in this period.';
const noticesOf = (page: Page): string[] => {
  assert.equal(board(page), null);
  const told = (card(page)!.children as FakeElement[]).slice(1).filter((node) => node.dataset.part === undefined).map((node) => (node.tagName === 'DETAILS' ? node.querySelector('summary')! : node).textContent);
  return told[0] === NO_READING ? told.slice(1) : told;
};
const DAYS = 'From the jobs of the 30 days up to the last renewal, whatever weeks are chosen.';
const OTHERS = ' The amounts include the jobs of other workspaces.';
// What stands above Answered in the card of the explanations.
const ANSWERED_DAYS = 'Each answered proposal is from the jobs of the 30 days up to its renewal, whatever weeks are chosen.';
const RENEWED = 'Renewed 2026-11-07 06:05 from 14 jobs by claude-sonnet-5-5 · $0.32';
function chooseWorkspace(page: Page, name: string): void {
  page.$('workspace-filter').value = name;
  page.$('workspace-filter').dispatch('change');
}
function open(details: FakeElement): void {
  details.open = true;
  details.dispatch('toggle');
}

test('watcher client: three proposals in their order: each has its title, amount, tickets, the local day on which it was last seen, the change and where it belongs, and a closed proof; the days of the jobs stand above them and the renewal below', async () => {
  const page = await openStats(withProposals(proposalsOf([
    proposalOf('First', { usd: 41.2, waited_ms: 23_400_000, workspace: 'software-factory', proof: [proofOf('R-1'), proofOf('R-3', { workspace: 'web' }), proofOf('R-1', { text: 'Another cause.', guess: true, title: null })] }),
    proposalOf('Second <b>', { change: 'One <img src=x>\nTwo', where: 'setting', workspace: null, place: 'the rules for Tasks', last_seen: '2026-11-04T10:00:00.000Z' }), proposalOf('Third', { usd: 0, where: 'setting', place: 'its rules' }),
  ])));
  assert.deepEqual(wordsOf(page), [`Proposals 3${DAYS}`, RENEWED]);
  assert.deepEqual([board(page)!.querySelector('.wt-proposals')!.tagName, board(page)!.querySelectorAll('img, b')], ['OL', []]);
  // The proof and the buttons follow.
  const told = items(page).map((item) => (item.children as FakeElement[]).slice(0, -2).map((node) => (node.className === 'wt-line' ? (node.children as FakeElement[]).map((one) => one.textContent) : node.textContent)));
  assert.deepEqual(told, [
    ['First', 'Could have saved up to $41.20 and 6 h 30 min of waiting.', ['R-1app', 'R-3web', 'Last seen 2026-11-06'], 'Change of First.', 'A ticket in software-factory'],
    ['Second <b>', 'Could have saved up to $15.00.', ['R-1', 'Last seen 2026-11-04'], 'One <img src=x>\nTwo', 'A setting: the rules for Tasks'],
    ['Third', 'No saving was counted.', ['R-1', 'Last seen 2026-11-06'], 'Change of Third.', 'A setting of app: its rules'],
  ]);
  assert.deepEqual(items(page).map((item) => [proofIn(item).open, proofIn(item).querySelector('summary')!.textContent]), [[false, 'Proof'], [false, 'Proof'], [false, 'Proof']]);
  assert.deepEqual(claimsOf(proofIn(items(page)[0]!)), [
    [['Repeated work', 'Cause of R-1.'], 'Write the tests again.', 'Round 2 · 2026-11-01 13:05'], [['Repeated work', 'Cause of R-3.'], 'Write the tests again.', 'Round 2 · 2026-11-01 13:05'], [['Repeated work', 'Guess', 'Another cause.'], 'Write the tests again.', 'Round 2 · 2026-11-01 13:05'],
  ]);
  assert.deepEqual(proofIn(items(page)[0]!).querySelectorAll('.wt-claim .wt-line').map((line) => (line.children as FakeElement[]).map((one) => one.textContent)), [['R-1', 'Title R-1', 'app'], ['R-3', 'Title R-3', 'web'], ['R-1', 'app']]);
});

test('watcher client: the amount of a proposal leaves out a part that would show as zero and says when a cost is not fully known', async () => {
  const page = await openStats();
  for (const [usd, complete, waited, words] of [
    [3, false, 0, 'Could have saved up to $3.00, without the costs that are not known.'], [0, false, 18_000_000, 'Could have saved up to 5 h 0 min of waiting, without the costs that are not known.'],
    [41.2, false, 23_400_000, 'Could have saved up to $41.20 and 6 h 30 min of waiting, without the costs that are not known.'], [0, true, 18_000_000, 'Could have saved up to 5 h 0 min of waiting.'],
    [0, false, 0, 'The cost of its rounds is not fully known.'], [0, true, 20_000, 'No saving was counted.'], [0.004, true, 0, 'No saving was counted.'], [0.004, true, 60_000, 'Could have saved up to 1 min of waiting.'], [0.006, true, 0, 'Could have saved up to $0.01.'],
  ] as const) {
    await answer(page, 'api/watcher', withProposals(proposalsOf([proposalOf('One', { usd, complete, waited_ms: waited })])));
    assert.equal(items(page)[0]!.querySelector('.wt-saving')!.textContent, words);
    find(page, 'refresh')!.click();
  }
});

test('watcher client: where no proposal is open there is no card of them: one sentence in the card of the explanations says why, under the readings; a try that failed stands above it with its day and reason, and the line of the last renewal below; the price says what is not known', async () => {
  const page = await openStats();
  assert.deepEqual([board(page), card(page)], [null, null]);
  const failed = { tried_at: '2026-11-08T22:30:00.000Z', error: 'it took longer than 4 minutes' };
  const FAILURE = 'Could not renew the proposals on 2026-11-09: it took longer than 4 minutes';
  const NONE = 'No proposal for the jobs of the 30 days up to the last renewal.';
  for (const [proposals, words] of [
    [null, [YET]], ['unreadable', ['The proposals could not be read.']], [proposalsOf(null, { ...failed, ...NEVER }), [FAILURE, YET]],
    [proposalsOf([]), [NONE, `Proposals r${RENEWED.slice(1)}`]], [proposalsOf([], failed), [FAILURE, NONE, `Proposals r${RENEWED.slice(1)}`]],
    [proposalsOf([], { jobs: 1, cost: { usd: 0.32, complete: false } }), [NONE, 'Proposals renewed 2026-11-07 06:05 from 1 job by claude-sonnet-5-5 · at least $0.32']],
    [proposalsOf([], { cost: { usd: null, complete: false } }), [NONE, 'Proposals renewed 2026-11-07 06:05 from 14 jobs by claude-sonnet-5-5 · price not known']],
  ] as const) {
    await answer(page, 'api/watcher', withProposals(proposals as WatcherAnswer['proposals']));
    assert.deepEqual(noticesOf(page), words);
    find(page, 'refresh')!.click();
  }
  // With an open one they stand in its card, and the other says nothing about them. Nothing stands above the
  // failure but the heading.
  await answer(page, 'api/watcher', withProposals(proposalsOf([proposalOf('One')], failed)));
  assert.deepEqual([wordsOf(page), (board(page)!.children as FakeElement[]).map(({ tagName }) => tagName)], [[`Proposals 1${DAYS}`, FAILURE, RENEWED], ['DIV', 'P', 'OL', 'P']]);
  assert.deepEqual((card(page)!.children as FakeElement[]).slice(1).map((node) => node.textContent), [READ, NO_READING]);
  // A workspace without one: at once, also while its read waits and after it failed.
  chooseWorkspace(page, 'web');
  const ofWeb = [FAILURE, 'No proposal has a ticket of web.', `Proposals r${RENEWED.slice(1)}`];
  assert.deepEqual([noticesOf(page), standing(page)], [ofWeb, WAITING]);
  await answer(page, 'api/watcher', '', 500);
  assert.deepEqual(noticesOf(page), ofWeb);
  assert.match(standing(page), /^Expensive and stopped tickets could not be read .*Retry$/);
  find(page, 'retry-watcher')!.click();
  await answer(page, 'api/watcher', withProposals(proposalsOf([])));
  assert.deepEqual(noticesOf(page), [NONE, `Proposals r${RENEWED.slice(1)}`]);
});

test('watcher client: a workspace shows the proposals that have a ticket of it at once, with their whole amounts; twelve weeks change nothing; both stay while the answer is awaited and when it fails, and a late one of the choice before is dropped', async () => {
  const three = proposalsOf([
    proposalOf('App', { usd: 30 }), proposalOf('Both', { usd: 20, workspace: 'web', proof: [proofOf('R-1'), proofOf('R-1', { workspace: 'web' })] }), proposalOf('Web', { usd: 10, proof: [proofOf('R-5', { workspace: 'web' })] }),
  ]);
  const page = await openStats(withProposals(three));
  const before = wordsOf(page);
  find(page, 'weeks-12')!.click();
  assert.deepEqual([titles(page), wordsOf(page), card(page)], [['App', 'Both', 'Web'], before, null]);
  await answer(page, 'api/watcher', '', 500);
  assert.deepEqual([titles(page), wordsOf(page)], [['App', 'Both', 'Web'], before]);

  find(page, 'refresh')!.click();
  const late = readsOf(page, 'api/watcher').at(-1)!;
  chooseWorkspace(page, 'web');
  const ofWeb = (): void => {
    assert.deepEqual([titles(page), wordsOf(page)], [['Both', 'Web'], [`Proposals 2${DAYS}${OTHERS}`, RENEWED]]);
    assert.equal(items(page)[0]!.querySelector('.wt-saving')!.textContent, 'Could have saved up to $20.00.');
    // The same ticket in two workspaces is two tickets.
    assert.deepEqual(items(page)[0]!.querySelectorAll('.wt-of').map((one) => one.textContent), ['R-1app', 'R-1web']);
  };
  ofWeb();
  await page.flush();
  late.respond(200, withProposals(null));
  await page.flush();
  ofWeb();
  await answer(page, 'api/watcher', '', 500);
  ofWeb();
  chooseWorkspace(page, 'app');
  assert.deepEqual(titles(page), ['App', 'Both']);
  await answer(page, 'api/watcher', withProposals(proposalsOf([proposalOf('New')], { renewed_at: '2026-11-08T04:05:00.000Z' })));
  assert.deepEqual(titles(page), ['New']);
});

test('watcher client: a ticket of a proposal leads where that run is now: to the job, to the archived Task, or nowhere when the archive has it no more or the run is gone; above the proof its run that began last counts, in the proof the one of the claim', async () => {
  const early = '2026-10-01T10:00:00.000Z';
  const page = await openStats(withProposals(proposalsOf([proposalOf('One', {
    proof: [
      proofOf('R-1', { run: early, standing: 'gone' }), proofOf('R-1'), proofOf('R-2', { standing: 'archived' }), proofOf('R-9', { standing: 'archived' }), proofOf('R-3', { standing: 'gone' }), proofOf('R-3', { run: early }),
    ],
  })])));
  const leads = (node: FakeElement): unknown[] => [node.textContent, node.tagName, node.tagName === 'A' ? node.href : null, node.dataset.task ?? null];
  const [r1, r2, r9, r3] = [['R-1', 'A', '#app/R-1', null], ['R-2', 'BUTTON', null, 'app/R-2'], ['R-9', 'SPAN', null, null], ['R-3', 'SPAN', null, null]];
  assert.deepEqual(items(page)[0]!.querySelectorAll('.wt-of .st-tkey').map(leads), [r1, r2, r9, r3]);
  assert.deepEqual(proofIn(items(page)[0]!).querySelectorAll('.st-tkey').map(leads), [['R-1', 'SPAN', null, null], r1, r2, r9, r3, ['R-3', 'A', '#app/R-3', null]]);
});

test('watcher client: an opened proof stays open for its proposal when a workspace is chosen and when a renewal failed, and a renewal that succeeded closes it; the focus on its line goes to the heading of the card then', async () => {
  const three = [proposalOf('One'), proposalOf('Two'), proposalOf('Three', { proof: [proofOf('R-5', { workspace: 'web' })] })];
  const page = await openStats(withProposals(proposalsOf(three)));
  const opened = (): string[] => items(page).filter((item) => proofIn(item).open).map((item) => item.querySelector('.wt-title')!.textContent);
  open(proofIn(items(page)[2]!));
  chooseWorkspace(page, 'web');
  assert.deepEqual([titles(page), opened()], [['Three'], ['Three']]);
  await answer(page, 'api/watcher', withProposals(proposalsOf(three, { tried_at: '2026-11-08T04:05:00.000Z', error: 'It broke.' })));
  assert.deepEqual([titles(page), opened()], [['Three'], ['Three']]);
  chooseWorkspace(page, 'app');
  assert.deepEqual([titles(page), opened()], [['One', 'Two'], []]);
  chooseWorkspace(page, '');
  assert.deepEqual(opened(), ['Three']);
  proofIn(items(page)[2]!).querySelector('summary')!.focus();
  await answer(page, 'api/watcher', withProposals(proposalsOf(three, { tried_at: '2026-11-09T04:05:00.000Z', renewed_at: '2026-11-09T04:05:00.000Z' })));
  assert.deepEqual([titles(page), opened(), page.document.activeElement?.id], [['One', 'Two', 'Three'], [], 'st-proposals']);
});

// The answers to the proposals. Yes that opens New ticket is in dashboard-setup-client.test.ts.

const posts = (page: Page): FetchRequest[] => page.requests.filter(({ method }) => method === 'POST');
const press = (page: Page, kind: string, title: string): void => find(page, `prop-${kind}-${idOf(title)}`)!.click();
// The buttons of a proposal by their words, with a "-" before one that is off.
const buttonsOf = (page: Page, title: string): string[] => ['yes', 'no', 'copy', 'done'].flatMap((kind) => {
  const node = find(page, `prop-${kind}-${idOf(title)}`);
  return node === null ? [] : [`${node.disabled ? '-' : ''}${node.textContent}`];
});
const answeredPart = (page: Page): FakeElement | null => view(page).querySelectorAll('details').find((node) => node.dataset.more === 'prop-answered') ?? null;
const answeredItems = (page: Page): FakeElement[] => answeredPart(page)?.querySelectorAll('.wt-answered > li') ?? [];
const handLine = (page: Page): FakeElement | null => view(page).querySelector('.wt-hand');
const toastOf = (page: Page): string | null => (page.$('toast').hidden ? null : page.$('toast-text').textContent);

test('watcher client: No posts its answer at once and puts the focus on the title of the card; the buttons of that proposal alone are off until the next reading has come, which shows it under the closed part Answered', async () => {
  const page = await openStats(withProposals(proposalsOf([proposalOf('One'), proposalOf('Two')])));
  assert.deepEqual([buttonsOf(page, 'One'), answeredPart(page)], [['Yes', 'No'], null]);
  assert.deepEqual([find(page, `prop-no-${idOf('One')}`)!.getAttribute('aria-label'), find(page, `prop-yes-${idOf('One')}`)!.getAttribute('aria-expanded')], ['No: One', null]);
  press(page, 'no', 'One');
  assert.deepEqual([page.document.activeElement?.id, buttonsOf(page, 'One'), buttonsOf(page, 'Two')], ['st-proposals', ['-Yes', '-No'], ['Yes', 'No']]);
  assert.deepEqual(posts(page).map(({ path, body }) => [path, JSON.parse(body!)]), [['api/watcher/answers', { proposal: idOf('One'), answer: 'no' }]]);
  const before = readsOf(page, 'api/watcher?').length;
  posts(page)[0]!.respond(200, { ok: true, result: { answer: 'no' } });
  await page.flush();
  assert.deepEqual([readsOf(page, 'api/watcher?').length, buttonsOf(page, 'One')], [before + 1, ['-Yes', '-No']]);
  await answer(page, 'api/watcher?', withProposals(proposalsOf([proposalOf('One', { open: false }), proposalOf('Two')], { answered: [answeredOf('One', 'no')] })));
  assert.deepEqual([titles(page), wordsOf(page), page.document.activeElement?.id, toastOf(page)], [['Two'], [`Proposals 1${DAYS}`, RENEWED], 'st-proposals', null]);
  assert.deepEqual([answeredPart(page)!.open, answeredPart(page)!.querySelector('summary')!.textContent, buttonsOf(page, 'One')], [false, 'Answered 1', ['Yes']]);
  // It stands under the open ones, above the line of the renewal.
  assert.deepEqual((board(page)!.children as FakeElement[]).map(({ tagName }) => tagName), ['DIV', 'OL', 'DETAILS', 'P']);
});

test('watcher client: when the last open proposal of the chosen workspace is answered its card goes, and the closed line Answered stands under the readings and the price with the focus; a Yes by hand from there keeps the focus on that line; it stays while the next read waits and after it failed', async () => {
  const app = proposalOf('App');
  // Its amount is of jobs of two workspaces.
  const web = proposalOf('Web', { usd: 20, proof: [proofOf('W-1', { workspace: 'web' }), proofOf('R-1')] });
  const page = await openStats(viewOf(TWELVE.slice(0, 2), { proposals: proposalsOf([app, web]) }));
  chooseWorkspace(page, 'web');
  await answer(page, 'api/watcher', viewOf(TWELVE.slice(0, 2), { proposals: proposalsOf([app, web]) }));
  assert.deepEqual(titles(page), ['Web']);
  press(page, 'no', 'Web');
  assert.equal(page.document.activeElement?.id, 'st-proposals');
  posts(page)[0]!.respond(200, { ok: true, result: { answer: 'no' } });
  await page.flush();
  const refused = { ...answeredOf('Web', 'no', { where: 'setting', workspace: null, place: 'the rules', usd: web.usd }), proof: web.proof };
  const answered = viewOf(TWELVE.slice(0, 2), { proposals: proposalsOf([app, { ...web, open: false }], { answered: [refused] }) });
  await answer(page, 'api/watcher', answered);
  assert.deepEqual([board(page), find(page, 'prop-answered')!.textContent, answeredPart(page)!.open, page.document.activeElement], [null, 'Answered 1', false, find(page, 'prop-answered')]);
  const parts = (): string[] => (card(page)!.children as FakeElement[]).slice(1).map((node) => (node.className === 'wt-rows' ? 'rows' : (node.tagName === 'DETAILS' ? node.querySelector('summary')! : node).textContent));
  const rest = ['No proposal has a ticket of web.', `${ANSWERED_DAYS}${OTHERS}`, 'Answered 1', `Proposals r${RENEWED.slice(1)}`];
  assert.deepEqual(parts(), [READ, 'rows', 'Reading 2 jobs cost $0.24, 1% of the $24.00 that they cost.', ...rest]);
  // The whole amount, with the tickets of both workspaces that it comes from.
  const [item] = answeredItems(page);
  assert.deepEqual([item!.querySelector('.wt-saving')!.textContent, item!.querySelectorAll('.wt-of').map((one) => one.textContent)], ['Could have saved up to $20.00.', ['W-1web', 'R-1app']]);

  open(answeredPart(page)!);
  press(page, 'yes', 'Web');
  find(page, `prop-done-${idOf('Web')}`)!.focus();
  press(page, 'done', 'Web');
  assert.equal(page.document.activeElement, find(page, 'prop-answered'));
  posts(page)[1]!.respond(200, { ok: true, result: { answer: 'yes' } });
  await page.flush();
  // The read after it fails, then one of twelve weeks waits and fails: the answered one stays to be read.
  await answer(page, 'api/watcher', '', 500);
  assert.deepEqual(parts().slice(-rest.length), rest);
  find(page, 'weeks-12')!.click();
  assert.deepEqual([parts(), answeredPart(page)!.open, page.document.activeElement], [[WAITING, ...rest], true, find(page, 'prop-answered')]);
  await answer(page, 'api/watcher', '', 500);
  assert.deepEqual([parts().slice(1), answeredItems(page).length], [rest, 1]);
});

test('watcher client: a No that cannot be saved shows its reason, reads again and leaves the proposal open with its buttons on; a No that is saved with a failed reading after it keeps them off, and Retry reads again', async () => {
  const page = await openStats(withProposals(proposalsOf([proposalOf('One')])));
  for (const [status, body, words] of [
    [409, { ok: false, error: { code: 'proposal_gone', message: 'This proposal was renewed. Read the page again for the current ones.' } }, 'proposal_gone: This proposal was renewed. Read the page again for the current ones.'],
    [500, { ok: false, error: { code: 'internal_error', message: 'Internal error.' } }, /^The request failed \(.+\); it may have taken effect\. Refresh on Stats shows the current state\.$/],
  ] as const) {
    press(page, 'no', 'One');
    const before = readsOf(page, 'api/watcher?').length;
    posts(page).at(-1)!.respond(status, body);
    await page.flush();
    assert.deepEqual([titles(page), buttonsOf(page, 'One'), readsOf(page, 'api/watcher?').length], [['One'], ['Yes', 'No'], before + 1]);
    if (typeof words === 'string') {
      assert.equal(toastOf(page), words);
    } else {
      assert.match(toastOf(page)!, words);
    }
    await answer(page, 'api/watcher?', withProposals(proposalsOf([proposalOf('One')])));
    assert.deepEqual(buttonsOf(page, 'One'), ['Yes', 'No']);
  }
  press(page, 'no', 'One');
  posts(page).at(-1)!.respond(200, { ok: true, result: { answer: 'no' } });
  await page.flush();
  await answer(page, 'api/watcher?', '', 500);
  assert.deepEqual([titles(page), buttonsOf(page, 'One')], [['One'], ['-Yes', '-No']]);
  assert.match(standing(page), /could not be read/);
  find(page, 'retry-watcher')!.click();
  assert.deepEqual(buttonsOf(page, 'One'), ['-Yes', '-No']);
  await answer(page, 'api/watcher?', withProposals(proposalsOf([proposalOf('One', { open: false })], { answered: [answeredOf('One', 'no')] })));
  assert.deepEqual([items(page).length, answeredItems(page).length], [0, 1]);
});

test('watcher client: an answer that was asked for before the saved one is dropped, so an old reading does not put the buttons on again', async () => {
  const page = await openStats(withProposals(proposalsOf([proposalOf('One')])));
  press(page, 'no', 'One');
  find(page, 'refresh')!.click();
  const early = readsOf(page, 'api/watcher?').at(-1)!;
  posts(page)[0]!.respond(200, { ok: true, result: { answer: 'no' } });
  await page.flush();
  early.respond(200, withProposals(proposalsOf([proposalOf('One')])));
  await page.flush();
  assert.deepEqual(buttonsOf(page, 'One'), ['-Yes', '-No']);
});

test('watcher client: Yes on a setting and on a ticket of a workspace that plans in Jira opens a line and a second press closes it; nothing is sent before Done, which answers with yes; Copy copies the change, or the title and the request', async () => {
  const copied: string[] = [];
  const page = await openStats(withProposals(proposalsOf([
    proposalOf('Rule', { where: 'setting', workspace: null, place: 'the rules for Tasks' }), proposalOf('Issue', { workspace: 'jira', proof: [proofOf('J-1', { workspace: 'jira', round: null }), proofOf('R-1')] }),
    proposalOf('Other', { where: 'setting', workspace: 'gone', place: 'its rules' }),
  ])), { writeText: async (text) => void copied.push(text) });
  const yes = (title: string): FakeElement => find(page, `prop-yes-${idOf(title)}`)!;
  assert.equal(yes('Rule').getAttribute('aria-expanded'), 'false');
  yes('Rule').focus();
  press(page, 'yes', 'Rule');
  assert.deepEqual([handLine(page)!.children[0]!.textContent, yes('Rule').getAttribute('aria-expanded'), page.document.activeElement], ['Put the change into: the rules for Tasks.', 'true', yes('Rule')]);
  press(page, 'copy', 'Rule');
  await page.flush();
  assert.deepEqual([copied, toastOf(page), handLine(page)!.querySelector('textarea')!.hidden], [['Change of Rule.'], 'Copied.', true]);
  press(page, 'yes', 'Rule');
  assert.deepEqual([handLine(page), yes('Rule').getAttribute('aria-expanded')], [null, 'false']);
  press(page, 'yes', 'Other');
  assert.equal(handLine(page)!.children[0]!.textContent, 'Put the change into: its rules.');
  press(page, 'yes', 'Other');

  press(page, 'yes', 'Issue');
  assert.equal(handLine(page)!.children[0]!.textContent, 'Put the text into a new Jira issue of jira.');
  press(page, 'copy', 'Issue');
  await page.flush();
  assert.equal(copied.at(-1), 'Issue\n\nChange of Issue.\n\nProof:\n- J-1: “Write the tests again.”\n- 1 other claim on the page Stats');
  assert.deepEqual([posts(page), page.location.hash], [[], '#stats']);
  press(page, 'done', 'Issue');
  assert.deepEqual([page.document.activeElement?.id, buttonsOf(page, 'Issue')], ['st-proposals', ['-Yes', '-No', '-Copy', '-Done']]);
  assert.deepEqual(posts(page).map(({ path, body }) => [path, JSON.parse(body!)]), [['api/watcher/answers', { proposal: idOf('Issue'), answer: 'yes' }]]);
  posts(page)[0]!.respond(200, { ok: true, result: { answer: 'yes' } });
  await page.flush();
  assert.deepEqual([handLine(page), buttonsOf(page, 'Issue')], [null, ['-Yes', '-No']]);
});

test('watcher client: without a clipboard the text of Copy stands selected in a field, and a redraw of the page keeps it there with the focus', async () => {
  const page = await openStats(withProposals(proposalsOf([proposalOf('Rule', { change: 'One\nTwo', where: 'setting', workspace: null, place: 'the rules' })])));
  press(page, 'yes', 'Rule');
  press(page, 'copy', 'Rule');
  const field = (): FakeElement => handLine(page)!.querySelector('textarea')!;
  assert.deepEqual([field().hidden, field().value, field().selected, page.document.activeElement, toastOf(page)], [false, 'One\nTwo', true, field(), 'Selected: press Ctrl+C to copy.']);
  find(page, 'refresh')!.click();
  assert.deepEqual([field().hidden, field().value, page.document.activeElement], [false, 'One\nTwo', field()]);
});

test('watcher client: Answered shows each proposal like an open one, the newest answer first, with its answer, the local day and the ticket: to its current job, to its archived Task, or without a link; only a No has the button Yes', async () => {
  const page = await openStats(withProposals(proposalsOf([proposalOf('One')], {
    answered: [
      answeredOf('Job', 'yes', { ticket: { workspace: 'app', ticket: 'R-1', standing: 'current' } }), answeredOf('Archive', 'yes', { ticket: { workspace: 'app', ticket: 'R-2', standing: 'archived' } }),
      // Its Task was archived without a job.
      answeredOf('Task', 'yes', { ticket: { workspace: 'app', ticket: 'R-2', standing: 'gone' } }), answeredOf('None', 'yes', { ticket: { workspace: 'app', ticket: 'R-7', standing: 'gone' } }),
      answeredOf('Hand', 'yes', { where: 'setting', workspace: null, place: 'the rules' }), answeredOf('Refused', 'no', { where: 'setting', workspace: null, place: 'the rules' }),
    ],
  })));
  assert.deepEqual([wordsOf(page)[0], answeredPart(page)!.querySelector('summary')!.textContent, answeredPart(page)!.open], [`Proposals 1${DAYS}`, 'Answered 6', false]);
  open(answeredPart(page)!);
  const said = answeredItems(page).map((item) => {
    const line = item.querySelector('.wt-said')!;
    const key = line.querySelector('.st-tkey');
    return [item.querySelector('.wt-title')!.textContent, line.textContent, key?.tagName ?? null];
  });
  assert.deepEqual(said, [
    ['Job', 'Yes on 2026-11-07 · R-1', 'A'], ['Archive', 'Yes on 2026-11-07 · R-2', 'BUTTON'], ['Task', 'Yes on 2026-11-07 · R-2', 'BUTTON'], ['None', 'Yes on 2026-11-07 · R-7', 'SPAN'],
    ['Hand', 'Yes on 2026-11-07', null], ['Refused', 'No on 2026-11-07', null],
  ]);
  assert.deepEqual(['Job', 'Hand', 'Refused'].map((title) => buttonsOf(page, title)), [[], [], ['Yes']]);
  const last = answeredItems(page).at(-1)!;
  assert.deepEqual([last.querySelector('.wt-saving')!.textContent, last.querySelector('.wt-place')!.textContent, claimsOf(proofIn(last)).length], ['Could have saved up to $15.00.', 'A setting: the rules', 1]);
  // Its Yes does what the one of an open proposal does, and the part stays open.
  press(page, 'yes', 'Refused');
  assert.deepEqual([answeredPart(page)!.open, handLine(page)!.children[0]!.textContent], [true, 'Put the change into: the rules.']);
  press(page, 'done', 'Refused');
  assert.deepEqual(JSON.parse(posts(page)[0]!.body!), { proposal: idOf('Refused'), answer: 'yes' });
});

test('watcher client: both lists follow the chosen workspace; when none is open the card of the explanations says that every proposal is answered, whatever workspace is chosen; before the first proposals and with an unreadable file there is no Answered', async () => {
  const web = answeredOf('Web', 'no', { proof: [proofOf('W-1', { workspace: 'web' })] });
  const page = await openStats(withProposals(proposalsOf([proposalOf('App')], { answered: [web] })));
  chooseWorkspace(page, 'web');
  await answer(page, 'api/watcher?', withProposals(proposalsOf([proposalOf('App')], { answered: [web] })));
  const renewed = `Proposals r${RENEWED.slice(1)}`;
  assert.deepEqual(noticesOf(page), ['No proposal has a ticket of web.', `${ANSWERED_DAYS}${OTHERS}`, 'Answered 1', renewed]);
  chooseWorkspace(page, 'app');
  assert.deepEqual([titles(page), answeredPart(page)], [['App'], null]);
  await answer(page, 'api/watcher?', withProposals(proposalsOf([proposalOf('App', { open: false })], { answered: [answeredOf('App', 'yes'), web] })));
  for (const [name, counts] of [['app', 'Answered 1'], ['web', 'Answered 1'], ['', 'Answered 2'], ['jira', null]] as const) {
    chooseWorkspace(page, name);
    assert.deepEqual(noticesOf(page), ['Every proposal is answered.', ...(counts === null ? [] : [`${ANSWERED_DAYS}${name === '' ? '' : OTHERS}`, counts]), renewed], name);
  }
  chooseWorkspace(page, '');
  await answer(page, 'api/watcher?', withProposals(proposalsOf(null, { ...NEVER, answered: [web] })));
  assert.deepEqual([answeredPart(page), noticesOf(page)], [null, [YET]]);
  find(page, 'refresh')!.click();
  await answer(page, 'api/watcher?', withProposals('unreadable'));
  assert.deepEqual([answeredPart(page), noticesOf(page)], [null, ['The proposals could not be read.']]);
});

test('watcher client: Yes on a ticket of a workspace that is not in the list of the page says so and opens nothing', async () => {
  const page = await openStats(withProposals(proposalsOf([proposalOf('One', { workspace: 'gone' })])));
  press(page, 'yes', 'One');
  assert.deepEqual([toastOf(page), page.location.hash, page.$('new-ticket').hidden, handLine(page), posts(page)], ['The workspace gone is not registered, or the page has not read it yet.', '#stats', true, null, []]);
});
