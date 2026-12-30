// The board in a real browser (SF-091, SF-421): the four columns (Waiting, Working, Needs you,
// Landed today) and their cards by state, a card's one next step, the dependency chip; the empty
// address and the old one of Home; the groups of Needs you, the coordinator's questions and the focus
// through a redraw and on the way back; nothing left of Point; the run
// queue in Waiting's header and the queue's keys, drag and confirmations; the top bar over every page,
// its links, the menu Settings, the skip link, and what stands under and over the bar; the search kept
// in the URL across typing, a reload, Back and Forward; New ticket as its own page (SF-422): its
// return to the filtered board, a draft held over Back and Forward and a closing tab, and its fit at
// 1280 px.
import assert from 'node:assert/strict';
import { answerQuestion, askQuestion, setLink } from '../../src/coordinator.js';
import { fixtureReply } from '../../src/dashboard-fixtures.js';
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
  assert.equal(await fx.page.locator('#list-you [data-group="you:pushed"]').innerText().then((text) => text.replace(/\s+/g, ' ').trim()), 'Pushed, waits for the merge 1');
  assert.equal(await fx.page.locator('#col-landed').evaluate((node) => node.classList.contains('empty')), true);
  // The draft counts at Drafts alone.
  const headings = await fx.page.locator('#cols .col h2').allTextContents();
  assert.deepEqual(headings.map((text) => text.replace(/\s+/g, ' ').trim()), ['Waiting 3', 'Working 2', 'Needs you 3', 'Landed today 0']);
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

browserTest('board: a simplify_offered card is a decision, not an error: Decide opens the job at its stop', async (fx) => {
  await fx.open();
  const simplify = card(fx, JOBS.simplify);
  await simplify.waitFor();
  const say = simplify.locator('.say');
  assert.equal(await say.innerText(), 'Simplification offered');
  assert.equal(await say.evaluate((node) => node.classList.contains('err')), false, 'the reason is not shown as an error');
  const open = simplify.getByRole('button', { name: 'Decide' });
  assert.equal(await open.isVisible(), true);
  await open.click();
  await fx.page.locator('#job').waitFor();
  assert.equal(hash(fx), `#${WS}/${JOBS.simplify}`);
  await fx.page.locator('#stopblock').waitFor();
});

