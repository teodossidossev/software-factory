// Recurring findings in checks.js, run under node:vm against the fake page of test/support/fake-dom.ts: the
// page of Stats at #settings/checks with a card for each workspace that has kinds (their sentence, numbers,
// chip and examples as text, a <script> stays text), a card for each that could not be read, one line for
// those without a grouping, the closed explanation and the words without any workspace; a failed read with
// Retry, Refresh with its focus and late answers dropped; the row on Stats with every state of its count; and
// the one answer that both pages share. The kinds come from a fake api/checks. Script checks, not browser
// acceptance.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WorkspaceKinds } from '../src/findings-kinds.js';
import { type FakeElement, type FetchRequest, loadPage, type Page } from './support/fake-dom.js';

const STATIC_DIR = new URL('../../static/', import.meta.url);

type Kind = WorkspaceKinds['kinds'][number];
const kind = (index: number, extra: Partial<Kind> = {}): Kind => ({
  id: `kind-${String(index).padStart(12, '0')}`, sentence: `Sentence ${index}.`, check: 'review', findings: 5, tickets: 3,
  examples: [{ ticket: 'A-9', problem: `Newest of ${index}.` }, { ticket: 'A-8', problem: 'Older.' }, { ticket: 'A-7', problem: 'Oldest.' }], ...extra,
});
const withKinds = (workspace: string, kinds: Kind[], extra: { date?: string; findings?: number; tickets?: number } = {}): WorkspaceKinds => ({ workspace, state: 'kinds', date: '2026-12-29', findings: 42, tickets: 17, kinds, ...extra });
const without = (workspace: string, state: 'none' | 'unreadable'): WorkspaceKinds => ({ workspace, state, date: null, findings: null, tickets: null, kinds: [] });
const seven = (): WorkspaceKinds[] => [withKinds('app', [1, 2, 3, 4].map((index) => kind(index))), withKinds('web', [5, 6, 7].map((index) => kind(index)))];

// The page at the hash with two workspaces on the Board; the requests of the kinds stay pending for the test.
async function openPage(hash: string): Promise<Page> {
  const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs: [] } : undefined));
  page.location.hash = hash;
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs: [] });
  stream.emit('workspaces', { workspaces: ['app', 'web'].map((name) => ({ name, path: `/srv/${name}`, liveJobs: 0, problem: null, handoff: null, color: 'teal' })) });
  await page.flush();
  return page;
}

const reads = (page: Page): FetchRequest[] => page.requests.filter(({ method, path }) => method === 'GET' && path === 'api/checks');
async function answer(page: Page, index: number, data: WorkspaceKinds[]): Promise<void> {
  reads(page)[index]!.respond(200, data);
  await page.flush();
}
async function fail(page: Page, index: number): Promise<void> {
  reads(page)[index]!.respond(500, '');
  await page.flush();
}
async function openReport(data: WorkspaceKinds[]): Promise<Page> {
  const page = await openPage('#settings/checks');
  await answer(page, 0, data);
  return page;
}
async function visit(page: Page, hash: string): Promise<void> {
  page.location.hash = hash;
  page.window.dispatch('hashchange');
  await page.flush();
}

const body = (page: Page): FakeElement => page.$('checks-body');
const cards = (page: Page): FakeElement[] => body(page).querySelectorAll('.ck-sec');
const texts = (node: FakeElement, selector: string): string[] => node.querySelectorAll(selector).map(({ textContent }) => textContent);
const names = (page: Page): string[] => cards(page).map((card) => card.querySelector('h3')!.textContent);
const none = (page: Page): string | null => body(page).querySelector('.ck-none')?.textContent ?? null;
const retry = (page: Page): FakeElement | null => body(page).querySelector('[data-ck="retry"]');
const help = (page: Page): FakeElement | null => body(page).querySelector('.ck-help');
const summary = (page: Page): FakeElement => help(page)!.querySelector('summary')!;
const focused = (page: Page): unknown => page.document.activeElement;
// The row on Stats, and what it says of the count.
const row = (page: Page): FakeElement => page.$('stats-view').querySelector('.st-findings')!;
const count = (page: Page): string[] => texts(row(page), '.st-findings-count');
const refreshStats = (page: Page): void => page.$('stats-view').querySelector('[data-st="refresh"]')!.click();

