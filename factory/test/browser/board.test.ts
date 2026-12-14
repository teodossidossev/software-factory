// The board in a real browser (SF-091, SF-421): the four columns (Waiting, Working, Needs you,
// Landed today) and their cards by state, a card's one next step, the dependency chip, the run
// queue in Waiting's header and the queue's keys, drag and confirmations; the top bar's More menu
// and Settings with their pages; the search kept in the URL across typing, a reload, Back and
// Forward; New ticket as its own page (SF-422): its return to the filtered board, a draft held over
// Back and Forward and a closing tab, and its fit at 1280 px.
import assert from 'node:assert/strict';
import { browserTest, eventually, type Fixture, JOBS, PLANNED, WS } from './support.js';

const keysIn = (fx: Fixture, selector: string): Promise<string[]> => fx.page.locator(`${selector} .card .key`).allTextContents();
const card = (fx: Fixture, ticket: string) => fx.page.locator(`#cols .card[data-key="${WS}/${ticket}"]`);
// The queued rows' keys in their global order (a group of Waiting may show a later one first).
const queued = (fx: Fixture): Promise<string[]> => fx.page.locator('#list-waiting .card[data-q]').evaluateAll((items) => items
  .map((item) => ({ q: Number(item.getAttribute('data-q')), key: item.querySelector('.key')?.textContent ?? '' }))
  .sort((a, b) => a.q - b.q).map((item) => item.key));
// Waiting as the user reads it: each group's heading with its count, then its rows shown, a queued
// one with its position ("1 SF-T1"), another with "·".
const waitingColumn = (fx: Fixture): Promise<string[]> => fx.page.locator('#list-waiting > .grp').evaluateAll((groups) => groups.flatMap((group) => {
  const head = group.querySelector('.grplabel, .grphead');
  const label = head === null ? [] : [`${[...head.childNodes].filter((node) => !(node instanceof Element && node.classList.contains('n'))).map((node) => node.textContent).join('').trim()} ${head.querySelector('.n')?.textContent ?? ''}`];
  const rows = [...group.querySelectorAll('.card')].map((item) => `${item.querySelector('.pos')?.textContent ?? '·'} ${item.querySelector('.key')?.textContent ?? ''}`);
  return [...label, ...rows];
}));
const hash = (fx: Fixture): string => new URL(fx.page.url()).hash;

browserTest('board: the four columns show the cards by state, each job card with at most one button, with no console error and no failed request during load', async (fx) => {
  await fx.open();
  await eventually(() => waitingColumn(fx), ['Next 1', `1 ${PLANNED.first}`, 'After other Tasks land 1', `2 ${PLANNED.second}`, 'Not in the queue 1', 'Drafts 1']);
  assert.deepEqual((await keysIn(fx, '#list-working')).sort(), [JOBS.reviewing, JOBS.working].sort());
  assert.deepEqual((await keysIn(fx, '#list-you')).sort(), [JOBS.gate, JOBS.ready, JOBS.simplify].sort());
  // The pushed job, not merged yet, waits folded in Needs you; nothing landed today.
  assert.equal(await fx.page.locator('#list-you [data-group="you:pushed"]').innerText().then((text) => text.replace(/\s+/g, ' ').trim()), 'Pushed, waiting for merge 1');
  assert.equal(await fx.page.locator('#col-landed').evaluate((node) => node.classList.contains('empty')), true);
  const headings = await fx.page.locator('#cols .col h2').allTextContents();
  assert.deepEqual(headings.map((text) => text.replace(/\s+/g, ' ').trim()), ['Waiting 4', 'Working 2', 'Needs you 3', 'Landed today 0']);
  // Zen at the right end of Landed today's header spells today's count.
  assert.equal(await fx.page.locator('#col-landed .colhead #zen-slot .coord-zen').getAttribute('aria-label'), 'Zen: 0 landed today');
  const working = card(fx, JOBS.working);
  assert.equal(await working.locator('.step b').innerText(), 'Implementing');
  assert.equal(await working.locator('.now b').innerText(), 'Implementer');
  assert.equal(await card(fx, JOBS.reviewing).locator('.step b').innerText(), 'Reviewing');
  const buttons = await fx.page.locator('#list-working .card, #list-you .card').evaluateAll((items) => items.map((item) => [item.querySelector('.key')?.textContent, item.querySelectorAll('.btn').length]));
  assert.deepEqual(buttons.filter(([, count]) => (count as number) > 1), [], JSON.stringify(buttons));
  assert.equal(await card(fx, JOBS.ready).getByRole('button', { name: 'Review' }).isVisible(), true);
  // The page settles: the stream is live and nothing failed while it loaded.
  await fx.page.waitForLoadState('networkidle').catch(() => undefined);
  assert.deepEqual(fx.problems, []);
});