browserTest('board: the gate_rounds card says the round limit and Decide points at its two findings', async (fx) => {
  await fx.open();
  const gate = card(fx, JOBS.gate);
  await gate.waitFor();
  assert.equal(await gate.locator('.say').innerText(), 'Codex round limit reached');
  const open = gate.getByRole('button', { name: 'Decide' });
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

// The keys of the cards in one group of Needs you.
const groupKeys = (fx: Fixture, group: string): Promise<string[]> => keysIn(fx, `#list-you .grp-${group}`);
// Where the focus is: the card's question or key, that of the row in a shared card, or "shared" for such a
// card itself; with "link" when it is on a control in it, else the id.
const cardFocus = (fx: Fixture): Promise<string> => fx.page.evaluate(() => {
  const node = document.activeElement;
  const item = node?.closest<HTMLElement>('#cols .member') ?? node?.closest<HTMLElement>('#cols .card') ?? null;
  return item === null ? node?.id ?? '' : `${item.dataset.question ?? item.dataset.key ?? 'shared'}${item === node ? '' : ' link'}`;
});

browserTest('board: the empty address and #home open it as #board in the same entry of the history: Decide with the stops, then Review with the ready branch', async (fx) => {
  await fx.open('');
  await card(fx, JOBS.ready).waitFor();
  await eventually(async () => [hash(fx), await fx.page.locator('#open-board').getAttribute('aria-current')], ['#board', 'page']);
  assert.deepEqual(await fx.page.locator('#list-you > .grp .grplabel').evaluateAll((labels) => labels.map((label) => [...label.childNodes].map((node) => node.textContent))), [['Decide', '2'], ['Review', '1']]);
  assert.deepEqual([(await groupKeys(fx, 'decide')).sort(), await groupKeys(fx, 'review')], [[JOBS.gate, JOBS.simplify], [JOBS.ready]]);
  for (const address of ['home', '']) {
    await fx.open('stats');
    await fx.page.locator('#stats').waitFor();
    const before = await fx.page.evaluate(() => history.length);
    await fx.page.evaluate((to) => {
      location.hash = to;
    }, address);
    await fx.page.locator('#cols').waitFor();
    assert.deepEqual([hash(fx), await fx.page.evaluate(() => history.length)], ['#board', before + 1], `#${address}`);
    await fx.page.goBack();
    await fx.page.locator('#stats').waitFor();
    assert.equal(hash(fx), '#stats');
    await fx.page.goForward();
    await fx.page.locator('#cols').waitFor();
    assert.equal(hash(fx), '#board');
  }
  assert.deepEqual(fx.problems, []);
});

browserTest('board: the way back from a job, by its crumb, Escape or the browser\'s Back, has the focus on the card that opened it, and on the heading when no card shows it; the entry Board always leads to the heading', async (fx) => {
  await fx.open();
  await card(fx, JOBS.ready).getByRole('button', { name: 'Review' }).click();
  await fx.page.locator('#scrMr').waitFor();
  assert.equal(hash(fx), `#${WS}/${JOBS.ready}/mr`);
  const crumb = fx.page.locator('#jhead [data-back]');
  assert.equal(await crumb.innerText(), 'Board');
  await crumb.click();
  await fx.page.locator('#cols').waitFor();
  await eventually(async () => [hash(fx), await cardFocus(fx)], ['#board', `${WS}/${JOBS.ready}`]);

  const openDecision = async (): Promise<void> => {
    await card(fx, JOBS.gate).getByRole('button', { name: 'Decide' }).click();
    await fx.page.locator('#job').waitFor();
    assert.equal(hash(fx), `#${WS}/${JOBS.gate}`);
  };
  await openDecision();
  await fx.page.locator('#streamwrap').focus();
  await fx.page.keyboard.press('Escape');
  await fx.page.locator('#cols').waitFor();
  await eventually(async () => [hash(fx), await cardFocus(fx)], ['#board', `${WS}/${JOBS.gate}`]);
  await openDecision();
  await fx.page.goBack();
  await fx.page.locator('#cols').waitFor();
  await eventually(async () => [hash(fx), await cardFocus(fx)], ['#board', `${WS}/${JOBS.gate}`]);
  await openDecision();
  await fx.page.locator('#open-board').click();
  await fx.page.locator('#cols').waitFor();
  await eventually(async () => [hash(fx), await cardFocus(fx)], ['#board', 'board-title']);

  // A direct link to a pushed job, whose card stands folded.
  await fx.open(`${WS}/${JOBS.pushed}`);
  await fx.page.locator('#job').waitFor();
  await fx.page.locator('#streamwrap').focus();
  await fx.page.keyboard.press('Escape');
  await fx.page.locator('#cols').waitFor();
  await eventually(async () => [hash(fx), await cardFocus(fx)], ['#board', 'board-title']);
  assert.deepEqual(fx.problems, []);
});

browserTest('board: two jobs that stopped for the same thing share one card: `j` and `k` stop at it once, Tab reaches its rows, and Back returns to the row that opened its job, also after a redraw', async (fx) => {
  const ready = (await fx.jobs.read(WS, JOBS.ready))!;
  const stop = (ticket: string, minute: number): Promise<void> => fx.jobs.write({
    ...ready, ticket, branch: `${ticket}-work`, state: 'needs_human', prepared_commit: null, updated_at: new Date(Date.parse(ready.updated_at) + minute * 60_000).toISOString(),
    error: { code: 'tests_unavailable', message: 'The workspace names no test command.' },
  });
  // The one that waits longer stands second: the rows go by the ticket.
  await stop('SF-B10', 5);
  await stop('SF-B9', 6);
  await fx.open();
  const shared = fx.page.locator('#list-you .grp-decide .card.shared');
  await shared.waitFor();
  assert.deepEqual([await shared.count(), await shared.locator('.member .key').allTextContents(), await shared.getByText('2 tickets wait for the same thing').count()], [1, ['SF-B9', 'SF-B10'], 1]);
  assert.equal(await fx.page.locator('#list-you .grp-decide .grplabel').innerText().then((text) => text.replace(/\s+/g, ' ').trim()), 'Decide 4');
  assert.equal(await fx.page.locator('#count-you').innerText(), '5');

  // The cards of Needs you in the order that `j` visits them: the shared one is one of three stops.
  const visited: string[] = [];
  await fx.page.locator('#list-you .card').first().focus();
  for (let index = 0; index < 4; index += 1) {
    visited.push(await cardFocus(fx));
    await fx.page.keyboard.press('j');
  }
  assert.deepEqual([visited.filter((place) => place === 'shared').length, visited.filter((place) => place.includes('SF-B')).length, new Set(visited).size], [1, 0, 4], JSON.stringify(visited));

  // Tab goes from the card over its button to the rows; from a row the keys go on from the card.
  await shared.focus();
  for (const place of ['shared link', `${WS}/SF-B9`, `${WS}/SF-B10`]) {
    await fx.page.keyboard.press('Tab');
    assert.equal(await cardFocus(fx), place);
  }
  await fx.page.keyboard.press('k');
  assert.equal(await cardFocus(fx), visited[visited.indexOf('shared') - 1]);

  const second = shared.locator('.member').nth(1);
  await second.focus();
  await fx.page.keyboard.press('Enter');
  await fx.page.locator('#job').waitFor();
  assert.equal(hash(fx), `#${WS}/SF-B10`);
  await fx.page.goBack();
  await fx.page.locator('#cols').waitFor();
  await eventually(async () => [hash(fx), await cardFocus(fx)], ['#board', `${WS}/SF-B10`]);

  // The other ticket goes on: the row becomes a card of its own and keeps the focus.
  await fx.jobs.write({ ...ready, ticket: 'SF-B9', branch: 'SF-B9-work', state: 'working', prepared_commit: null });
  fx.dashboard.refreshJob(WS, 'SF-B9');
  await eventually(async () => [await shared.count(), await card(fx, 'SF-B10').count(), await cardFocus(fx)], [0, 1, `${WS}/SF-B10`]);
  assert.deepEqual(fx.problems, []);
});

browserTest('board: a jobs refresh leaves the focus on Decide of a shared card, from where Tab, `j` and Enter go on, then on Decide of the one ticket that is left, and on the button of any other card', async (fx) => {
  const ready = (await fx.jobs.read(WS, JOBS.ready))!;
  const stop = (ticket: string, minute: number) => ({
    ...ready, ticket, branch: `${ticket}-work`, state: 'needs_human' as const, prepared_commit: null, updated_at: new Date(Date.parse(ready.updated_at) + minute * 60_000).toISOString(),
    error: { code: 'tests_unavailable', message: 'The workspace names no test command.' },
  });
  await fx.jobs.write(stop('SF-B9', 5));
  await fx.jobs.write(stop('SF-B10', 6));
  await fx.open();
  const shared = fx.page.locator('#list-you .grp-decide .card.shared');
  await shared.waitFor();
  // A job without a title shows its branch. Each refresh changes it, so that the page shows when it has
  // drawn the cards again.
  let drawn = 0;
  const refresh = async (): Promise<void> => {
    drawn += 1;
    const branch = `SF-B10-refreshed-${drawn}`;
    await fx.jobs.write({ ...stop('SF-B10', 6), branch });
    fx.dashboard.refreshJob(WS, 'SF-B10');
    await fx.page.locator('#list-you').getByText(branch, { exact: true }).waitFor();
  };
  const focused = (): Promise<[string, string]> => cardFocus(fx).then(async (place) => [place, await fx.page.evaluate(() => (document.activeElement?.matches('button') === true ? document.activeElement.textContent : ''))]);
  const toDecide = async (): Promise<void> => {
    await shared.focus();
    await fx.page.keyboard.press('Tab');
    assert.deepEqual(await focused(), ['shared link', 'Decide']);
    await refresh();
    assert.deepEqual(await focused(), ['shared link', 'Decide']);
  };

  await toDecide();
  await fx.page.keyboard.press('Tab');
  assert.equal(await cardFocus(fx), `${WS}/SF-B9`);

  await shared.focus();
  await fx.page.keyboard.press('j');
  const next = await cardFocus(fx);
  await toDecide();
  await fx.page.keyboard.press('j');
  assert.equal(await cardFocus(fx), next);

  await toDecide();
  await fx.page.keyboard.press('Enter');
  await fx.page.locator('#job').waitFor();
  assert.equal(hash(fx), `#${WS}/SF-B9`);
  await fx.page.goBack();
  await shared.waitFor();

  // One of the two goes on: the other has a card of its own, with the same button.
  await toDecide();
  await fx.jobs.write({ ...ready, ticket: 'SF-B9', branch: 'SF-B9-work', state: 'working', prepared_commit: null });
  fx.dashboard.refreshJob(WS, 'SF-B9');
  await shared.waitFor({ state: 'detached' });
  assert.deepEqual(await focused(), [`${WS}/SF-B10 link`, 'Decide']);
  await refresh();
  assert.deepEqual(await focused(), [`${WS}/SF-B10 link`, 'Decide']);

  await card(fx, JOBS.ready).getByRole('button', { name: 'Review' }).focus();
  await refresh();
  assert.deepEqual(await focused(), [`${WS}/${JOBS.ready} link`, 'Review']);
  assert.deepEqual(fx.problems, []);
});

browserTest('board: In your checkout\'s Review opens the Merge request screen; an abort younger than 7 days stands in Decide, an older one is folded with the stopped ones, and Restart or archive opens its composer', async (fx) => {
  const ready = (await fx.jobs.read(WS, JOBS.ready))!;
  const commit = 'a'.repeat(40);
  await fx.jobs.write({
    ...ready, ticket: 'SF-H1', branch: 'SF-H1-work', state: 'handed_over', prepared_commit: commit, worktree: null, session_id: 'session-SF-H1',
    handover: { branch: 'SF-H1-work', saved: commit, base: 'b'.repeat(40), previous: { branch: 'main' }, untracked: [], template: null, cleanup: null, at: '2026-11-01T10:40:00.000Z', checked_at: null, step: null },
  });
  const abort = (ticket: string, days: number): Promise<void> => fx.jobs.write({ ...ready, ticket, branch: `${ticket}-work`, state: 'aborted', prepared_commit: null, updated_at: new Date(Date.now() - days * 86_400_000).toISOString() });
  await abort('SF-A1', 8);
  await abort('SF-A2', 6);
  await fx.open();
  await card(fx, 'SF-H1').waitFor();
  assert.deepEqual([await groupKeys(fx, 'checkout'), (await groupKeys(fx, 'decide')).sort(), await card(fx, 'SF-A1').count()], [['SF-H1'], ['SF-A2', JOBS.gate, JOBS.simplify], 0]);
  assert.equal(await card(fx, 'SF-H1').locator('.say').innerText(), 'In your checkout');
  await card(fx, 'SF-H1').getByRole('button', { name: 'Review' }).click();
  await fx.page.locator('#scrMr').waitFor();
  assert.equal(hash(fx), `#${WS}/SF-H1/mr`);
  await fx.page.locator('#open-board').click();
  await card(fx, 'SF-A2').getByRole('button', { name: 'Decide' }).click();
  await fx.page.locator('#composer').waitFor();
  assert.equal(hash(fx), `#${WS}/SF-A2`);
  await fx.page.locator('#open-board').click();
  await fx.page.locator('[data-group="you:stopped"]').click();
  await card(fx, 'SF-A1').getByRole('button', { name: 'Restart or archive' }).click();
  await fx.page.locator('#composer').waitFor();
  assert.equal(hash(fx), `#${WS}/SF-A1`);
  assert.deepEqual(fx.problems, []);
});

browserTest('board: the entry Board keeps the workspace filter and the search from another page; Back and Forward move between the filtered Board, Stats and an earlier Board without them', async (fx) => {
  await fx.open();
  await card(fx, JOBS.ready).waitFor();
  await fx.page.locator('#workspace-filter').selectOption(WS);
  await fx.page.locator('#board-search').fill('greeting');
  const filtered = `#board?ws=${WS}&q=greeting`;
  await eventually(async () => hash(fx), filtered);
  await fx.page.locator('#open-stats').click();
  await fx.page.locator('#stats').waitFor();
  assert.equal(await fx.page.locator('#open-board').getAttribute('href'), filtered);
  await fx.page.locator('#open-board').click();
  const board = async (): Promise<[string, string, string]> => [hash(fx), await fx.page.locator('#workspace-filter').inputValue(), await fx.page.locator('#board-search').inputValue()];
  await eventually(board, [filtered, WS, 'greeting']);
  // The search hides the two stops; the badge and the title have the whole.
  await eventually(async () => [await fx.page.locator('#count-you').innerText(), await fx.page.locator('#board-count').innerText(), await fx.page.title()], ['1 of 3', '3', '(3) Board · Software Factory']);
  await fx.page.goBack();
  await fx.page.locator('#stats').waitFor();
  await fx.page.goBack();
  await eventually(board, [filtered, WS, 'greeting']);
  // The choice of the workspace made an entry of its own, the search none.
  await fx.page.goBack();
  await eventually(board, ['#board', '', '']);
  await fx.page.goForward();
  await eventually(board, [filtered, WS, 'greeting']);
});

browserTest('board: Back to an address of the Board that the page would write in another way, or to one of no page, makes no new entry, so Forward leads to Stats again', async (fx) => {
  // A space as %20, the workspace after the search, and an address of no page, which opens the Board.
  for (const [address, search, workspace] of [['board?q=two%20words', 'two words', ''], [`board?q=greeting&ws=${WS}`, 'greeting', WS], ['no/such/page/here', '', '']] as const) {
    await fx.open(address);
    await fx.page.locator('#board').waitFor();
    const board = async (): Promise<[boolean, string, string]> => [await fx.page.locator('#board').isVisible(), await fx.page.locator('#board-search').inputValue(), await fx.page.locator('#workspace-filter').inputValue()];
    await eventually(board, [true, search, workspace]);
    await fx.page.locator('#open-stats').click();
    await fx.page.locator('#stats').waitFor();
    const entries = await fx.page.evaluate(() => history.length);
    for (const round of ['first', 'second']) {
      await fx.page.goBack();
      await eventually(board, [true, search, workspace]);
      assert.equal(await fx.page.evaluate(() => history.length), entries, `${address}, ${round}`);
      await fx.page.goForward();
      await eventually(async () => [hash(fx), await fx.page.locator('#stats').isVisible()], ['#stats', true]);
    }
    // A fresh page, so that the next address is not reached from Stats.
    await fx.page.goto('about:blank');
  }
});

browserTest('board: a coordinator\'s question keeps the focus on its card and on its chat link when a redraw changes the order; without the link the focus goes to the card, without the question to the heading; Enter opens the chat in a new tab', async (fx) => {
  const chat = 'https://claude.ai/chat/fixture';
  await fx.page.context().route(/^https:\/\/claude\.ai\//, (route) => route.fulfill({ contentType: 'text/html', body: '<title>The chat</title>' }));
  const asked = (text: string, minutesAgo: number) => askQuestion(fx.state, text, new Date(Date.now() - minutesAgo * 60_000));
  const order = (): Promise<Array<string | undefined>> => fx.page.locator('#list-you .grp-answer .card').evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.question));
  await asked('Shall SF-7 land before SF-8?', 10);
  await asked('Which\n<b>colour</b>?', 5);
  await setLink(fx.state, chat);
  await fx.open();
  await eventually(order, ['q1', 'q2']);
  const question = fx.page.locator('#list-you .card[data-question="q2"]');
  assert.equal(await question.locator('.asked').textContent(), 'Which\n<b>colour</b>?');
  assert.deepEqual([await fx.page.locator('#count-you').innerText(), await fx.page.locator('#board-count').innerText()], ['5', '5']);
  const link = question.getByRole('link', { name: 'Answer' });
  assert.deepEqual([await link.getAttribute('href'), await link.getAttribute('target'), await link.getAttribute('rel')], [chat, '_blank', 'noopener noreferrer']);

  // The keys reach it as any other card, and Enter opens the chat while the Board stays.
  await fx.page.locator('#list-you .card[data-question="q1"]').focus();
  await fx.page.keyboard.press('j');
  assert.equal(await cardFocus(fx), 'q2');
  const opened = fx.page.context().waitForEvent('page');
  await fx.page.keyboard.press('Enter');
  const tab = await opened;
  await tab.waitForURL(chat);
  await tab.close();
  await fx.page.bringToFront();
  assert.deepEqual([hash(fx), await cardFocus(fx)], ['#board', 'q2']);

  // An older question comes first, with the focus on the card, then on its link.
  await asked('An older one?', 20);
  fx.dashboard.coordinatorChanged();
  await eventually(order, ['q3', 'q1', 'q2']);
  assert.equal(await cardFocus(fx), 'q2');
  await link.focus();
  await asked('The oldest?', 30);
  fx.dashboard.coordinatorChanged();
  await eventually(order, ['q4', 'q3', 'q1', 'q2']);
  assert.equal(await cardFocus(fx), 'q2 link');

  await setLink(fx.state, null);
  fx.dashboard.coordinatorChanged();
  await eventually(async () => [await link.count(), await question.locator('.meta').allInnerTexts(), await cardFocus(fx)], [0, ['Answer in the chat where the coordinator asked.'], 'q2']);
  // Without a link Enter does nothing.
  await fx.page.keyboard.press('Enter');
  assert.deepEqual([hash(fx), await cardFocus(fx), fx.page.context().pages().length], ['#board', 'q2', 1]);
  // Another question's end leaves the focus; its own takes it to the heading.
  await answerQuestion(fx.state, 'q1');
  fx.dashboard.coordinatorChanged();
  await eventually(order, ['q4', 'q3', 'q2']);
  assert.equal(await cardFocus(fx), 'q2');
  await answerQuestion(fx.state, 'q2');
  fx.dashboard.coordinatorChanged();
  await eventually(order, ['q4', 'q3']);
  assert.equal(await cardFocus(fx), 'board-title');
  assert.deepEqual(fx.problems, []);
});

// The paths that the retired tool Point used, with or without the token prefix: its window, its four
// scripts and the pins API with everything under it.
const POINT_PATHS = new Set(['/point', '/pins.js', '/pin-selector.js', '/point.js', '/point-page.js', '/api/pins']);
const pointRequest = (url: string): boolean => {
  const path = new URL(url).pathname.replace(/^\/d\/[^/]+(?=\/)/, '');
  return POINT_PATHS.has(path) || path.startsWith('/api/pins/');
};

browserTest('board: nothing of Point is left: Shift+P does nothing, and no page asks for its window, scripts or pins', async (fx) => {
  const requests: string[] = [];
  fx.page.on('request', (request) => requests.push(request.url()));
  await fx.open('');
  await card(fx, JOBS.ready).waitFor();
  assert.equal(await fx.page.locator('#pin-layer, #pin-outline, #pin-note, #pins, #pins-open, #pins-bookmarklet, .pin-marker').count(), 0);
  // The body's classes, its markup and the hash stay, and nothing takes the key.
  const shiftP = await fx.page.evaluate(() => {
    const look = () => ({ classes: document.body.className, markup: document.body.innerHTML, hash: location.hash });
    const before = look();
    const event = new KeyboardEvent('keydown', { key: 'P', code: 'KeyP', shiftKey: true, bubbles: true, cancelable: true });
    document.body.dispatchEvent(event);
    return { before, after: look(), prevented: event.defaultPrevented };
  });
  assert.deepEqual(shiftP.after, shiftP.before);
  assert.equal(shiftP.prevented, false);

  await card(fx, JOBS.working).click();
  await fx.page.locator('#streamwrap').waitFor();
  await fx.page.locator('#open-stats').click();
  await fx.page.locator('#stats .st-title').waitFor();

  assert.ok(requests.some((url) => new URL(url).pathname.endsWith('/main.js')), 'the page loaded its scripts');
  // The filter matches each former path, bare and under the token, and no surviving one.
  const origin = new URL(fx.url).origin;
  for (const path of [...POINT_PATHS, '/api/pins/1', '/api/pins/1/remove']) {
    assert.deepEqual([pointRequest(`${origin}${path}`), pointRequest(`${fx.url}${path.slice(1)}?x=1`)], [true, true], path);
  }
  assert.deepEqual([`${fx.url}main.js`, `${fx.url}api/pinsx`, `${fx.url}api/jobs`].map(pointRequest), [false, false, false]);
  assert.deepEqual(requests.filter(pointRequest), []);
  assert.deepEqual(fx.problems, []);
});

browserTest('board: at 1280 px Waiting is narrow with closed Drafts alone and Needs you gets the room, or Working and Landed today when it is empty; the search stands in the bar beside the workspace', async (fx) => {
  await fx.page.setViewportSize({ width: 1280, height: 900 });
  // One job landed today, so that no column is narrow for want of cards.
  const pushed = (await fx.jobs.read(WS, JOBS.pushed))!;
  await fx.jobs.write({ ...pushed, mr: { ...pushed.mr!, state: 'merged', merged_at: new Date().toISOString() } });
  await fx.open('board');
  await eventually(async () => (await keysIn(fx, '#list-landed')).length, 1);
  await card(fx, PLANNED.first).waitFor();
  const widths = (): Promise<number[]> => fx.page.locator('#cols .col').evaluateAll((nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().width)));
  const [waiting, working, you, landed] = await widths() as [number, number, number, number];
  const same = (now: number[], then: number[]): boolean => now.every((value, index) => Math.abs(value - then[index]!) <= 1);
  assert.ok(waiting > 200 && same([working, landed], [waiting, waiting]) && you > working, JSON.stringify([waiting, working, you, landed]));
  // The draft is left alone. Any change of the queue sends the tickets again.
  fx.queue.entries.length = 0;
  for (const ticket of [PLANNED.first, PLANNED.second, PLANNED.unqueued]) {
    fx.setup.tasks.delete(ticket);
  }
  await fx.page.evaluate(() => fetch('api/queue/limit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"max_running":3}' }).then((answer) => answer.text()));
  await eventually(() => waitingColumn(fx), ['Drafts 1']);
  const narrow = await widths();
  assert.ok(narrow[0]! < 150 && same(narrow, [narrow[0]!, working, you + waiting - narrow[0]!, landed]), JSON.stringify([narrow, [waiting, working, you, landed]]));
  // Its heading, its button and its group fit in.
  assert.deepEqual(await fx.page.locator('#col-waiting').evaluate((node) => [node.scrollWidth <= node.clientWidth, document.documentElement.scrollWidth <= window.innerWidth]), [true, true]);
  for (const button of [fx.page.locator('[data-group="waiting:drafts"]'), fx.page.locator('#queue-toggle')]) {
    await button.click();
    assert.ok(same(await widths(), [waiting, working, you, landed]), JSON.stringify(await widths()));
    await button.click();
    assert.ok(same(await widths(), narrow), JSON.stringify(await widths()));
  }
  // A search changes the address, and a moment later the browser asks for the tab's icon again. The reload
  // below would cut that request off, which counts as a failed one, so each search waits for its end.
  const searchFor = async (words: string): Promise<void> => {
    const icon = fx.page.waitForEvent('requestfinished', (request) => request.url() === `${fx.url}favicon.svg`);
    await fx.page.locator('#board-search').fill(words);
    await icon;
  };
  // A search that hides all of Needs you leaves it wide.
  await searchFor('a new idea');
  await eventually(async () => [(await keysIn(fx, '#list-you')).length, await fx.page.locator('#count-you').innerText()], [0, '0 of 3']);
  assert.ok((await widths())[2]! > you, JSON.stringify(await widths()));
  await searchFor('');
  // Nothing waits for the user: the other two share the room.
  for (const ticket of [JOBS.gate, JOBS.ready, JOBS.simplify]) {
    const { error: _stop, ...job } = (await fx.jobs.read(WS, ticket))!;
    await fx.jobs.write({ ...job, state: 'working' });
  }
  await fx.page.reload();
  await eventually(() => fx.page.locator('#col-you').evaluate((node) => node.classList.contains('empty')), true);
  const quiet = await widths();
  assert.ok(quiet[0]! < 150 && quiet[2]! < 200 && quiet[1]! > you - 60 && Math.abs(quiet[1]! - quiet[3]!) <= 1, JSON.stringify(quiet));

  // The bar: one row, the search right before the workspace.
  const [bar, search, choice] = await Promise.all(['.topbar', '#board-search', '#workspace-filter'].map(async (selector) => (await fx.page.locator(selector).boundingBox())!));
  assert.ok(bar!.height <= 49 && Math.abs(search!.y + search!.height / 2 - choice!.y - choice!.height / 2) <= 1 && choice!.x - search!.x - search!.width <= 12 && choice!.x > search!.x, JSON.stringify([bar, search, choice]));
  assert.deepEqual([await fx.page.locator('#board-search').getAttribute('placeholder'), await fx.page.getByRole('searchbox', { name: 'Search the board by key or title (/)' }).isVisible()], ['Search', true]);
  assert.deepEqual(await fx.page.locator('#workspace-filter option').allTextContents(), ['All workspaces', WS]);
  await fx.page.locator('#open-stats').click();
  await fx.page.locator('#stats').waitFor();
  assert.deepEqual([await fx.page.locator('#board-search').isVisible(), await fx.page.locator('#workspace-filter').isVisible()], [false, true]);
  assert.deepEqual(fx.problems, []);
});

