// The page Checks of Settings in checks.js, run under node:vm against the fake page of
// test/support/fake-dom.ts: a section for each workspace with the source of its kinds, each kind's
// sentence, numbers, sort and examples as text (a <script> stays text), the words for a workspace
// without kinds, for one whose file cannot be read and for no workspace at all; a failed read with
// Retry, Refresh with its focus, late answers dropped; and the line of the menu Settings. The kinds
// come from a fake api/checks. Script checks, not browser acceptance.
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
async function openChecks(data: WorkspaceKinds[]): Promise<Page> {
  const page = await openPage('#settings/checks');
  await answer(page, 0, data);
  return page;
}
async function visit(page: Page, hash: string): Promise<void> {
  page.location.hash = hash;
  page.window.dispatch('hashchange');
  await page.flush();
}

const body = (page: Page): FakeElement => page.$('set-checks-body');
const sections = (page: Page): FakeElement[] => body(page).querySelectorAll('.ck-sec');
const texts = (node: FakeElement, selector: string): string[] => node.querySelectorAll(selector).map(({ textContent }) => textContent);
// What a section says under its workspace's name.
const words = (section: FakeElement): string => section.querySelectorAll('p').map(({ textContent }) => textContent).join(' | ');
const line = (page: Page): string => page.$('menu-checks').textContent;
const retry = (page: Page): FakeElement | null => body(page).querySelector('[data-ck="retry"]');
const toggleMenu = (page: Page): void => page.$('open-settings').click();
const NONE = (workspace: string): string => `No recurring kinds yet. It takes 10 fixed findings of the last 30 days. sf findings distill ${workspace} looks for them now.`;
const UNREADABLE = (workspace: string): string => `The kinds of ${workspace} could not be read. sf findings distill ${workspace} makes them again.`;
const FAILURE = 'The checks could not be read (api/checks: HTTP 500).Retry';

test('checks client: a section for each workspace with the source of its kinds, then each kind with its sentence, its numbers, the words for its sort and its examples, all in the open and as text; nothing sent; the bar\'s choice of a workspace is not there', async () => {
  const page = await openPage('#settings/checks');
  assert.deepEqual([reads(page).length, body(page).textContent, line(page), page.document.activeElement], [1, 'Loading the checks…', 'Loading…', page.$('set-checks-title')]);
  const html = '<script>alert(1)</script><b>bold</b> &amp; more';
  await answer(page, 0, [
    withKinds('app', [
      kind(1, { sentence: `Test ${html}`, check: 'rule', examples: [{ ticket: 'A-9', problem: html }, { ticket: 'A-7', problem: 'First line.\nSecond line.' }] }),
      kind(2, { check: 'code', findings: 4, tickets: 2 }), kind(3, { findings: 1, tickets: 1, examples: [] }),
    ]),
    withKinds('web', [kind(4)], { date: '2026-01-05', findings: 1, tickets: 1 }),
  ]);

  assert.deepEqual(sections(page).map((section) => texts(section, 'h3')), [['app'], ['web']]);
  const [app, web] = sections(page) as [FakeElement, FakeElement];
  assert.equal(app.querySelector('p')!.textContent, 'From 42 fixed findings in 17 tickets of the last 30 days, grouped on 29 Dec 2026.');
  assert.equal(web.querySelector('p')!.textContent, 'From 1 fixed finding in 1 ticket of the last 30 days, grouped on 5 Jan 2026.');
  assert.deepEqual(app.querySelectorAll('.ck-kind').map((item) => [texts(item, 'h4'), texts(item, 'p'), texts(item, 'li b'), texts(item, 'li span')]), [
    [[`Test ${html}`], ['5 findings in 3 tickets', 'A rule can check it.'], ['A-9', 'A-7'], [html, 'First line.\nSecond line.']],
    [['Sentence 2.'], ['4 findings in 2 tickets', 'It needs a check in code. Open an ordinary ticket for it.'], ['A-9', 'A-8', 'A-7'], ['Newest of 2.', 'Older.', 'Oldest.']],
    [['Sentence 3.'], ['1 finding in 1 ticket', 'Only a review can find it.'], [], []],
  ]);
  // The model's words made no element, and nothing has to be opened.
  assert.deepEqual(['script', 'details', 'button', '[style]'].map((selector) => body(page).querySelectorAll(selector).length), [0, 0, 0, 0]);
  assert.equal(texts(body(page), 'b').includes('bold'), false);
  assert.deepEqual([line(page), page.$('workspace-filter').hidden, page.requests.filter(({ method }) => method !== 'GET')], ['4 kinds', true, []]);
});

test('checks client: a workspace without kinds and one whose file cannot be read say so with their own name and the command, beside the kinds of another; no workspace leads to Workspaces', async () => {
  const page = await openChecks([withKinds('app', [kind(1)]), without('lib', 'none'), without('web', 'unreadable')]);
  assert.deepEqual(sections(page).map((section) => [texts(section, 'h3')[0], section.querySelectorAll('.ck-kind').length]), [['app', 1], ['lib', 0], ['web', 0]]);
  assert.deepEqual(sections(page).slice(1).map(words), [NONE('lib'), UNREADABLE('web')]);
  assert.deepEqual(texts(body(page), 'code'), ['sf findings distill lib', 'sf findings distill web']);
  // The menu counts what could be read.
  assert.equal(line(page), '1 kind');

  const none = await openChecks([without('app', 'none'), without('web', 'none')]);
  assert.deepEqual([sections(none).map(words), line(none)], [[NONE('app'), NONE('web')], 'None yet']);

  const empty = await openChecks([]);
  assert.deepEqual([body(empty).textContent, line(empty)], ['There are no workspaces yet. Add one on Workspaces.', 'None yet']);
  assert.deepEqual(body(empty).querySelectorAll('a').map((link) => [link.textContent, link.getAttribute('href')]), [['Workspaces', '#settings/workspaces']]);
});

