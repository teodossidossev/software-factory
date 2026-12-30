// The Stats page in a real browser (SF-117, rebuilt by SF-430, SF-654 and SF-744), every api/stats read
// answered with a populated payload (long titles and warning texts, every state chip, archived runs,
// more than eight tickets) and every api/goals read with twelve weeks of landings: its entry in the top
// bar opens it (the page select below 1100 px), the bar on top; at 1280 px the five tiles share one row,
// at 900 px they take three and at 390 x 844 they stack, the cost first and in its place before the weeks
// come; below them stand the open warnings with their closed lines, the charts, oldest week first, the
// closed tables, the watcher's cards, the row that leads to the recurring findings, a page of its own with
// Stats as its crumb, and the tickets, down to the lower edge of the window; without an
// open warning its closed lines stand beside the tables and take the focus of the card, in sight, as Answered
// does without an open proposal, while any other redraw leaves the page where it was scrolled; at 1280 and
// 390 px, with twelve weeks, the tables and a week's tickets open, the page has no horizontal overflow
// and no clipped chart (only the tables scroll sideways, each inside its box); the table sorts from the
// keyboard with the focus kept on the header button; its text has a contrast of at least 4.5:1 in the
// light and the dark scheme.
import assert from 'node:assert/strict';
import type { Page } from 'playwright';
import { CHECKS } from '../../src/dashboard-fixture-checks.js';
import { goalsAnswer, watcherAnswer } from '../../src/dashboard-fixture-stats.js';
import { browserTest, contrast, eventually, type Fixture, WS } from './support.js';

const STATES = ['starting', 'working', 'awaiting_review', 'preparing_mr', 'waiting_limit', 'paused', 'needs_human', 'ready_for_human_review', 'handed_over', 'pushed', 'aborted', 'failed'];
const LONG = 'The workflow describes planning and the Workflow page draws it above the implementation, with every step named';

function statsJob(index: number, extra: Record<string, unknown> = {}) {
  return {
    workspace: index % 3 === 0 ? 'product-frontend' : WS, ticket: `SF-${400 - index}`, dir: `SF-${400 - index}`, archived: false, title: index % 4 === 0 ? LONG : `Ticket ${index}`,
    state: STATES[index % STATES.length], created_at: new Date(Date.UTC(2026, 11, 13, 16, 0) - index * 3_600_000).toISOString(), iterations: (index % 9) + 1, cost_usd: 5 + ((index * 7.31) % 110),
    cost_complete: index % 5 !== 0, codex_tokens: 1000, claude: { blocker: 0, major: 0, nit: 0 }, codex: { blocker: 0, major: 0, nit: 0 }, time_to_ready_s: index % 6 === 0 ? null : 1800 + index * 600,
    plan_checks: 0, plan_check_usd: 0, plan_check_usd_complete: true, ...extra,
  };
}

const target = (ticket: string, archived: boolean) => ({ kind: 'job', workspace: WS, ticket, archived });
const PAYLOAD = {
  generated_at: '2026-12-13T15:33:00.000Z', days: null, weeks: 6, workspace: null, period: { from: '2026-11-02', to: '2026-12-13' }, workspaces: [WS, 'product-frontend'],
  now: { running: 3, waiting_for_you: 1, paused: 0, queued: 2 },
  totals: { cost_usd: 4037.2, codex_tokens: { input: 300_000_000, cached_input: 120_000_000, output: 31_100_000 }, jobs_started: 242, jobs_finished: { total: 231, pushed: 217, aborted: 4, failed: 7, completed: 3 }, median_time_to_ready_s: 5820, median_iterations: 2 },
  days_rows: [],
  roles: [['implementer', 2400], ['claude_review', 500.5], ['simplify', 40], ['last_review', 101], ['codex_gate', null], ['task_check', 980.5], ['digest', 12.2], ['explanation', 1], ['watcher', 2]].map(([role, usd]) => ({ role, cost_usd: usd, complete: true, tokens: null, runs: 240 })),
  by_workspace: [], stages: [], task_check_modes: [],
  second_opinion: { codex_after_claude: { iterations: 0, caught: 0, findings: 0, fixed: 0, cases: [] }, claude_after_codex: { iterations: 0, caught: 0, findings: 0, fixed: 0, cases: [] } },
  arms: [], arms_fix_session: [], arms_findings_checklist: [], simplify: { offered: 0, taken: 0, skipped: 0 },
  jobs: [
    ...Array.from({ length: 28 }, (_, index) => statsJob(index)),
    statsJob(40, { archived: true, state: 'pushed' }), statsJob(41, { archived: true, state: 'aborted' }),
  ],
  // The longest words that the cells can hold.
  reviews_and_checks: [
    { id: 'codex_gate', runs: 440, failed: 13, serious: 214, fixed: 190, inferred: 44, dropped: 12, open: 9, unknown: 3, only: { low: 118, high: 163 }, usd: null, tokens: 331_100_000, seconds: 158_400, at_least: ['tokens', 'seconds'] },
    { id: 'claude_review', runs: 231, failed: 4, serious: 103, fixed: 88, inferred: 21, dropped: 11, open: 3, unknown: 1, only: { low: 27, high: 52 }, usd: 500.5, tokens: null, seconds: 124_740, at_least: ['usd', 'seconds'] },
    { id: 'claude_plan_check', runs: 412, failed: 9, serious: 530, fixed: 498, inferred: 131, dropped: 24, open: 8, unknown: 0, only: { low: 201, high: 344 }, usd: 611.2, tokens: null, seconds: 98_000, at_least: ['usd'] },
    { id: 'codex_plan_check', runs: 12, failed: 0, serious: 7, fixed: 6, inferred: 2, dropped: 1, open: 0, unknown: 0, only: null, usd: null, tokens: 9_100_000, seconds: 4200, at_least: [] },
    { id: 'plan_step:blast_radius:claude', runs: 188, failed: 5, serious: 91, fixed: 80, inferred: 33, dropped: 7, open: 4, unknown: 0, only: { low: 41, high: 77 }, usd: 95.5, tokens: null, seconds: 21_000, at_least: ['usd', 'seconds'] },
    { id: 'plan_step:blast_radius:codex', runs: 21, failed: 1, serious: 9, fixed: 9, inferred: 3, dropped: 0, open: 0, unknown: 0, only: { low: 5, high: 5 }, usd: null, tokens: 2_400_000, seconds: 2400, at_least: ['tokens'] },
  ].map(({ id, ...numbers }) => ({
    id, ...numbers, by_size: ['small', 'medium', 'complex', null].map((size) => ({ ...numbers, size, only: size === 'small' ? null : numbers.only })),
    by_week: ['2026-12-07', '2026-11-30', '2026-11-23', '2026-11-16', '2026-11-09', '2026-11-02'].map((week) => ({ ...numbers, week })),
  })),
  rounds_compared: 219, plan_checks_compared: 187,
  completed_runs: {
    weeks: [['2026-12-07', 2], ['2026-11-30', 0], ['2026-11-23', 1], ['2026-11-16', 0], ['2026-11-09', 0], ['2026-11-02', 0]].map(([week, count]) => ({ week, count })), median_elapsed_s: 5820, cost_usd: 3.5, cost_complete: false,
  },
  warnings: [
    { kind: 'job_unusual', text: `SF-400: cost $103.93 (usual $14.83); 9.7M Codex gate tokens (usual 1.3M); 12 iterations (usual 2.5) — compared with the last 30 finished jobs of ${WS}.`, at: '2026-12-13T15:29:00.000Z', target: target('SF-400', false) },
    { kind: 'review_churn', text: 'SF-399: review churn, finding R5 was reopened 2 times.', at: '2026-12-13T15:20:00.000Z', target: target('SF-399', false) },
    { kind: 'stage_failing', text: 'The plan check failed 3 times in a row, last on SF-12.', at: '2026-12-12T09:00:00.000Z', target: { kind: 'ticket', workspace: WS, ticket: 'SF-12' } },
    { kind: 'cost_spike', text: '2026-12-11 cost $238.20, more than twice the usual $91.00 (median of the 30 days before).', at: '2026-12-11T22:00:00.000Z', target: null },
    { kind: 'review_churn', text: 'SF-360 stopped with review_churn on 2026-12-08 at 11:48.', at: '2026-12-08T09:48:00.000Z', target: target('SF-360', true) },
  ],
  notes: { truncated: 0, unreadable: 0, events_skipped: 0, digest_excluded: false },
};