browserTest('board: the ticket number of a folded queued row opens its plan by a click and by Enter, and Back leads to the row; a click and Enter on the row expand and fold it', async (fx) => {
  await fx.open('board');
  const row = card(fx, PLANNED.first);
  const link = row.getByRole('link', { name: PLANNED.first });
  const at = (): Promise<string | null> => fx.page.evaluate(() => document.activeElement?.getAttribute('data-key') ?? null);
  await row.waitFor();
  for (const open of [() => link.click(), () => link.press('Enter')]) {
    assert.equal(await row.getAttribute('aria-expanded'), 'false');
    await open();
    await fx.page.locator('#ticket').waitFor();
    assert.equal(hash(fx), `#${WS}/${PLANNED.first}/ticket`);
    await fx.page.goBack();
    await row.waitFor();
    await eventually(at, `${WS}/${PLANNED.first}`);
  }
  await fx.page.keyboard.press('Enter');
  assert.equal(await row.getAttribute('aria-expanded'), 'true');
  await fx.page.keyboard.press('Enter');
  assert.equal(await row.getAttribute('aria-expanded'), 'false');
  await row.locator('.title').click();
  assert.deepEqual([await row.getAttribute('aria-expanded'), await row.getByRole('button').allTextContents()], ['true', ['Start now…', 'Remove from queue…']]);
  await link.click();
  await fx.page.locator('#ticket').waitFor();
  assert.deepEqual(fx.problems, []);
});