const UNREADABLE = (workspace: string): string => `The kinds of ${workspace} could not be read. sf findings distill ${workspace} makes them again.`;
const REASON = 'The recurring findings could not be read (api/checks: HTTP 500).';
const LOADING = 'Loading recurring findings…';

test('findings client: a card for each workspace with the source of its kinds, then each kind with its sentence, its numbers, its chip and its examples, all in the open and as text; nothing sent; the bar\'s choice of a workspace is not there', async () => {
  const page = await openPage('#settings/checks');
  assert.deepEqual([reads(page).length, body(page).textContent], [1, LOADING]);
  const html = '<script>alert(1)</script><b>bold</b> &amp; more';
  await answer(page, 0, [
    withKinds('app', [
      kind(1, { sentence: `Test ${html}`, check: 'rule', examples: [{ ticket: 'A-9', problem: html }, { ticket: 'A-7', problem: 'First line.\nSecond line.' }] }),
      kind(2, { check: 'code', findings: 4, tickets: 2 }), kind(3, { findings: 1, tickets: 1, examples: [] }),
    ]),
    withKinds('web', [kind(4)], { date: '2026-01-05', findings: 1, tickets: 1 }),
  ]);

  assert.deepEqual(names(page), ['app', 'web']);
  const [app, web] = cards(page) as [FakeElement, FakeElement];
  assert.equal(app.querySelector('p')!.textContent, 'From 42 fixed findings in 17 tickets of the last 30 days, grouped on 29 Dec 2026.');
  assert.equal(web.querySelector('p')!.textContent, 'From 1 fixed finding in 1 ticket of the last 30 days, grouped on 5 Jan 2026.');
  assert.deepEqual(app.querySelectorAll('.ck-kind').map((item) => [texts(item, 'h4'), texts(item, '.ck-facts span'), texts(item, '.ck-examples b'), texts(item, '.ck-examples span')]), [
    [[`Test ${html}`], ['5 findings in 3 tickets', 'a rule can catch it'], ['A-9', 'A-7'], [html, 'First line.\nSecond line.']],
    [['Sentence 2.'], ['4 findings in 2 tickets', 'a check in code can catch it'], ['A-9', 'A-8', 'A-7'], ['Newest of 2.', 'Older.', 'Oldest.']],
    [['Sentence 3.'], ['1 finding in 1 ticket', 'only a review can find it'], [], []],
  ]);
  // The model's words made no element, and the report has nothing to press: the tickets are plain text.
  assert.deepEqual(['script', 'a', 'button', '[style]'].map((selector) => body(page).querySelectorAll(selector).length), [0, 0, 0, 0]);
  assert.equal(texts(body(page), 'b').includes('bold'), false);
  assert.deepEqual([page.$('workspace-filter').hidden, page.requests.filter(({ method }) => method !== 'GET')], [true, []]);
});

