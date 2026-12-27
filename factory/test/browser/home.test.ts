// The Home in a real browser (SF-423): the empty hash opens it under the top bar, its groups (Decide
// with the stops, Review with the branch ready for review) each with one button to where the next
// step is; the crumb and Escape of a job lead to the Board with the focus on the job's card, or on
// the Board's heading when it shows none; Open the Board keeps the workspace filter,
// and the browser's Back and Forward move between the Home and the filtered Board. With Point gone
// (SF-431), Shift+P does nothing and no page asks for its window, scripts or pins.
import assert from 'node:assert/strict';
import { browserTest, type Fixture, JOBS, WS } from './support.js';

const hash = (fx: Fixture): string => new URL(fx.page.url()).hash;
const homeCard = (fx: Fixture, ticket: string) => fx.page.locator(`#home .card[data-open="${WS}/${ticket}"]`);
const groupKeys = (fx: Fixture, group: string): Promise<string[]> => fx.page.locator(`#home-${group}-list > li.card`).evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-key') ?? ''));
const focused = (fx: Fixture): Promise<string | null> => fx.page.evaluate(() => document.activeElement?.getAttribute('data-key') ?? document.activeElement?.id ?? null);

browserTest('home: the empty hash opens the Home under the top bar: the headline, Decide with the stops and Review with the ready branch; the Board hidden', async (fx) => {
  await fx.open('');
  await homeCard(fx, JOBS.ready).waitFor();
  assert.equal(hash(fx), '');
  assert.deepEqual([await fx.page.locator('#home').isVisible(), await fx.page.locator('#cols').isHidden(), await fx.page.locator('#open-home').getAttribute('aria-current')], [true, true, 'page']);
  assert.equal(await fx.page.locator('#home-title').innerText(), '3 things wait for you');
  assert.match(await fx.page.locator('#home-lede').innerText(), /2 jobs are stopped until you decide\.$/);
  assert.deepEqual((await groupKeys(fx, 'decide')).sort(), [`${WS}/${JOBS.gate}`, `${WS}/${JOBS.simplify}`]);
  assert.deepEqual(await groupKeys(fx, 'review'), [`${WS}/${JOBS.ready}`]);
  assert.equal(await fx.page.locator('#home-today').isVisible(), true);
  assert.deepEqual(fx.problems, []);
});

browserTest('home: Review opens the Merge request screen and its crumb leads to the Board with the focus on the card; a stop\'s button opens its job and Escape leads there too, the browser\'s Back to the Home; a job without a card on the Board puts the focus on the heading', async (fx) => {
  await fx.open('');
  const ready = homeCard(fx, JOBS.ready);
  await ready.waitFor();
  await ready.getByRole('button', { name: 'Review' }).click();
  await fx.page.locator('#scrMr').waitFor();
  assert.equal(hash(fx), `#${WS}/${JOBS.ready}/mr`);
  const backButton = fx.page.locator('#jhead [data-back]');
  assert.equal(await backButton.innerText(), 'Board');
  await backButton.click();
  await fx.page.locator('#cols').waitFor();
  assert.deepEqual([hash(fx), await focused(fx)], ['#board', `${WS}/${JOBS.ready}`]);

  await fx.page.locator('#open-home').click();
  const gate = homeCard(fx, JOBS.gate);
  await gate.getByRole('button', { name: 'Open the decision' }).click();
  await fx.page.locator('#job').waitFor();
  assert.equal(hash(fx), `#${WS}/${JOBS.gate}`);
  await fx.page.locator('#streamwrap').focus();
  await fx.page.keyboard.press('Escape');
  await fx.page.locator('#cols').waitFor();
  assert.deepEqual([hash(fx), await focused(fx)], ['#board', `${WS}/${JOBS.gate}`]);

  // The browser's Back over them leads to the Home again, on the card that opened the job.
  await fx.page.goBack();
  await fx.page.locator('#job').waitFor();
  await fx.page.goBack();
  await fx.page.locator('#home').waitFor();
  assert.deepEqual([hash(fx), await focused(fx)], ['#home', `${WS}/${JOBS.gate}`]);

  // A direct link to a pushed job, whose card stands folded: Escape focuses the Board's heading.
  await fx.open(`${WS}/${JOBS.pushed}`);
  await fx.page.locator('#job').waitFor();
  await fx.page.locator('#streamwrap').focus();
  await fx.page.keyboard.press('Escape');
  await fx.page.locator('#cols').waitFor();
  assert.deepEqual([hash(fx), await focused(fx)], ['#board', 'board-title']);
  // A job page follows its own stream: the stream it leaves is aborted.
  assert.deepEqual(fx.problems, []);
});