browserTest('board: a simplify_offered card is a decision, not an error: Open the decision opens the job at its stop', async (fx) => {
  await fx.open();
  const simplify = card(fx, JOBS.simplify);
  await simplify.waitFor();
  const say = simplify.locator('.say');
  assert.equal(await say.innerText(), 'Simplification offered');
  assert.equal(await say.evaluate((node) => node.classList.contains('err')), false, 'the reason is not shown as an error');
  const open = simplify.getByRole('button', { name: 'Open the decision' });
  assert.equal(await open.isVisible(), true);
  await open.click();
  await fx.page.locator('#job').waitFor();
  assert.equal(hash(fx), `#${WS}/${JOBS.simplify}`);
  await fx.page.locator('#stopblock').waitFor();
});

browserTest('board: the gate_rounds card says the round limit and Open the decision points at its two findings', async (fx) => {
  await fx.open();
  const gate = card(fx, JOBS.gate);
  await gate.waitFor();
  assert.equal(await gate.locator('.say').innerText(), 'Codex round limit reached');
  const open = gate.getByRole('button', { name: 'Open the decision' });
  assert.equal(await open.getAttribute('data-focus'), 'stop');
  await open.click();
  assert.equal(hash(fx), `#${WS}/${JOBS.gate}`);
  await fx.page.locator('#stopblock').waitFor();
});

browserTest('board: SF-T2 waits for SF-T9, pushed and not merged yet', async (fx) => {
  await fx.open();
  const chip = card(fx, PLANNED.second).locator('.deps.waits .dchip');
  await chip.waitFor();
  assert.equal(await chip.innerText(), `⧗ ${JOBS.pushed}`);
  assert.equal(await chip.getAttribute('title'), `${WS}/${JOBS.pushed}: pushed, not merged yet`);
  assert.equal(await card(fx, PLANNED.second).locator('.deps.waits .lbl').innerText(), 'Waits for');
});

browserTest('queue: Waiting\'s "2 of 2 running" opens the run queue; its stepper posts api/queue/limit and shows the new limit', async (fx) => {
  await fx.open();
  const toggle = fx.page.locator('#col-waiting .colhead #queue-toggle');
  await eventually(() => toggle.innerText(), '2 of 2 running');
  assert.equal(await fx.page.locator('#qctl').isVisible(), false);
  await toggle.click();
  await fx.page.locator('#qctl').waitFor();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  // Two jobs run at the limit of 2; one fewer starts nothing, as the real queue would.
  assert.equal(await fx.page.locator('#limVal').innerText(), '2');
  const request = fx.posted('api/queue/limit');
  await fx.page.getByRole('button', { name: 'One job fewer' }).click();
  assert.deepEqual((await request).postDataJSON(), { max_running: 1 });
  await eventually(() => fx.page.locator('#limVal').innerText(), '1');
  await eventually(() => toggle.innerText(), '2 of 1 running');
  assert.deepEqual(fx.queue.calls, [{ method: 'limit', args: [1] }]);
});