test('findings client: the workspaces with kinds come first, each that could not be read has its own card after them, and those without a grouping share one line; the explanation under them is closed', async () => {
  const page = await openReport([without('broken', 'unreadable'), without('garden-app', 'none'), withKinds('app', [kind(1, { check: 'rule' }), kind(2, { check: 'code' }), kind(3)]), without('garden-lib', 'none')]);
  assert.deepEqual([names(page), cards(page).map((card) => card.querySelectorAll('.ck-kind').length)], [['app', 'broken'], [3, 0]]);
  assert.deepEqual([texts(cards(page)[1]!, 'p'), texts(cards(page)[1]!, 'code')], [[UNREADABLE('broken')], ['sf findings distill broken']]);
  assert.equal(none(page), 'Nothing recurring yet in garden-app and garden-lib. It takes 10 fixed findings in 30 days.');
  assert.deepEqual((body(page).children as FakeElement[]).map((node) => node.className), ['ck-sec', 'ck-sec', 'muted ck-none', 'ck-help']);
  assert.deepEqual([help(page)!.open, summary(page).textContent, texts(help(page)!, 'p')], [false, 'How findings are grouped', [
    'Grouping uses the blocker and major findings of the reviews of the last 30 days that were fixed. It needs at least 10 of them to start, and a kind needs at least three findings from two tickets.',
    'sf findings distill <workspace> groups a workspace now.',
  ]]);

  for (const [workspaces, words] of [[['a'], 'a'], [['a', 'b', 'c'], 'a, b and c']] as const) {
    const calm = await openReport(workspaces.map((name) => without(name, 'none')));
    assert.deepEqual([cards(calm).length, none(calm), help(calm) !== null], [0, `Nothing recurring yet in ${words}. It takes 10 fixed findings in 30 days.`, true]);
  }
  assert.equal(none(await openReport(seven())), null);
});

test('findings client: without a registered workspace the page leads to Workspaces and explains nothing', async () => {
  const page = await openReport([]);
  assert.deepEqual([body(page).textContent, help(page)], ['There are no workspaces yet. Add one on Workspaces.', null]);
  assert.deepEqual(body(page).querySelectorAll('a').map((link) => [link.textContent, link.getAttribute('href')]), [['Workspaces', '#settings/workspaces']]);
});

test('findings client: the row of Stats and the address open the page alone, with the focus on the crumb, where Skip leads too; the crumb opens Stats, Escape the Board; Settings has no entry of it and does not read it', async () => {
  const page = await openPage('#stats');
  const link = row(page).querySelector('a')!;
  assert.deepEqual([link.textContent, link.getAttribute('href')], ['Recurring findings', '#settings/checks']);
  await visit(page, link.getAttribute('href')!);
  const crumb = page.$('checks-back');
  const shown = (): boolean[] => ['checks', 'stats', 'settings', 'board'].map((id) => !page.$(id).hidden);
  assert.deepEqual([shown(), page.$('checks').querySelector('h2')!.textContent, page.$('checks').querySelector('.crumbs')!.textContent.replace(/\s+/g, ''), focused(page)], [[true, false, false, false], 'Recurring findings', 'Stats›', crumb]);
  assert.equal(page.$('checks').querySelector('.ck-lede')!.textContent, 'What the reviews keep finding, and whether a check without a model could find it.');
  page.$('checks-refresh').focus();
  page.$('skip').click();
  assert.equal(focused(page), crumb);
  crumb.click();
  await page.flush();
  assert.deepEqual([shown(), page.location.hash, (focused(page) as FakeElement).textContent], [[false, true, false, false], '#stats', 'Stats']);
  await visit(page, '#settings/checks');
  page.key('Escape');
  await page.flush();
  assert.deepEqual([shown(), page.location.hash], [[false, false, false, true], '#board']);

  const board = await openPage('#board');
  board.$('open-settings').click();
  await board.flush();
  // The line of Skills in the menu is read, nothing else.
  assert.deepEqual([reads(board).length, board.requests.filter(({ path }) => path === 'api/skills').length], [0, 1]);
  await visit(board, '#settings/skills');
  await visit(board, '#settings/workspaces');
  assert.equal(reads(board).length, 0);
  assert.equal([...texts(board.$('settings-menu'), 'b'), ...texts(board.$('page-select'), 'option')].some((text) => /checks|findings/i.test(text)), false);
});