test('checks client: a failed read says why with Retry, which waits with the focus on the heading and gets it back after another failure; the kinds of the last read stay under the failure', async () => {
  const page = await openPage('#settings/checks');
  await fail(page, 0);
  assert.deepEqual([body(page).textContent, line(page)], [FAILURE, 'Could not be read']);
  const press = (): void => {
    retry(page)!.focus();
    retry(page)!.click();
  };
  press();
  assert.deepEqual([reads(page).length, body(page).textContent, line(page), page.document.activeElement], [2, 'Loading the checks…', 'Could not be read', page.$('set-checks-title')]);
  await fail(page, 1);
  assert.deepEqual([body(page).textContent, page.document.activeElement], [FAILURE, retry(page)]);
  // A focus that moved elsewhere meanwhile stays there.
  press();
  page.$('checks-refresh').focus();
  await fail(page, 2);
  assert.deepEqual([body(page).textContent, page.document.activeElement], [FAILURE, page.$('checks-refresh')]);
  press();
  await answer(page, 3, seven());
  assert.deepEqual([sections(page).length, retry(page), body(page).textContent.includes('Loading'), line(page), page.document.activeElement], [2, null, false, '7 kinds', page.$('set-checks-title')]);

  page.$('checks-refresh').click();
  await fail(page, 4);
  assert.deepEqual([sections(page).length, retry(page) !== null, line(page)], [2, true, '7 kinds']);
  press();
  assert.deepEqual([sections(page).length, retry(page), body(page).textContent.startsWith('Loading the checks…')], [2, null, true]);
});

test('checks client: Refresh reads the page again and keeps the focus; an answer to an earlier read is dropped; the page is read each time it opens, by no other page of Settings', async () => {
  const page = await openChecks(seven());
  const refresh = page.$('checks-refresh');
  assert.equal(refresh.textContent, 'Refresh');
  refresh.focus();
  refresh.click();
  refresh.click();
  assert.deepEqual([reads(page).length, sections(page).length, page.document.activeElement], [3, 2, refresh]);
  await answer(page, 2, [withKinds('app', [kind(1)])]);
  await answer(page, 1, seven());
  assert.deepEqual([sections(page).length, line(page), page.document.activeElement], [1, '1 kind', refresh]);
  // A late failure is dropped too.
  refresh.click();
  refresh.click();
  await answer(page, 4, seven());
  await fail(page, 3);
  assert.deepEqual([retry(page), line(page)], [null, '7 kinds']);

  await visit(page, '#settings/skills');
  await visit(page, '#settings/digest');
  assert.equal(reads(page).length, 5);
  await visit(page, '#settings/checks');
  assert.deepEqual([reads(page).length, sections(page).length], [6, 2]);
  // Left before the answer, the menu's line still has it.
  await visit(page, '#board');
  await answer(page, 5, [without('app', 'none')]);
  assert.equal(line(page), 'None yet');
});

test('checks client: the menu Settings reads the kinds for its line when no read brought them, once at a time and again after a failed one', async () => {
  const page = await openPage('#board');
  assert.deepEqual([line(page), reads(page).length], ['Loading…', 0]);
  toggleMenu(page);
  toggleMenu(page);
  toggleMenu(page);
  assert.deepEqual([page.$('settings-menu').hidden, line(page), reads(page).length], [false, 'Loading…', 1]);
  await fail(page, 0);
  assert.equal(line(page), 'Could not be read');
  toggleMenu(page);
  toggleMenu(page);
  assert.equal(reads(page).length, 2);
  await answer(page, 1, seven());
  assert.equal(line(page), '7 kinds');
  toggleMenu(page);
  toggleMenu(page);
  assert.equal(reads(page).length, 2);
});

test('checks client: with workspaces whose kinds none could be read the menu\'s line could not be read: it says so at first, and keeps its words after a read that gave it some', async () => {
  const broken = [without('app', 'unreadable'), without('web', 'unreadable')];
  const page = await openPage('#board');
  toggleMenu(page);
  await answer(page, 0, broken);
  assert.equal(line(page), 'Could not be read');
  // No read has brought kinds yet, so the menu reads again when it opens.
  toggleMenu(page);
  toggleMenu(page);
  assert.equal(reads(page).length, 2);
  await answer(page, 1, broken);
  await visit(page, '#settings/checks');
  await answer(page, 2, seven());
  assert.equal(line(page), '7 kinds');
  page.$('checks-refresh').click();
  await answer(page, 3, broken);
  assert.deepEqual([line(page), sections(page).map(words)], ['7 kinds', [UNREADABLE('app'), UNREADABLE('web')]]);
  // One of them can be read again, without kinds.
  page.$('checks-refresh').click();
  await answer(page, 4, [without('app', 'none'), without('web', 'unreadable')]);
  assert.equal(line(page), 'None yet');
});