// Every read of the Stats answers PAYLOAD for the asked weeks. The weekly delivery, unless a test gives
// its own, the recurring findings and the explanations with the proposals are those of the page pictures
// (src/dashboard-fixture-checks.ts, src/dashboard-fixture-stats.ts); from 1100 px the top
// bar's Stats opens the page, below it the page select. The tile of the cost is there from the start:
// the second tile is the sign that the weeks have come. With hold they wait for it, and the page is
// ready with its jobs alone.
const WEEKS_CAME = '#stats .gl-tiles .st-tile:nth-child(2) .st-tile-value';
async function openStats(fx: Fixture, weekly = goalsAnswer(null), hold: Promise<void> | null = null): Promise<void> {
  await fx.page.route(/\/api\/stats\?/, (route) => {
    const twelve = new URL(route.request().url()).searchParams.get('weeks') === '12';
    return route.fulfill({ json: twelve ? { ...PAYLOAD, weeks: 12, period: { ...PAYLOAD.period, from: '2026-09-21' } } : PAYLOAD });
  });
  await fx.page.route(/\/api\/watcher\?/, (route) => route.fulfill({ json: watcherAnswer(new URL(route.request().url()).searchParams.get('weeks') === '12' ? 12 : 6, null) }));
  await fx.page.route(/\/api\/checks$/, (route) => route.fulfill({ json: CHECKS }));
  await fx.page.route(/\/api\/goals(\?|$)/, async (route) => {
    await hold;
    await route.fulfill({ json: { ...weekly, generated_at: PAYLOAD.generated_at, local_date: PAYLOAD.period.to } });
  });
  await fx.open();
  if ((fx.page.viewportSize()?.width ?? 0) >= 1100) {
    await fx.page.getByRole('link', { name: 'Stats', exact: true }).click();
  } else {
    await fx.page.locator('#page-select').selectOption('stats');
  }
  if (hold === null) {
    await fx.page.locator(WEEKS_CAME).waitFor();
  }
  await fx.page.locator('#stats .st-jobtable').waitFor();
  await fx.page.locator('#stats .wt-rows').waitFor();
  assert.equal(new URL(fx.page.url()).hash, '#stats');
  assert.equal(await fx.page.locator('#topbar').isVisible(), true);
}

// The page's sideways overflow: the document's and the scrolling content's.
async function overflow(page: Page): Promise<{ page: number; content: number }> {
  return page.evaluate(() => {
    const content = document.querySelector('#stats .form2');
    return { page: document.documentElement.scrollWidth - window.innerWidth, content: content === null ? 0 : content.scrollWidth - content.clientWidth };
  });
}

// The parts of the page that stand on it, from its top down, each with what it says first.
const partsOf = (page: Page): Promise<Array<[string, number]>> => page.evaluate(() => [...document.querySelectorAll('#stats .st-body > *, #stats [data-chart]')].filter((node) => !node.classList.contains('gl-charts') && node.getBoundingClientRect().height > 0)
  .map((node): [string, number] => [(node.querySelector('h2, h3, h4, summary') ?? node).textContent!.slice(0, 27).trim(), Math.round(node.getBoundingClientRect().top)]).sort((a, b) => a[1] - b[1]));