test('findings client: a failed read says why with Retry, which waits with the focus on the heading and gets it back after another failure; the findings of the last good read stay under the failure', async () => {
  const page = await openPage('#settings/checks');
  await fail(page, 0);
  assert.equal(body(page).textContent, `${REASON}Retry`);
  const press = (): void => {
    retry(page)!.focus();
    retry(page)!.click();
  };
  press();
  assert.deepEqual([reads(page).length, body(page).textContent, focused(page)], [2, LOADING, page.$('checks-title')]);
  await fail(page, 1);
  assert.deepEqual([body(page).textContent, focused(page)], [`${REASON}Retry`, retry(page)]);
  // A focus that moved elsewhere meanwhile stays there.
  press();
  page.$('checks-refresh').focus();
  await fail(page, 2);
  assert.deepEqual([body(page).textContent, focused(page)], [`${REASON}Retry`, page.$('checks-refresh')]);
  press();
  await answer(page, 3, seven());
  assert.deepEqual([names(page), retry(page), body(page).textContent.includes(LOADING), focused(page)], [['app', 'web'], null, false, page.$('checks-title')]);

  page.$('checks-refresh').click();
  await fail(page, 4);
  assert.deepEqual([names(page), body(page).querySelector('.err-text')!.textContent, retry(page) !== null], [['app', 'web'], REASON, true]);
  press();
  assert.deepEqual([reads(page).length, names(page), retry(page), body(page).textContent.startsWith(LOADING)], [6, ['app', 'web'], null, true]);
  // The answer of the read before Retry is late.
  page.$('checks-refresh').click();
  await answer(page, 6, [withKinds('app', [kind(1)])]);
  await answer(page, 5, seven());
  assert.deepEqual([names(page), retry(page)], [['app'], null]);
});

test('findings client: Refresh reads the page again and keeps the focus; an answer and a failure of an earlier read are dropped; the page is read each time it opens', async () => {
  const page = await openReport(seven());
  const refresh = page.$('checks-refresh');
  assert.equal(refresh.textContent, 'Refresh');
  refresh.focus();
  refresh.click();
  refresh.click();
  assert.deepEqual([reads(page).length, names(page), focused(page)], [3, ['app', 'web'], refresh]);
  await answer(page, 2, [withKinds('app', [kind(1)])]);
  await answer(page, 1, seven());
  assert.deepEqual([names(page), focused(page)], [['app'], refresh]);
  refresh.click();
  refresh.click();
  await answer(page, 4, seven());
  await fail(page, 3);
  assert.deepEqual([names(page), retry(page)], [['app', 'web'], null]);

  await visit(page, '#settings/digest');
  assert.equal(reads(page).length, 5);
  await visit(page, '#settings/checks');
  assert.deepEqual([reads(page).length, names(page)], [6, ['app', 'web']]);
});

test('findings client: the explanation stays open with the focus on its summary while Refresh and Retry run and after them; when it goes, the heading takes the focus; the next visit begins with it closed', async () => {
  const page = await openReport(seven());
  const held = (): unknown[] => [help(page)!.open, focused(page) === summary(page)];
  help(page)!.open = true;
  // Refresh by the script, so that the summary has the focus while the read runs.
  page.$('checks-refresh').click();
  summary(page).focus();
  await answer(page, 1, [withKinds('app', [kind(1)])]);
  assert.deepEqual([names(page), held()], [['app'], [true, true]]);
  page.$('checks-refresh').click();
  assert.deepEqual(held(), [true, true]);
  await fail(page, 2);
  assert.deepEqual([retry(page) !== null, held()], [true, [true, true]]);
  retry(page)!.click();
  assert.deepEqual(held(), [true, true]);
  await answer(page, 3, [without('app', 'none')]);
  assert.deepEqual([cards(page).length, held()], [0, [true, true]]);
  // A closed one stays closed too.
  help(page)!.open = false;
  page.$('checks-refresh').click();
  await answer(page, 4, seven());
  assert.deepEqual(held(), [false, true]);

  help(page)!.open = true;
  await visit(page, '#stats');
  await visit(page, '#settings/checks');
  assert.deepEqual([names(page), help(page)!.open], [['app', 'web'], false]);
  summary(page).focus();
  page.$('checks-refresh').click();
  await answer(page, reads(page).length - 1, []);
  assert.deepEqual([help(page), focused(page)], [null, page.$('checks-title')]);
});

