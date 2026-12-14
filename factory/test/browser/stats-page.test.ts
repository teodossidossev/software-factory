// The Stats page in a real browser (SF-117, rebuilt by SF-430), every api/stats read answered with
// a populated payload (long titles and warning texts, every state chip, archived runs, more than 25
// jobs): the header's More menu opens it (the page select below 1100 px) with the top bar on top;
// at 1280 px the four tiles share one row and at 390 x 844 they stack, and at both the page has no
// horizontal overflow (only the jobs table scrolls sideways, inside its box); the table sorts from
// the keyboard with the focus kept on the header button; its text has a contrast of at least 4.5:1
// in the light and the dark scheme.
import assert from 'node:assert/strict';
import type { Page } from 'playwright';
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
  generated_at: '2026-12-13T15:33:00.000Z', days: 30, workspace: null, period: { from: '2026-11-14', to: '2026-12-13' }, workspaces: [WS, 'product-frontend'],
  now: { running: 3, waiting_for_you: 1, paused: 0, queued: 2 },
  totals: { cost_usd: 4037.2, codex_tokens: { input: 300_000_000, cached_input: 120_000_000, output: 31_100_000 }, jobs_started: 242, jobs_finished: { total: 228, pushed: 217, aborted: 4, failed: 7 }, median_time_to_ready_s: 5820, median_iterations: 2 },
  days_rows: [], roles: [{ role: 'implementer', cost_usd: 4000, complete: true, tokens: null, runs: 240 }], by_workspace: [], stages: [], task_check_modes: [],
  second_opinion: { codex_after_claude: { iterations: 0, caught: 0, findings: 0, fixed: 0, cases: [] }, claude_after_codex: { iterations: 0, caught: 0, findings: 0, fixed: 0, cases: [] } },
  arms: [], arms_fix_session: [], arms_findings_checklist: [], simplify: { offered: 0, taken: 0, skipped: 0 },
  jobs: [
    ...Array.from({ length: 28 }, (_, index) => statsJob(index)),
    statsJob(40, { archived: true, state: 'pushed' }), statsJob(41, { archived: true, state: 'aborted' }),
  ],
  warnings: [
    { kind: 'job_unusual', text: `SF-400: cost $103.93 (usual $14.83); 9.7M Codex gate tokens (usual 1.3M); 12 iterations (usual 2.5) — compared with the last 30 finished jobs of ${WS}.`, at: '2026-12-13T15:29:00.000Z', target: target('SF-400', false) },
    { kind: 'review_churn', text: 'SF-399: review churn, finding R5 was reopened 2 times.', at: '2026-12-13T15:20:00.000Z', target: target('SF-399', false) },
    { kind: 'stage_failing', text: 'The plan check failed 3 times in a row, last on SF-12.', at: '2026-12-12T09:00:00.000Z', target: { kind: 'ticket', workspace: WS, ticket: 'SF-12' } },
    { kind: 'cost_spike', text: '2026-12-11 cost $238.20, more than twice the usual $91.00 (median of the 30 days before).', at: '2026-12-11T22:00:00.000Z', target: null },
    { kind: 'review_churn', text: 'SF-360 stopped with review_churn on 2026-12-08 at 11:48.', at: '2026-12-08T09:48:00.000Z', target: target('SF-360', true) },
  ],
  notes: { truncated: 0, unreadable: 0, events_skipped: 0, digest_excluded: false },
};

// Every read of the Stats answers PAYLOAD; from 1100 px the top bar's More menu opens the page,
// below it the page select.
async function openStats(fx: Fixture): Promise<void> {
  await fx.page.route(/\/api\/stats\?/, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(PAYLOAD) }));
  await fx.open();
  if ((fx.page.viewportSize()?.width ?? 0) >= 1100) {
    await fx.page.locator('#open-more').click();
    await fx.page.getByRole('menuitem', { name: /^Stats/ }).click();
  } else {
    await fx.page.locator('#page-select').selectOption('stats');
  }
  await fx.page.locator('#stats .st-tiles .st-tile-value').first().waitFor();
  assert.equal(new URL(fx.page.url()).hash, '#stats');
  assert.equal(await fx.page.locator('#stats > #topbar').isVisible(), true);
}