// What is cut off in a chart: a picture, a title or a legend that leaves its card or the window, and a
// word that leaves its picture, which draws nothing outside its own edges.
const clipped = (page: Page): Promise<string[]> => page.locator('#stats .gl-chart').evaluateAll((charts) => charts.flatMap((chart) => {
  return [...chart.querySelectorAll('svg, svg text, h4, h5, .st-legend, .gl-lede')].filter((node) => {
    const box = node.getBoundingClientRect();
    const around = (node.tagName === 'text' ? node.closest('svg')! : chart).getBoundingClientRect();
    return box.left < around.left - 0.5 || box.right > Math.min(around.right, window.innerWidth) + 0.5 || box.top < around.top - 0.5 || box.bottom > around.bottom + 0.5;
  }).map((node) => `${(chart as HTMLElement).dataset.chart}: ${node.tagName} ${node.textContent!.slice(0, 30)}`);
}));
// The dates of a chart that touch each other.
const crowded = (page: Page): Promise<string[]> => page.locator('#stats .gl-svg').evaluateAll((charts) => charts.flatMap((chart) => {
  const dates = [...chart.querySelectorAll('.gl-date')].map((node) => ({ box: node.getBoundingClientRect(), text: node.textContent! }));
  return dates.filter(({ box }, index) => index > 0 && box.left < dates[index - 1]!.box.right + 2).map(({ text }) => text);
}));

const tileTops = (fx: Fixture): Promise<number[]> => fx.page.locator('#stats .gl-tiles .st-tile').evaluateAll((nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().top)));

browserTest('stats page: the top bar\'s Stats opens it under the bar; at 1280 px the five tiles share a row and nothing overflows sideways', async (fx) => {
  await fx.page.setViewportSize({ width: 1280, height: 900 });
  await openStats(fx);
  assert.equal(await fx.page.locator('#stats .st-title').innerText(), 'Stats');
  assert.equal(await fx.page.locator('#open-stats').getAttribute('aria-current'), 'page');
  const tops = await tileTops(fx);
  assert.deepEqual([tops.length, new Set(tops).size], [5, 1]);
  assert.equal(await fx.page.locator('#stats .st-jobtable tbody tr').count(), 8);
  assert.deepEqual(await overflow(fx.page), { page: 0, content: 0 });
  assert.deepEqual(fx.problems, []);
});

for (const [width, rows] of [[1280, 1], [900, 3], [400, 5]] as const) {
  browserTest(`stats page: at ${width} px the tile of the cost stands alone while the weeks wait and keeps its place when they come: five tiles in ${rows} ${rows === 1 ? 'row' : 'rows'}, and nothing overflows sideways`, async (fx) => {
    await fx.page.setViewportSize({ width, height: 900 });
    let release = (): void => undefined;
    await openStats(fx, goalsAnswer(null), new Promise((done) => { release = done; }));
    const first = fx.page.locator('#stats .gl-tiles .st-tile').first();
    const place = (): Promise<number[]> => first.evaluate((node) => {
      const { left, top, width: wide } = node.getBoundingClientRect();
      return [left, top, wide].map(Math.round);
    });
    assert.deepEqual([(await tileTops(fx)).length, await first.locator('.st-tile-label').innerText(), await first.locator('.st-tile-value').innerText()], [1, 'Cost at API prices', '$4,037']);
    assert.equal(await first.locator('.st-tile-sub').innerText(), 'in 6 weeks · Implement 59%');
    const [before, narrow] = [await place(), await overflow(fx.page)];
    release();
    await fx.page.locator(WEEKS_CAME).waitFor();
    const tops = await tileTops(fx);
    assert.deepEqual([tops.length, new Set(tops).size, await place()], [5, rows, before]);
    assert.deepEqual([narrow, await overflow(fx.page)], [{ page: 0, content: 0 }, { page: 0, content: 0 }]);
    assert.deepEqual(fx.problems, []);
  });
}

browserTest('stats page: below the tiles stand the open warnings, the charts, the closed tables, the proposals, the explanations, the row of the recurring findings and the tickets, down to the lower edge; the two closed lines of the warnings open from the keyboard', async (fx) => {
  await fx.page.setViewportSize({ width: 1280, height: 900 });
  await openStats(fx);
  const parts = await partsOf(fx.page);
  assert.deepEqual(parts.map(([name]) => name), [
    'Stats', 'Cost at API prices$4,037in', 'Warnings 4', 'Landed tickets per week', 'Your actions per landed tic', 'Median hours from Start',
    'All the numbers as tables', 'Proposals 3', 'Expensive and stopped ticke', 'Recurring findings 3 kinds', 'Tickets 30',
  ]);
  assert.deepEqual(await fx.page.locator('[data-chart="landed"] .gl-date').allTextContents(), ['2 Nov', '9 Nov', '16 Nov', '23 Nov', '30 Nov', '7 Dec']);
  assert.deepEqual([await fx.page.locator('#stats .gl-chart svg').count(), await clipped(fx.page), await crowded(fx.page)], [4, [], []]);
  assert.equal(await fx.page.locator('.st-numbers').getAttribute('open'), null);
  assert.equal(await fx.page.locator('.st-numbers-body').isVisible(), false);
  assert.equal(await fx.page.locator('#stats').evaluate((node) => Math.round(window.innerHeight - node.getBoundingClientRect().bottom)), 0);

  // The two closed lines share a row of the card. The open one takes the whole row.
  const folds = fx.page.locator('.st-card:has(#st-warnings) .st-folds > details');
  assert.deepEqual(await folds.locator('> summary').allTextContents(), ['1 more, about an archived ticket', 'How warnings are found']);
  const boxes = (): Promise<Array<{ top: number; width: number }>> => folds.evaluateAll((nodes) => nodes.map((node) => {
    const { top, width } = node.getBoundingClientRect();
    return { top: Math.round(top), width: Math.round(width) };
  }));
  const closed = await boxes();
  assert.equal(closed[0]!.top, closed[1]!.top);
  await fx.page.locator('[data-st="archived"]').focus();
  await fx.page.keyboard.press('Enter');
  await eventually(() => folds.first().locator('.st-warn-text').isVisible(), true);
  const open = await boxes();
  assert.ok(open[1]!.top > open[0]!.top && open[0]!.width > 2 * closed[1]!.width, JSON.stringify({ closed, open }));
  await fx.page.keyboard.press('Tab');
  assert.equal(await fx.page.evaluate(() => (document.activeElement as HTMLElement).dataset.st), 'rules');
  await fx.page.keyboard.press('Space');
  await eventually(() => folds.nth(1).locator('li').first().isVisible(), true);
  assert.deepEqual(await overflow(fx.page), { page: 0, content: 0 });
});