browserTest('queue: Not in the queue opens; Add to queue on SF-T3 posts api/queue/add and the row is queued at 3', async (fx) => {
  await fx.open();
  const group = fx.page.locator('[data-group="waiting:unqueued"]');
  await group.waitFor();
  assert.equal(await group.getAttribute('aria-expanded'), 'false');
  await group.click();
  assert.equal(await group.getAttribute('aria-expanded'), 'true');
  const request = fx.posted('api/queue/add');
  await card(fx, PLANNED.unqueued).getByRole('button', { name: 'Add to queue' }).click();
  assert.deepEqual((await request).postDataJSON(), { workspace: WS, ticket: PLANNED.unqueued });
  await eventually(() => waitingColumn(fx), ['Next 2', `1 ${PLANNED.first}`, `3 ${PLANNED.unqueued}`, 'After other Tasks land 1', `2 ${PLANNED.second}`, 'Drafts 1']);
  assert.deepEqual(fx.queue.calls, [{ method: 'add', args: [WS, PLANNED.unqueued, undefined] }]);
});

browserTest('queue: a click expands SF-T1; Remove from queue… asks first, Cancel sends nothing, Remove from queue posts api/queue/remove once and the row leaves the queue', async (fx) => {
  await fx.open();
  const row = card(fx, PLANNED.first);
  await row.locator('.title').click();
  assert.equal(await row.getAttribute('aria-expanded'), 'true');
  const remove = row.getByRole('button', { name: 'Remove from queue…' });
  const dialog = fx.page.locator('#ticket-confirm');
  await remove.click();
  await dialog.waitFor();
  assert.equal(await fx.page.locator('#ticket-confirm-title').innerText(), `Remove ${PLANNED.first} from the queue?`);
  assert.match(await fx.page.locator('#ticket-confirm-text').innerText(), new RegExp(`^The Task “Add the login form” of workspace ${WS} leaves the run queue`));
  assert.equal(await fx.page.evaluate(() => document.activeElement?.id), 'ticket-cancel');
  await fx.page.locator('#ticket-cancel').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(fx.queue.calls, []);

  await remove.click();
  const request = fx.posted('api/queue/remove');
  await fx.page.locator('#ticket-ok').click();
  assert.deepEqual((await request).postDataJSON(), { workspace: WS, ticket: PLANNED.first });
  await eventually(() => waitingColumn(fx), ['After other Tasks land 1', `1 ${PLANNED.second}`, 'Not in the queue 2', 'Drafts 1']);
  assert.deepEqual(fx.queue.calls, [{ method: 'remove', args: [WS, PLANNED.first] }]);
});

browserTest('Alt+Down on a focused queued row posts api/queue/move', async (fx) => {
  await fx.open();
  await eventually(() => queued(fx), [PLANNED.first, PLANNED.second]);
  await card(fx, PLANNED.first).focus();
  const request = fx.posted('api/queue/move');
  await fx.page.keyboard.press('Alt+ArrowDown');
  assert.deepEqual((await request).postDataJSON(), { workspace: WS, ticket: PLANNED.first, to: 2 });
  await eventually(() => queued(fx), [PLANNED.second, PLANNED.first]);
  assert.deepEqual(fx.queue.calls, [{ method: 'move', args: [WS, PLANNED.first, 2] }]);
});

browserTest('Alt+Up on a focused queued row posts api/queue/move', async (fx) => {
  await fx.open();
  await eventually(() => queued(fx), [PLANNED.first, PLANNED.second]);
  // SF-T1 down to 2 first, then Alt+Up on the row at position 2 moves it back.
  await card(fx, PLANNED.first).focus();
  await fx.page.keyboard.press('Alt+ArrowDown');
  await eventually(() => queued(fx), [PLANNED.second, PLANNED.first]);
  await card(fx, PLANNED.first).focus();
  const request = fx.posted('api/queue/move');
  await fx.page.keyboard.press('Alt+ArrowUp');
  assert.deepEqual((await request).postDataJSON(), { workspace: WS, ticket: PLANNED.first, to: 1 });
  await eventually(() => queued(fx), [PLANNED.first, PLANNED.second]);
  assert.deepEqual(fx.queue.calls, [{ method: 'move', args: [WS, PLANNED.first, 2] }, { method: 'move', args: [WS, PLANNED.first, 1] }]);
});