test('findings client: the row on Stats counts a kind in each workspace that has it, and tells a partial count and one that could not be read from a complete nothing', async () => {
  const page = await openPage('#stats');
  assert.deepEqual(count(page), ['Loading…']);
  await fail(page, 0);
  assert.deepEqual(count(page), ['Could not be read']);
  const again = async (data: WorkspaceKinds[]): Promise<string[]> => {
    refreshStats(page);
    await answer(page, reads(page).length - 1, data);
    return count(page);
  };
  // Without a good answer the new read is awaited again.
  refreshStats(page);
  assert.deepEqual(count(page), ['Loading…']);
  assert.deepEqual(await again([withKinds('app', [kind(1), kind(2)]), withKinds('web', [kind(1)])]), ['3 kinds that the reviews keep finding'], 'one ID in both workspaces');
  assert.deepEqual(await again([withKinds('app', [kind(1)]), without('web', 'none')]), ['1 kind that the reviews keep finding']);
  assert.deepEqual(await again([without('app', 'none'), without('web', 'none')]), ['Nothing that the reviews keep finding.']);
  assert.deepEqual(await again([]), ['Nothing that the reviews keep finding.']);
  assert.deepEqual(await again([without('app', 'none'), without('web', 'unreadable')]), ['Count incomplete']);
  assert.deepEqual(await again([without('app', 'unreadable'), without('web', 'unreadable')]), ['Count incomplete']);
  assert.deepEqual(await again([withKinds('app', [kind(1), kind(2)]), without('web', 'unreadable')]), ['2 kinds that the reviews keep finding', 'Count incomplete']);
  refreshStats(page);
  await fail(page, reads(page).length - 1);
  assert.deepEqual(count(page), ['2 kinds that the reviews keep finding', 'Count incomplete', 'Could not be refreshed']);
  await again(seven());
  refreshStats(page);
  await fail(page, reads(page).length - 1);
  assert.deepEqual(count(page), ['7 kinds that the reviews keep finding', 'Could not be refreshed']);
  assert.equal(row(page).querySelector('.st-findings-scope')!.textContent, 'All workspaces · 30 days at each workspace’s last grouping');
});

test('findings client: Stats and the page share the last good answer: a failed read of the one keeps what the other read, and a late reply of the page before changes nothing', async () => {
  const page = await openPage('#stats');
  await answer(page, 0, seven());
  await visit(page, '#settings/checks');
  assert.deepEqual([reads(page).length, names(page)], [2, ['app', 'web']]);
  await fail(page, 1);
  assert.deepEqual([names(page), body(page).querySelector('.err-text')!.textContent, retry(page) !== null], [['app', 'web'], REASON, true]);

  const other = await openReport(seven());
  await visit(other, '#stats');
  assert.deepEqual([reads(other).length, count(other)], [2, ['7 kinds that the reviews keep finding']]);
  await fail(other, 1);
  assert.deepEqual(count(other), ['7 kinds that the reviews keep finding', 'Could not be refreshed']);

  // From Stats to the page, and back: the reply to the page that was left comes after the newer one.
  const one = [withKinds('app', [kind(1)])];
  const late = await openPage('#stats');
  await visit(late, '#settings/checks');
  await answer(late, 1, one);
  await answer(late, 0, seven());
  assert.deepEqual(names(late), ['app']);
  await visit(late, '#stats');
  await visit(late, '#settings/checks');
  await visit(late, '#stats');
  await answer(late, 4, one);
  await answer(late, 3, seven());
  await fail(late, 2);
  assert.deepEqual(count(late), ['1 kind that the reviews keep finding']);
});