for (const scheme of ['light', 'dark'] as const) {
  browserTest(`stats page: in the ${scheme} scheme the link of the recurring findings opens them with the focus on the crumb, where Skip leads too; Back, Forward and the crumb go between the two pages; the words have a contrast of at least 4.5:1, and nothing overflows sideways`, async (fx) => {
    await fx.page.emulateMedia({ colorScheme: scheme });
    await fx.page.setViewportSize({ width: 1280, height: 900 });
    await openStats(fx);
    const at = (): Promise<Array<string | null>> => fx.page.evaluate(() => [location.hash, document.activeElement!.id === '' ? document.activeElement!.textContent! : document.activeElement!.id, document.getElementById('open-stats')!.getAttribute('aria-current'), document.title.replace(/^\(\d+\) /, '')]);
    const [stats, report] = [['#stats', 'Stats', 'page', 'Stats · Software Factory'], ['#settings/checks', 'checks-back', 'page', 'Recurring findings · Software Factory']];
    const back = fx.page.locator('#checks-back');
    await fx.page.locator('.st-findings a').click();
    await fx.page.locator('.ck-sec').first().waitFor();
    await eventually(at, report);
    await fx.page.locator('#checks-refresh').focus();
    await fx.page.locator('#skip').focus();
    await fx.page.keyboard.press('Enter');
    await eventually(at, report);
    await fx.page.goBack();
    await eventually(at, stats);
    await fx.page.goForward();
    await eventually(at, report);
    await back.click();
    await eventually(at, stats);
    await fx.page.goBack();
    await eventually(at, report);

    await fx.page.locator('.ck-help summary').click();
    const words = await coloursOf(fx.page, '#checks :is(h2, h3, h4, p, b, code, summary, button, .st-chip, .muted, .ck-examples span)');
    for (const said of ['Recurring findings', 'What the reviews keep finding,', 'a rule can catch it', 'a check in code can catch it', 'only a review can find it', 'Nothing recurring yet in', 'How findings are grouped', 'sf findings distill']) {
      assert.ok(words.some(({ text }) => text.startsWith(said.slice(0, 30))), `"${said}" is not among the checked texts`);
    }
    assert.deepEqual(words.filter(({ color, background }) => contrast(color, background) < 4.5), []);
    assert.deepEqual(await fx.page.evaluate(() => ['#checks-scroll', 'html'].map((one) => document.querySelector(one)!).filter((node) => node.scrollWidth > node.clientWidth).length), 0);
    assert.deepEqual(fx.problems, []);
  });
}

browserTest('stats page: when no warning is open any more, a refresh takes the card away; its lines stand beside the closed tables, and the focus goes from the card to the rules', async (fx) => {
  await fx.page.setViewportSize({ width: 1280, height: 900 });
  await openStats(fx);
  await fx.page.route(/\/api\/stats\?/, (route) => route.fulfill({ json: { ...PAYLOAD, warnings: PAYLOAD.warnings.slice(4) } }));
  await fx.page.locator('.st-card:has(#st-warnings) .st-link').first().focus();
  // A read that the page starts by itself leaves the focus where it is, on the link of a warning.
  await fx.page.evaluate(() => { (window as unknown as { loadStats: () => void }).loadStats(); });
  await eventually(() => fx.page.locator('#st-warnings').count(), 0);
  assert.deepEqual(await fx.page.locator('.st-body > .st-folds > details > summary').allTextContents(), ['All the numbers as tables', '1 more, about an archived ticket', 'How warnings are found']);
  assert.equal(new Set(await fx.page.locator('.st-body > .st-folds > details').evaluateAll((nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().top)))).size, 1);
  assert.equal(await fx.page.locator('[data-st="rules"]').evaluate((node) => node === document.activeElement), true);
  assert.deepEqual(await overflow(fx.page), { page: 0, content: 0 });
  assert.deepEqual(fx.problems, []);
});

// The control that has the focus, and whether all of it is in sight in the scrolling content.
const focusedInSight = (page: Page): Promise<[string | undefined, boolean]> => page.evaluate(() => {
  const active = document.activeElement as HTMLElement;
  const [box, view] = [active.getBoundingClientRect(), document.querySelector('#stats .form2')!.getBoundingClientRect()];
  return [active.dataset.st, box.height > 0 && box.top >= view.top && box.bottom <= Math.min(view.bottom, window.innerHeight)];
});
const scrolled = (page: Page): Promise<number> => page.locator('#stats .form2').evaluate((node) => Math.round(node.scrollTop));
// The page reads all its parts by itself, as after a landing, and draws each answer.
async function readAgain(page: Page): Promise<void> {
  const answers = ['stats?', 'goals', 'watcher?'].map((path) => page.waitForResponse((response) => response.url().includes(`/api/${path}`)));
  await page.evaluate(() => { (window as unknown as { loadStats: () => void }).loadStats(); });
  await Promise.all(answers);
  await settle(page);
}
const NO_OPEN_WARNING = { ...PAYLOAD, warnings: PAYLOAD.warnings.slice(4) };