browserTest('home: In your checkout\'s View merge request opens the Merge request screen; Parked holds a paused job and an abort older than 7 days, Restart or archive opening the composer', async (fx) => {
  // A handed-over job and an old abort, made here as SF-107's test in job-page.test.ts makes its job.
  const ready = (await fx.jobs.read(WS, JOBS.ready))!;
  const commit = 'a'.repeat(40);
  await fx.jobs.write({
    ...ready, ticket: 'SF-H1', branch: 'SF-H1-work', state: 'handed_over', prepared_commit: commit, worktree: null, session_id: 'session-SF-H1',
    handover: { branch: 'SF-H1-work', saved: commit, base: 'b'.repeat(40), previous: { branch: 'main' }, untracked: [], template: null, cleanup: null, at: '2026-11-01T10:40:00.000Z', checked_at: null, step: null },
  });
  await fx.jobs.write({ ...ready, ticket: 'SF-A1', branch: 'SF-A1-work', state: 'aborted', prepared_commit: null, updated_at: new Date(Date.now() - 8 * 86_400_000).toISOString() });
  await fx.open('');
  await homeCard(fx, 'SF-H1').waitFor();
  assert.deepEqual([await groupKeys(fx, 'checkout'), await groupKeys(fx, 'parked')], [[`${WS}/SF-H1`], [`${WS}/SF-A1`]]);
  await homeCard(fx, 'SF-H1').getByRole('button', { name: 'View merge request' }).click();
  await fx.page.locator('#scrMr').waitFor();
  assert.equal(hash(fx), `#${WS}/SF-H1/mr`);
  await fx.page.locator('#open-home').click();
  await fx.page.locator('#home').waitFor();
  await homeCard(fx, 'SF-A1').getByRole('button', { name: 'Restart or archive' }).click();
  await fx.page.locator('#composer').waitFor();
  assert.equal(hash(fx), `#${WS}/SF-A1`);
  assert.deepEqual(fx.problems, []);
});

browserTest('home: Open the Board keeps the workspace filter; Back returns to the Home and Forward to the filtered Board', async (fx) => {
  await fx.open('');
  await homeCard(fx, JOBS.ready).waitFor();
  await fx.page.locator('#workspace-filter').selectOption(WS);
  const link = fx.page.locator('#home-open-board');
  assert.equal(await link.getAttribute('href'), `#board?ws=${WS}`);
  await link.click();
  await fx.page.locator('#cols').waitFor();
  assert.deepEqual([hash(fx), await fx.page.locator('#workspace-filter').inputValue(), await fx.page.locator('#home').isHidden()], [`#board?ws=${WS}`, WS, true]);
  await fx.page.goBack();
  await fx.page.locator('#home').waitFor();
  assert.equal(hash(fx), '');
  await fx.page.goForward();
  await fx.page.locator('#cols').waitFor();
  assert.deepEqual([hash(fx), await fx.page.locator('#workspace-filter').inputValue()], [`#board?ws=${WS}`, WS]);
  assert.deepEqual(fx.problems, []);
});

// SF-431: Point is gone. The paths it used, with or without the token prefix: its window, its four
// scripts and the pins API with everything under it.
const POINT_PATHS = new Set(['/point', '/pins.js', '/pin-selector.js', '/point.js', '/point-page.js', '/api/pins']);
const pointRequest = (url: string): boolean => {
  const path = new URL(url).pathname.replace(/^\/d\/[^/]+(?=\/)/, '');
  return POINT_PATHS.has(path) || path.startsWith('/api/pins/');
};

browserTest('Home and Board navigation after Point removal', async (fx) => {
  const requests: string[] = [];
  fx.page.on('request', (request) => requests.push(request.url()));
  await fx.open('');
  await homeCard(fx, JOBS.ready).waitFor();
  assert.equal(await fx.page.locator('#home').isVisible(), true);
  // No Point control, panel, overlay or bookmarklet link is left in the page.
  assert.equal(await fx.page.locator('#pin-layer, #pin-outline, #pin-note, #pins, #pins-open, #pins-bookmarklet, .pin-marker').count(), 0);

  // Shift+P does nothing: the body's classes, its markup and the hash stay, and nothing takes the key.
  const shiftP = await fx.page.evaluate(() => {
    const look = () => ({ classes: document.body.className, markup: document.body.innerHTML, hash: location.hash });
    const before = look();
    const event = new KeyboardEvent('keydown', { key: 'P', code: 'KeyP', shiftKey: true, bubbles: true, cancelable: true });
    document.body.dispatchEvent(event);
    return { before, after: look(), prevented: event.defaultPrevented };
  });
  assert.deepEqual(shiftP.after, shiftP.before);
  assert.equal(shiftP.prevented, false);

  // Open the Board, a card into its Stream, and Escape back to the Board.
  await fx.page.locator('#home-open-board').click();
  await fx.page.locator('#cols').waitFor();
  await fx.page.locator(`#cols .card[data-key="${WS}/${JOBS.working}"]`).click();
  await fx.page.locator('#job').waitFor();
  await fx.page.locator('#streamwrap').waitFor();
  assert.equal(hash(fx), `#${WS}/${JOBS.working}`);
  await fx.page.locator('#streamwrap').focus();
  await fx.page.keyboard.press('Escape');
  await fx.page.locator('#cols').waitFor();
  assert.equal(await fx.page.locator('#home').isHidden(), true);

  // Stats from the top bar.
  await fx.page.locator('#open-stats').click();
  await fx.page.locator('#stats .st-title').waitFor();
  assert.deepEqual([hash(fx), await fx.page.locator('#cols').isHidden()], ['#stats', true]);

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