browserTest('queue: Waiting\'s "Queue" opens the run queue with "2 of 2 running" and the next ticket; its stepper posts api/queue/limit and shows the new limit', async (fx) => {
  await fx.open();
  const toggle = fx.page.locator('#col-waiting .colhead #queue-toggle');
  await eventually(() => toggle.innerText(), 'Queue');
  assert.equal(await fx.page.locator('#qctl').isVisible(), false);
  await toggle.click();
  await fx.page.locator('#qctl').waitFor();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  // Two jobs run at the limit of 2; one fewer starts nothing, as the real queue would.
  assert.deepEqual([await fx.page.locator('#limVal').innerText(), await fx.page.locator('#qrunning').innerText()], ['2', `2 of 2 running · next: ${PLANNED.first}`]);
  const request = fx.posted('api/queue/limit');
  await fx.page.getByRole('button', { name: 'One job fewer' }).click();
  assert.deepEqual((await request).postDataJSON(), { max_running: 1 });
  await eventually(() => fx.page.locator('#limVal').innerText(), '1');
  await eventually(() => fx.page.locator('#qrunning').innerText(), `2 of 1 running · next: ${PLANNED.first}`);
  assert.equal(await toggle.innerText(), 'Queue');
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

// The pages' reads of these answered with the data of the page pictures (src/dashboard-fixtures.ts);
// while hold is set, they wait for it.
interface Reads { hold: Promise<void> | null }
async function fixtureData(fx: Fixture): Promise<Reads> {
  const reads: Reads = { hold: null };
  await fx.page.route(/\/api\/(goals|stats|digests|worklog|skills|checks)(\/|\?|$)/, async (route) => {
    await reads.hold;
    const url = new URL(route.request().url());
    const reply = fixtureReply(url.pathname.slice(url.pathname.indexOf('/api/')), url.searchParams);
    await (reply?.kind === 'json' ? route.fulfill({ json: reply.body }) : route.fulfill({ status: 404 })).catch(() => undefined); // the test ended with the read still open
  });
  return reads;
}
// The focused element: its id, a heading's words, else its tag.
const focus = (fx: Fixture): Promise<string> => fx.page.evaluate(() => {
  const node = document.activeElement;
  return node === null ? '' : node.id !== '' ? node.id : node.tagName === 'H2' ? `h2 ${node.textContent}` : node.tagName;
});
const HEADINGS: Readonly<Record<string, string>> = { stats: 'h2 Stats', digest: 'h2 Digest', worklog: 'h2 Worklog' };
// The pages of the menu Settings, with the heading that has the focus when each opens, and Workflow
// settings, which belongs to Workflows: its first crumb has it.
const SETTINGS_HEADINGS: Readonly<Record<string, string>> = {
  'settings/workspaces': 'set-workspaces-title', workflows: 'h2 Workflows', workflow: 'BUTTON', 'settings/skills': 'set-skills-title', 'settings/checks': 'set-checks-title', 'settings/digest': 'set-digest-title', 'settings/worklog': 'set-worklog-title',
};
// What shows that a page has its data. On Stats the first tile stands before any answer, and the second
// comes with the weeks.
const DRAWN: Readonly<Record<string, string>> = { stats: '#stats .gl-tiles .st-tile:nth-child(2) .st-tile-value', digest: '#digest .dg-waits', worklog: '#worklog .wl-cause' };
const menuItem = (fx: Fixture, part: string) => fx.page.locator('#settings-menu').getByRole('menuitem', { name: part });
async function openPart(fx: Fixture, part: string): Promise<void> {
  await fx.page.locator('#open-settings').click();
  await menuItem(fx, part).click();
}
// Whether the element is what a click at the middle of the selector's first match hits.
const onTop = (fx: Fixture, selector: string): Promise<boolean> => fx.page.locator(selector).first().evaluate((node) => {
  const { left, top, width, height } = node.getBoundingClientRect();
  return node.contains(document.elementFromPoint(left + width / 2, top + height / 2));
});
const topOf = (fx: Fixture, selector: string): Promise<number> => fx.page.locator(selector).first().evaluate((node) => Math.round(node.getBoundingClientRect().top));
const barEnd = (fx: Fixture): Promise<number> => fx.page.locator('#topbar').evaluate((node) => Math.round(node.getBoundingClientRect().bottom));

// Every kind of page by its address: the element that shows it, and the entry marked.
const EVERY_PAGE: ReadonlyArray<readonly [string, string, string]> = [
  ['board','#board', 'open-board'], ['stats', '#stats', 'open-stats'], ['digest', '#digest', 'open-digest'], ['worklog', '#worklog', 'open-worklog'],
  ['workflows', '#workflows', 'open-settings'], ['workflow', '#workflow', 'open-settings'], ['settings/workspaces', '#settings', 'open-settings'], ['settings/skills', '#settings', 'open-settings'], ['settings/checks', '#settings', 'open-settings'],['settings/digest', '#settings', 'open-settings'], ['settings/worklog', '#settings', 'open-settings'],
  ['new-ticket', '#new-ticket', 'open-new-ticket'],
  [`${WS}/${JOBS.ready}`, '#job', 'open-board'], [`${WS}/${JOBS.ready}/changes`, '#job', 'open-board'], [`${WS}/${JOBS.ready}/mr`, '#job', 'open-board'],
  [`${WS}/${PLANNED.unqueued}/ticket`, '#ticket', 'open-board'], [`archive/${WS}/${JOBS.pushed}/${encodeURIComponent('2026-11-01T10:00:00.000Z')}/mr`, '#archived-mr', 'open-board'],
];

browserTest('top bar: every page opened by its address, then by Back and Forward, has the same bar above it with its entry marked and nothing of the page under it; the pages of Settings have the focus on their heading, Stats, Digest and Worklog before their data arrive and after; #goals is Stats in the same entry of the history', async (fx) => {
  const reads = await fixtureData(fx);
  await fx.open('board');
  await fx.page.locator('#open-worklog').waitFor();
  await fx.page.evaluate(() => {
    Object.assign(window, { firstBar: document.getElementById('topbar') });
  });
  const check = async (index: number, how: string): Promise<void> => {
    const [address, page, entry] = EVERY_PAGE[index]!;
    const at = `#${address}, ${how}`;
    await fx.page.locator(page).waitFor();
    await eventually(async () => hash(fx), `#${address}`);
    assert.deepEqual(await fx.page.locator('#topbar [aria-current="page"]').evaluateAll((nodes) => nodes.map((node) => node.id)), [entry], at);
    assert.equal(await fx.page.evaluate(() => document.getElementById('topbar') === (window as unknown as { firstBar: Element }).firstBar), true, at);
    assert.deepEqual([await topOf(fx, page) === await barEnd(fx), await onTop(fx, `#${entry}`), await onTop(fx, '.topbar .brand')], [true, true, true], at);
    const heading = HEADINGS[address] ?? SETTINGS_HEADINGS[address];
    if (heading !== undefined) {
      await eventually(() => focus(fx), heading);
    }
  };
  for (const [index, [address]] of EVERY_PAGE.entries()) {
    const drawn = DRAWN[address];
    let release = (): void => undefined;
    if (drawn !== undefined) {
      reads.hold = new Promise((resolve) => (release = resolve));
    }
    await fx.open(address);
    await check(index, 'opened');
    if (drawn !== undefined) {
      release();
      reads.hold = null;
      await fx.page.locator(drawn).first().waitFor();
      await check(index, 'with its data');
    }
  }
  for (let index = EVERY_PAGE.length - 2; index >= 0; index -= 1) {
    await fx.page.goBack();
    await check(index, 'by Back');
  }
  for (let index = 1; index < EVERY_PAGE.length; index += 1) {
    await fx.page.goForward();
    await check(index, 'by Forward');
  }

  // The old address of Goals between two pages: Back and Forward go over one entry, which is Stats.
  await fx.open('digest');
  const stats = EVERY_PAGE.findIndex(([address]) => address === 'stats');
  const digest = EVERY_PAGE.findIndex(([address]) => address === 'digest');
  const before = await fx.page.evaluate(() => history.length);
  await fx.open('goals');
  await check(stats, 'for #goals');
  assert.equal(await fx.page.evaluate(() => history.length), before + 1);
  await fx.open('worklog');
  await fx.page.goBack();
  await check(stats, 'by Back to #goals');
  await fx.page.goBack();
  await check(digest, 'by Back over #goals');
  await fx.page.goForward();
  await check(stats, 'by Forward to #goals');

  // Loaded at the address, the browser goes to the element that it names; the heading keeps the focus.
  for (const address of Object.keys(HEADINGS)) {
    await fx.page.goto('about:blank');
    await fx.open(address);
    await fx.page.locator(DRAWN[address]!).first().waitFor();
    await eventually(() => focus(fx), HEADINGS[address]!);
  }

  // The daily worklog off: its address opens its page, and no entry is marked.
  await fx.page.unroute(/\/api\/(goals|stats|digests|worklog|skills|checks)(\/|\?|$)/);
  await fx.page.goto('about:blank');
  await fx.open('worklog');
  await fx.page.locator('#worklog').waitFor();
  assert.equal(await fx.page.locator('#open-worklog').isHidden(), true);
  assert.equal(await fx.page.locator('#topbar [aria-current]').count(), 0);
});

browserTest('top bar: each entry, New ticket and a card open their page; the four with a heading have the focus there again after New ticket, by Cancel, by Escape and by Back', async (fx) => {
  await fixtureData(fx);
  await fx.open('board');
  await fx.page.locator('#open-worklog').waitFor();
  for (const [name, heading] of [['board', 'board-title'], ...Object.entries(HEADINGS)] as const) {
    await fx.page.locator(`#open-${name}`).click();
    await eventually(async () => hash(fx), `#${name}`);
    await eventually(() => focus(fx), heading);
    for (const leave of [
      () => fx.page.locator('#nt-cancel').click(),
      async () => { await fx.page.locator('#ticket-title').press('Escape'); await fx.page.keyboard.press('Escape'); },
      () => fx.page.goBack(),
    ]) {
      await fx.page.locator('#open-new-ticket').click();
      await eventually(() => focus(fx), 'ticket-title');
      await leave();
      await eventually(async () => [hash(fx), await focus(fx)], [`#${name}`, heading]);
    }
  }
  await fx.page.locator('#open-board').click();
  await card(fx, JOBS.ready).locator('.title').click();
  await fx.page.locator('#job').waitFor();
  assert.equal(hash(fx), `#${WS}/${JOBS.ready}`);
  await fx.page.locator('#open-board').click();
  await fx.page.locator('[data-group="waiting:unqueued"]').click();
  await card(fx, PLANNED.unqueued).locator('.title').click();
  await fx.page.locator('#ticket').waitFor();
  assert.equal(hash(fx), `#${WS}/${PLANNED.unqueued}/ticket`);
  assert.deepEqual(fx.problems, []);
});

browserTest('top bar: the skip link is the first tab stop, in sight while it has the focus, and leads to the page\'s heading or its first crumb without a new address or entry; Enter on it and on an entry leaves the marked entry of the Stream alone', async (fx) => {
  await fixtureData(fx);
  await fx.open('board');
  await card(fx, JOBS.ready).waitFor();
  const inSight = (): Promise<boolean> => fx.page.locator('#skip').evaluate((node) => node.getBoundingClientRect().top >= 0);
  assert.equal(await inSight(), false);
  await fx.page.keyboard.press('Tab');
  await eventually(() => focus(fx), 'skip');
  assert.equal(await inSight(), true);
  await fx.page.keyboard.press('Tab');
  assert.equal(await focus(fx), 'open-board');
  for (const [address, page] of EVERY_PAGE) {
    await fx.open(address);
    await fx.page.locator(page).waitFor();
    const entries = await fx.page.evaluate(() => history.length);
    await fx.page.locator('#skip').focus();
    await fx.page.keyboard.press('Enter');
    const start = await fx.page.evaluate((selector) => {
      const node = document.activeElement!;
      return [document.querySelector(selector)!.contains(node), node.tagName === 'H2' || node.matches('.crumbs .back')];
    }, page);
    assert.deepEqual([start, hash(fx), await fx.page.evaluate(() => history.length)], [[true, true], `#${address}`, entries], address);
  }

  // The Stream's marked entry opens with Enter, but not from the bar or the skip link.
  await fx.open(`${WS}/${JOBS.working}`);
  await fx.page.locator('#stream li.e').first().waitFor();
  await fx.page.locator('#streamwrap').focus();
  await fx.page.keyboard.press('j');
  const stream = (): Promise<string> => fx.page.locator('#stream').evaluate((node) => node.innerHTML);
  assert.equal(await fx.page.locator('#stream li.e.sel').count(), 1);
  const before = await stream();
  await fx.page.locator('#skip').focus();
  await fx.page.keyboard.press('Enter');
  assert.equal(await fx.page.evaluate(() => document.activeElement?.matches('#jhead .crumbs .back')), true);
  assert.equal(await stream(), before);
  await fx.page.locator('#open-stats').focus();
  await fx.page.keyboard.press('Enter');
  await fx.page.locator('#stats').waitFor();
  assert.deepEqual([hash(fx), await stream()], ['#stats', before]);
  assert.deepEqual(fx.problems.filter((problem) => !problem.includes('archived-mr') && !problem.includes('404')), []);
});

browserTest('top bar: the keys of the Board, the Stream and Changes leave a focused entry, the button Settings and the skip link alone, and work again from the page; Escape leads to the Board from there too', async (fx) => {
  const pages: ReadonlyArray<readonly [string, string, readonly string[]]> = [
    ['board', '#cols .card', ['j', 'k', '/']],
    [`${WS}/${JOBS.working}`, '#stream li.e', ['c', 'm', 'j', 'k', 'G']],
    [`${WS}/${JOBS.ready}/changes`, '#tlist .trow.sel', ['m', 's', 'n', 'p', '/', 'F7', 'ArrowRight', 'ArrowLeft']],
  ];
  const marked = (): Promise<string[]> => fx.page.locator('#stream li.e.sel, #tlist .trow.sel').allTextContents();
  for (const [address, drawn, keys] of pages) {
    await fx.open(address);
    await fx.page.locator(drawn).first().waitFor();
    const before = await marked();
    for (const id of ['open-stats', 'open-settings', 'skip']) {
      await fx.page.locator(`#${id}`).focus();
      for (const key of keys) {
        await fx.page.keyboard.press(key);
        assert.deepEqual([await focus(fx), hash(fx), await marked()], [id, `#${address}`, before], `${key} on ${id} at #${address}`);
      }
    }
  }
  // The same key from the page itself.
  await fx.page.locator('#tlist .trow.sel').focus();
  await fx.page.keyboard.press('s');
  await eventually(async () => hash(fx), `#${WS}/${JOBS.ready}`);
  await fx.page.locator('#open-stats').focus();
  await fx.page.keyboard.press('Escape');
  await eventually(async () => hash(fx), '#board');
});

browserTest('top bar: Ctrl+S on an entry, an item of the menu Settings, a select or the skip link saves nothing of a plan or a merge request with unsaved changes; from the page itself it saves once', async (fx) => {
  const pages = [
    { address: `${WS}/${PLANNED.unqueued}/ticket`, edit: async () => fx.page.locator('#ticket').getByRole('tab', { name: 'Edit' }).click(), text: '#tkText', saves: () => fx.setup.calls.map((call) => call.method), saved: 'saveTask' },
    { address: `${WS}/${JOBS.ready}/mr`, edit: async () => undefined, text: '#mrBody', saves: () => fx.actions.calls.map((call) => call.method), saved: 'saveMr' },
  ];
  for (const { address, edit, text, saves, saved } of pages) {
    await fx.page.setViewportSize({ width: 1280, height: 800 });
    await fx.open(address);
    await edit();
    const box = fx.page.locator(text);
    await eventually(async () => (await box.inputValue()) !== '', true);
    await box.focus();
    await fx.page.keyboard.press('Control+End');
    await fx.page.keyboard.type('\nOne more line.');
    const typed = await box.inputValue();
    const press = async (where: string): Promise<void> => {
      await fx.page.keyboard.press('Control+s');
      // Long enough for a save to reach the fixture.
      await fx.page.waitForTimeout(150);
      assert.deepEqual([saves(), hash(fx), await box.inputValue()], [[], `#${address}`, typed], `${where} at #${address}`);
    };
    for (const id of ['open-stats', 'open-settings', 'skip']) {
      await fx.page.locator(`#${id}`).focus();
      await press(id);
    }
    await fx.page.locator('#open-settings').click();
    assert.equal(await fx.page.evaluate(() => document.activeElement?.getAttribute('data-page')), 'settings/workspaces');
    await press('an item of the menu');
    await fx.page.keyboard.press('Escape');
    await fx.page.setViewportSize({ width: 1000, height: 800 });
    await fx.page.locator('#page-select').focus();
    await press('page-select');
    await box.focus();
    await fx.page.keyboard.press('Control+s');
    await eventually(async () => saves(), [saved]);
  }
});

browserTest('top bar: a new ticket\'s card that arrives while a select or the skip link has the focus is marked and leaves the focus there; else the card takes it', async (fx) => {
  await fx.page.setViewportSize({ width: 1000, height: 800 });
  // The answer to Create comes before the tickets event that brings the card.
  await fx.page.route((url) => url.pathname.endsWith('/api/tickets'), async (route) => {
    const { ticket } = route.request().postDataJSON() as { ticket: string };
    await route.fulfill({ json: { ok: true, result: { workspace: WS, ticket, path: `.software-factory/${ticket}.md`, base: 'main' } } });
  });
  await fx.open('board');
  for (const [index, id] of ['page-select', 'workspace-filter', 'skip', null].entries()) {
    const ticket = `SF-${20 + index}`;
    await fx.page.locator('#open-new-ticket').click();
    await fx.page.locator('#ticket-key').fill(ticket);
    await fx.page.locator('#ticket-title').fill('A late card');
    await fx.page.locator('#ticket-request').fill('Words');
    await fx.page.locator('#ticket-create').click();
    await fx.page.locator('#cols').waitFor();
    if (id !== null) {
      await fx.page.locator(`#${id}`).focus();
    }
    assert.equal(await card(fx, ticket).count(), 0);
    fx.setup.tasks.set(ticket, { ...fx.setup.tasks.get(PLANNED.unqueued)!, title: 'A late card' });
    // Any change of the queue sends the tickets again.
    await fx.page.evaluate((max) => fetch('api/queue/limit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ max_running: max }) }), 3 + index);
    await card(fx, ticket).waitFor();
    assert.equal(await card(fx, ticket).evaluate((node) => node.classList.contains('hl')), true);
    const at = (): Promise<string | null> => fx.page.evaluate(() => document.activeElement?.getAttribute('data-key') ?? document.activeElement?.id ?? null);
    assert.equal(await at(), id ?? `${WS}/${ticket}`);
  }
});

browserTest('top bar: Changes that arrive while the menu Settings is open, or after the user went to the skip link, leave the focus there; else its selected row takes it', async (fx) => {
  let hold: Promise<void> | null = null;
  await fx.page.route(/\/api\/jobs\/[^?]*\/changes(\?|$)/, async (route) => {
    await hold;
    await route.continue().catch(() => undefined); // the test ended with the read still open
  });
  const rowHasFocus = (): Promise<boolean> => fx.page.evaluate(() => document.activeElement?.matches('#tlist .trow.sel') === true);
  for (const at of ['menu', 'skip', 'page'] as const) {
    await fx.page.goto('about:blank');
    let release = (): void => undefined;
    hold = new Promise((resolve) => (release = resolve));
    await fx.open(`${WS}/${JOBS.ready}/changes`);
    await fx.page.locator('#scrChanges', { hasText: 'Loading…' }).waitFor();
    if (at === 'menu') {
      await fx.page.locator('#open-settings').click();
    } else if (at === 'skip') {
      await fx.page.locator('#skip').focus();
    }
    release();
    await fx.page.locator('#tlist .trow.sel').waitFor();
    await fx.page.locator('#dbody').getByText('README.md').or(fx.page.locator('#dbody > *')).first().waitFor();
    if (at === 'page') {
      await eventually(rowHasFocus, true);
    } else {
      assert.deepEqual([await fx.page.locator('#settings-menu').isVisible(), await fx.page.evaluate(() => document.activeElement?.getAttribute('data-page') ?? document.activeElement?.id)],
        at === 'menu' ? [true, 'settings/workspaces'] : [false, 'skip']);
    }
  }
});

browserTest('top bar: the button New ticket looks different while its page is open, in light and in dark', async (fx) => {
  const look = (): Promise<string[]> => fx.page.locator('#open-new-ticket').evaluate((node) => {
    const { backgroundColor, color, boxShadow } = getComputedStyle(node);
    return [backgroundColor, color, boxShadow];
  });
  for (const colorScheme of ['light', 'dark'] as const) {
    await fx.page.emulateMedia({ colorScheme });
    await fx.open('board');
    await fx.page.locator('#cols').waitFor();
    const elsewhere = await look();
    await fx.open('new-ticket');
    await fx.page.locator('#new-ticket').waitFor();
    const here = await look();
    assert.deepEqual(here.map((value, index) => value !== elsewhere[index]), [true, true, true], `${colorScheme}: ${here.join(' ')}`);
  }
});

browserTest('top bar: a click with Ctrl and one with the middle button on an entry and on an item of the menu open a tab: the page and the open menu stay, and a begun New ticket asks nothing', async (fx) => {
  await fx.open(`board?ws=${WS}&q=greeting`);
  await eventually(() => fx.page.locator('#open-board').getAttribute('href'), `#board?ws=${WS}&q=greeting`);
  await fx.page.locator('#open-new-ticket').click();
  await fx.page.locator('#ticket-title').fill('Half a thought');
  const menu = fx.page.locator('#settings-menu');
  for (const [target, opened] of [['#settings-menu [data-page="settings/skills"]', '#settings/skills'], ['#open-board', `#board?ws=${WS}&q=greeting`]] as const) {
    for (const how of [{ modifiers: ['Control' as const] }, { button: 'middle' as const }]) {
      if (await menu.isHidden()) {
        await fx.page.locator('#open-settings').click();
      }
      const tab = fx.page.context().waitForEvent('page');
      await fx.page.locator(target).click(how);
      const other = await tab;
      await eventually(async () => new URL(other.url()).hash, opened);
      await other.close();
      assert.deepEqual([hash(fx), await fx.page.locator('#nt-discard').isHidden(), await menu.isVisible()], ['#new-ticket', true, target !== '#open-board'], `${target} ${JSON.stringify(how)}`);
    }
  }
});

browserTest('top bar: a begun New ticket asks before the bar, the menu Settings or the page select leaves it; while it asks, and while the confirmation of a ticket\'s action is open above the Board or a plan, the bar and the skip link take no click and no key', async (fx) => {
  await fx.open('board');
  await card(fx, PLANNED.first).waitFor();
  // A click where the entry stands, whatever lies there, and a key on it.
  const deaf = async (at: string, stays: string): Promise<void> => {
    const was = [hash(fx), await focus(fx)];
    for (const id of ['open-stats', 'open-settings', 'open-new-ticket']) {
      const box = (await fx.page.locator(`#${id}`).boundingBox())!;
      await fx.page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    }
    for (const id of ['open-stats', 'open-settings', 'skip']) {
      await fx.page.evaluate((name) => document.getElementById(name)!.focus(), id);
      assert.notEqual(await focus(fx), id, at);
    }
    for (let step = 0; step < 12; step += 1) {
      await fx.page.keyboard.press('Shift+Tab');
      assert.equal(await fx.page.evaluate(() => document.activeElement?.closest('#topbar, #skip, #new-ticket') === null), true, at);
    }
    assert.deepEqual([hash(fx), await fx.page.locator(stays).isVisible(), await fx.page.locator('#settings-menu').isHidden()], [was[0], true, true], at);
  };
  const question = fx.page.locator('#nt-discard');
  for (const [choose, back, to] of [
    [() => fx.page.locator('#open-stats').click(), 'open-stats', '#stats'],
    [() => openPart(fx, 'Workspaces'), 'open-settings', '#settings/workspaces'],
    [() => fx.page.locator('#page-select').selectOption('digest'), 'page-select', '#digest'],
  ] as const) {
    await fx.page.setViewportSize({ width: back === 'page-select' ? 360 : 1280, height: 800 });
    await fx.page.locator('#open-new-ticket').click();
    await fx.page.locator('#ticket-title').fill('Half a thought');
    await choose();
    await question.waitFor();
    if (back !== 'page-select') {
      await deaf(`the question from ${back}`, '#nt-discard');
    }
    assert.deepEqual([await fx.page.locator('#open-new-ticket').getAttribute('aria-current'), await fx.page.locator('#page-select').inputValue()], ['page', '']);
    await fx.page.locator('#nt-keep').click();
    assert.deepEqual([await question.isHidden(), hash(fx), await focus(fx), await fx.page.locator('#ticket-title').inputValue()], [true, '#new-ticket', back, 'Half a thought']);
    await choose();
    await fx.page.locator('#nt-discard-ok').click();
    await eventually(async () => hash(fx), to);
  }

  // The confirmation, with a card of the Board scrolled under the bar.
  await fx.page.setViewportSize({ width: 1280, height: 300 });
  const confirm = fx.page.locator('#ticket-confirm');
  await fx.page.locator('#open-board').click({ timeout: 5000 }).catch(() => fx.open('board'));
  await card(fx, PLANNED.first).locator('.title').click();
  await card(fx, PLANNED.first).getByRole('button', { name: 'Remove from queue…' }).click();
  await confirm.waitFor();
  await fx.page.evaluate(() => {
    const under = document.querySelector('#list-you .card')!;
    window.scrollTo(0, window.scrollY + under.getBoundingClientRect().top + 10);
  });
  await deaf('the confirmation above the Board', '#ticket-confirm');
  // The search in the bar takes no focus and no text, also not by its key.
  await fx.page.evaluate(() => document.getElementById('board-search')!.focus());
  await fx.page.keyboard.press('/');
  await fx.page.keyboard.type('x');
  assert.deepEqual([await focus(fx) === 'board-search', await fx.page.locator('#board-search').inputValue()], [false, '']);
  await fx.page.locator('#ticket-cancel').click();
  await fx.page.locator('#open-stats').click();
  await eventually(async () => hash(fx), '#stats');

  await fx.page.setViewportSize({ width: 1280, height: 800 });
  await fx.open(`${WS}/${PLANNED.unqueued}/ticket`);
  await fx.page.locator('#ticket').getByRole('button', { name: 'Start now…' }).click();
  await confirm.waitFor();
  await deaf('the confirmation above a plan', '#ticket-confirm');
  await fx.page.locator('#ticket-cancel').click();
  await fx.page.locator('#open-settings').click();
  await menuItem(fx, 'Skills').click();
  await eventually(async () => hash(fx), '#settings/skills');
  assert.deepEqual(fx.queue.calls, []);
});

browserTest('top bar: the menu Settings by mouse and by keys, its lines, and the panel about the factory\'s health: one of them is open, and one Escape closes it with the focus on its button; the minute\'s redraw leaves the menu, a select and the focus alone', async (fx) => {
  await fixtureData(fx);
  await fx.page.clock.install();
  await fx.open('board');
  await fx.page.locator('#open-worklog').waitFor();
  assert.deepEqual(await fx.page.locator('.topbar .tabs > a:visible, .topbar .tabs button').allTextContents().then((texts) => texts.map((text) => text.replace(/\s+/g, ' ').trim())),
    ['Board 3', 'Stats', 'Digest', 'Worklog (5)', 'Settings ▾']);
  const button = fx.page.locator('#open-settings');
  const menu = fx.page.locator('#settings-menu');
  await button.click();
  await menu.waitFor();
  assert.equal(await button.getAttribute('aria-expanded'), 'true');
  await eventually(() => menu.locator('[role="menuitem"]').evaluateAll((items) => items.map((item) => [...item.children].map((child) => child.textContent))),
    [['Workspaces', '1 workspace'], ['Workflows', 'In 1 workspace'], ['Skills', '2 in use'], ['Checks', '3 kinds'],['Digest settings', '08:00'], ['Worklog settings', 'On, 8h a day']]);
  const at = (): Promise<string | null> => fx.page.evaluate(() => document.activeElement?.getAttribute('data-page') ?? document.activeElement?.id ?? null);
  assert.equal(await at(), 'settings/workspaces');
  // The minute's redraw.
  await fx.page.keyboard.press('ArrowDown');
  await fx.page.clock.runFor(61_000);
  assert.deepEqual([await menu.isVisible(), await at()], [true, 'workflows']);
  // The Board's own key for its search does not reach out of the open menu.
  await fx.page.keyboard.press('/');
  assert.deepEqual([await menu.isVisible(), await at()], [true, 'workflows']);
  // A click outside closes it, and so does another click on its button; no focus moves back.
  await fx.page.locator('#board-search').click();
  assert.deepEqual([await menu.isHidden(), await at()], [true, 'board-search']);
  await button.click();
  await button.click();
  assert.deepEqual([await menu.isHidden(), await at()], [true, 'open-settings']);
  // Space and Enter open it on its first item, Up on its last; Tab goes on to what stands after it.
  for (const [key, first] of [[' ', 'settings/workspaces'], ['Enter', 'settings/workspaces'], ['ArrowDown', 'settings/workspaces'], ['ArrowUp', 'settings/worklog']] as const) {
    await button.focus();
    await fx.page.keyboard.press(key);
    assert.deepEqual([await menu.isVisible(), await at()], [true, first], key);
    await fx.page.keyboard.press('Escape');
    assert.deepEqual([await menu.isHidden(), await at(), hash(fx)], [true, 'open-settings', '#board'], key);
  }
  await fx.page.keyboard.press('ArrowDown');
  await fx.page.keyboard.press('Tab');
  assert.deepEqual([await menu.isHidden(), await at()], [true, 'health-light']);

  // The panel about the health and the menu.
  const health = fx.page.locator('#health-panel');
  await fx.page.keyboard.press('Enter');
  await health.waitFor();
  await button.focus();
  await fx.page.keyboard.press('ArrowDown');
  assert.deepEqual([await menu.isVisible(), await health.isHidden()], [true, true]);
  await fx.page.locator('#health-light').focus();
  await fx.page.keyboard.press('Enter');
  assert.deepEqual([await menu.isHidden(), await health.isVisible()], [true, true]);
  await fx.page.keyboard.press('Escape');
  assert.deepEqual([await health.isHidden(), await at(), hash(fx)], [true, 'health-light', '#board']);

  // Enter follows the item, and so does Space; the focus is on the page's heading.
  for (const [key, down, to, heading] of [['Enter', 2, '#settings/skills', 'set-skills-title'], ['Enter', 3, '#settings/checks', 'set-checks-title'], [' ', 4, '#settings/digest', 'set-digest-title']] as const) {
    await button.focus();
    await fx.page.keyboard.press('ArrowDown');
    for (let step = 0; step < down; step += 1) {
      await fx.page.keyboard.press('ArrowDown');
    }
    await fx.page.keyboard.press(key);
    await eventually(async () => [hash(fx), await at(), await menu.isHidden()], [to, heading, true]);
  }
  // Scrolled down in the open page, a click on its entry leads back to its start.
  await fx.page.setViewportSize({ width: 1280, height: 300 });
  const top = (): Promise<boolean> => fx.page.locator('#settings-scroll').evaluate((node) => node.scrollTop === 0);
  assert.equal(await top(), true);
  await fx.page.locator('#settings-scroll').hover();
  await fx.page.mouse.wheel(0, 5000);
  await eventually(top, false);
  await openPart(fx, 'Digest settings');
  await eventually(top, true);
  assert.equal(hash(fx), '#settings/digest');

  // The selects keep their options and the focus over a minute's redraw.
  await fx.page.setViewportSize({ width: 1000, height: 800 });
  await fx.open('board');
  for (const id of ['page-select', 'workspace-filter']) {
    await fx.page.locator(`#${id}`).focus();
    const kept = await fx.page.locator(`#${id} option`).elementHandles();
    await fx.page.clock.runFor(61_000);
    assert.equal(await focus(fx), id);
    for (const option of kept) {
      assert.equal(await option.evaluate((node) => node.isConnected), true, id);
    }
  }
});

for (const width of [1280, 360] as const) {
  browserTest(`top bar: at ${width} px it stays in sight over the week panel of Stats and a SKILL.md open in its row on Skills, which redraws leave as it was read; another page, chosen in it or reached by Back, closes them, and Stats opens on its heading`, async (fx) => {
    await fixtureData(fx);
    await fx.page.route(/\/api\/skills\/fixture-skill$/, (route) => route.fulfill({ json: { name: 'fixture-skill', text: `# Fixture skill\n\nWhat the fixture skill says.\n${`${'x'.repeat(200)}\n`.repeat(200)}`, truncated: false } }));
    await fx.page.setViewportSize({ width, height: 800 });
    await fx.open('digest');
    const choose = (address: string, item: string): Promise<unknown> => (width < 1100 ? fx.page.locator('#page-select').selectOption(address)
      : address.startsWith('settings/') ? openPart(fx, item) : fx.page.locator(`#open-${address}`).click());
    const week = fx.page.locator('.gl-panel');
    const openWeek = async (): Promise<void> => {
      // Both parts, so that no answer moves what is clicked.
      await fx.page.locator(DRAWN.stats!).waitFor();
      await fx.page.locator('#stats .st-jobtable').waitFor();
      if (await fx.page.locator('.st-numbers').getAttribute('open') === null) {
        await fx.page.locator('.st-numbers > summary').click();
      }
      await fx.page.locator('[data-st^="week-"]').first().click();
      await week.waitFor();
      assert.deepEqual([await topOf(fx, '.gl-panel') === await barEnd(fx), await onTop(fx, '#open-new-ticket'), await onTop(fx, '.topbar .brand img')], [true, true, true]);
    };
    const onHeading = async (): Promise<void> => {
      await fx.page.locator('#stats').waitFor();
      await eventually(() => focus(fx), HEADINGS.stats!);
      // Measured in one step, because the page is drawn anew when its data arrive; then once more after that.
      const shown = (): Promise<[number, boolean]> => fx.page.evaluate(() => {
        const { top } = document.querySelector('#stats .st-title')!.getBoundingClientRect();
        return [document.querySelectorAll('.gl-panel').length, top >= document.getElementById('topbar')!.getBoundingClientRect().bottom && top < 400];
      });
      assert.deepEqual(await shown(), [0, true]);
      await fx.page.locator(DRAWN.stats!).waitFor();
      await fx.page.locator('#stats .st-jobtable').waitFor();
      assert.deepEqual([await shown(), await focus(fx)], [[0, true], HEADINGS.stats!]);
    };
    await fx.open('stats');
    await openWeek();
    await choose('digest', '');
    await fx.page.locator('#digest').waitFor();
    await fx.page.goBack();
    await onHeading();
    await openWeek();
    await fx.page.goBack();
    await eventually(async () => hash(fx), '#digest');
    await fx.page.goForward();
    await onHeading();

    const text = fx.page.locator('.sk-read');
    const openText = async (): Promise<void> => {
      await fx.page.locator('[data-sk-open="fixture-skill"]').click();
      // The row is drawn anew when its text arrives.
      await text.getByText('What the fixture skill says.').waitFor();
      // Right under the skill and as wide as the table, in a page that fits; the bar is over all of it.
      const measured = await fx.page.evaluate(() => {
        const [row, table, box] = ['.sk-read', '.sk-table', '.sk-text'].map((selector) => document.querySelector(selector)!);
        const { left, right } = table!.getBoundingClientRect();
        const cell = row!.querySelector('td')!.getBoundingClientRect();
        const skill = document.querySelector('[data-sk-row="fixture-skill"]')!;
        return {
          under: row!.previousElementSibling === skill && Math.abs(row!.getBoundingClientRect().top - skill.getBoundingClientRect().bottom) <= 1,
          across: Math.abs(cell.left - left) <= 1 && Math.abs(cell.right - right) <= 1, scrolls: box!.scrollHeight > box!.clientHeight,
          sideways: [document.documentElement, ...document.querySelectorAll('#settings, #settings-scroll, #set-skills, #set-skills-body, .sk-box, .sk-table, .sk-text')].filter((node) => node.scrollWidth > node.clientWidth + 1).map((node) => node.id || node.className),
        };
      });
      assert.deepEqual(measured, { under: true, across: true, scrolls: true, sideways: [] });
      assert.deepEqual([await focus(fx), await onTop(fx, '#open-new-ticket'), await topOf(fx, '#settings') === await barEnd(fx)], ['BUTTON', true, true]);
    };
    // The text's scroll, the help and which control has the focus.
    const reading = (): Promise<unknown[]> => fx.page.evaluate(() => [
      document.querySelector('.sk-text')!.scrollTop, document.querySelector<HTMLDetailsElement>('.sk-help')!.open, (document.activeElement as HTMLElement).dataset.sk, document.getElementById('settings-scroll')!.scrollTop,
    ]);
    const redrawn = async (redraw: () => Promise<void>): Promise<void> => {
      const old = (await fx.page.locator('.sk-text').elementHandle())!;
      await redraw();
      await eventually(() => old.evaluate((node) => node.isConnected), false);
      await fx.page.locator('.sk-text').waitFor();
    };
    await fx.open('settings/workspaces');
    await choose('settings/skills', 'Skills');
    await openText();
    await fx.page.locator('.sk-help > summary').click();
    await fx.page.locator('.sk-text').focus();
    // The keys scroll the text. The scroll glides, so what is compared is the text's end.
    await fx.page.keyboard.press('End');
    await eventually(() => fx.page.locator('.sk-text').evaluate((node) => node.scrollTop > 0 && node.scrollTop + node.clientHeight >= node.scrollHeight - 1), true);
    const kept = await reading();
    assert.deepEqual(kept.slice(1, 3), [true, 'text']);
    // The server sends the workspaces and the tickets again.
    await redrawn(async () => fx.dashboard.refreshSetup());
    assert.deepEqual(await reading(), kept);
    // A Refresh by the page's own button leaves the focus on it.
    await redrawn(() => fx.page.locator('#skills-refresh').evaluate((node: HTMLElement) => node.click()));
    assert.deepEqual(await reading(), kept);
    await fx.page.keyboard.press('Escape');
    assert.deepEqual([await text.count(), await fx.page.evaluate(() => (document.activeElement as HTMLElement).dataset.skOpen)], [0, 'fixture-skill']);
    await openText();
    await choose('settings/digest', 'Digest settings');
    assert.deepEqual([await text.count(), hash(fx)], [0, '#settings/digest']);
    await fx.page.goBack();
    await openText();
    await fx.page.goBack();
    await eventually(async () => [await text.count(), hash(fx)], [0, '#settings/workspaces']);
    assert.deepEqual(fx.problems, []);
  });
}

browserTest('Worklog: at 360 px the table of a day scrolls sideways in its own box to its last column, and the page around it does not', async (fx) => {
  await fixtureData(fx);
  await fx.page.setViewportSize({ width: 360, height: 800 });
  await fx.open('worklog');
  // The day that waits for approval; the others failed and have no table.
  await fx.page.locator('#worklog [data-wl="day:2026-12-09"]').click();
  await fx.page.locator('#worklog .wl-table').waitFor();
  const measured = await fx.page.evaluate(() => {
    const table = document.querySelector('#worklog .wl-table')!;
    const box = table.parentElement!;
    const wide = box.scrollWidth > box.clientWidth;
    box.scrollLeft = box.scrollWidth;
    const inside = Math.round(table.getBoundingClientRect().right) <= Math.round(box.getBoundingClientRect().right);
    const around: Element[] = [];
    for (let node = box.parentElement; node !== null; node = node.parentElement) {
      around.push(node);
    }
    return { wide, scrolled: box.scrollLeft > 0, inside, sideways: around.filter((node) => node.scrollWidth > node.clientWidth + 1).map((node) => node.id || node.className || node.tagName) };
  });
  assert.deepEqual(measured, { wide: true, scrolled: true, inside: true, sideways: [] });
});

browserTest('top bar: the menu Settings and the panel about the factory\'s health lie over a page and over the picture of a plan, which begins 8 px under the bar', async (fx) => {
  const tickets = fx.setup.tickets.bind(fx.setup);
  fx.setup.tickets = async () => (await tickets()).map((row) => ({ ...row, attachments: [{ name: '1.png' }] as never[] }));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  await fx.page.route(/\/attachments\/1\.png/, (route) => route.fulfill({ contentType: 'image/png', body: png }));
  await fx.page.setViewportSize({ width: 1280, height: 800 });
  const overAll = async (at: string): Promise<void> => {
    await fx.page.locator('#open-settings').click();
    for (const part of ['settings/workspaces', 'settings/worklog']) {
      assert.equal(await onTop(fx, `#settings-menu [data-page="${part}"]`), true, `${at}: ${part}`);
    }
    await fx.page.locator('#health-light').click();
    assert.equal(await onTop(fx, '#health-panel'), true, `${at}: the health`);
    await fx.page.locator('#health-light').click();
  };
  await fx.open(`${WS}/${JOBS.working}`);
  await fx.page.locator('#stream li.e').first().waitFor();
  await overAll('a job');
  await fx.open(`${WS}/${PLANNED.unqueued}/ticket`);
  await fx.page.locator('#ticket [data-tkimg="view"]').click();
  await fx.page.locator('.tk-viewer').waitFor();
  const viewer = (await fx.page.locator('.tk-viewer').boundingBox())!;
  assert.deepEqual([Math.round(viewer.x), Math.round(viewer.y) - await barEnd(fx), Math.round(viewer.x + viewer.width), Math.round(viewer.y + viewer.height)], [64, 8, 1216, 760]);
  await overAll('the picture');
  await fx.page.locator('#open-stats').click();
  await eventually(async () => hash(fx), '#stats');
});

browserTest('top bar: each entry of the menu Settings opens its page with the focus on the heading, and the bar\'s Board leads back, on the Board\'s heading; its badge has the count of Needs you', async (fx) => {
  await fx.open();
  await card(fx, JOBS.working).waitFor();
  for (const [name, address, page] of [
    ['Workspaces', 'settings/workspaces', '#set-workspaces'], ['Workflows', 'workflows', '#workflows'], ['Skills', 'settings/skills', '#set-skills'], ['Checks', 'settings/checks', '#set-checks'],['Digest settings', 'settings/digest', '#set-digest'], ['Worklog settings', 'settings/worklog', '#set-worklog'],
  ] as const) {
    await openPart(fx, name);
    await fx.page.locator(page).waitFor();
    await eventually(async () => [hash(fx), await focus(fx)], [`#${address}`, SETTINGS_HEADINGS[address]!]);
    assert.deepEqual([await fx.page.locator(`${page} h2`).first().innerText(), await fx.page.locator('#open-settings').getAttribute('aria-current'), await fx.page.locator('#drawer').isHidden(), await fx.page.title()], [name, 'page', true, `(3) ${name} · Software Factory`]);
    assert.equal(await fx.page.locator(`${page} [data-back]`).count(), 0);
    await fx.page.locator('#open-board').click();
    await fx.page.locator('#cols').waitFor();
    assert.deepEqual([hash(fx), await fx.page.locator('#settings').isHidden(), await fx.page.locator('#workflows').isHidden(), await focus(fx)], ['#board', true, true, 'board-title']);
  }
  assert.deepEqual([await fx.page.locator('#open-board').getAttribute('aria-current'), await fx.page.locator('#board-count').innerText(), await fx.page.locator('#count-you').innerText(), await fx.page.title()], ['page', '3', '3', '(3) Board · Software Factory']);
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
  assert.deepEqual(fx.problems, []);
});

browserTest('New ticket: with several workflows and a planner the whole form, its buttons and What happens next stand in a window of 1280 × 900; the link under the steps opens the workflow, asks when there is a draft, and a click for a new tab does not', async (fx) => {
  const choice = (id: string, description: string, problem: string | null = null) => ({ id, description, code: true, default: id === 'classic', problem });
  const ticket_workflows = [
    choice('classic', 'Implement, Review round, Prepare merge request'), choice('symphony', 'Writes a symphony.'),
    choice('read-guide', 'Reads the guide.', 'This workflow names a skill that is not installed.'), choice('quick-check', 'Checks quickly.'),
  ];
  await fx.page.setViewportSize({ width: 1280, height: 900 });
  await fx.open('board');
  await fx.page.locator('#cols').waitFor();
  const view = await fx.page.evaluate(async (path) => await (await fetch(path)).json() as Record<string, unknown>, `api/workflows?workspace=${WS}`);
  await fx.page.route('**/api/workflows?*', (route) => route.fulfill({ json: { ...view, ticket_workflows } }));
  await fx.page.locator('#open-new-ticket').click();
  const link = fx.page.locator('#nt-flow-link');
  await eventually(() => link.innerText(), `Classic in ${WS}`);
  for (const planner of ['chatgpt', 'claude']) {
    await fx.page.locator(`#owner-${planner}`).check();
    // Nothing is cut off: neither part scrolls, and both end above the window's lower edge.
    assert.deepEqual(await fx.page.evaluate(() => ['.nt-fields', '.nt-next', '.nt-foot'].map((selector) => {
      const node = document.querySelector(selector)!;
      const { top, bottom } = node.getBoundingClientRect();
      return node.scrollHeight <= node.clientHeight && top > 0 && bottom <= window.innerHeight;
    })), [true, true, true], planner);
    for (const part of ['#ticket-workflows', '#ticket-workflow-about', '#ticket-title', '#ticket-request', '#ticket-drop', `#owner-${planner}-line`, '#ticket-plan', '#ticket-create', '#ticket-actions-hint', '#nt-flow']) {
      assert.equal(await onTop(fx, part), true, `${planner}: ${part}`);
    }
  }

  await fx.page.locator('#ticket-workflows input[value="symphony"]').check();
  assert.equal(await link.innerText(), 'Symphony');
  const symphony = `#workflows?ws=${WS}&id=symphony`;
  await link.click();
  await fx.page.locator('#workflow-file').waitFor();
  assert.equal(hash(fx), symphony);
  await fx.page.goBack();
  await eventually(async () => [hash(fx), await link.innerText()], ['#new-ticket', `Classic in ${WS}`]);
  await fx.page.locator('#ticket-title').fill('Half a thought');
  for (const how of [{ modifiers: ['Control' as const] }, { button: 'middle' as const }]) {
    const tab = fx.page.context().waitForEvent('page');
    await link.click(how);
    const other = await tab;
    await eventually(async () => new URL(other.url()).hash, `#workflow?ws=${WS}`);
    await other.close();
    assert.deepEqual([hash(fx), await fx.page.locator('#nt-discard').isHidden()], ['#new-ticket', true], JSON.stringify(how));
  }
  await link.click();
  await fx.page.locator('#nt-keep').click();
  assert.deepEqual([hash(fx), await focus(fx), await fx.page.locator('#ticket-title').inputValue()], ['#new-ticket', 'nt-flow-link', 'Half a thought']);
  await link.click();
  await fx.page.locator('#nt-discard-ok').click();
  await eventually(async () => hash(fx), `#workflow?ws=${WS}`);
  await fx.page.locator('#workflow').waitFor();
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
  // The suggested key, What happens next; no horizontal overflow.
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
  // Two steps back while the question stands: Keep editing returns over both, Discard opens the entry
  // that was reached last; the entries stay as they were.
  await fx.page.locator('#ticket-request').fill('');
  await fx.open('digest');
  await fx.open('stats');
  await openPage();
  await fx.page.locator('#ticket-request').fill('Words');
  const all = await fx.page.evaluate(() => history.length);
  for (const answer of ['#nt-discard-ok', '#nt-keep']) {
    await fx.page.goBack();
    await eventually(held, true);
    await fx.page.goBack();
    await eventually(async () => hash(fx), '#digest');
    assert.deepEqual([await held(), await fx.page.locator('#new-ticket').isVisible()], [true, true], answer);
    await fx.page.locator(answer).click();
    if (answer === '#nt-discard-ok') {
      await fx.page.locator('#digest').waitFor();
      assert.deepEqual([hash(fx), await fx.page.locator('#new-ticket').isHidden(), await fx.page.evaluate(() => history.length)], ['#digest', true, all]);
      await fx.page.goForward();
      await fx.page.locator('#stats').waitFor();
      await fx.page.goForward();
      await fx.page.locator('#new-ticket').waitFor();
      assert.equal(await fx.page.locator('#ticket-request').inputValue(), '');
      await fx.page.locator('#ticket-request').fill('Words');
    }
  }
  await eventually(async () => hash(fx), '#new-ticket');
  assert.deepEqual([await held(), await fx.page.locator('#ticket-request').inputValue(), await fx.page.evaluate(() => history.length)], [false, 'Words', all]);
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