// The window is low, so what stands under the charts or the readings is far out of sight of the card above.
browserTest('stats page: when the last open warning goes, "How warnings are found" is in sight with the focus: from a warning, from that line in the card, and from a Retry that succeeded', async (fx) => {
  await fx.page.setViewportSize({ width: 1280, height: 500 });
  for (const from of ['.st-card:has(#st-warnings) .st-link', '.st-card [data-st="rules"]']) {
    await openStats(fx);
    await fx.page.locator(from).first().focus();
    await fx.page.route(/\/api\/stats\?/, (route) => route.fulfill({ json: NO_OPEN_WARNING }));
    await readAgain(fx.page);
    assert.equal(await fx.page.locator('#st-warnings').count(), 0);
    assert.deepEqual(await focusedInSight(fx.page), ['rules', true], from);
    await fx.page.goto('about:blank');
  }
  await openStats(fx);
  let broken = true;
  await fx.page.route(/\/api\/stats\?/, (route) => (broken ? route.fulfill({ status: 503, body: '' }) : route.fulfill({ json: NO_OPEN_WARNING })));
  await readAgain(fx.page);
  broken = false;
  await fx.page.locator('[data-st="retry-jobs"]').focus();
  await fx.page.keyboard.press('Enter');
  await eventually(() => fx.page.locator('[data-st="retry-jobs"]').count(), 0);
  assert.deepEqual(await focusedInSight(fx.page), ['rules', true]);
});

browserTest('stats page: when the last open proposal is answered, "Answered" is in sight under the readings with the focus', async (fx) => {
  await fx.page.setViewportSize({ width: 1280, height: 400 });
  await openStats(fx);
  const answer = watcherAnswer(6, null);
  assert.ok(answer.proposals !== null && answer.proposals !== 'unreadable');
  const { proposals } = answer;
  const [last, ...others] = proposals.proposals!;
  const { open: _open, ...told } = last!;
  let answered = false;
  await fx.page.route(/\/api\/watcher\?/, (route) => route.fulfill({
    json: {
      ...answer, readings: Array.from({ length: 9 }, () => answer.readings).flat().slice(0, 9),
      proposals: {
        ...proposals, proposals: [{ ...last!, open: !answered }, ...others.map((one) => ({ ...one, open: false }))],
        answered: [...(answered ? [{ ...told, answer: 'no', at: PAYLOAD.generated_at, ticket: null }] : []), ...proposals.answered],
      },
    },
  }));
  await fx.page.route(/\/api\/watcher\/answers$/, (route) => {
    answered = true;
    return route.fulfill({ json: { ok: true, result: { answer: 'no' } } });
  });
  await readAgain(fx.page);
  await fx.page.locator(`[data-st="prop-no-${last!.id}"]`).focus();
  await fx.page.keyboard.press('Enter');
  await eventually(() => fx.page.locator('#st-proposals').count(), 0);
  assert.equal(await fx.page.locator('.st-card:has(#st-watcher) [data-st="prop-answered"]').innerText(), 'Answered 3');
  assert.deepEqual(await focusedInSight(fx.page), ['prop-answered', true]);
});

browserTest('stats page: a redraw leaves the page where the reader scrolled it while the focused control stands in its place, and "Show all" stays at the rows it added', async (fx) => {
  await fx.page.setViewportSize({ width: 1280, height: 500 });
  await openStats(fx);
  // In a card, and outside the cards.
  for (const key of ['rules', 'tables']) {
    await fx.page.locator(`[data-st="${key}"]`).focus();
    await fx.page.locator('#stats .form2').evaluate((node) => { node.scrollTop = node.scrollHeight; });
    const before = await scrolled(fx.page);
    await readAgain(fx.page);
    assert.deepEqual([await scrolled(fx.page), await focusedInSight(fx.page)], [before, [key, false]]);
  }
  const all = fx.page.locator('[data-st="jobs-all"]');
  await all.focus();
  const before = await scrolled(fx.page);
  await fx.page.keyboard.press('Enter');
  await eventually(() => all.count(), 0);
  assert.deepEqual([await scrolled(fx.page), (await focusedInSight(fx.page))[0]], [before, 'st-jobs']);
});