browserTest('queue: a drag of SF-T2 above SF-T1 posts api/queue/move to position 1', async (fx) => {
  await fx.open();
  await eventually(() => queued(fx), [PLANNED.first, PLANNED.second]);
  const request = fx.posted('api/queue/move');
  await card(fx, PLANNED.second).dragTo(card(fx, PLANNED.first));
  assert.deepEqual((await request).postDataJSON(), { workspace: WS, ticket: PLANNED.second, to: 1 });
  await eventually(() => queued(fx), [PLANNED.second, PLANNED.first]);
  assert.deepEqual(fx.queue.calls, [{ method: 'move', args: [WS, PLANNED.second, 1] }]);
});

browserTest('top bar: More opens its menu and each item its page; Settings opens Workspaces, whose Workflow and Skills links open those pages; Home shows Needs you', async (fx) => {
  await fx.open();
  await card(fx, JOBS.working).waitFor();
  const more = fx.page.locator('#open-more');
  const menu = fx.page.locator('#more-menu');
  assert.deepEqual(await fx.page.locator('.topbar .tabs > button, .topbar .tabs > .navwrap > button').allTextContents().then((texts) => texts.map((text) => text.replace(/\s+/g, ' ').trim())),
    ['Home 3', 'Board', 'Settings', 'More']);
  // The menu: its items with what each shows, the first focused; Escape closes it, the focus back on More.
  await more.click();
  await menu.waitFor();
  assert.equal(await more.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(await menu.locator('[role="menuitem"]:visible b').allTextContents(), ['Goals', 'Stats', 'Digest']);
  assert.equal(await fx.page.evaluate(() => document.activeElement?.id), 'open-goals');
  await fx.page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  assert.equal(await fx.page.evaluate(() => document.activeElement?.id), 'open-more');
  for (const [item, page] of [['open-goals', 'goals'], ['open-stats', 'stats'], ['open-digest', 'digest']] as const) {
    await more.click();
    await fx.page.locator(`#${item}`).click();
    await fx.page.locator(`#${page}`).waitFor();
    assert.equal(await menu.isHidden(), true, `${item} closes the menu`);
    assert.equal(hash(fx), `#${page}`);
    // The page's own ← Board goes back; Stats, which carries the top bar, goes back by its Board tab.
    await fx.page.locator(page === 'stats' ? '#stats #open-board' : `#${page} [data-back]`).click();
    await fx.page.locator('#cols').waitFor();
    assert.equal(await fx.page.locator(`#${page}`).isHidden(), true);
  }
  // Settings: its page under the top bar, Settings marked; its Skills section embedded, with the
  // skills read; Workflow the last section, whose link opens the Workflow page.
  await fx.page.locator('#open-settings').click();
  await fx.page.locator('#settings').waitFor();
  assert.equal(hash(fx), '#settings');
  assert.deepEqual([await fx.page.locator('#settings-title').innerText(), await fx.page.locator('#open-settings').getAttribute('aria-current'), await fx.page.locator('#drawer').isHidden()], ['Settings', 'page', true]);
  assert.equal(await fx.page.locator('#settings .topbar').count(), 1);
  assert.deepEqual(await fx.page.locator('#settings .set-sec h3').allInnerTexts(), ['Workspaces', 'Morning digest', 'Worklog', 'Skills', 'Workflow']);
  await fx.page.locator('#set-skills .sk-table, #set-skills .sk-body p').first().waitFor();
  assert.equal(await fx.page.locator('#skills').count(), 0);
  await fx.page.locator('#settings-open-workflow').click();
  await fx.page.locator('#workflow').waitFor();
  assert.equal(hash(fx), '#workflow');
  assert.equal(await fx.page.locator('#settings').isHidden(), true);
  await fx.page.locator('#workflow [data-back]').click();
  await fx.page.locator('#cols').waitFor();
  // Home: marked as the page shown, its headline counts the three waiting jobs.
  await fx.page.locator('#open-home').click();
  await fx.page.locator('#home').waitFor();
  assert.equal(hash(fx), '#home');
  assert.deepEqual([await fx.page.locator('#open-home').getAttribute('aria-current'), await fx.page.locator('#open-board').getAttribute('aria-current')], ['page', null]);
  assert.equal(await fx.page.locator('#home-title').innerText(), '3 things wait for you');
  assert.equal(await fx.page.locator('#cols').isHidden(), true);
  assert.deepEqual(fx.problems, []);
});

browserTest('search: typing keeps #board?ws=…&q=… in the URL without new history entries; a reload restores the search and the filter; Back and Forward between a job page and the searched board restore it', async (fx) => {
  await fx.open();
  await card(fx, JOBS.working).waitFor();
  await fx.page.locator('#workspace-filter').selectOption(WS);
  await eventually(async () => hash(fx), `#board?ws=${WS}`);
  const entries = await fx.page.evaluate(() => history.length);
  // / puts the focus in the search; the keys and titles match in any case.
  await fx.page.keyboard.press('/');
  assert.equal(await fx.page.evaluate(() => document.activeElement?.id), 'board-search');
  await fx.page.keyboard.type('Greeting');
  await eventually(async () => hash(fx), `#board?ws=${WS}&q=Greeting`);
  assert.equal(await fx.page.evaluate(() => history.length), entries, 'typing replaces the entry');
  const shown = async (): Promise<string[]> => (await keysIn(fx, '#cols')).sort();
  await eventually(shown, [JOBS.ready, JOBS.working].sort());
  // With a search, Landed today lists Earlier landings and, once the archive answered, From the archive.
  await fx.page.locator('#list-landed [data-group="landed:archive"]').waitFor();
  assert.equal(await fx.page.locator('#list-landed .grp-earlier .grplabel').innerText().then((text) => text.replace(/\s+/g, ' ').trim()), 'Earlier landings 0');

  await fx.page.reload();
  await fx.page.waitForFunction(() => document.getElementById('health-light')?.dataset.stream === 'live');
  await eventually(shown, [JOBS.ready, JOBS.working].sort());
  // The select lists the workspace once the stream's workspaces event arrived, which may come after the cards.
  await eventually(async () => [await fx.page.locator('#board-search').inputValue(), await fx.page.locator('#workspace-filter').inputValue()], ['Greeting', WS]);

  await card(fx, JOBS.working).click();
  await fx.page.locator('#job').waitFor();
  assert.equal(hash(fx), `#${WS}/${JOBS.working}`);
  await fx.page.goBack();
  await fx.page.locator('#cols').waitFor();
  assert.equal(hash(fx), `#board?ws=${WS}&q=Greeting`);
  await eventually(shown, [JOBS.ready, JOBS.working].sort());
  assert.equal(await fx.page.locator('#board-search').inputValue(), 'Greeting');
  await fx.page.goForward();
  await fx.page.locator('#job').waitFor();
  assert.equal(hash(fx), `#${WS}/${JOBS.working}`);
  await fx.page.goBack();
  await eventually(() => fx.page.locator('#board-search').inputValue(), 'Greeting');
  assert.deepEqual([await fx.page.locator('#workspace-filter').inputValue(), await fx.page.locator('#job').isHidden()], [WS, true]);
  await eventually(shown, [JOBS.ready, JOBS.working].sort());

  // Escape in the search clears it; the URL keeps the filter alone.
  await fx.page.locator('#board-search').press('Escape');
  await eventually(async () => hash(fx), `#board?ws=${WS}`);
  await eventually(async () => (await keysIn(fx, '#list-working')).sort(), [JOBS.reviewing, JOBS.working].sort());
  // The reload and the job page end their streams; nothing else failed.
  assert.deepEqual(fx.problems.filter((problem) => !/^request failed: GET \S+\/api\/stream\?\S* net::ERR_ABORTED$/.test(problem)), []);
});

browserTest('board: New ticket opens as its page from the filtered board and fits 1280 px; a draft holds Back and Forward (Keep editing puts the page\'s entry back, Discard follows), and a closing tab asks; Cancel goes back with the filter', async (fx) => {
  await fx.page.setViewportSize({ width: 1280, height: 900 });
  await fx.open(`board?ws=${WS}`);
  await eventually(async () => hash(fx), `#board?ws=${WS}`);
  const openPage = async (): Promise<void> => {
    await fx.page.locator('#open-new-ticket').click();
    await fx.page.locator('#new-ticket').waitFor();
  };
  const held = (): Promise<boolean> => fx.page.locator('#nt-discard').isVisible();
  await openPage();
  assert.equal(hash(fx), '#new-ticket');
  // The suggested key, the plan checker under the workspace, What happens next; no horizontal overflow.
  assert.equal(await fx.page.locator('#ticket-key').inputValue(), 'SF-10');
  await fx.page.locator('#nt-rail li').first().waitFor();
  assert.deepEqual(await fx.page.evaluate(() => [document.documentElement.scrollWidth, document.getElementById('new-ticket')!.scrollWidth, window.innerWidth]), [1280, 1280, 1280]);
  // A clean form: Back goes at once.
  await fx.page.goBack();
  await fx.page.locator('#cols').waitFor();
  assert.equal(hash(fx), `#board?ws=${WS}`);
  await fx.page.goForward();
  await fx.page.locator('#new-ticket').waitFor();
  // A draft: Back is held; Keep editing puts the page's entry back without a new one, the focus on Title.
  await fx.page.locator('#ticket-title').fill('Half a thought');
  const entries = await fx.page.evaluate(() => history.length);
  await fx.page.goBack();
  await eventually(held, true);
  await fx.page.locator('#nt-keep').click();
  await eventually(async () => hash(fx), '#new-ticket');
  assert.deepEqual([await fx.page.evaluate(() => history.length), await fx.page.evaluate(() => document.activeElement?.id), await fx.page.locator('#ticket-title').inputValue()], [entries, 'ticket-title', 'Half a thought']);
  // Back again and Discard: the filtered board, and Forward opens a fresh form.
  await fx.page.goBack();
  await eventually(held, true);
  await fx.page.locator('#nt-discard-ok').click();
  await fx.page.locator('#cols').waitFor();
  assert.deepEqual([hash(fx), await fx.page.locator('#workspace-filter').inputValue()], [`#board?ws=${WS}`, WS]);
  await fx.page.goForward();
  await fx.page.locator('#new-ticket').waitFor();
  assert.equal(await fx.page.locator('#ticket-title').inputValue(), '');
  // Cancel of a clean form: back to the filtered board.
  await fx.page.locator('#nt-cancel').click();
  await fx.page.locator('#cols').waitFor();
  assert.equal(hash(fx), `#board?ws=${WS}`);
  // Forward onto a later entry with a draft: held, and Keep editing steps back to the page.
  await fx.page.goBack();
  await fx.page.locator('#new-ticket').waitFor();
  await fx.page.locator('#ticket-request').fill('Words');
  const later = await fx.page.evaluate(() => history.length);
  await fx.page.goForward();
  await eventually(held, true);
  await fx.page.locator('#nt-keep').click();
  await eventually(async () => hash(fx), '#new-ticket');
  assert.equal(await fx.page.evaluate(() => history.length), later);
  // A closing tab with the draft asks first; dismissed, the page and the draft stay.
  const dialogs: string[] = [];
  fx.page.once('dialog', (dialog) => {
    dialogs.push(dialog.type());
    void dialog.dismiss();
  });
  await fx.page.close({ runBeforeUnload: true });
  await eventually(async () => dialogs, ['beforeunload']);
  assert.equal(await fx.page.locator('#ticket-request').inputValue(), 'Words');
});