// The page's sideways overflow: the document's and the scrolling content's.
async function overflow(page: Page): Promise<{ page: number; content: number }> {
  return page.evaluate(() => {
    const content = document.querySelector('#stats .form2');
    return { page: document.documentElement.scrollWidth - window.innerWidth, content: content === null ? 0 : content.scrollWidth - content.clientWidth };
  });
}

const tileTops = (fx: Fixture): Promise<number[]> => fx.page.locator('#stats .st-tile').evaluateAll((nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().top)));

browserTest('stats page: More, Stats opens it under the top bar; at 1280 px the four tiles share a row and nothing overflows sideways', async (fx) => {
  await fx.page.setViewportSize({ width: 1280, height: 900 });
  await openStats(fx);
  assert.equal(await fx.page.locator('#stats .st-title').innerText(), 'Stats');
  assert.equal(await fx.page.locator('#open-more').getAttribute('aria-current'), 'page');
  assert.equal(new Set(await tileTops(fx)).size, 1);
  assert.equal(await fx.page.locator('#stats .st-card tbody tr').count(), 25);
  assert.deepEqual(await overflow(fx.page), { page: 0, content: 0 });
  assert.deepEqual(fx.problems, []);
});

browserTest('stats page: at 390 x 844 the tiles stack and only the jobs table scrolls sideways', async (fx) => {
  await fx.page.setViewportSize({ width: 390, height: 844 });
  await openStats(fx);
  const tops = await tileTops(fx);
  assert.equal(new Set(tops).size, 4, `tile tops ${tops.join(', ')}`);
  const { page, content } = await overflow(fx.page);
  assert.ok(page <= 0, `the page is ${page} px too wide`);
  assert.ok(content <= 0, `the content scrolls ${content} px sideways`);
  // A sort redraws the table; it stays scrolled sideways where it was.
  const wrap = fx.page.locator('#stats .st-scroll');
  await wrap.evaluate((node) => { node.scrollLeft = node.scrollWidth; });
  const left = await wrap.evaluate((node) => node.scrollLeft);
  assert.ok(left > 0, 'the jobs table does not scroll sideways at 390 px');
  // A plain click event: Playwright's click would first scroll the button into view itself.
  await fx.page.locator('#stats [data-st="sort-cost"]').evaluate((node) => (node as HTMLElement).click());
  await eventually(() => fx.page.locator('#stats th:has([data-st="sort-cost"])').getAttribute('aria-sort'), 'descending');
  assert.equal(await fx.page.locator('#stats .st-scroll').evaluate((node) => node.scrollLeft), left);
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
  assert.equal(await fx.page.locator('#stats .st-scroll').evaluate((node) => node.scrollLeft), outOfView.scrolled);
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
    const selector = ['.st-title', '.st-asof', '.st-period button', '.st-tile-label', '.st-tile-value', '.st-tile-sub', '.st-card-head h3', '.st-card-head .muted', '.st-wlabel',
      '.st-warn-text', '.st-when', '.st-link', '.st-more summary', '.st-table th button', '.st-tkey', '.st-jtitle', '.st-ws', '.st-chip', '.st-table td.num', '.st-table td:nth-child(3)']
      .map((one) => `#stats ${one}`).join(', ');
    const colours = await coloursOf(fx.page, selector);
    assert.ok(colours.length > 100, `${colours.length} elements`);
    for (const { text, color, background } of colours) {
      const ratio = contrast(color, background);
      assert.ok(ratio >= 4.5, `"${text}": ${color} on ${background} is ${ratio.toFixed(2)}:1`);
    }
  });
}