for (const [width, height] of [[1280, 900], [390, 844]] as const) {
  browserTest(`stats page: at ${width} px with twelve weeks, the tables and a week's tickets open nothing overflows sideways and no chart is clipped; the week's table scrolls inside its box, and keeps its place and the page's when the week opens and closes`, async (fx) => {
    await fx.page.setViewportSize({ width, height });
    await openStats(fx);
    await fx.page.locator('[data-st="weeks-12"]').click();
    // Both reads are of the same minute, so the head says it once, in this machine's time.
    const read = new Date(PAYLOAD.generated_at);
    await eventually(() => fx.page.locator('#stats .st-dates').innerText(), `21 Sep to 13 Dec 2026 · read at ${String(read.getHours()).padStart(2, '0')}:${String(read.getMinutes()).padStart(2, '0')}`);
    await fx.page.locator('#stats .st-jobtable').waitFor();
    assert.equal(await fx.page.locator('[data-chart="landed"] .gl-week').count(), 12);
    assert.deepEqual([await clipped(fx.page), await crowded(fx.page), await overflow(fx.page)], [[], [], { page: 0, content: 0 }]);

    await fx.page.locator('.st-numbers > summary').click();
    await fx.page.locator('.st-numbers-body').waitFor();
    assert.deepEqual(await overflow(fx.page), { page: 0, content: 0 });
    const table = fx.page.locator('[data-st="scroll-weeks"]');
    const inside = await table.evaluate((node) => {
      const box = node.getBoundingClientRect();
      return { more: node.scrollWidth > node.clientWidth, left: box.left >= 0, right: box.right <= window.innerWidth };
    });
    assert.deepEqual(inside, { more: true, left: true, right: true });
    assert.equal(await fx.page.locator('#stats .st-scroll').evaluateAll((nodes) => nodes.every((node) => node.getBoundingClientRect().right <= window.innerWidth)), true);

    // The reviews and the readers of plans right after the jobs, then the runs that completed without a change: their own
    // section before the weekly delivery, a row a week.
    const sections = await fx.page.locator('.st-numbers-body section > h3').allTextContents();
    assert.deepEqual(sections.slice(0, 4), ['Jobs in the period', 'Reviews and checks', 'Completed without a change', 'Weekly delivery']);
    assert.deepEqual(await fx.page.locator('[data-st="scroll-checks"] tbody tr').evaluateAll((rows) => rows.map((row) => row.firstElementChild!.textContent)), [
      'Codex gate', 'Claude review', 'Claude plan check', 'Codex plan check', 'Blast radius (plan)', 'Blast radius (plan, Codex)',
    ]);
    const completed = fx.page.locator('[data-st="scroll-completed"]');
    assert.deepEqual(await completed.locator('tr').evaluateAll((rows) => rows.map((row) => [...row.children].map((cell) => cell.textContent))), [
      ['Week starting', 'Completed runs'], ['2026-12-07', '2'], ['2026-11-30', '0'], ['2026-11-23', '1'], ['2026-11-16', '0'], ['2026-11-09', '0'], ['2026-11-02', '0'],
    ]);
    assert.equal(await completed.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const inner = node.querySelector('table')!.getBoundingClientRect();
      return box.height > 0 && box.left >= 0 && box.right <= window.innerWidth && (inner.right <= box.right + 1 || getComputedStyle(node).overflowX === 'auto');
    }), true);

    const opener = fx.page.locator('[data-st="week-2026-10-05"]');
    await opener.scrollIntoViewIfNeeded();
    await table.evaluate((node) => { node.scrollLeft = 30; });
    const place = (): Promise<number[]> => fx.page.evaluate(() => ['#stats .form2', '[data-st="scroll-weeks"]'].flatMap((selector) => {
      const node = document.querySelector(selector)!;
      return [Math.round(node.scrollTop), Math.round(node.scrollLeft)];
    }));
    const before = await place();
    assert.ok(before[0]! > 0 && before[3] === 30, JSON.stringify(before));
    await opener.evaluate((node) => (node as HTMLElement).click());
    const panel = fx.page.locator('.gl-panel');
    await panel.getByRole('heading', { name: '3 tickets landed in the week of 5 Oct 2026' }).waitFor();
    const box = (await panel.boundingBox())!;
    assert.ok(box.x >= 0 && box.x + box.width <= width, JSON.stringify(box));
    assert.equal(await panel.evaluate((node) => [node, ...node.querySelectorAll('*')].every((one) => one.scrollWidth <= one.clientWidth + 1 || getComputedStyle(one).display === 'inline')), true);
    assert.deepEqual([await overflow(fx.page), await place()], [{ page: 0, content: 0 }, before]);
    assert.equal(await fx.page.evaluate(() => document.activeElement?.textContent), 'Close');
    await fx.page.keyboard.press('Escape');
    await eventually(() => panel.count(), 0);
    assert.deepEqual([await place(), await opener.evaluate((node) => node === document.activeElement)], [before, true]);
    assert.deepEqual(fx.problems, []);
  });
}

// One action in the weeks with many tickets gives the axis fractional ticks, and a ticket that waited for
// weeks gives it long ones.
for (const width of [1280, 500, 390]) {
  browserTest(`stats page: at ${width} px the words of the charts stay inside their pictures, with fractional ticks and with hours of four digits`, async (fx) => {
    await fx.page.setViewportSize({ width, height: 844 });
    const answer = goalsAnswer(null);
    for (const week of answer.overview.weeks) {
      week.factory = { completed: 14, median_start_to_ready_h: 640.4, median_start_to_landed_h: 2750.2 };
      week.actions_per_task = 1 / 14;
    }
    await openStats(fx, answer);
    const ticks = (chart: string): Promise<string[]> => fx.page.locator(`${chart} .st-axis:not(.gl-date)`).allTextContents();
    assert.deepEqual([await ticks('[data-chart="actions"]'), await ticks('[data-plot="factory"]')], [['0', '0.025', '0.05', '0.075'], ['0', '1000', '2000', '3000']]);
    assert.deepEqual([await clipped(fx.page), await crowded(fx.page)], [[], []]);
    await fx.page.locator('[data-st="weeks-12"]').click();
    await eventually(() => fx.page.locator('[data-chart="actions"] .gl-week').count(), 12);
    assert.deepEqual([await clipped(fx.page), await crowded(fx.page), await overflow(fx.page)], [[], [], { page: 0, content: 0 }]);
  });
}

// The browser tells the page of an opened or closed disclosure in an event after the click. redraw runs
// between the two, as an answer that comes at that moment does.
const clickAndRedraw = (page: Page, summary: string): Promise<void> => page.evaluate((selector) => {
  const node = document.querySelector<HTMLElement>(selector)!;
  node.focus();
  node.click();
  (window as unknown as { renderStats: () => void }).renderStats();
}, summary);
// Past the events that the click and the redraw have queued.
const settle = (page: Page): Promise<void> => page.evaluate(() => new Promise((done) => { requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 50))); }));

browserTest('stats page: a disclosure keeps the last choice when the page is drawn again before the browser tells of it: closed stays closed with the focus on its summary, open stays open', async (fx) => {
  await fx.page.setViewportSize({ width: 1280, height: 900 });
  await openStats(fx);
  for (const [summary, body] of [['.st-numbers > summary', '.st-numbers-body'], ['[data-st="rules"]', '[data-st="rules"] + *']] as const) {
    const stands = (): Promise<boolean[]> => fx.page.evaluate(([of, inside]) => [
      document.querySelector(of!)!.closest('details')!.open, document.querySelector<HTMLElement>(inside!)!.checkVisibility(), document.activeElement === document.querySelector(of!),
    ], [summary, body]);
    for (const open of [true, false, true, false]) {
      await clickAndRedraw(fx.page, summary);
      await settle(fx.page);
      assert.deepEqual(await stands(), [open, open, true], `${summary} ${open ? 'opened' : 'closed'}`);
      // A later redraw has the same.
      await fx.page.locator('[data-st="sort-cost"]').evaluate((node) => (node as HTMLElement).click());
      await settle(fx.page);
      assert.deepEqual(await stands(), [open, open, true], `${summary} ${open ? 'opened' : 'closed'}, drawn again`);
    }
  }
  // A week's panel goes with the disclosure that holds the week.
  await fx.page.locator('.st-numbers > summary').click();
  await fx.page.locator('[data-st="week-2026-11-30"]').click();
  await fx.page.locator('.gl-panel').waitFor();
  await clickAndRedraw(fx.page, '.st-numbers > summary');
  await settle(fx.page);
  assert.deepEqual([await fx.page.locator('.gl-panel').count(), await fx.page.locator('.st-numbers-body').isVisible()], [0, false]);
  assert.equal(await fx.page.locator('.st-numbers > summary').evaluate((node) => node === document.activeElement), true);
  assert.deepEqual(fx.problems, []);
});

browserTest('stats page: at 390 x 844 the tiles stack and only the jobs table scrolls sideways', async (fx) => {
  await fx.page.setViewportSize({ width: 390, height: 844 });
  await openStats(fx);
  const tops = await tileTops(fx);
  assert.equal(new Set(tops).size, 5, `tile tops ${tops.join(', ')}`);
  const { page, content } = await overflow(fx.page);
  assert.ok(page <= 0, `the page is ${page} px too wide`);
  assert.ok(content <= 0, `the content scrolls ${content} px sideways`);
  // A sort redraws the table; it stays scrolled sideways where it was. With all its rows it keeps its width.
  await fx.page.locator('#stats [data-st="jobs-all"]').click();
  const wrap = fx.page.locator('#stats [data-st="scroll-jobs"]');
  await wrap.evaluate((node) => { node.scrollLeft = node.scrollWidth; });
  const left = await wrap.evaluate((node) => node.scrollLeft);
  assert.ok(left > 0, 'the jobs table does not scroll sideways at 390 px');
  // A plain click event: Playwright's click would first scroll the button into view itself.
  await fx.page.locator('#stats [data-st="sort-cost"]').evaluate((node) => (node as HTMLElement).click());
  await eventually(() => fx.page.locator('#stats th:has([data-st="sort-cost"])').getAttribute('aria-sort'), 'descending');
  assert.equal(await wrap.evaluate((node) => node.scrollLeft), left);
  // The focus on a header out of the scrolled table's view (left of it when scrolled to the end, else
  // right of it when scrolled by 1 px): a redraw (Enter sorts) puts the focus on the new header and
  // leaves the table where it was.
  const outOfView = await wrap.evaluate((node) => {
    for (const left of [node.scrollWidth, 1]) {
      node.scrollLeft = left;
      const view = node.getBoundingClientRect();
      const hidden = [...node.querySelectorAll<HTMLElement>('[data-st^="sort-"]')].find((button) => {
        const box = button.getBoundingClientRect();
        return box.right <= view.left || box.left >= view.right;
      });
      if (hidden !== undefined) {
        hidden.focus({ preventScroll: true });
        (hidden as HTMLElement & { old?: boolean }).old = true;
        return { key: hidden.dataset.st!, scrolled: node.scrollLeft };
      }
    }
    return null;
  });
  assert.ok(outOfView !== null && outOfView.scrolled > 0, 'no header out of the scrolled table\'s view');
  const header = fx.page.locator(`#stats [data-st="${outOfView.key}"]`);
  const sortBefore = await fx.page.locator(`#stats th:has([data-st="${outOfView.key}"])`).getAttribute('aria-sort');
  await fx.page.keyboard.press('Enter');
  await eventually(async () => (await fx.page.locator(`#stats th:has([data-st="${outOfView.key}"])`).getAttribute('aria-sort')) !== sortBefore, true);
  assert.equal(await wrap.evaluate((node) => node.scrollLeft), outOfView.scrolled);
  assert.equal(await header.evaluate((node) => node === document.activeElement && (node as HTMLElement & { old?: boolean }).old !== true), true);
  assert.deepEqual(fx.problems, []);
});

browserTest('stats page: the jobs table sorts from the keyboard; the focus stays on the header button', async (fx) => {
  await fx.page.setViewportSize({ width: 1280, height: 900 });
  await openStats(fx);
  const sort = (key: string) => fx.page.locator(`#stats [data-st="sort-${key}"]`);
  const sortOf = (key: string) => fx.page.locator(`#stats th:has([data-st="sort-${key}"])`).getAttribute('aria-sort');
  const costs = () => fx.page.locator('#stats .st-card tbody tr td:nth-child(5)').allInnerTexts();
  const amount = (text: string): number => Number(text.replace(/[^0-9.]/g, ''));
  await sort('cost').focus();
  await fx.page.keyboard.press('Enter');
  await eventually(() => sortOf('cost'), 'descending');
  const down = (await costs()).map(amount);
  assert.deepEqual(down, [...down].sort((a, b) => b - a));
  assert.equal(await sort('cost').evaluate((node) => node === document.activeElement), true);
  await fx.page.keyboard.press('Space');
  await eventually(() => sortOf('cost'), 'ascending');
  const up = (await costs()).map(amount);
  assert.deepEqual(up, [...up].sort((a, b) => a - b));
  // Back past Rounds and Started to State.
  for (let step = 0; step < 3; step += 1) {
    await fx.page.keyboard.press('Shift+Tab');
  }
  await fx.page.keyboard.press('Enter');
  await eventually(() => sortOf('state'), 'ascending');
  assert.equal(await sortOf('cost'), null);
});

// The text colours of the elements and their backgrounds (the nearest one that is not transparent).
async function coloursOf(page: Page, selector: string): Promise<Array<{ text: string; color: string; background: string }>> {
  return page.locator(selector).evaluateAll((nodes) => nodes.map((node) => {
    const transparent = (value: string): boolean => value === 'transparent' || /^rgba\(.*,\s*0\)$/.test(value);
    let at: Element | null = node;
    let background = 'rgb(255, 255, 255)';
    while (at !== null) {
      const value = getComputedStyle(at).backgroundColor;
      if (!transparent(value)) {
        background = value;
        break;
      }
      at = at.parentElement;
    }
    return { text: (node.textContent ?? '').slice(0, 30), color: getComputedStyle(node).color, background };
  }));
}

for (const scheme of ['light', 'dark'] as const) {
  browserTest(`stats page: in the ${scheme} scheme its text has a contrast of at least 4.5:1`, async (fx) => {
    await fx.page.emulateMedia({ colorScheme: scheme });
    await fx.page.setViewportSize({ width: 1280, height: 900 });
    await openStats(fx);
    await fx.page.locator('#stats details summary').first().click();
    await fx.page.locator('.st-numbers > summary').click();
    // What the cost went on is closed in the tables too. Its four groups are the rows of a small table.
    await fx.page.locator('[data-st="cost"]').click();
    assert.equal(await fx.page.locator('[data-more="cost"] table').isVisible(), true);
    const checks =fx.page.locator('.st-numbers-body section').filter({ has: fx.page.getByRole('heading', { name: 'Reviews and checks', exact: true }) });
    // A check is open: its rows stand right under its own, and its button has the focus.
    const codex = checks.getByRole('button', { name: 'Codex gate', exact: true });
    await codex.click();
    assert.deepEqual([await codex.getAttribute('aria-expanded'), await codex.evaluate((node) => node === document.activeElement)], ['true', true]);
    assert.deepEqual((await checks.locator('tbody tr').evaluateAll((rows) => rows.map((row) => row.firstElementChild!.textContent))).slice(0, 12), [
      'Codex gate', 'Small tickets', 'Medium tickets', 'Complex tickets','No size recorded', 'Week of 7 Dec', 'Week of 30 Nov', 'Week of 23 Nov', 'Week of 16 Nov', 'Week of 9 Nov', 'Week of 2 Nov', 'Claude review',
    ]);
    for (const shown of [checks.getByRole('row', { name: /^Small tickets/ }), checks.getByRole('row', { name: /^Week of 2 Nov/ }), checks.getByText('Defects found after a landing stand under Weekly delivery'), checks.getByRole('row', { name: /^Codex gate/ }), checks.getByRole('row', { name: /^Claude review/ }), checks.getByRole('row', { name: /^Blast radius \(plan\)/ }), checks.getByRole('cell', { name: 'Not compared', exact: true }).first(), checks.getByText('Serious means blocker or major. Inferred means'),
      checks.getByRole('columnheader', { name: 'Only this one saw', exact: true }), checks.getByRole('cell', { name: '118 to 163', exact: true }).first(), checks.getByText('Both reviews read 219 rounds. 187 plan checks had more than one reader. The lower number counts findings')]) {
      assert.equal(await shown.isVisible(), true);
    }
    const selector = ['[data-st="scroll-checks"] th', '[data-st="scroll-checks"] td', '.st-check', '.st-part', '.st-title', '.st-dates', '.st-status', '.st-folds summary', '.st-period button', '.st-legend', '.gl-chart h4', '.gl-chart h5', '.gl-lede', '.gl-list li', '.gl-list li span', '.st-numbers > summary', '.st-numbers-body h3', '.st-numbers-body p', '.st-tile-label', '.st-tile-value', '.st-tile-sub', '.st-card-head h3', '.st-card-head .muted', '.st-wlabel',
      '.st-warn-text', '.st-when', '.st-link', '.st-more summary', '.st-table th button', '.st-tkey', '.st-jtitle', '.st-ws', '.st-chip', '.st-table td.num', '.st-table td:nth-child(3)', '.wt-title', '.wt-saving', '.wt-change', '.wt-place', '.st-findings > *']
      .map((one) => `#stats ${one}`).join(', ');
    const colours = await coloursOf(fx.page, selector);
    assert.ok(colours.length > 100, `${colours.length} elements`);
    for (const words of ['Only this one saw', '118 to 163', 'Both reviews read 219 rounds.', 'Blast radius (plan)', 'Not compared', 'Small tickets', 'What the cost went on', '1 more, about an archived', 'Week of 2 Nov', 'Defects found after a landing', 'Could have saved up to', 'A ticket in software-factory', 'Recurring findings', '3 kinds that the reviews', 'All workspaces · 30 days']) {
      assert.ok(colours.some(({ text }) => text.startsWith(words)), `"${words}" is not among the checked texts`);
    }
    for (const { text, color, background } of colours) {
      const ratio = contrast(color, background);
      assert.ok(ratio >= 4.5, `"${text}": ${color} on ${background} is ${ratio.toFixed(2)}:1`);
    }
    // The open tables scroll inside their boxes, the page never.
    for (const width of [1280, 390]) {
      await fx.page.setViewportSize({ width, height: 900 });
      assert.deepEqual(await overflow(fx.page), { page: 0, content: 0 }, `at ${width} px`);
    }
  });
}
